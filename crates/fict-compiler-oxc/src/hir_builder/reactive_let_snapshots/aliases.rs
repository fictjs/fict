//! Which locals can observe an edit of a container.
//!
//! `const rows = store.rows; rows.push(n)` changes what `store` holds, and so does
//! `const store = { rows }; rows.push(n)`. Follow the values that a local was taken from and the
//! containers that a value was put into. Two positions are enough: the edited object is the value
//! of a local itself, or it is somewhere inside that value.

use super::mutations::{Edit, Method, may_edit};
use super::*;
use literal_members::{global_method, member_key};
use oxc::ast::ast::ForStatementLeft;

/// How one value relates to another.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Relation {
    /// Both are the same object.
    Same,
    /// The first value lies inside the second one, like `store.rows` in `store`.
    Part,
    /// The second value lies inside the first one, like `rows` in `{ rows }`.
    Holder,
    /// Two containers with common elements, like `[...rows]` and `rows`.
    Copy,
    Any,
}

impl Relation {
    fn inverse(self) -> Self {
        match self {
            Self::Part => Self::Holder,
            Self::Holder => Self::Part,
            relation => relation,
        }
    }

    /// The relation of a first to a third value, given that of a second to the third.
    fn then(self, next: Self) -> Self {
        match (self, next) {
            (Self::Same, relation) | (relation, Self::Same) => relation,
            // Code that receives `store.rows` can return anything inside it, but not `store`.
            (Self::Part, Self::Part | Self::Copy) | (Self::Any, Self::Part) => Self::Part,
            (Self::Holder | Self::Copy, Self::Holder) | (Self::Holder, Self::Any) => Self::Holder,
            (Self::Holder | Self::Copy, Self::Part | Self::Copy) => Self::Copy,
            (Self::Any, _) | (_, Self::Any) | (Self::Part, Self::Holder) => Self::Any,
        }
    }

    /// Where an object at a position of the first value can lie in the second one. `true` stands
    /// for a position inside the value.
    fn positions(self, inside: bool) -> &'static [bool] {
        match (self, inside) {
            (Self::Same, false) => &[false],
            (Self::Same | Self::Copy, true) | (Self::Part, _) => &[true],
            (Self::Holder | Self::Copy, false) => &[],
            (Self::Holder, true) | (Self::Any, _) => &[false, true],
        }
    }
}

/// A local that shares objects with a value.
#[derive(Clone)]
pub(super) struct Source {
    pub(super) symbol: SymbolId,
    relation: Relation,
    /// The first property on the way from the local to the shared object, when it is known.
    key: Option<String>,
    /// The same for the way from the value.
    slot: Option<String>,
    /// The calls whose results lead from the value to the local, the outermost first.
    calls: Vec<NodeId>,
    /// How many of the calls around it do not count, because the local is outside of them and
    /// `this` names it.
    outside: usize,
}

impl Source {
    fn named(symbol: SymbolId) -> Self {
        Self {
            symbol,
            relation: Relation::Same,
            key: None,
            slot: None,
            calls: Vec::new(),
            outside: 0,
        }
    }

    /// Describe a value that is related to the value this source describes.
    fn after(mut self, relation: Relation, slot: Option<String>) -> Self {
        if relation == Relation::Part && self.relation == Relation::Same {
            self.key.clone_from(&slot);
        }
        if relation != Relation::Same {
            self.slot = (relation == Relation::Holder).then_some(slot).flatten();
        }
        self.relation = relation.then(self.relation);
        self
    }
}

/// A local through which an edited object can be reached.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Reach {
    pub(super) symbol: SymbolId,
    /// Whether the edited object lies inside the value of the local.
    pub(super) inside: bool,
    /// The properties of the local that change, when all of them are known.
    pub(super) keys: Option<Vec<String>>,
}

impl Reach {
    /// Where the edited object is in the local at the other end of `link`.
    fn through(&self, link: &Link) -> impl Iterator<Item = Self> {
        let other = matches!((&self.keys, &link.slot), (Some(keys), Some(slot))
            if self.inside && !keys.contains(slot));
        let positions = if other {
            &[]
        } else {
            link.relation.positions(self.inside)
        };
        positions.iter().map(|&inside| Self {
            symbol: link.symbol,
            inside,
            keys: match link.relation {
                Relation::Same => self.keys.clone(),
                _ if inside => link.key.clone().map(|key| vec![key]),
                _ => None,
            },
        })
    }
}

/// Another local that shares objects with a local.
#[derive(Clone)]
pub(super) struct Link {
    pub(super) symbol: SymbolId,
    relation: Relation,
    /// The first property on the way to the shared object, from the other local.
    key: Option<String>,
    /// The same from this local.
    slot: Option<String>,
    /// Whether the object goes from this local to the other one.
    forward: bool,
    /// Whether an edit put it into the value of the other local.
    stored: bool,
    /// The calls that the object leaves on the way to the other local, the outermost first.
    leaves: Vec<NodeId>,
    /// Whether it leaves them as their result. Otherwise an argument provided it.
    returned: bool,
    /// The calls that it then enters.
    enters: Vec<NodeId>,
}

pub(super) type Links = BTreeMap<SymbolId, Vec<Link>>;

/// The calls that a search has entered.
#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
struct Calls {
    entered: Vec<NodeId>,
    /// Whether nothing tells which run of the function below these calls it is. Otherwise the
    /// edit belongs to that run.
    unknown: bool,
}

impl Calls {
    /// Longer chains belong to recursive functions.
    const MAX_DEPTH: usize = 4;

    fn unknown() -> Self {
        Self {
            entered: Vec::new(),
            unknown: true,
        }
    }

    fn enter(mut self, calls: &[NodeId]) -> Self {
        self.entered.extend(calls);
        if self.entered.len() > Self::MAX_DEPTH {
            return Self::unknown();
        }
        self
    }

    /// Follow an object to the other end of `link`. One that a call returned can only be found
    /// where that call stands, and the run that edited it has finished before anything else
    /// receives it.
    fn follow(mut self, link: &Link) -> Option<Self> {
        for call in link.leaves.iter().rev() {
            match self.entered.pop() {
                Some(entered) if entered != *call => return None,
                None if !self.unknown && link.returned => return None,
                _ => {}
            }
        }
        Some(self.enter(&link.enters))
    }
}

/// Methods whose result is a primitive or nothing, and that do not keep their arguments.
fn returns_no_object(method: &str) -> bool {
    matches!(
        method,
        "charAt"
            | "endsWith"
            | "every"
            | "findIndex"
            | "findLastIndex"
            | "forEach"
            | "has"
            | "includes"
            | "indexOf"
            | "join"
            | "lastIndexOf"
            | "localeCompare"
            | "log"
            | "replace"
            | "some"
            | "startsWith"
            | "toFixed"
            | "toISOString"
            | "toLocaleString"
            | "toLowerCase"
            | "toString"
            | "toUpperCase"
            | "trim"
    )
}

/// Finds the locals that share objects with a value.
struct Sources<'c, 's, 'a> {
    analysis: &'c LetSnapshots<'s, 'a>,
    functions: BTreeSet<NodeId>,
    /// What `this` stands for in the functions that produced the value.
    receivers: Vec<&'a Expression<'a>>,
    found: Vec<Source>,
}

impl<'a> Sources<'_, '_, 'a> {
    /// Add the sources of `value`, which has this relation to the value to describe.
    fn add(&mut self, value: &'a Expression<'a>, relation: Relation, slot: Option<String>) {
        let first = self.found.len();
        self.expression(value.get_inner_expression());
        for source in &mut self.found[first..] {
            *source = source.clone().after(relation, slot.clone());
        }
    }

    fn same(&mut self, value: &'a Expression<'a>) {
        self.add(value, Relation::Same, None);
    }

    fn expression(&mut self, value: &'a Expression<'a>) {
        let semantic = self.analysis.semantic;
        match value {
            Expression::Identifier(id) => {
                let symbol = identifier_symbol(semantic.scoping(), id);
                self.found.extend(symbol.map(Source::named));
            }
            Expression::ThisExpression(this) => {
                if let Some(receiver) = self.receivers.pop() {
                    let first = self.found.len();
                    self.same(receiver);
                    for source in &mut self.found[first..] {
                        source.outside += 1;
                    }
                    self.receivers.push(receiver);
                } else {
                    let names = self.analysis.literal_of_method(this.node_id.get());
                    self.found.extend(names.iter().copied().map(Source::named));
                }
            }
            Expression::ObjectExpression(object) => {
                for property in &object.properties {
                    match property {
                        OxcObjectPropertyKind::ObjectProperty(p) => {
                            let key = p.key.static_name().map(|key| key.into_owned());
                            self.add(&p.value, Relation::Holder, key);
                        }
                        OxcObjectPropertyKind::SpreadProperty(s) => {
                            self.add(&s.argument, Relation::Copy, None);
                        }
                    }
                }
            }
            Expression::ArrayExpression(array) => {
                let mut spread = false;
                for (index, element) in array.elements.iter().enumerate() {
                    if let ArrayExpressionElement::SpreadElement(s) = element {
                        spread = true;
                        self.add(&s.argument, Relation::Copy, None);
                    } else if let Some(value) = element.as_expression() {
                        let key = (!spread).then(|| index.to_string());
                        self.add(value, Relation::Holder, key);
                    }
                }
            }
            Expression::ConditionalExpression(e) => {
                self.same(&e.consequent);
                self.same(&e.alternate);
            }
            Expression::LogicalExpression(e) => {
                self.same(&e.left);
                self.same(&e.right);
            }
            Expression::SequenceExpression(e) => {
                if let Some(last) = e.expressions.last() {
                    self.same(last);
                }
            }
            Expression::AssignmentExpression(e) => {
                self.same(&e.right);
                if let AssignmentTarget::AssignmentTargetIdentifier(id) = &e.left {
                    let symbol = identifier_symbol(semantic.scoping(), id);
                    self.found.extend(symbol.map(Source::named));
                } else if let Some(member) = assignment_target_member(&e.left) {
                    self.member(member);
                }
            }
            Expression::AwaitExpression(e) => self.add(&e.argument, Relation::Any, None),
            Expression::NewExpression(new) => {
                let relation = match self.analysis.global_constructor(new).as_deref() {
                    Some("Map" | "Set" | "WeakMap" | "WeakSet") => Relation::Copy,
                    Some("Date" | "RegExp" | "URL" | "URLSearchParams") => return,
                    _ => Relation::Any,
                };
                for argument in new.arguments.iter().filter_map(Argument::as_expression) {
                    self.add(argument, relation, None);
                }
            }
            Expression::CallExpression(call) => self.call(call),
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(call) => self.call(call),
                element => {
                    if let Some(member) = element.as_member_expression() {
                        self.member(member);
                    }
                }
            },
            value => {
                if let Some(member) = value.get_member_expr() {
                    self.member(member);
                }
            }
        }
    }

    fn member(&mut self, member: &'a MemberExpression<'a>) {
        let key = member_key(self.analysis.semantic, member);
        if let Some(getter) =
            literal_members::access(self.analysis.semantic, member, PropertyKind::Get)
        {
            self.receivers.push(member.object());
            self.returned(getter, Relation::Same, member.node_id());
            self.receivers.pop();
        }
        let first = self.found.len();
        self.same(member.object());
        for source in self.found.split_off(first) {
            // `{ rows, total }.total` does not select `rows`.
            if source.relation == Relation::Holder
                && key.is_some()
                && source.slot.is_some()
                && source.slot != key
            {
                continue;
            }
            self.found.push(source.after(Relation::Part, key.clone()));
        }
    }

    fn arguments(&mut self, call: &'a CallExpression<'a>, skip: usize, relations: &[Relation]) {
        for argument in call.arguments.iter().skip(skip) {
            for &relation in relations {
                if let Argument::SpreadElement(spread) = argument {
                    self.add(&spread.argument, Relation::Any, None);
                } else if let Some(value) = argument.as_expression() {
                    self.add(value, relation, None);
                }
            }
        }
    }

    fn call(&mut self, call: &'a CallExpression<'a>) {
        let (semantic, aliases) = (self.analysis.semantic, self.analysis.aliases);
        if let Some((global, method)) = global_method(semantic, aliases, call) {
            match (global.as_str(), method.as_str()) {
                (
                    "Object",
                    "assign" | "defineProperties" | "defineProperty" | "freeze"
                    | "preventExtensions" | "seal" | "setPrototypeOf",
                ) => {
                    if let Some(target) = call.arguments.first().and_then(Argument::as_expression) {
                        self.same(target);
                    }
                    self.arguments(call, 1, &[Relation::Copy]);
                }
                ("Object", "values" | "entries" | "fromEntries") | ("Array", "from") => {
                    self.arguments(call, 0, &[Relation::Copy]);
                }
                ("Array", "of") => self.arguments(call, 0, &[Relation::Holder]),
                ("Object", "keys" | "create") | ("JSON" | "Math" | "Number" | "String", _) => {}
                _ => self.arguments(call, 0, &[Relation::Any]),
            }
            return;
        }
        // The parameters of a local function are linked to the arguments of each call.
        if self.returned(&call.callee, Relation::Same, call.node_id()) {
            return;
        }
        let Some(member) = call.callee.get_member_expr() else {
            self.arguments(call, 0, &[Relation::Any]);
            return;
        };
        let method = member.static_property_name().unwrap_or_default();
        let (receiver, arguments): (_, &[Relation]) = match method {
            "at" | "find" | "findLast" | "get" | "pop" | "shift" => (Relation::Part, &[]),
            "add" | "set" | "fill" => (Relation::Same, &[Relation::Holder]),
            "copyWithin" | "reverse" | "sort" => (Relation::Same, &[]),
            "concat" | "toSpliced" | "with" => {
                (Relation::Copy, &[Relation::Copy, Relation::Holder])
            }
            "push" | "unshift" => return,
            method if returns_no_object(method) => return,
            method
                if array_method_returns_fresh_container(method)
                    || matches!(method, "entries" | "keys" | "values") =>
            {
                (Relation::Copy, &[])
            }
            _ if self.analysis.has_own_methods(member.object()) => return,
            _ => (Relation::Any, &[Relation::Any]),
        };
        self.add(member.object(), receiver, None);
        self.arguments(call, 0, arguments);
        if matches!(method, "map" | "flatMap") {
            for callback in call.arguments.iter().filter_map(Argument::as_expression) {
                self.returned(callback, Relation::Holder, call.node_id());
            }
        }
    }

    /// Add what a local function returns to `call`, if `callee` is one.
    fn returned(&mut self, callee: &'a Expression<'a>, relation: Relation, call: NodeId) -> bool {
        let semantic = self.analysis.semantic;
        let Some(function) = literal_members::callable(semantic, callee) else {
            return false;
        };
        if !self.functions.insert(function.node_id()) {
            return true;
        }
        let results = match literal_members::return_expression(function) {
            Some(value) => vec![value],
            None => literal_members::results(semantic, callee),
        };
        let receiver = callee.get_member_expr().map(MemberExpression::object);
        self.receivers.extend(receiver);
        let first = self.found.len();
        for value in results {
            self.add(value, relation, None);
        }
        for source in &mut self.found[first..] {
            if source.outside > 0 {
                source.outside -= 1;
                continue;
            }
            // The function can also return a local that is declared around it.
            let declaration = semantic.symbol_declaration(source.symbol).kind().span();
            if !source.calls.is_empty() || function.span().contains_inclusive(declaration) {
                source.calls.insert(0, call);
            }
        }
        if receiver.is_some() {
            self.receivers.pop();
        }
        true
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    /// The locals that share objects with `value`.
    pub(super) fn sources(&self, value: &'a Expression<'a>) -> Vec<Source> {
        let mut sources = Sources {
            analysis: self,
            functions: BTreeSet::new(),
            receivers: Vec::new(),
            found: Vec::new(),
        };
        sources.same(value);
        sources.found
    }

    /// The locals that hold the object literal whose method uses `this`.
    pub(super) fn literal_of_method(&self, this: NodeId) -> &[SymbolId] {
        self.literal_around(this)
            .and_then(|literal| self.holders().get(&literal))
            .map_or(&[], Vec::as_slice)
    }

    /// The object literal whose method uses `this`.
    pub(super) fn literal_around(&self, this: NodeId) -> Option<NodeId> {
        let nodes = self.semantic.nodes();
        nodes
            .ancestors(this)
            .find(|n| matches!(n.kind(), AstKind::Function(_)))
            .filter(|method| matches!(nodes.parent_kind(method.id()), AstKind::ObjectProperty(_)))
            .map(|method| nodes.parent_id(nodes.parent_id(method.id())))
    }

    /// Whether the methods of `receiver` are functions of this file, or those of a function.
    fn has_own_methods(&self, receiver: &'a Expression<'a>) -> bool {
        matches!(
            literal_members::stored(self.semantic, receiver),
            Expression::ObjectExpression(_)
        ) || literal_members::callable(self.semantic, receiver).is_some()
    }

    /// Every pair of locals that can share objects.
    pub(super) fn links(&self) -> &Links {
        self.links.get_or_init(|| {
            let mut links = Links::new();
            // `outer` are the calls between the local and the place that names the source.
            let mut link = |local: SymbolId, outer: Outer, source: Source, stored: bool| {
                if local != source.symbol {
                    let Source {
                        symbol,
                        relation,
                        key,
                        slot,
                        calls,
                        ..
                    } = source;
                    let (outer, returned) = match outer {
                        Outer::None => (Vec::new(), false),
                        Outer::Argument(call) => (vec![call], false),
                        Outer::Results(calls) => (calls, true),
                    };
                    links.entry(local).or_default().push(Link {
                        symbol,
                        relation,
                        key: key.clone(),
                        slot: slot.clone(),
                        forward: false,
                        stored,
                        leaves: outer.clone(),
                        returned,
                        enters: calls.clone(),
                    });
                    links.entry(symbol).or_default().push(Link {
                        symbol: local,
                        relation: relation.inverse(),
                        key: slot,
                        slot: key,
                        forward: true,
                        stored,
                        leaves: calls,
                        returned: true,
                        enters: outer,
                    });
                }
            };
            for node in self.semantic.nodes().iter() {
                match node.kind() {
                    AstKind::VariableDeclarator(d) => {
                        if let Some(init) = &d.init {
                            for (symbol, source) in self.pattern_sources(&d.id, init) {
                                link(symbol, Outer::None, source, false);
                            }
                        }
                    }
                    AstKind::AssignmentExpression(a) if !is_computed(node.kind()) => {
                        for (id, part) in assigned_locals(&a.left) {
                            if let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) {
                                for source in self.sources(&a.right) {
                                    let source = if part {
                                        source.after(Relation::Part, None)
                                    } else {
                                        source
                                    };
                                    link(symbol, Outer::None, source, false);
                                }
                            }
                        }
                    }
                    AstKind::ForOfStatement(s) => {
                        if let ForStatementLeft::VariableDeclaration(d) = &s.left {
                            for id in d
                                .declarations
                                .iter()
                                .flat_map(|d| d.id.get_binding_identifiers())
                            {
                                for source in self.sources(&s.right) {
                                    let source = source.after(Relation::Part, None);
                                    link(id.symbol_id(), Outer::None, source, false);
                                }
                            }
                        }
                    }
                    AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                        for (symbol, call, source) in self.parameter_sources(node.id()) {
                            let outer = call.map_or(Outer::None, Outer::Argument);
                            link(symbol, outer, source, false);
                        }
                    }
                    _ => {}
                }
                // An edit puts its inputs into the receiver.
                let Some(edit) = self.edit(node.id()).filter(|_| !is_computed(node.kind())) else {
                    continue;
                };
                let relations: &[_] = match &edit.method {
                    Some(Method::Own(method))
                        if returns_no_object(method)
                            || !may_edit(method) && self.has_own_methods(edit.receiver) =>
                    {
                        continue;
                    }
                    // `Object.assign(target, source)` and `Reflect.set(target, key, value)`.
                    Some(Method::Global) => &[Relation::Copy, Relation::Holder],
                    _ => &[Relation::Holder],
                };
                let inputs: Vec<_> = edit
                    .inputs
                    .iter()
                    .flat_map(|input| self.sources(input))
                    .collect();
                if inputs.is_empty() {
                    continue;
                }
                for receiver in self.sources(edit.receiver) {
                    let slot = match (receiver.relation, edit.keys.as_deref()) {
                        (Relation::Same, Some([key])) => Some(key.clone()),
                        (Relation::Same, _) => None,
                        _ => receiver.key.clone(),
                    };
                    for source in &inputs {
                        for &relation in relations {
                            let mut source = source.clone().after(relation, None);
                            source.relation = receiver.relation.inverse().then(source.relation);
                            source.slot.clone_from(&slot);
                            let outer = Outer::Results(receiver.calls.clone());
                            link(receiver.symbol, outer, source, true);
                        }
                    }
                }
            }
            links
        })
    }

    fn pattern_sources(
        &self,
        pattern: &BindingPattern<'a>,
        value: &'a Expression<'a>,
    ) -> Vec<(SymbolId, Source)> {
        let sources = self.sources(value);
        if sources.is_empty() {
            return Vec::new();
        }
        let whole = matches!(pattern, BindingPattern::BindingIdentifier(_));
        pattern
            .get_binding_identifiers()
            .into_iter()
            .flat_map(|id| {
                let symbol = id.symbol_id();
                let key = literal_members::slot_path(pattern, symbol)
                    .and_then(|path| path.into_iter().next());
                sources.iter().cloned().map(move |source| {
                    let source = if whole {
                        source
                    } else {
                        source.after(Relation::Part, key.clone())
                    };
                    (symbol, source)
                })
            })
            .collect()
    }

    /// What the parameters of a local function receive, and the call that provides it.
    fn parameter_sources(&self, function: NodeId) -> Vec<(SymbolId, Option<NodeId>, Source)> {
        let Some((parameters, _)) =
            invocation::synchronous(self.semantic.nodes().get_node(function).kind())
        else {
            return Vec::new();
        };
        let mut found = Vec::new();
        if parameters.items.is_empty() && parameters.rest.is_none() {
            return found;
        }
        let mut receive = |pattern: &BindingPattern<'a>, value, relation: Relation, call| {
            for (symbol, source) in self.pattern_sources(pattern, value) {
                found.push((symbol, call, source.after(relation, None)));
            }
        };
        for parameter in &parameters.items {
            if let Some(default) = &parameter.initializer {
                receive(&parameter.pattern, default, Relation::Same, None);
            }
        }
        // `f(a)`, `f.call(null, a)` and `f.apply(null, [a])`.
        let projected = self.projected_arguments(function);
        for (site, arguments) in &projected {
            for (index, values) in arguments.iter().enumerate() {
                let pattern = match parameters.items.get(index) {
                    Some(parameter) => Some((&parameter.pattern, Relation::Same)),
                    None => parameters
                        .rest
                        .as_ref()
                        .map(|rest| (&rest.rest.argument, Relation::Holder)),
                };
                if let Some((pattern, relation)) = pattern {
                    for value in values {
                        receive(pattern, value, relation, Some(*site));
                    }
                }
            }
        }
        for (call, callback) in self.calls_of(function) {
            let site = Some(call.node_id());
            let Some(position) = callback else {
                if projected.iter().any(|(site, _)| *site == call.node_id()) {
                    continue;
                }
                for (parameter, argument) in parameters.items.iter().zip(&call.arguments) {
                    if let Some(value) = argument.as_expression() {
                        receive(&parameter.pattern, value, Relation::Same, site);
                    }
                }
                continue;
            };
            // `list.forEach((element, index, list) => ...)`
            let iterated = if position == 1 {
                call.arguments.first().and_then(Argument::as_expression)
            } else {
                call.callee.get_member_expr().map(MemberExpression::object)
            };
            for (index, parameter) in parameters.items.iter().enumerate() {
                if let Some(iterated) = iterated {
                    let relation = if index < 2 {
                        Relation::Part
                    } else {
                        Relation::Any
                    };
                    receive(&parameter.pattern, iterated, relation, site);
                }
                // `list.reduce((result, element) => ..., initial)`
                if index == 0
                    && position == 0
                    && let Some(initial) = call.arguments.get(1).and_then(Argument::as_expression)
                {
                    receive(&parameter.pattern, initial, Relation::Any, site);
                }
            }
        }
        found
    }

    /// The locals that name the edited object, or a container around it, where the edit stands,
    /// and the calls whose results lead to them.
    fn edit_positions(&self, edit: &Edit<'a>) -> Vec<(Reach, Vec<NodeId>)> {
        let mut found = Vec::new();
        for source in self.sources(edit.receiver) {
            for &inside in source.relation.positions(false) {
                let keys = match (inside, source.relation) {
                    (false, Relation::Same) => edit.keys.clone(),
                    (true, _) => source.key.clone().map(|key| vec![key]),
                    _ => None,
                };
                let reach = Reach {
                    symbol: source.symbol,
                    inside,
                    keys,
                };
                found.push((reach, source.calls.clone()));
            }
        }
        found
    }

    /// Every local through which `edit` can be observed.
    pub(super) fn reached(&self, edit: &Edit<'a>) -> BTreeSet<Reach> {
        let mut pending: Vec<_> = self
            .edit_positions(edit)
            .into_iter()
            .map(|(reach, _)| reach)
            .collect();
        let links = self.links();
        let mut reached = BTreeSet::new();
        while let Some(reach) = pending.pop() {
            if !reached.insert(reach.clone()) {
                continue;
            }
            for link in links.get(&reach.symbol).into_iter().flatten() {
                pending.extend(reach.through(link));
            }
        }
        reached
    }

    /// The part of `reached` that can observe `edit` after it was made. Each call of
    /// `items => { const list = []; list.push(...items); return list }` fills its own list, so
    /// nothing outside sees an unfinished one, and a later call changes another list. `None` is
    /// all of `reached`.
    pub(super) fn observing(&self, edit: &Edit<'a>) -> Option<BTreeSet<Reach>> {
        const MAX_STEPS: usize = 4096;
        let new = self.origins.creates(edit.receiver);
        // The flag tells whether the values that the local gets from elsewhere can hold the object.
        let mut pending: Vec<_> = self
            .edit_positions(edit)
            .into_iter()
            .map(|(reach, calls)| (reach, Calls::default().enter(&calls), true))
            .collect();
        let links = self.links();
        let mut seen = BTreeSet::new();
        while let Some((reach, mut calls, open)) = pending.pop() {
            if !self.belongs_to_run(reach.symbol) {
                calls = Calls::unknown();
            }
            if !seen.insert((reach.clone(), calls.clone(), open)) {
                continue;
            }
            if seen.len() > MAX_STEPS {
                return None;
            }
            for link in links.get(&reach.symbol).into_iter().flatten() {
                if new && !link.forward && !(open && self.can_hold_new(reach.symbol, link)) {
                    continue;
                }
                // A local that receives the object has it from this link alone, but storage that
                // it is put into can have other names.
                let open = !new || !link.forward || link.stored || link.relation == Relation::Part;
                if let Some(calls) = calls.clone().follow(link) {
                    let next = reach.through(link);
                    pending.extend(next.map(|reach| (reach, calls.clone(), open)));
                }
            }
        }
        Some(seen.into_iter().map(|(reach, ..)| reach).collect())
    }

    /// Whether an object that a run creates, and that is in `local`, can come from the other local
    /// of `link`, which provides a value for `local`.
    fn can_hold_new(&self, local: SymbolId, link: &Link) -> bool {
        match link.relation {
            // Another name of the object, or of a container around it.
            Relation::Same | Relation::Part => true,
            // One of the other objects that a container holds.
            Relation::Holder | Relation::Copy => self.is_created(link.symbol),
            Relation::Any => !self.is_created(local) || self.is_created(link.symbol),
        }
    }

    /// Whether the function that declares `symbol` creates every object that it can hold.
    fn is_created(&self, symbol: SymbolId) -> bool {
        if let Some(&known) = self.answers().created_locals.borrow().get(&symbol) {
            return known;
        }
        let created = self.origins.is_created(symbol);
        let mut answers = self.answers().created_locals.borrow_mut();
        answers.insert(symbol, created);
        created
    }

    /// Whether each run of a function, other than a component or hook, has its own `symbol`, and
    /// nothing uses it after the run.
    fn belongs_to_run(&self, symbol: SymbolId) -> bool {
        if let Some(&known) = self.answers().run_locals.borrow().get(&symbol) {
            return known;
        }
        let mut references = self.semantic.symbol_references(symbol);
        let belongs =
            references.all(|reference| self.origins.is_visible_here(symbol, reference.node_id()));
        self.answers()
            .run_locals
            .borrow_mut()
            .insert(symbol, belongs);
        belongs
    }
}

/// The calls between a local and the place that gives it a value.
enum Outer {
    None,
    /// The call that passes the value to a parameter.
    Argument(NodeId),
    /// The calls that returned the container which receives the value.
    Results(Vec<NodeId>),
}

/// Whether an assignment stores the result of an operator like `+=`, which is never an object.
fn is_computed(node: AstKind<'_>) -> bool {
    matches!(node, AstKind::AssignmentExpression(a)
        if !a.operator.is_assign() && !a.operator.is_logical())
}

/// The locals that an assignment writes, and whether each one receives only a part of the value.
fn assigned_locals<'r, 'a>(
    target: &'r AssignmentTarget<'a>,
) -> Vec<(&'r IdentifierReference<'a>, bool)> {
    fn collect<'r, 'a>(
        target: &'r AssignmentTargetMaybeDefault<'a>,
        found: &mut Vec<(&'r IdentifierReference<'a>, bool)>,
    ) {
        let target = match target {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => Some(&d.binding),
            target => target.as_assignment_target(),
        };
        if let Some(target) = target {
            found.extend(
                assigned_locals(target)
                    .into_iter()
                    .map(|(target, _)| (target, true)),
            );
        }
    }
    if let Some(id) = direct_assignment_target_identifier(target) {
        return vec![(id, false)];
    }
    let mut found = Vec::new();
    match target {
        AssignmentTarget::ArrayAssignmentTarget(array) => {
            for element in array.elements.iter().flatten() {
                collect(element, &mut found);
            }
        }
        AssignmentTarget::ObjectAssignmentTarget(object) => {
            for property in &object.properties {
                match property {
                    AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
                        found.push((&p.binding, true));
                    }
                    AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
                        collect(&p.binding, &mut found);
                    }
                }
            }
        }
        _ => {}
    }
    found
}
