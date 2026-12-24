//! Where the objects that an expression yields come from.
//!
//! Sorting a copy of a list or filling a new `Map` changes nothing that exists outside the
//! function. Changing an element of a `$state` value does, and no consumer hears of it, also if
//! code stored the element in a new container before. The analysis follows a value through
//! locals, object slots, parameters, results of functions and classes of this file, and the
//! standard containers. What it cannot follow is unknown.
use std::collections::{BTreeMap, BTreeSet};

use oxc::{
    ast::{
        AstKind,
        ast::{
            Argument, ArrayExpression, ArrayExpressionElement, AssignmentExpression,
            AssignmentTarget, BindingPattern, CallExpression, ChainElement, Class, ClassElement,
            Expression, ForStatementLeft, IdentifierReference, MemberExpression,
            MethodDefinitionKind, NewExpression, ObjectExpression, ObjectPropertyKind,
            PropertyKind, Statement, VariableDeclarator,
        },
    },
    semantic::{Semantic, SymbolId},
    span::{GetSpan, Span},
    syntax::{
        node::NodeId,
        operator::{AssignmentOperator, UnaryOperator},
    },
};

use super::{
    array_method_returns_fresh_container, identifier_symbol, invocation, is_fict_runtime_source,
    is_hook_name,
    literal_members::{assignment, callable, member_key, outer, results_of, stored},
    source_span, static_from_entries_key_name,
};

/// The source of every object that a value can be.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Origin {
    /// A primitive value, or no value.
    Nothing,
    /// The running function creates the object.
    New,
    /// A function outside this file returned it, as `dayjs(date)` does.
    Foreign,
    /// It is a `$state` value or an object inside one.
    State,
    Unknown,
}

impl Origin {
    fn or(self, other: Self) -> Self {
        match (self, other) {
            (Self::Nothing, origin) | (origin, Self::Nothing) => origin,
            (Self::New, Self::Foreign) | (Self::Foreign, Self::New) => Self::Foreign,
            _ if self == other => self,
            _ => Self::Unknown,
        }
    }

    pub(super) fn is_new(self) -> bool {
        matches!(self, Self::Nothing | Self::New)
    }
}

/// The origin of what is at `path` of a `$state` value.
fn state(path: &[Key]) -> Origin {
    match path.last() {
        // Usually a number.
        Some(Some(key)) if matches!(key.as_str(), "length" | "size") => Origin::Unknown,
        _ => Origin::State,
    }
}

/// A property that selects an object inside another one. `None` is any element.
type Key = Option<String>;

/// Longer paths belong to recursive data, which has no last slot.
const MAX_DEPTH: usize = 6;
/// Even short paths can lead through a long chain of different functions.
const MAX_SLOTS: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Local(SymbolId),
    Function(NodeId),
    Arguments(NodeId),
    This(NodeId),
    Class(NodeId),
    /// A slot that an earlier statement replaced.
    Replaced(NodeId),
}

/// What a query has followed.
#[derive(Default)]
struct Seen {
    /// Reaching one of these slots again adds no other value.
    slots: BTreeSet<(Source, Vec<Key>)>,
    /// One possible value is unknown, and with it the answer. A query that went on would visit
    /// every function that calls lead to.
    unknown: bool,
}

impl Seen {
    /// A recursive call can add a new property to the path on every visit. Bound the
    /// search before copying that path, even if no exact slot has been seen twice.
    fn stop_at(&mut self, source: Source, path: &[Key]) -> Option<Origin> {
        if self.unknown || path.len() > MAX_DEPTH || self.slots.len() >= MAX_SLOTS {
            self.unknown = true;
            return Some(Origin::Unknown);
        }
        (!self.slots.insert((source, path.to_vec()))).then_some(Origin::Nothing)
    }
}

/// The functions and parameters, each with the function during which it has to run, that a query
/// has followed.
type Runs = BTreeSet<(NodeId, NodeId)>;

/// Functions of the language that read their arguments and keep nothing of them.
const READERS: &[&str] = &["Array", "JSON", "Math", "Object", "console"];

/// Methods of built-in containers that change their receiver.
pub(super) fn edits_receiver(method: &str) -> bool {
    fict_hir::is_mutating_array_method(method)
        || matches!(method, "set" | "add" | "delete" | "clear" | "append")
}

fn selects_element(method: &str) -> bool {
    matches!(method, "at" | "find" | "findLast" | "get" | "pop" | "shift")
}

/// Code can move the elements of an array, so an index does not identify one of them.
fn element_key(key: Key) -> Key {
    key.filter(|key| !is_index(key))
}

fn is_index(key: &str) -> bool {
    key.bytes().all(|byte| byte.is_ascii_digit())
}

fn below(key: Key, path: &[Key]) -> Vec<Key> {
    std::iter::once(key).chain(path.iter().cloned()).collect()
}

/// The rest of `path` below `place`, if `place` can be on the way to it.
fn within<'p>(place: &[Key], path: &'p [Key]) -> Option<&'p [Key]> {
    let same = |(a, b): (&Key, &Key)| match (a, b) {
        (Some(a), Some(b)) => a == b || is_index(a) && is_index(b),
        _ => true,
    };
    (place.len() <= path.len() && place.iter().zip(path).all(same)).then(|| &path[place.len()..])
}

/// The slot that a pattern selects for one of its bindings.
#[derive(Default)]
struct Selection<'r, 'a> {
    keys: Vec<Key>,
    /// A rest pattern creates the object that the binding names.
    copies: bool,
    /// The defaults on the way, each with the number of keys that precede it.
    defaults: Vec<(usize, &'r Expression<'a>)>,
}

impl<'r, 'a> Selection<'r, 'a> {
    fn of(pattern: &'r BindingPattern<'a>, symbol: SymbolId) -> Option<Self> {
        let mut selection = Self::default();
        selection.find(pattern, symbol).then_some(selection)
    }

    fn find(&mut self, pattern: &'r BindingPattern<'a>, symbol: SymbolId) -> bool {
        let mut slot = |key: Key, value: &'r BindingPattern<'a>| {
            self.keys.push(key);
            let found = self.find(value, symbol);
            if !found {
                self.keys.pop();
            }
            found
        };
        let rest = match pattern {
            BindingPattern::BindingIdentifier(id) => return id.symbol_id.get() == Some(symbol),
            BindingPattern::AssignmentPattern(pattern) => {
                self.defaults.push((self.keys.len(), &pattern.right));
                let found = self.find(&pattern.left, symbol);
                if !found {
                    self.defaults.pop();
                }
                return found;
            }
            BindingPattern::ObjectPattern(pattern) => {
                if pattern.properties.iter().any(|property| {
                    let key = property.key.static_name().map(|key| key.into_owned());
                    slot(key, &property.value)
                }) {
                    return true;
                }
                &pattern.rest
            }
            BindingPattern::ArrayPattern(pattern) => {
                if pattern.elements.iter().enumerate().any(|(index, element)| {
                    let element = element.as_ref();
                    element.is_some_and(|element| slot(Some(index.to_string()), element))
                }) {
                    return true;
                }
                &pattern.rest
            }
        };
        self.copies = rest
            .as_ref()
            .is_some_and(|rest| self.find(&rest.argument, symbol));
        self.copies
    }
}

/// A slot of the container `root` in which an earlier statement stored `value`.
struct Replaced<'r, 'a> {
    root: &'r Expression<'a>,
    /// The computed keys that select the slot.
    computed: Vec<&'r Expression<'a>>,
    keys: Vec<Key>,
    value: &'a Expression<'a>,
    /// Where another statement can store something else before the slot is read.
    range: Span,
}

/// A call that runs a function of this file.
#[derive(Clone, Copy)]
enum Site<'a> {
    /// `f(a)`, or `f.call(self, a)` with the number of arguments before `a`.
    Call(&'a [Argument<'a>], usize),
    /// `f.apply(self, [a])`
    Apply(&'a [Argument<'a>]),
    /// `rows.forEach(f)`
    Callback(&'a CallExpression<'a>),
}

/// The functions that implement each method name.
pub(super) type OwnMethods = BTreeMap<String, Vec<NodeId>>;

/// A class can define a `slice` that returns the object itself, unlike the one of an array.
pub(super) fn own_methods(semantic: &Semantic<'_>) -> OwnMethods {
    let mut methods = OwnMethods::new();
    for node in semantic.nodes().iter() {
        let (key, function) = match node.kind() {
            AstKind::MethodDefinition(method) => (&method.key, method.value.node_id()),
            AstKind::ObjectProperty(property)
                if matches!(
                    property.value.get_inner_expression(),
                    Expression::FunctionExpression(_) | Expression::ArrowFunctionExpression(_)
                ) =>
            {
                (
                    &property.key,
                    property.value.get_inner_expression().node_id(),
                )
            }
            _ => continue,
        };
        if let Some(name) = key.static_name() {
            methods.entry(name.into_owned()).or_default().push(function);
        }
    }
    methods
}

#[derive(Clone, Copy)]
pub(super) struct ValueOrigins<'s, 'a> {
    pub(super) semantic: &'s Semantic<'a>,
    /// Component and hook functions. Their locals can hold derived values, which are computed
    /// again apart from the function.
    pub(super) owners: &'s BTreeSet<(u32, u32)>,
    /// Calls of a method that this file replaces, whose results can be anything.
    pub(super) replaced: &'s BTreeSet<(u32, u32)>,
    /// The methods that classes and object literals of this file define.
    pub(super) own_methods: &'s OwnMethods,
    /// The locals that hold a `$state` value.
    pub(super) states: &'s BTreeSet<SymbolId>,
    /// The results of hooks that other modules export, by call.
    pub(super) imported_results: &'s BTreeMap<(u32, u32), fict_hir::ImportedHookReturn>,
    /// A statement of a component that runs again as a whole, with everything declared in it.
    pub(super) repeated: Option<Span>,
}

impl<'a> ValueOrigins<'_, 'a> {
    pub(super) fn origin(&self, value: &Expression<'a>) -> Origin {
        self.at(value, &[], &mut Seen::default())
    }

    /// Whether the function that evaluates `value` creates every object that it can be.
    pub(super) fn creates(&self, value: &Expression<'a>) -> bool {
        self.origin(value).is_new()
    }

    /// The same for every object that a local can hold.
    pub(super) fn is_created(&self, symbol: SymbolId) -> bool {
        self.local(symbol, &[], &mut Seen::default()).is_new()
    }

    /// The names of the methods of this file that can return an object which exists already.
    pub(super) fn custom_methods(&self) -> BTreeSet<String> {
        let is_custom = |functions: &Vec<NodeId>| {
            let mut functions = functions.iter();
            functions.any(|&function| !self.returned(function, &[], &mut Seen::default()).is_new())
        };
        self.own_methods
            .iter()
            .filter(|(_, functions)| is_custom(functions))
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// The calls and writes that change an object which nothing else can see yet.
    pub(super) fn private_edits(&self) -> BTreeSet<fict_diagnostics::SourceSpan> {
        let nodes = self.semantic.nodes().iter();
        nodes
            .filter(|node| match node.kind() {
                AstKind::CallExpression(call) => self.is_private_call(call),
                AstKind::AssignmentExpression(write) => write
                    .left
                    .as_member_expression()
                    .is_some_and(|member| self.creates(member.object())),
                AstKind::UpdateExpression(write) => write
                    .argument
                    .as_member_expression()
                    .is_some_and(|member| self.creates(member.object())),
                AstKind::UnaryExpression(e) if e.operator == UnaryOperator::Delete => e
                    .argument
                    .get_inner_expression()
                    .get_member_expr()
                    .is_some_and(|member| self.creates(member.object())),
                _ => false,
            })
            .map(|node| source_span(node.kind().span()))
            .collect()
    }

    /// Whether the method that `call` runs changes at most an object which nothing else can see.
    pub(super) fn is_private_call(&self, call: &CallExpression<'a>) -> bool {
        call.callee.get_member_expr().is_some_and(|member| {
            let object = member.object();
            let edits = member.static_property_name().is_some_and(edits_receiver);
            match self.origin(object) {
                Origin::Nothing | Origin::New => edits && !self.is_replaced(call),
                Origin::Foreign => {
                    let name = object.get_inner_expression();
                    !edits || !self.is_replaced(call) && !matches!(name, Expression::Identifier(_))
                }
                Origin::State | Origin::Unknown => false,
            }
        })
    }

    fn is_replaced(&self, call: &CallExpression<'a>) -> bool {
        self.replaced.contains(&(call.span.start, call.span.end))
    }

    /// The origin of the object at `path` of `value`.
    fn at(&self, value: &Expression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        if seen.unknown {
            return Origin::Unknown;
        }
        let origin = self.follow(value, path, seen);
        seen.unknown |= origin == Origin::Unknown;
        origin
    }

    fn follow(&self, value: &Expression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        let itself = if path.is_empty() {
            Origin::New
        } else {
            Origin::Unknown
        };
        let value = value.get_inner_expression();
        match value {
            Expression::Identifier(id) => self.identifier(id, path, seen),
            Expression::ConditionalExpression(e) => {
                self.at(&e.consequent, path, seen)
                    .or(self.at(&e.alternate, path, seen))
            }
            Expression::LogicalExpression(e) => self
                .at(&e.left, path, seen)
                .or(self.at(&e.right, path, seen)),
            Expression::SequenceExpression(e) => match e.expressions.last() {
                Some(last) => self.at(last, path, seen),
                None => Origin::Unknown,
            },
            Expression::AssignmentExpression(e) => {
                let kept = if e.operator.is_logical() {
                    match e.left.as_member_expression() {
                        Some(member) => self.member(member, path, seen),
                        None => Origin::Unknown,
                    }
                } else {
                    Origin::Nothing
                };
                kept.or(self.written(e, path, seen))
            }
            Expression::CallExpression(call) => self.result(call, path, seen),
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(call) => self.result(call, path, seen),
                element => match element.as_member_expression() {
                    Some(member) => self.member(member, path, seen),
                    None => Origin::Unknown,
                },
            },
            Expression::ArrayExpression(array) => self.element(array, path, seen),
            Expression::ObjectExpression(object) => self.property(object, path, seen),
            Expression::NewExpression(new) => self.instance(new, path, seen),
            Expression::ThisExpression(this) => {
                let Some((class, constructing)) = self.this_class(this.node_id()) else {
                    return self.this_argument(this.node_id(), path, seen);
                };
                if constructing && path.is_empty() {
                    return Origin::New;
                }
                match self.class_member(class, false, path, seen) {
                    // A method runs on an instance that exists already.
                    origin if origin.is_new() && !constructing => Origin::Unknown,
                    origin => origin,
                }
            }
            Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::RegExpLiteral(_) => itself,
            Expression::BinaryExpression(_)
            | Expression::UnaryExpression(_)
            | Expression::UpdateExpression(_)
            | Expression::TemplateLiteral(_) => Origin::Nothing,
            value if value.is_literal() => Origin::Nothing,
            value => match value.get_member_expr() {
                Some(member) => self.member(member, path, seen),
                None => Origin::Unknown,
            },
        }
    }

    fn identifier(&self, id: &IdentifierReference<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return match (id.name.as_str(), self.plain_function(id.node_id())) {
                ("undefined", _) => Origin::Nothing,
                ("arguments", Some(_)) if path.is_empty() => Origin::New,
                ("arguments", Some(function)) => {
                    match seen.stop_at(Source::Arguments(function), path) {
                        Some(origin) => origin,
                        None => self.received(function, Err(0), path, seen),
                    }
                }
                _ => Origin::Unknown,
            };
        };
        match self.local(symbol, path, seen) {
            Origin::New if !self.is_visible_here(symbol, id.node_id()) => Origin::Unknown,
            origin => origin,
        }
    }

    fn member(&self, member: &MemberExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        if let Some(origin) = self.replaced_slot(member, path, seen) {
            return origin;
        }
        let key = element_key(member_key(self.semantic, member));
        self.at(member.object(), &below(key, path), seen)
    }

    fn element(&self, array: &ArrayExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        let Some((key, rest)) = path.split_first() else {
            return Origin::New;
        };
        // A pattern can select one position, as in `for (const [id, row] of entries)`.
        if let Some(index) = key.as_ref().and_then(|key| key.parse::<usize>().ok())
            && !array
                .elements
                .iter()
                .take(index + 1)
                .any(|element| element.is_spread())
        {
            let element = array.elements.get(index);
            return match element.and_then(ArrayExpressionElement::as_expression) {
                Some(value) => self.at(value, rest, seen),
                None => Origin::Nothing,
            };
        }
        let mut origin = Origin::Nothing;
        for element in &array.elements {
            origin = origin.or(match element {
                ArrayExpressionElement::Elision(_) => Origin::Nothing,
                ArrayExpressionElement::SpreadElement(spread) => {
                    self.iterated(&spread.argument, path, seen)
                }
                element => match element.as_expression() {
                    Some(value) => self.at(value, rest, seen),
                    None => Origin::Unknown,
                },
            });
        }
        origin
    }

    fn property(&self, object: &ObjectExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        let Some((key, rest)) = path.split_first() else {
            // Assigning to an accessor of the object runs code.
            let plain = object.properties.iter().all(|property| {
                !matches!(property, ObjectPropertyKind::ObjectProperty(property)
                    if property.kind != PropertyKind::Init
                        || property.key.static_name().as_deref() == Some("__proto__"))
            });
            return if plain { Origin::New } else { Origin::Unknown };
        };
        let mut origin = Origin::Nothing;
        // A later property hides the earlier ones.
        for property in object.properties.iter().rev() {
            match property {
                ObjectPropertyKind::SpreadProperty(spread) => {
                    origin = origin.or(self.at(&spread.argument, path, seen));
                }
                ObjectPropertyKind::ObjectProperty(property) => {
                    let name = property.key.static_name();
                    let known = key.is_some() && name.is_some();
                    if known && key.as_deref() != name.as_deref() {
                        continue;
                    }
                    origin = origin.or(match property.kind {
                        PropertyKind::Init => self.at(&property.value, rest, seen),
                        PropertyKind::Get => self.returned(property.value.node_id(), rest, seen),
                        PropertyKind::Set => Origin::Nothing,
                    });
                    if known {
                        break;
                    }
                }
            }
        }
        origin
    }

    fn instance(&self, new: &NewExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        if let Some(class) = self.local_class(&new.callee) {
            return self.class_member(class, false, path, seen);
        }
        let Some((_, rest)) = path.split_first() else {
            return Origin::New;
        };
        let first = new.arguments.first().and_then(Argument::as_expression);
        match (self.global_name(&new.callee), first) {
            (Some("Map" | "WeakMap"), Some(entries)) => {
                let value = below(None, &below(Some("1".to_owned()), rest));
                self.at(entries, &value, seen)
            }
            (Some("Set" | "WeakSet"), Some(values)) => self.iterated(values, path, seen),
            (Some("Map" | "Set" | "WeakMap" | "WeakSet"), None) => Origin::Nothing,
            (Some("Array"), _) => self.arguments(&new.arguments, 0, rest, seen),
            _ if new.arguments.is_empty() => Origin::New,
            _ => Origin::Unknown,
        }
    }

    fn global_name(&self, value: &Expression<'a>) -> Option<&'a str> {
        match value.get_inner_expression() {
            Expression::Identifier(id)
                if identifier_symbol(self.semantic.scoping(), id).is_none() =>
            {
                Some(id.name.as_str())
            }
            _ => None,
        }
    }

    /// The values that a call passes from position `first` on.
    fn arguments(
        &self,
        arguments: &[Argument<'a>],
        first: usize,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let mut origin = Origin::Nothing;
        for argument in arguments.iter().skip(first) {
            origin = origin.or(match argument {
                Argument::SpreadElement(spread) => {
                    self.iterated(&spread.argument, &below(None, path), seen)
                }
                argument => match argument.as_expression() {
                    Some(value) => self.at(value, path, seen),
                    None => Origin::Unknown,
                },
            });
        }
        origin
    }

    /// The value that a call passes at position `index`.
    fn argument(
        &self,
        arguments: &[Argument<'a>],
        index: usize,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        // Spread arguments move the later ones.
        if let Some(first) = arguments
            .iter()
            .take(index + 1)
            .position(Argument::is_spread)
        {
            return self.arguments(arguments, first, path, seen);
        }
        let value = arguments.get(index).and_then(Argument::as_expression);
        value.map_or(Origin::Nothing, |value| self.at(value, path, seen))
    }

    /// The object at `path` of the sequence that iterating `source` yields.
    fn iterated(&self, source: &Expression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        match path.split_first() {
            Some((_, entry)) if self.is_map(source) => self.entry(source, entry, seen),
            _ => self.at(source, path, seen),
        }
    }

    fn is_map(&self, value: &Expression<'a>) -> bool {
        matches!(stored(self.semantic, value), Expression::NewExpression(new)
            if self.global_name(&new.callee) == Some("Map"))
    }

    /// The object at `path` of an entry of `source`.
    fn entry(&self, source: &Expression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        match path.split_first() {
            None => Origin::New,
            Some((key, _)) if key.as_deref() == Some("0") => Origin::Nothing,
            Some((_, rest)) => self.at(source, &below(None, rest), seen),
        }
    }

    /// What the callback `argument` returns.
    fn called(&self, argument: Option<&Argument<'a>>, path: &[Key], seen: &mut Seen) -> Origin {
        let callback = argument.and_then(Argument::as_expression);
        match callback.and_then(|callback| callable(self.semantic, callback)) {
            Some(function) => self.returned(function.node_id(), path, seen),
            None => Origin::Unknown,
        }
    }

    fn returned(&self, function: NodeId, path: &[Key], seen: &mut Seen) -> Origin {
        let kind = self.semantic.nodes().get_node(function).kind();
        if invocation::synchronous(kind).is_none() {
            // A new promise or iterator.
            return if path.is_empty() {
                Origin::New
            } else {
                Origin::Unknown
            };
        }
        if let Some(origin) = seen.stop_at(Source::Function(function), path) {
            return origin;
        }
        let mut origin = Origin::Nothing;
        for value in results_of(kind) {
            origin = origin.or(self.at(value, path, seen));
        }
        origin
    }

    fn result(&self, call: &CallExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        if self.is_replaced(call) {
            return Origin::Unknown;
        }
        if let Some(path) = self.imported_state(call, path) {
            return state(path);
        }
        if let Some(function) = callable(self.semantic, &call.callee) {
            return self.returned(function.node_id(), path, seen);
        }
        if let Some(member) = call.callee.get_member_expr() {
            return self.method_result(call, member, path, seen);
        }
        let Expression::Identifier(id) = call.callee.get_inner_expression() else {
            return Origin::Unknown;
        };
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return match id.name.as_str() {
                "BigInt" | "Boolean" | "Number" | "String" => Origin::Nothing,
                "structuredClone" => Origin::New,
                "Array" => match path.split_first() {
                    Some((_, rest)) => self.arguments(&call.arguments, 0, rest, seen),
                    None => Origin::New,
                },
                _ => Origin::Foreign,
            };
        };
        match self.import(symbol) {
            Some((source, name)) if is_fict_runtime_source(source) => match name {
                Some("$memo" | "untrack" | "batch") => {
                    self.called(call.arguments.first(), path, seen)
                }
                _ => Origin::Unknown,
            },
            _ if is_hook_name(&id.name) => Origin::Unknown,
            Some(_) => Origin::Foreign,
            None => {
                let declaration = self.semantic.symbol_declaration(symbol);
                let declared = matches!(declaration.kind(), AstKind::Function(_));
                let held = self.held(symbol).into_iter();
                let functions: Vec<_> = held
                    .filter_map(|value| Some(callable(self.semantic, value)?.node_id()))
                    .chain(declared.then_some(declaration.id()))
                    .collect();
                // A function that a parameter, a prop or another module provides.
                if functions.is_empty() {
                    return Origin::Foreign;
                }
                let mut origin = Origin::Nothing;
                for function in functions {
                    origin = origin.or(self.returned(function, path, seen));
                }
                origin
            }
        }
    }

    /// The rest of `path` in the `$state` value that a hook of another module returned.
    fn imported_state<'p>(&self, call: &CallExpression<'a>, path: &'p [Key]) -> Option<&'p [Key]> {
        let result = self
            .imported_results
            .get(&(call.span.start, call.span.end))?;
        let signal = fict_hir::ImportedReactiveKind::Signal;
        if result.direct_accessor == Some(signal) {
            return Some(path);
        }
        let (key, rest) = path.split_first()?;
        let mut members = result
            .object_properties
            .iter()
            .chain(&result.array_properties);
        members
            .any(|member| member.kind == signal && Some(&member.key) == key.as_ref())
            .then_some(rest)
    }

    /// The values that code assigns to a local.
    fn held(&self, symbol: SymbolId) -> Vec<&'a Expression<'a>> {
        let initial = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::VariableDeclarator(declarator) => declarator.init.as_ref(),
            _ => None,
        };
        let references = self.semantic.symbol_references(symbol);
        let writes = references
            .filter(|reference| reference.is_write())
            .filter_map(|write| assignment(self.semantic, write.node_id()));
        initial
            .into_iter()
            .chain(writes.map(|write| &write.right))
            .collect()
    }

    fn method_result(
        &self,
        call: &CallExpression<'a>,
        member: &MemberExpression<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let Some(method) = member.static_property_name() else {
            return Origin::Unknown;
        };
        let receiver = member.object();
        if let Some(global) = self.global_name(receiver)
            && (READERS.contains(&global) || matches!(global, "Map" | "Number" | "String"))
        {
            return self.global_result(global, method, call, path, seen);
        }
        let mut root = receiver.get_inner_expression();
        while let Some(member) = root.get_member_expr() {
            root = member.object().get_inner_expression();
        }
        if let Expression::Identifier(id) = root {
            let foreign = match identifier_symbol(self.semantic.scoping(), id) {
                Some(symbol) => match self.import(symbol) {
                    Some((source, _)) => !is_fict_runtime_source(source),
                    None => false,
                },
                None => !READERS.contains(&id.name.as_str()),
            };
            if foreign {
                return if is_hook_name(&id.name) || is_hook_name(method) {
                    Origin::Unknown
                } else {
                    Origin::Foreign
                };
            }
        }
        // `store.first()` runs the method of the class that the receiver is an instance of.
        if let Expression::NewExpression(new) = stored(self.semantic, receiver)
            && let Some(class) = self.local_class(&new.callee)
            && let Some(function) = class.body.body.iter().find_map(|element| match element {
                ClassElement::MethodDefinition(definition)
                    if !definition.r#static
                        && definition.key.static_name().as_deref() == Some(method) =>
                {
                    Some(definition.value.node_id())
                }
                _ => None,
            })
        {
            return self.returned(function, path, seen);
        }
        let mut origin = Origin::Nothing;
        for &function in self.own_methods.get(method).into_iter().flatten() {
            origin = origin.or(self.returned(function, path, seen));
        }
        if origin == Origin::Unknown {
            return origin;
        }
        origin.or(self.standard_result(call, receiver, method, path, seen))
    }

    fn global_result(
        &self,
        global: &str,
        method: &str,
        call: &CallExpression<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let arguments = &call.arguments;
        let first = arguments.first().and_then(Argument::as_expression);
        let slot = path.split_first();
        match (global, method, first) {
            ("JSON", "parse", _) => Origin::New,
            ("JSON" | "Math" | "Number" | "String", ..) => Origin::Nothing,
            ("Object", "assign", _) => {
                let mut origin = Origin::Nothing;
                let sources = if slot.is_none() { 1 } else { arguments.len() };
                for source in arguments.iter().take(sources).rev() {
                    let Some(source) = source.as_expression() else {
                        return Origin::Unknown;
                    };
                    origin = origin.or(self.at(source, path, seen));
                    if slot.is_some_and(|(key, _)| defines(source, key)) {
                        break;
                    }
                }
                origin
            }
            ("Object", "freeze" | "seal", Some(object)) => self.at(object, path, seen),
            ("Object", "keys", _) if slot.is_some() => Origin::Nothing,
            (
                "Object",
                "create" | "entries" | "fromEntries" | "groupBy" | "keys" | "values",
                Some(source),
            )
            | ("Array", "from", Some(source))
            | ("Map", "groupBy", Some(source)) => {
                let Some((_, rest)) = slot else {
                    return Origin::New;
                };
                match (method, rest.split_first()) {
                    ("values", _) => self.at(source, path, seen),
                    ("entries", _) => self.entry(source, rest, seen),
                    ("fromEntries", _) => self.iterated(
                        source,
                        &below(None, &below(Some("1".to_owned()), rest)),
                        seen,
                    ),
                    ("from", _) if arguments.len() > 1 => self.called(arguments.get(1), rest, seen),
                    ("from", _) => self.iterated(source, path, seen),
                    ("groupBy", None) => Origin::New,
                    ("groupBy", Some((_, rest))) => self.at(source, &below(None, rest), seen),
                    _ => Origin::Unknown,
                }
            }
            ("Array", "of", _) => match slot {
                Some((_, rest)) => self.arguments(arguments, 0, rest, seen),
                None => Origin::New,
            },
            _ => Origin::Unknown,
        }
    }

    /// What the method of a standard container returns.
    fn standard_result(
        &self,
        call: &CallExpression<'a>,
        receiver: &Expression<'a>,
        method: &str,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let arguments = &call.arguments;
        match method {
            "sort" | "reverse" | "copyWithin" | "set" | "add" => {
                return self.at(receiver, path, seen);
            }
            "fill" => {
                let filled = match path.split_first() {
                    Some((_, rest)) => self.argument(arguments, 0, rest, seen),
                    None => Origin::Nothing,
                };
                return filled.or(self.at(receiver, path, seen));
            }
            "join" => return Origin::Nothing,
            "reduce" | "reduceRight" => return self.accumulated(call, receiver, path, seen),
            _ if selects_element(method) => {
                return self
                    .replaced_entry(call, receiver, path, seen)
                    .unwrap_or_else(|| self.at(receiver, &below(None, path), seen));
            }
            _ => {}
        }
        if !array_method_returns_fresh_container(method)
            && !matches!(method, "split" | "keys" | "entries" | "values")
        {
            // `dayjs(date).add(1, 'day')` continues with what the first call returned.
            return match self.at(receiver, &[], seen) {
                Origin::Foreign => Origin::Foreign,
                _ => Origin::Unknown,
            };
        }
        let Some((_, rest)) = path.split_first() else {
            return Origin::New;
        };
        match method {
            "split" | "keys" => Origin::Nothing,
            "entries" => self.entry(receiver, rest, seen),
            "map" => self.called(arguments.first(), rest, seen),
            "flatMap" => self.called(arguments.first(), path, seen),
            "flat" => self
                .at(receiver, path, seen)
                .or(self.at(receiver, &below(None, path), seen)),
            "with" => self
                .at(receiver, path, seen)
                .or(self.argument(arguments, 1, rest, seen)),
            "toSpliced" => self
                .at(receiver, path, seen)
                .or(self.arguments(arguments, 2, rest, seen)),
            // An argument is an element, or a list of them.
            "concat" => self
                .at(receiver, path, seen)
                .or(self.arguments(arguments, 0, rest, seen))
                .or(self.arguments(arguments, 0, path, seen)),
            _ => self.at(receiver, path, seen),
        }
    }

    /// What `rows.reduce(add, {})` hands from one call of `add` to the next.
    fn accumulated(
        &self,
        call: &CallExpression<'a>,
        receiver: &Expression<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let seed = match call.arguments.get(1).and_then(Argument::as_expression) {
            Some(seed) => self.at(seed, path, seen),
            None => self.at(receiver, &below(None, path), seen),
        };
        seed.or(self.called(call.arguments.first(), path, seen))
    }

    /// The module that provides an imported name, and the name that it has there.
    fn import(&self, symbol: SymbolId) -> Option<(&'a str, Option<&'a str>)> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let name = match declaration.kind() {
            AstKind::ImportSpecifier(specifier) => Some(specifier.imported.name().as_str()),
            _ => None,
        };
        let mut kinds = std::iter::once(declaration.kind())
            .chain(self.semantic.nodes().ancestor_kinds(declaration.id()));
        kinds.find_map(|kind| match kind {
            AstKind::ImportDeclaration(import) => Some((import.source.value.as_str(), name)),
            _ => None,
        })
    }

    pub(super) fn local_class(&self, callee: &Expression<'a>) -> Option<&'a Class<'a>> {
        let callee = stored(self.semantic, callee);
        let node = match callee {
            Expression::ClassExpression(_) => self.semantic.nodes().get_node(callee.node_id()),
            Expression::Identifier(id) => {
                let symbol = identifier_symbol(self.semantic.scoping(), id)?;
                self.semantic.symbol_declaration(symbol)
            }
            _ => return None,
        };
        match node.kind() {
            AstKind::Class(class) => Some(class),
            _ => None,
        }
    }

    /// The class whose instance `this` is, and whether its constructor still runs.
    fn this_class(&self, this: NodeId) -> Option<(&'a Class<'a>, bool)> {
        let nodes = self.semantic.nodes();
        let mut ancestors = nodes.ancestors(this);
        let constructing = ancestors.find_map(|node| match node.kind() {
            AstKind::Function(_) => Some(match nodes.parent_kind(node.id()) {
                AstKind::MethodDefinition(method) if !method.r#static => {
                    Some(method.kind == MethodDefinitionKind::Constructor)
                }
                _ => None,
            }),
            AstKind::PropertyDefinition(field) => Some((!field.r#static).then_some(true)),
            AstKind::StaticBlock(_) => Some(None),
            _ => None,
        })??;
        ancestors.find_map(|node| match node.kind() {
            AstKind::Class(class) => Some((class, constructing)),
            _ => None,
        })
    }

    /// The object at `path` of an instance of `class`, or of the class itself.
    fn class_member(
        &self,
        class: &'a Class<'a>,
        statics: bool,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let Some((key, rest)) = path.split_first() else {
            let accessors = class.body.body.iter().any(|element| {
                matches!(element, ClassElement::MethodDefinition(method)
                    if method.r#static == statics
                        && matches!(method.kind, MethodDefinitionKind::Get | MethodDefinitionKind::Set))
            });
            return if class.super_class.is_some() || accessors {
                Origin::Unknown
            } else {
                Origin::New
            };
        };
        if class.super_class.is_some() {
            return Origin::Unknown;
        }
        if let Some(origin) = seen.stop_at(Source::Class(class.node_id()), path) {
            return origin;
        }
        let selected = |name: Option<&str>| {
            key.as_deref()
                .is_none_or(|key| name.is_none_or(|name| name == key))
        };
        let mut origin = Origin::Nothing;
        for element in &class.body.body {
            origin = origin.or(match element {
                ClassElement::PropertyDefinition(field)
                    if field.r#static == statics
                        && selected(field.key.static_name().as_deref()) =>
                {
                    match &field.value {
                        Some(value) => self.at(value, rest, seen),
                        None => Origin::Nothing,
                    }
                }
                ClassElement::MethodDefinition(method)
                    if method.kind == MethodDefinitionKind::Constructor && !statics =>
                {
                    // `constructor(private rows: Row[])` declares a field.
                    let mut fields = Origin::Nothing;
                    for parameter in &method.value.params.items {
                        if let Some(id) = parameter.pattern.get_binding_identifier()
                            && (parameter.accessibility.is_some() || parameter.readonly)
                            && selected(Some(&id.name))
                        {
                            fields = fields.or(self.local(id.symbol_id(), rest, seen));
                        }
                    }
                    fields
                }
                ClassElement::MethodDefinition(method)
                    if method.r#static == statics
                        && selected(method.key.static_name().as_deref()) =>
                {
                    match method.kind {
                        MethodDefinitionKind::Get => {
                            self.returned(method.value.node_id(), rest, seen)
                        }
                        MethodDefinitionKind::Method if rest.is_empty() => Origin::New,
                        MethodDefinitionKind::Method => Origin::Unknown,
                        _ => Origin::Nothing,
                    }
                }
                _ => Origin::Nothing,
            });
        }
        if statics {
            return origin;
        }
        // `this.rows = rows` in the constructor and in the methods.
        for node in self.semantic.nodes().iter() {
            if origin == Origin::Unknown {
                break;
            }
            if let AstKind::ThisExpression(this) = node.kind()
                && class.span.contains_inclusive(this.span)
                && self
                    .this_class(node.id())
                    .is_some_and(|(owner, _)| owner.node_id() == class.node_id())
            {
                origin = origin.or(self.stores(node.id(), path, seen));
            }
        }
        origin
    }

    /// Whether `function` only runs while `home` does.
    fn runs_within(&self, function: NodeId, home: NodeId, seen: &mut Runs) -> bool {
        if function == home || !seen.insert((function, home)) {
            return true;
        }
        let binding = match (
            self.semantic.nodes().get_node(function).kind(),
            outer(self.semantic, function).1,
        ) {
            (AstKind::Function(f), _) if f.is_declaration() => f.id.as_ref(),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier(),
            _ => return self.runs_at(function, home, seen),
        };
        binding.is_some_and(|id| self.only_runs(id.symbol_id(), home, seen))
    }

    /// Whether code only calls the function that `symbol` holds, and only while `home` runs.
    fn only_runs(&self, symbol: SymbolId, home: NodeId, seen: &mut Runs) -> bool {
        !self.semantic.scoping().symbol_is_mutated(symbol)
            && self
                .semantic
                .symbol_references(symbol)
                .all(|reference| self.runs_at(reference.node_id(), home, seen))
    }

    /// Whether the function at `node` runs there, and only while `home` does.
    fn runs_at(&self, node: NodeId, home: NodeId, seen: &mut Runs) -> bool {
        let (current, parent) = outer(self.semantic, node);
        let AstKind::CallExpression(call) = parent else {
            return false;
        };
        let member = call.callee.get_member_expr();
        let synchronous = call.callee.node_id() == current
            || member
                .and_then(MemberExpression::static_property_name)
                .is_some_and(|method| {
                    invocation::ARRAY_CALLBACK_METHODS.contains(&method)
                        || matches!(method, "sort" | "toSorted" | "from")
                })
            || self
                .parameter_for(call, current)
                .is_some_and(|parameter| self.is_only_called(parameter, seen));
        synchronous
            && invocation::owner(self.semantic, parent.node_id())
                .is_some_and(|caller| self.runs_within(caller, home, seen))
    }

    /// Whether a function does nothing with `parameter` except call it before it returns.
    fn is_only_called(&self, parameter: SymbolId, seen: &mut Runs) -> bool {
        let declaration = self.semantic.symbol_declaration(parameter).id();
        invocation::owner(self.semantic, declaration).is_some_and(|function| {
            !seen.insert((declaration, function)) || self.only_runs(parameter, function, seen)
        })
    }

    /// Whether the function that runs at `node` also creates the local `symbol`.
    pub(super) fn is_visible_here(&self, symbol: SymbolId, node: NodeId) -> bool {
        let declaration = self.semantic.symbol_declaration(symbol);
        let (Some(home), Some(function)) = (
            invocation::owner(self.semantic, declaration.id()),
            invocation::owner(self.semantic, node),
        ) else {
            return false;
        };
        let span = self.semantic.nodes().get_node(home).kind().span();
        let repeated = self
            .repeated
            .is_some_and(|statement| statement.contains_inclusive(declaration.kind().span()));
        (repeated || !self.owners.contains(&(span.start, span.end)))
            && self.runs_within(function, home, &mut BTreeSet::new())
    }

    /// The object at `path` of every value that a local holds.
    fn local(&self, symbol: SymbolId, path: &[Key], seen: &mut Seen) -> Origin {
        if self.states.contains(&symbol) {
            return state(path);
        }
        if path.len() > MAX_DEPTH {
            return Origin::Unknown;
        }
        let mut path = path.to_vec();
        if let Some(key) = path.first_mut() {
            *key = element_key(key.take());
        }
        if let Some(origin) = seen.stop_at(Source::Local(symbol), &path) {
            return origin;
        }
        let mut origin = self.binding(symbol, &path, seen);
        for reference in self.semantic.symbol_references(symbol) {
            if origin == Origin::Unknown {
                break;
            }
            let node = reference.node_id();
            if reference.is_write() {
                let update = matches!(outer(self.semantic, node).1, AstKind::UpdateExpression(_));
                origin = origin.or(match assignment(self.semantic, node) {
                    Some(write) => self.written(write, &path, seen),
                    None if update => Origin::Nothing,
                    None => Origin::Unknown,
                });
            } else if !path.is_empty() {
                origin = origin.or(self.stores(node, &path, seen));
            }
        }
        origin
    }

    fn written(&self, write: &AssignmentExpression<'a>, path: &[Key], seen: &mut Seen) -> Origin {
        if write.operator == AssignmentOperator::Assign || write.operator.is_logical() {
            self.at(&write.right, path, seen)
        } else {
            Origin::Nothing
        }
    }

    /// The object that a declaration or a call gives to a local.
    fn binding(&self, symbol: SymbolId, path: &[Key], seen: &mut Seen) -> Origin {
        let declaration = self.semantic.symbol_declaration(symbol);
        let (pattern, default) = match declaration.kind() {
            AstKind::Class(class) => return self.class_member(class, true, path, seen),
            AstKind::Function(_) if path.is_empty() => return Origin::New,
            AstKind::VariableDeclarator(declarator) => (&declarator.id, None),
            AstKind::FormalParameter(parameter) => {
                (&parameter.pattern, parameter.initializer.as_deref())
            }
            AstKind::FormalParameterRest(parameter) => (&parameter.rest.argument, None),
            _ => return Origin::Unknown,
        };
        let Some(selection) = Selection::of(pattern, symbol) else {
            return Origin::Unknown;
        };
        if selection.copies && path.is_empty() {
            return Origin::New;
        }
        let path = [&selection.keys, path].concat();
        let mut origin = match declaration.kind() {
            AstKind::VariableDeclarator(declarator) => self.declared(declarator, &path, seen),
            _ => self.passed(declaration.id(), &path, seen),
        };
        let defaults = default.map(|value| (0, value));
        for (keys, value) in defaults.into_iter().chain(selection.defaults) {
            origin = origin.or(self.at(value, &path[keys..], seen));
        }
        origin
    }

    fn declared(
        &self,
        declarator: &VariableDeclarator<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        if let Some(init) = &declarator.init {
            return self.at(init, path, seen);
        }
        let nodes = self.semantic.nodes();
        match nodes.parent_kind(nodes.parent_id(declarator.node_id())) {
            AstKind::ForOfStatement(statement) if statement.r#await => Origin::Unknown,
            AstKind::ForOfStatement(statement) => {
                self.iterated(&statement.right, &below(None, path), seen)
            }
            // A property name, or undefined until an assignment.
            _ => Origin::Nothing,
        }
    }

    /// What the calls in this file pass to a parameter.
    fn passed(&self, parameter: NodeId, path: &[Key], seen: &mut Seen) -> Origin {
        let nodes = self.semantic.nodes();
        let Some(function) = invocation::owner(self.semantic, parameter) else {
            return Origin::Unknown;
        };
        let parameters = match nodes.get_node(function).kind() {
            AstKind::Function(f) => &f.params,
            AstKind::ArrowFunctionExpression(f) => &f.params,
            _ => return Origin::Unknown,
        };
        let mut items = parameters.items.iter();
        let index = items.position(|item| item.node_id() == parameter);
        if index.is_none() && path.is_empty() {
            return Origin::New;
        }
        let origin = self.received(function, index.ok_or(parameters.items.len()), path, seen);
        // Another function can run between two parts of an asynchronous one.
        if origin == Origin::New
            && invocation::synchronous(nodes.get_node(function).kind()).is_none()
        {
            return Origin::Unknown;
        }
        origin
    }

    /// The object at `path` of the argument at one position, or of the list of all arguments from
    /// a position on.
    fn received(
        &self,
        function: NodeId,
        position: Result<usize, usize>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let nodes = self.semantic.nodes();
        let passed = |arguments: &[Argument<'a>], first: usize, seen: &mut Seen| match position {
            Ok(index) => self.argument(arguments, first + index, path, seen),
            Err(index) => match path {
                [_, rest @ ..] => self.arguments(arguments, first + index, rest, seen),
                [] => Origin::New,
            },
        };
        let mut origin = Origin::Nothing;
        if let AstKind::MethodDefinition(method) = nodes.parent_kind(function) {
            let constructions = self.constructions(function);
            if method.kind != MethodDefinitionKind::Constructor || constructions.is_empty() {
                return Origin::Unknown;
            }
            for new in constructions {
                origin = origin.or(passed(&new.arguments, 0, seen));
            }
            return origin;
        }
        let sites = self.sites(function);
        if sites.is_empty() {
            return Origin::Unknown;
        }
        // Calling a generator does not run its body.
        let runs = !matches!(nodes.get_node(function).kind(), AstKind::Function(f) if f.generator);
        for site in sites {
            origin = origin.or(match (site, position) {
                (Site::Call(arguments, first), _) => passed(arguments, first, seen),
                (Site::Apply(arguments), _) => match (arguments.get(1), position) {
                    (None, _) => Origin::Nothing,
                    (Some(list), position) => match (list.as_expression(), position) {
                        (Some(list), Ok(index)) => {
                            self.at(list, &below(Some(index.to_string()), path), seen)
                        }
                        (Some(list), Err(_)) => self.at(list, path, seen),
                        (None, _) => Origin::Unknown,
                    },
                },
                (Site::Callback(call), Ok(index)) if runs => {
                    self.callback_argument(call, index, path, seen)
                }
                (Site::Callback(_), _) => Origin::Unknown,
            });
        }
        origin
    }

    /// The calls that can run `function`, under every local that holds it.
    fn sites(&self, function: NodeId) -> Vec<Site<'a>> {
        let mut uses = vec![function];
        let mut names = BTreeSet::new();
        let mut sites = Vec::new();
        while let Some(node) = uses.pop() {
            let (current, parent) = outer(self.semantic, node);
            let name = match (self.semantic.nodes().get_node(node).kind(), parent) {
                (AstKind::Function(f), _) if f.is_declaration() => {
                    f.id.as_ref().map(|id| id.symbol_id())
                }
                (_, AstKind::VariableDeclarator(d)) => {
                    d.id.get_binding_identifier().map(|id| id.symbol_id())
                }
                (_, AstKind::AssignmentExpression(write)) if write.right.node_id() == current => {
                    match &write.left {
                        AssignmentTarget::AssignmentTargetIdentifier(id) => {
                            identifier_symbol(self.semantic.scoping(), id)
                        }
                        _ => None,
                    }
                }
                (_, AstKind::CallExpression(call)) => {
                    let member = call.callee.get_member_expr();
                    let method = member.and_then(MemberExpression::static_property_name);
                    if call.callee.node_id() == current {
                        sites.push(Site::Call(&call.arguments, 0));
                    } else if let Some(method) = method
                        && (matches!(method, "from" | "sort")
                            || invocation::ARRAY_CALLBACK_METHODS.contains(&method))
                        && call
                            .arguments
                            .get(usize::from(method == "from"))
                            .is_some_and(|argument| {
                                argument
                                    .as_expression()
                                    .is_some_and(|argument| argument.node_id() == current)
                            })
                    {
                        sites.push(Site::Callback(call));
                    }
                    self.parameter_for(call, current)
                }
                (_, AstKind::StaticMemberExpression(member)) => {
                    if let (callee, AstKind::CallExpression(call)) =
                        outer(self.semantic, member.node_id())
                        && call.callee.node_id() == callee
                    {
                        match member.property.name.as_str() {
                            "call" => sites.push(Site::Call(&call.arguments, 1)),
                            "apply" => sites.push(Site::Apply(&call.arguments)),
                            _ => {}
                        }
                    }
                    None
                }
                _ => None,
            };
            if let Some(name) = name
                && names.insert(name)
            {
                let references = self.semantic.symbol_references(name);
                let assigned = matches!(parent, AstKind::AssignmentExpression(_));
                uses.extend(
                    references
                        .filter(|reference| reference.is_read())
                        .map(|reference| reference.node_id())
                        .filter(|&read| !assigned || self.follows(read, parent.node_id())),
                );
            }
        }
        sites
    }

    /// The parameter of a function of this file under which the call passes `argument`.
    fn parameter_for(&self, call: &CallExpression<'a>, argument: NodeId) -> Option<SymbolId> {
        let mut arguments = call
            .arguments
            .iter()
            .take_while(|argument| !argument.is_spread());
        let index = arguments.position(|passed| passed.node_id() == argument)?;
        let function = callable(self.semantic, &call.callee)?;
        let (parameters, _) = invocation::synchronous(function)?;
        let parameter = parameters.items.get(index)?;
        let id = parameter.pattern.get_binding_identifier()?;
        Some(id.symbol_id())
    }

    /// Whether the code at `node` can run after the assignment at `write`.
    fn follows(&self, node: NodeId, write: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        invocation::owner(self.semantic, node) != invocation::owner(self.semantic, write)
            || nodes.get_node(write).kind().span().end <= span.start
            || nodes
                .ancestor_kinds(write)
                .any(|kind| is_loop(kind) && kind.span().contains_inclusive(span))
    }

    /// The function around `node` that has its own `this` and `arguments`.
    fn plain_function(&self, node: NodeId) -> Option<NodeId> {
        let mut ancestors = self.semantic.nodes().ancestors(node);
        ancestors
            .find(|node| {
                matches!(
                    node.kind(),
                    AstKind::Function(_) | AstKind::PropertyDefinition(_) | AstKind::StaticBlock(_)
                )
            })
            .filter(|node| matches!(node.kind(), AstKind::Function(_)))
            .map(|node| node.id())
    }

    /// What `f.call(self)` passes as `this`.
    fn this_argument(&self, this: NodeId, path: &[Key], seen: &mut Seen) -> Origin {
        let Some(function) = self.plain_function(this) else {
            return Origin::Unknown;
        };
        if let Some(origin) = seen.stop_at(Source::This(function), path) {
            return origin;
        }
        let sites = self.sites(function);
        let mut origin = Origin::Nothing;
        for site in &sites {
            origin = origin.or(match site {
                Site::Call(arguments, 1) | Site::Apply(arguments) => {
                    self.argument(arguments, 0, path, seen)
                }
                _ => Origin::Unknown,
            });
        }
        if sites.is_empty() {
            Origin::Unknown
        } else {
            origin
        }
    }

    /// The `new` expressions that run the constructor `function`.
    fn constructions(&self, function: NodeId) -> Vec<&'a NewExpression<'a>> {
        let nodes = self.semantic.nodes();
        let class = nodes
            .ancestors(function)
            .find_map(|node| match node.kind() {
                AstKind::Class(class) => Some(class),
                _ => None,
            });
        let Some(class) = class else {
            return Vec::new();
        };
        let name = class
            .id
            .as_ref()
            .or_else(|| match outer(self.semantic, class.node_id()).1 {
                AstKind::VariableDeclarator(declarator) => declarator.id.get_binding_identifier(),
                _ => None,
            });
        let references = name.into_iter().flat_map(|id| {
            self.semantic
                .symbol_references(id.symbol_id())
                .map(|reference| outer(self.semantic, reference.node_id()))
        });
        references
            .filter_map(|(current, parent)| match parent {
                AstKind::NewExpression(new) if new.callee.node_id() == current => Some(new),
                _ => None,
            })
            .collect()
    }

    /// What the iteration method `call` passes to its callback.
    fn callback_argument(
        &self,
        call: &CallExpression<'a>,
        index: usize,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let Some(member) = call.callee.get_member_expr() else {
            return Origin::Unknown;
        };
        let method = member.static_property_name().unwrap_or_default();
        let receiver = member.object();
        let element = below(None, path);
        match (method, index) {
            ("from", 0) => match call.arguments.first().and_then(Argument::as_expression) {
                Some(source) => self.iterated(source, &element, seen),
                None => Origin::Unknown,
            },
            ("from", _) => Origin::Nothing,
            ("reduce" | "reduceRight", 0) => self.accumulated(call, receiver, path, seen),
            (_, 0) | ("reduce" | "reduceRight" | "sort" | "toSorted" | "forEach", 1) => {
                self.at(receiver, &element, seen)
            }
            ("reduce" | "reduceRight", 2) | (_, 1) => Origin::Nothing,
            // The list itself.
            _ => self.at(receiver, path, seen),
        }
    }

    /// What code stores at `path` of the container that the expression at `node` yields.
    fn stores(&self, node: NodeId, path: &[Key], seen: &mut Seen) -> Origin {
        let mut origin = Origin::Nothing;
        let mut node = node;
        // The slot of the container that holds the object which the expression at `node` yields.
        let mut place: Vec<Key> = Vec::new();
        loop {
            let Some(rest) = within(&place, path).filter(|rest| !rest.is_empty()) else {
                return origin;
            };
            let (current, parent) = outer(self.semantic, node);
            let key = match parent {
                AstKind::StaticMemberExpression(member) if member.object.node_id() == current => {
                    Some(member.property.name.to_string())
                }
                AstKind::ComputedMemberExpression(member) if member.object.node_id() == current => {
                    let key = stored(self.semantic, &member.expression);
                    element_key(static_from_entries_key_name(key))
                }
                AstKind::ChainExpression(_) | AstKind::LogicalExpression(_) => {
                    node = parent.node_id();
                    continue;
                }
                AstKind::VariableDeclarator(alias) => {
                    return origin.or(self.stores_through(&alias.id, rest, seen));
                }
                AstKind::ConditionalExpression(e) if e.test.node_id() != current => {
                    node = parent.node_id();
                    continue;
                }
                AstKind::ForOfStatement(statement) => {
                    let ForStatementLeft::VariableDeclaration(declaration) = &statement.left else {
                        return origin;
                    };
                    let mut element = rest[1..].to_vec();
                    if self.is_map(&statement.right) {
                        element.insert(0, Some("1".to_owned()));
                    }
                    for declarator in &declaration.declarations {
                        origin = origin.or(self.stores_through(&declarator.id, &element, seen));
                    }
                    return origin;
                }
                AstKind::CallExpression(call) if call.callee.node_id() != current => {
                    return origin.or(self.stores_of_call(call, current, rest, seen));
                }
                _ => return origin,
            };
            node = parent.node_id();
            let (member, user) = outer(self.semantic, node);
            if let AstKind::CallExpression(call) = user
                && call.callee.node_id() == member
            {
                let first = match key.as_deref() {
                    None => return Origin::Unknown,
                    Some("push" | "unshift" | "add") => 0,
                    Some("fill" | "sort" | "reverse" | "copyWithin") => usize::MAX,
                    Some("set") => 1,
                    Some("splice") => 2,
                    Some(method) if selects_element(method) => {
                        place.push(None);
                        node = call.node_id();
                        continue;
                    }
                    Some(method) if invocation::ARRAY_CALLBACK_METHODS.contains(&method) => {
                        let index = usize::from(method.starts_with("reduce"));
                        return origin.or(self.stores_of_callback(call, index, &rest[1..], seen));
                    }
                    Some(_) => return origin,
                };
                let inner = &rest[1..];
                origin = origin.or(if key.as_deref() == Some("fill") {
                    self.argument(&call.arguments, 0, inner, seen)
                } else {
                    self.arguments(&call.arguments, first, inner, seen)
                });
                // `map.set(a, b).set(c, d)` continues with the same container.
                node = call.node_id();
                continue;
            }
            place.push(key);
            if let Some(write) = assignment(self.semantic, node) {
                if let Some(rest) = within(&place, path) {
                    origin = origin.or(self.written(write, rest, seen));
                }
                // `(groups[id] ??= []).push(row)`
                node = write.node_id();
            } else if within(&place, path).is_some()
                && matches!(
                    user,
                    AstKind::ArrayAssignmentTarget(_)
                        | AstKind::AssignmentTargetPropertyProperty(_)
                        | AstKind::AssignmentTargetRest(_)
                        | AstKind::AssignmentTargetWithDefault(_)
                )
            {
                return Origin::Unknown;
            }
        }
    }

    /// What code stores through the locals that a pattern binds to parts of a container.
    fn stores_through(
        &self,
        pattern: &BindingPattern<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let mut origin = Origin::Nothing;
        for id in pattern.get_binding_identifiers() {
            let Some(selection) = Selection::of(pattern, id.symbol_id()) else {
                return Origin::Unknown;
            };
            // The object that a rest pattern creates is another one.
            let depth = usize::from(selection.copies);
            if let Some(rest) = within(&selection.keys, path)
                && rest.len() > depth
            {
                origin = origin.or(self.local(id.symbol_id(), rest, seen));
            }
        }
        origin
    }

    /// What a callback stores in the elements that it receives as parameter `index`.
    fn stores_of_callback(
        &self,
        call: &CallExpression<'a>,
        index: usize,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        if path.is_empty() {
            return Origin::Nothing;
        }
        let callback = call.arguments.first().and_then(Argument::as_expression);
        let function = callback.and_then(|callback| callable(self.semantic, callback));
        match function.and_then(invocation::synchronous) {
            Some((parameters, _)) => match parameters.items.get(index) {
                Some(parameter) => self.stores_through(&parameter.pattern, path, seen),
                None => Origin::Nothing,
            },
            None => Origin::Unknown,
        }
    }

    /// What a call stores in a container that it receives.
    fn stores_of_call(
        &self,
        call: &CallExpression<'a>,
        argument: NodeId,
        path: &[Key],
        seen: &mut Seen,
    ) -> Origin {
        let Some(index) = call.arguments.iter().position(|value| {
            value
                .as_expression()
                .is_some_and(|value| value.node_id() == argument)
        }) else {
            return Origin::Unknown;
        };
        let member = call.callee.get_member_expr();
        let method = member.and_then(MemberExpression::static_property_name);
        let global = member.and_then(|member| self.global_name(member.object()));
        if global.is_some_and(|global| READERS.contains(&global)) {
            return match method {
                Some("assign") if index == 0 => self.arguments(&call.arguments, 1, path, seen),
                Some("defineProperty" | "defineProperties" | "setPrototypeOf") if index == 0 => {
                    Origin::Unknown
                }
                _ => Origin::Nothing,
            };
        }
        if let Some(function) = callable(self.semantic, &call.callee)
            && let Some((parameters, _)) = invocation::synchronous(function)
        {
            return match parameters.items.get(index) {
                Some(parameter) => self.stores_through(&parameter.pattern, path, seen),
                None if parameters.rest.is_none() => Origin::Nothing,
                None => Origin::Unknown,
            };
        }
        // `rows.push(group)` stores the container; it does not change what the container holds.
        if method.is_some_and(edits_receiver) {
            return Origin::Nothing;
        }
        let Some(callbacks) = self.received_functions(&call.callee) else {
            return Origin::Unknown;
        };
        let mut origin = Origin::Nothing;
        for callback in callbacks {
            origin = origin.or(match invocation::synchronous(callback) {
                Some((parameters, _)) => match parameters.items.get(index) {
                    Some(parameter) => self.stores_through(&parameter.pattern, path, seen),
                    None => Origin::Nothing,
                },
                None => Origin::Unknown,
            });
        }
        origin
    }

    /// The functions that `callee` can be if it is a parameter for which every call in this file
    /// passes a known function.
    fn received_functions(&self, callee: &Expression<'a>) -> Option<Vec<AstKind<'a>>> {
        let Expression::Identifier(id) = callee.get_inner_expression() else {
            return None;
        };
        let symbol = identifier_symbol(self.semantic.scoping(), id)?;
        let parameter = self.semantic.symbol_declaration(symbol);
        if self.semantic.scoping().symbol_is_mutated(symbol)
            || !matches!(parameter.kind(), AstKind::FormalParameter(parameter)
                if parameter.pattern.get_binding_identifier().is_some())
        {
            return None;
        }
        let function = invocation::owner(self.semantic, parameter.id())?;
        let kind = self.semantic.nodes().get_node(function).kind();
        let (parameters, _) = invocation::synchronous(kind)?;
        let mut items = parameters.items.iter();
        let index = items.position(|item| item.node_id() == parameter.id())?;
        let passed = self.sites(function).into_iter().map(|site| {
            let Site::Call(arguments, first) = site else {
                return None;
            };
            let arguments = arguments.get(..=first + index)?;
            let known = !arguments.iter().any(Argument::is_spread);
            let callback = arguments.last().filter(|_| known)?.as_expression()?;
            callable(self.semantic, callback)
        });
        let functions: Vec<_> = passed.collect::<Option<_>>()?;
        (!functions.is_empty()).then_some(functions)
    }

    /// The object in a slot that an earlier statement of the same block has replaced, as in
    /// `next[i] = { ...next[i] }; next[i].done = true`.
    fn replaced_slot(
        &self,
        member: &MemberExpression<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Option<Origin> {
        let target = self.text(member.span());
        let (value, range) = self.earlier(member.node_id(), &|statement| match statement {
            Expression::AssignmentExpression(write)
                if write.operator == AssignmentOperator::Assign
                    && self.text(write.left.span()) == target =>
            {
                Some(&write.right)
            }
            _ => None,
        })?;
        let mut slot = Replaced {
            root: member.object(),
            computed: Vec::new(),
            keys: Vec::new(),
            value,
            range,
        };
        let mut container = Some(member);
        while let Some(member) = container {
            slot.keys
                .insert(0, element_key(member_key(self.semantic, member)));
            if let MemberExpression::ComputedMemberExpression(member) = member {
                slot.computed.push(&member.expression);
            }
            slot.root = member.object().get_inner_expression();
            container = slot.root.get_member_expr();
        }
        self.replaced_value(member.node_id(), &slot, path, seen)
    }

    /// The same for `next.set(id, []); next.get(id).push(row)`.
    fn replaced_entry(
        &self,
        call: &CallExpression<'a>,
        receiver: &Expression<'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Option<Origin> {
        let key = call.arguments.first()?.as_expression()?;
        let method = call.callee.get_member_expr()?.static_property_name()?;
        if method != "get" || !receiver.get_inner_expression().is_identifier_reference() {
            return None;
        }
        let (map, text) = (self.text(receiver.span()), self.text(key.span()));
        let (value, range) = self.earlier(call.node_id(), &|statement| match statement {
            Expression::CallExpression(store) => {
                let member = store.callee.get_member_expr()?;
                let same = member.static_property_name() == Some("set")
                    && self.text(member.object().span()) == map
                    && self.text(store.arguments.first()?.span()) == text;
                same.then(|| store.arguments.get(1)?.as_expression())
                    .flatten()
            }
            _ => None,
        })?;
        let slot = Replaced {
            root: receiver,
            computed: vec![key],
            keys: vec![None],
            value,
            range,
        };
        self.replaced_value(call.node_id(), &slot, path, seen)
    }

    fn text(&self, span: Span) -> &'a str {
        span.source_text(self.semantic.source_text())
    }

    /// The value that the last earlier statement which `stores` accepts puts in a slot, and the
    /// part of the source in which another statement can replace it before `node` runs.
    fn earlier(
        &self,
        node: NodeId,
        stores: &dyn Fn(&'a Expression<'a>) -> Option<&'a Expression<'a>>,
    ) -> Option<(&'a Expression<'a>, Span)> {
        let nodes = self.semantic.nodes();
        let start = nodes.get_node(node).kind().span().start;
        let mut end = start;
        for ancestor in nodes.ancestors(node) {
            let statements = match ancestor.kind() {
                AstKind::BlockStatement(block) => &block.body,
                AstKind::FunctionBody(body) => &body.statements,
                kind if is_loop(kind) => {
                    end = kind.span().end;
                    continue;
                }
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => return None,
                _ => continue,
            };
            let earlier = statements.iter().rev();
            for statement in earlier.skip_while(|statement| statement.span().end > start) {
                if let Statement::ExpressionStatement(statement) = statement
                    && let Some(value) = stores(statement.expression.get_inner_expression())
                {
                    return Some((value, Span::new(statement.span.end, end)));
                }
            }
        }
        None
    }

    /// The object at `path` of a replaced slot, unless the code after the replacement can select
    /// another slot with the same expression.
    fn replaced_value(
        &self,
        node: NodeId,
        slot: &Replaced<'_, 'a>,
        path: &[Key],
        seen: &mut Seen,
    ) -> Option<Origin> {
        let scoping = self.semantic.scoping();
        let symbol = identifier_symbol(scoping, slot.root.get_identifier_reference()?)?;
        let in_range = |node: NodeId| {
            let span = self.semantic.nodes().get_node(node).kind().span();
            slot.range.contains_inclusive(span)
        };
        let is_kept = |symbol: SymbolId| {
            let mut writes = self.semantic.symbol_references(symbol);
            writes.all(|reference| !reference.is_write() || !in_range(reference.node_id()))
        };
        let keeps_key = |key: &Expression<'a>| {
            let mut key = key.get_inner_expression();
            while let Some(member) = key.get_member_expr() {
                key = member.object().get_inner_expression();
            }
            key.is_literal()
                || key
                    .get_identifier_reference()
                    .is_some_and(|id| identifier_symbol(scoping, id).is_some_and(is_kept))
        };
        if !is_kept(symbol) || !slot.computed.iter().all(|key| keeps_key(key)) {
            return None;
        }
        if let Some(origin) = seen.stop_at(Source::Replaced(node), path) {
            return Some(origin);
        }
        let mut origin = self.at(slot.value, path, seen);
        let path = [&slot.keys, path].concat();
        let owner = invocation::owner(self.semantic, node);
        for reference in self.semantic.symbol_references(symbol) {
            let node = reference.node_id();
            // Another function can run at any time.
            if in_range(node) || invocation::owner(self.semantic, node) != owner {
                origin = origin.or(self.stores(node, &path, seen));
            }
        }
        Some(origin)
    }
}

fn is_loop(kind: AstKind<'_>) -> bool {
    matches!(
        kind,
        AstKind::ForStatement(_)
            | AstKind::ForInStatement(_)
            | AstKind::ForOfStatement(_)
            | AstKind::WhileStatement(_)
            | AstKind::DoWhileStatement(_)
    )
}

/// Whether an object literal has the property `key`.
fn defines(value: &Expression<'_>, key: &Key) -> bool {
    key.is_some()
        && matches!(value.get_inner_expression(), Expression::ObjectExpression(object)
        if object.properties.iter().any(|property| {
            matches!(property, ObjectPropertyKind::ObjectProperty(property)
                if property.key.static_name().as_deref() == key.as_deref())
        }))
}
