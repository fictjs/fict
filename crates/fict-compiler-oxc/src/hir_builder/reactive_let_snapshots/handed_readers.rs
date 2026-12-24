//! Functions that setup hands to code outside of this file.
//!
//! `const total = sum(ROWS, row => row.price * rate)` depends on `rate`, because `sum` runs the
//! function before it returns. Nothing in this file shows that, and setup makes the call once.
//! A function that only runs later, such as a listener, reads the current value by itself.
//!
//! The compiler cannot tell the two apart. The call is reported when a reactive consumer uses
//! its result or what the function writes, and accepted otherwise.
use super::mutations::Method;
use super::*;
use invocation::owner;
use literal_members::{callable, lookup, member_key, possible_function, possible_member, stored};
use oxc::ast::ast::{AssignmentExpression, FunctionBody, MemberExpression, ObjectExpression};

/// Functions that run a callback later and return a number.
const TIMERS: [&str; 4] = [
    "requestAnimationFrame",
    "requestIdleCallback",
    "setInterval",
    "setTimeout",
];

/// The usual names of functions that return a wrapper, which runs the received function later.
const WRAPPERS: [&str; 2] = ["debounce", "throttle"];

/// Standard objects whose functions only store or describe the functions they receive.
const INERT: [&str; 7] = [
    "Array", "JSON", "Object", "Promise", "Reflect", "Symbol", "console",
];

/// A position in setup at which unknown code may run a function of this file.
pub(super) struct HandedSite {
    pub(super) position: u32,
    /// Whether reactive state decides how often, or with which values, the function runs.
    pub(super) varies: bool,
}

/// Where this file stores functions that read reactive state.
#[derive(Default)]
pub(super) struct ReaderStores {
    /// Objects that received an accessor through `Object.defineProperty`.
    defined: BTreeSet<SymbolId>,
    /// Members that an assignment sets to a function.
    members: BTreeSet<StaticAliasPath>,
}

/// The function that `call` binds. `read.bind(row)` does not run anything.
pub(super) fn bound_function<'r, 'a>(call: &'r CallExpression<'a>) -> Option<&'r Expression<'a>> {
    let member = call.callee.get_member_expr()?;
    (member.static_property_name() == Some("bind")).then(|| member.object())
}

/// The parameters and the body that a call runs. An async function starts at once too.
fn called_body<'r, 'a>(
    function: AstKind<'a>,
) -> Option<(&'r FormalParameters<'a>, &'r FunctionBody<'a>)>
where
    'a: 'r,
{
    match function {
        AstKind::ArrowFunctionExpression(f) => Some((&f.params, &f.body)),
        AstKind::Function(f) if !f.generator => Some((&f.params, f.body.as_deref()?)),
        _ => None,
    }
}

fn starts_from_this(mut value: &Expression<'_>) -> bool {
    while let Some(member) = value.get_inner_expression().get_member_expr() {
        value = member.object();
    }
    matches!(value.get_inner_expression(), Expression::ThisExpression(_))
}

/// The value that an argument passes, or the list that it spreads.
pub(super) fn argument_source<'r, 'a>(argument: &'r Argument<'a>) -> &'r Expression<'a> {
    match argument {
        Argument::SpreadElement(spread) => &spread.argument,
        argument => argument.to_expression(),
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether one of the arguments hands a function that reads reactive state to unknown code.
    pub(super) fn hands_over_reader(&self, arguments: impl IntoIterator<Item = Span>) -> bool {
        arguments
            .into_iter()
            .any(|span| self.is_handed(span) && self.holds_reader(span))
    }

    /// Whether the argument at `span` hands a function that uses reactive state to unknown code.
    pub(super) fn is_handed(&self, span: Span) -> bool {
        self.handed.contains(&(span.start, span.end))
    }

    /// Whether the call runs a local function or callback whose body evaluates an opaque read.
    pub(super) fn runs_opaque_body(&self, call: &'a CallExpression<'a>) -> bool {
        let callback = implicit_reads::callback_index(self.semantic, self.aliases, call)
            .and_then(|index| call.arguments.get(index)?.as_expression());
        // The possible body is enough: other calls may change the object that holds the method.
        possible_function(self.semantic, &call.callee).is_some_and(|function| {
            // `sum(prices, price => price)` runs the same body as `sum(rows, readsState)`.
            self.opaque_body(function) && self.uses_reader(call, function)
        }) || callback.is_some_and(|function| match callable(self.semantic, function) {
            Some(function) => self.opaque_body(function),
            None => self.receives_reader(function, &mut BTreeSet::new()),
        })
    }

    /// Whether `member` runs a getter of an object literal whose body evaluates an opaque read.
    pub(super) fn runs_opaque_getter(&self, member: &MemberExpression<'a>) -> bool {
        member
            .static_property_name()
            .and_then(|key| possible_member(self.semantic, member.object(), key, PropertyKind::Get))
            .and_then(|getter| callable(self.semantic, getter))
            .is_some_and(|getter| self.opaque_body(getter))
    }

    /// Whether this call of `function` can use a function that reads reactive state.
    fn uses_reader(&self, call: &'a CallExpression<'a>, function: AstKind<'a>) -> bool {
        self.receives_readers(&call.arguments)
            || !self.reads_only_arguments(function, &mut BTreeSet::new())
    }

    /// Whether nothing in `function`, which can also be a class, can read reactive state except
    /// for what a call passes to it.
    fn reads_only_arguments(&self, function: AstKind<'a>, seen: &mut BTreeSet<NodeId>) -> bool {
        if !seen.insert(function.node_id()) {
            return true;
        }
        let span = function.span();
        let mut outer = self.semantic.nodes().ancestor_kinds(function.node_id());
        !self.may_read(span)
            // A nested function can use everything that the outer one received or made of it.
            && !outer.any(|outer| self.receives_any_reader(outer))
            && self
                .inside(function.node_id())
                .all(|node| match node.kind() {
                    AstKind::CallExpression(call) => callable(self.semantic, &call.callee)
                        .is_none_or(|callee| {
                            span.contains_inclusive(callee.span())
                                || self.reads_only_arguments(callee, seen)
                        }),
                    AstKind::NewExpression(new) => self.constructor(new).is_none_or(|class| {
                        span.contains_inclusive(class.span)
                            || self.reads_only_arguments(AstKind::Class(class), seen)
                    }),
                    // A new instance only has what this call gives to it.
                    AstKind::ThisExpression(_) => {
                        matches!(function, AstKind::Class(_)) || !self.this_holds_reader_at(node.id())
                    }
                    // `() => listeners.map(read => read())` runs what other calls have stored. The
                    // locals of the function are new in each call.
                    AstKind::IdentifierReference(id) => {
                        identifier_symbol(self.semantic.scoping(), id).is_none_or(|symbol| {
                            let declaration = self.semantic.symbol_declaration(symbol);
                            declaration.id() != function.node_id()
                                && span.contains_inclusive(declaration.kind().span())
                                || !self.linked_to_reader(symbol)
                        })
                    }
                    _ => true,
                })
    }

    /// Whether a call in this file passes a function that reads reactive state to `function`.
    fn receives_any_reader(&self, function: AstKind<'a>) -> bool {
        called_body(function).is_some_and(|(parameters, _)| {
            let rest = parameters.rest.iter().map(|rest| &rest.rest.argument);
            let items = parameters.items.iter().map(|item| &item.pattern);
            items
                .chain(rest)
                .flat_map(BindingPattern::get_binding_identifiers)
                .any(|id| self.parameter_holds_reader(id.symbol_id()))
        })
    }

    /// Whether a closure in `function` stores what a received function returns, and can answer
    /// with the stored value later: `return () => (cached ??= read())`.
    fn keeps_answers(&self, function: NodeId) -> bool {
        self.inside(function).any(|node| {
            let AstKind::CallExpression(call) = node.kind() else {
                return false;
            };
            self.repeated_closure(node.id(), function)
                .is_some_and(|closure| {
                    (self.receives_reader(&call.callee, &mut BTreeSet::new())
                        || self.runs_opaque_body(call)
                        || self.takes_unknown_answer(call))
                        && self.leaves_closure(node.id(), closure, &mut BTreeSet::new())
                })
        })
    }

    /// The outermost function in `function` that runs `node` and that other code runs again.
    fn repeated_closure(&self, node: NodeId, function: NodeId) -> Option<Span> {
        let mut closure = owner(self.semantic, node)?;
        while closure != function {
            let (value, parent) = literal_members::outer(self.semantic, closure);
            let runs_in_place = matches!(parent, AstKind::CallExpression(call)
                if call.callee.node_id() == value
                    || implicit_reads::callback_index(self.semantic, self.aliases, call)
                        .and_then(|index| call.arguments.get(index))
                        .is_some_and(|callback| callback.node_id() == value));
            if !runs_in_place {
                return Some(self.semantic.nodes().get_node(closure).kind().span());
            }
            closure = owner(self.semantic, parent.node_id())?;
        }
        None
    }

    /// Whether the value of `node` reaches a variable or container that outlives one run of
    /// `closure`.
    fn leaves_closure(&self, node: NodeId, closure: Span, seen: &mut BTreeSet<SymbolId>) -> bool {
        let nodes = self.semantic.nodes();
        let value = nodes.get_node(node).kind().span();
        for ancestor in nodes.ancestors(node) {
            let mut stored = Vec::new();
            match ancestor.kind() {
                kind if kind.is_function_like() => return false,
                AstKind::CallExpression(call) => {
                    // `const store = next => { cached = next }; store(read())`
                    let index = call
                        .arguments
                        .iter()
                        .position(|argument| argument.span().contains_inclusive(value));
                    let parameters = callable(self.semantic, &call.callee).and_then(called_body);
                    if let Some((index, (parameters, _))) = index.zip(parameters)
                        && let Some(parameter) = parameters.items.get(index)
                        && parameter
                            .pattern
                            .get_binding_identifiers()
                            .into_iter()
                            .map(BindingIdentifier::symbol_id)
                            .any(|symbol| self.is_kept(symbol, closure, seen))
                    {
                        return true;
                    }
                }
                AstKind::VariableDeclarator(declarator) => {
                    let names = declarator.id.get_binding_identifiers();
                    stored.extend(names.into_iter().map(BindingIdentifier::symbol_id));
                }
                AstKind::AssignmentExpression(assignment)
                    if assignment.right.span().contains_inclusive(value) =>
                {
                    match direct_assignment_target_identifier(&assignment.left) {
                        Some(id) => stored.extend(identifier_symbol(self.semantic.scoping(), id)),
                        // `this.value = read()` and patterns
                        None if self.edit(ancestor.id()).is_none() => return true,
                        None => {}
                    }
                }
                _ => {}
            }
            if let Some(edit) = self.edit(ancestor.id())
                && (self.changes_unknown(edit) || self.only_acts_on_receiver(edit))
                && edit
                    .inputs
                    .iter()
                    .any(|input| input.span().contains_inclusive(value))
            {
                match self.root_symbol(edit.receiver) {
                    Some(symbol) => stored.push(symbol),
                    // `this.value = read()`
                    None if starts_from_this(edit.receiver) => return true,
                    None => {}
                }
            }
            for symbol in stored {
                let declaration = self.semantic.symbol_declaration(symbol).kind().span();
                if !closure.contains_inclusive(declaration) || self.is_kept(symbol, closure, seen) {
                    return true;
                }
            }
        }
        false
    }

    /// Whether code stores the value of the local `symbol` outside of `closure`.
    fn is_kept(&self, symbol: SymbolId, closure: Span, seen: &mut BTreeSet<SymbolId>) -> bool {
        seen.insert(symbol)
            && self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_read())
                .any(|read| self.leaves_closure(read.node_id(), closure, seen))
    }

    /// Whether the call gives a received function to unknown code and uses the result:
    /// `load ??= once(read)`. The handle of a timer does not depend on the function.
    fn takes_unknown_answer(&self, call: &'a CallExpression<'a>) -> bool {
        !self.starts_timer(call)
            && self.is_unknown_call(call)
            && self.receives_readers(&call.arguments)
    }

    pub(super) fn starts_timer(&self, call: &CallExpression<'a>) -> bool {
        matches!(call.callee.get_inner_expression(), Expression::Identifier(id)
            if TIMERS.contains(&id.name.as_str())
                && identifier_symbol(self.semantic.scoping(), id).is_none())
    }

    /// Whether the call runs a function of this file and passes every argument for a parameter
    /// with a name. The body then shows whether it runs a function that it receives.
    pub(super) fn follows_arguments(&self, call: &CallExpression<'a>) -> bool {
        let Some(function) = callable(self.semantic, &call.callee) else {
            return false;
        };
        let span = function.span();
        called_body(function).is_some_and(|(parameters, _)| {
            (call.arguments.len() <= parameters.items.len() || parameters.rest.is_some())
                && !call.arguments.iter().any(Argument::is_spread)
        }) && !self
            .semantic
            .scoping()
            .root_unresolved_references()
            .get("arguments")
            .into_iter()
            .flatten()
            .any(|&reference| {
                let node = self.semantic.scoping().get_reference(reference).node_id();
                let mention = self.semantic.nodes().get_node(node).kind().span();
                span.contains_inclusive(mention)
            })
    }

    pub(super) fn opaque_body(&self, function: AstKind<'a>) -> bool {
        let id = function.node_id();
        if let Some(&known) = self.answers().opaque_bodies.borrow().get(&id) {
            return known;
        }
        // A recursive call adds nothing to what the rest of the body does.
        self.answers().opaque_bodies.borrow_mut().insert(id, false);
        let opaque = !self.owners.contains_key(&self.function_key(id))
            && (called_body(function).is_some_and(|(parameters, body)| {
                self.opaque_statements(body)
                    || parameters
                        .items
                        .iter()
                        .filter_map(|parameter| parameter.initializer.as_ref())
                        .any(|default| self.opaque_read(default))
            }) || self.keeps_answers(id));
        self.answers().opaque_bodies.borrow_mut().insert(id, opaque);
        opaque
    }

    /// Whether `callee` is a parameter, or a member of one, that receives a function reading
    /// reactive state from a call in this file.
    pub(super) fn receives_reader(
        &self,
        callee: &Expression<'a>,
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        self.member_receives_reader(callee, Vec::new(), seen)
    }

    /// The same for the member of `object` at `keys`, which are in reverse order.
    fn member_receives_reader(
        &self,
        object: &Expression<'a>,
        mut keys: Vec<String>,
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        let mut root = object.get_inner_expression();
        while let Some(member) = root.get_member_expr() {
            let Some(key) = member_key(self.semantic, member) else {
                return false;
            };
            keys.push(key);
            root = member.object().get_inner_expression();
        }
        let Expression::Identifier(id) = root else {
            return false;
        };
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        if !seen.insert(symbol) {
            return false;
        }
        if self.semantic.scoping().symbol_is_mutated(symbol) {
            return self.is_assigned_reader(symbol);
        }
        let declaration = self.semantic.symbol_declaration(symbol);
        let parameter = match declaration.kind() {
            AstKind::FormalParameter(parameter) => parameter,
            AstKind::FormalParameterRest(_) => return self.parameter_holds_reader(symbol),
            // `const read = get` and `const { read } = { ...defaults, ...options }`
            AstKind::VariableDeclarator(alias) => {
                let path = literal_members::binding_path(&alias.id, symbol);
                let (Some(path), Some(init)) = (path, &alias.init) else {
                    return false;
                };
                keys.extend(path.into_iter().rev());
                return match init.get_inner_expression() {
                    Expression::Identifier(_)
                    | Expression::StaticMemberExpression(_)
                    | Expression::ComputedMemberExpression(_) => {
                        self.member_receives_reader(init, keys, seen)
                    }
                    // The functions of the literal itself are followed where they are called.
                    Expression::ObjectExpression(object) => {
                        let path = keys.clone();
                        lookup(self.semantic, init, path, PropertyKind::Init, false).is_none()
                            && self.spreads_reader(object, &keys, seen)
                    }
                    _ => false,
                };
            }
            _ => return false,
        };
        let Some(function) = owner(self.semantic, declaration.id()) else {
            return false;
        };
        if self.visits_readers(function) {
            return true;
        }
        let Some(path) = literal_members::binding_path(&parameter.pattern, symbol) else {
            return false;
        };
        keys.extend(path.into_iter().rev());
        let Some((parameters, _)) = called_body(self.semantic.nodes().get_node(function).kind())
        else {
            return false;
        };
        let Some(index) = parameters
            .items
            .iter()
            .position(|item| item.node_id == parameter.node_id)
        else {
            return false;
        };
        let direct = self.calls_of(function);
        let direct = direct
            .iter()
            .filter(|(_, callback)| callback.is_none())
            .filter_map(|(call, _)| call.arguments.get(index)?.as_expression());
        let projected = self.projected_arguments(function);
        let projected = projected
            .iter()
            .filter_map(|(_, arguments)| arguments.get(index))
            .flatten()
            .copied();
        let mut answering = direct
            .chain(projected)
            .filter(|argument| !self.only_acts(argument));
        answering.any(|argument| self.passes_reader(argument, &keys, seen))
    }

    /// Whether `value`, or its member at `keys`, is a function that reads reactive state.
    fn passes_reader(
        &self,
        value: &Expression<'a>,
        keys: &[String],
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        if keys.is_empty() {
            return match callable(self.semantic, value) {
                Some(function) => self.holds_reader(function.span()) || self.opaque_body(function),
                None => self.receives_reader(value, seen),
            };
        }
        let path = keys.to_vec();
        if let Some(member) = lookup(self.semantic, value, path, PropertyKind::Init, false) {
            return self.passes_reader(member, &[], seen);
        }
        match stored(self.semantic, value) {
            Expression::ObjectExpression(object) => self.spreads_reader(object, keys, seen),
            _ => self.member_receives_reader(value, keys.to_vec(), seen),
        }
    }

    /// Whether the member at `keys` can come from a spread, as in `{ ...options, key }`, and is
    /// such a function.
    fn spreads_reader(
        &self,
        object: &ObjectExpression<'a>,
        keys: &[String],
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        object.properties.iter().any(|property| {
            matches!(property, OxcObjectPropertyKind::SpreadProperty(spread)
                if self.passes_reader(&spread.argument, keys, seen))
        })
    }

    /// Whether one of the values of a variable is a received function: `read = read ?? fallback`.
    fn is_assigned_reader(&self, symbol: SymbolId) -> bool {
        self.parameter_holds_reader(symbol)
            || matches!(
                self.semantic.symbol_declaration(symbol).kind(),
                AstKind::VariableDeclarator(declarator) if declarator
                    .init
                    .as_ref()
                    .is_some_and(|init| self.mentions_reader_parameter(init.node_id()))
            )
            || self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_write())
                .filter_map(|write| literal_members::assignment(self.semantic, write.node_id()))
                .any(|write| self.mentions_reader_parameter(write.right.node_id()))
    }

    /// Whether `function` is a callback whose parameters can be functions that read reactive
    /// state: `readers.forEach(read => { total += read() })`.
    fn visits_readers(&self, function: NodeId) -> bool {
        let (value, parent) = literal_members::outer(self.semantic, function);
        let AstKind::CallExpression(call) = parent else {
            return false;
        };
        call.callee.node_id() != value
            && !self.containers.contains(&source_span(call.span))
            && !self.macros.contains(&source_span(call.span))
            && (call
                .callee
                .get_member_expr()
                .is_some_and(|member| self.may_hold_reader(member.object()))
                || call
                    .arguments
                    .iter()
                    .filter_map(Argument::as_expression)
                    .any(|argument| argument.node_id() != value && self.may_hold_reader(argument)))
    }

    /// Whether `callee` starts from the variable of a loop over functions that read reactive
    /// state: `for (const read of readers) total += read()`.
    fn runs_looped_reader(&self, callee: &Expression<'a>) -> bool {
        let Some(symbol) = self.root_symbol(callee) else {
            return false;
        };
        let nodes = self.semantic.nodes();
        let declaration = self.semantic.symbol_declaration(symbol);
        let AstKind::VariableDeclarator(_) = declaration.kind() else {
            return false;
        };
        matches!(nodes.parent_kind(nodes.parent_id(declaration.id())), AstKind::ForOfStatement(each)
            if self.may_hold_reader(&each.right))
    }

    /// Whether `callee` names a function that this file stored in an object or collection.
    pub(super) fn runs_stored_reader(&self, callee: &'a Expression<'a>) -> bool {
        if static_alias_source_path(self.semantic.scoping(), callee)
            .is_some_and(|path| self.reader_stores().members.contains(&path))
            || self.runs_looped_reader(callee)
            || self.runs_received_reader(callee)
            || self.runs_field_of_this(callee)
        {
            return true;
        }
        // `const run = readers.get('total'); run()` and `readers.filter(Boolean)[0]()`
        let mut selected = literal_members::stored(self.semantic, callee);
        while let Some(member) = selected.get_member_expr() {
            selected = member.object().get_inner_expression();
        }
        matches!(selected, Expression::CallExpression(call)
            if !self.containers.contains(&source_span(call.span))
                // The read analysis follows a bound function of this file.
                && bound_function(call)
                    .is_none_or(|function| callable(self.semantic, function).is_none()))
            && self.may_hold_reader(selected)
    }

    /// Whether `value` can be, or contain, a function that reads reactive state, also when it
    /// went through other locals, containers and parameters of this file.
    pub(super) fn may_hold_reader(&self, value: &'a Expression<'a>) -> bool {
        // `pipe(trim, upper)` returns the same closure as `pipe(readsState, upper)`.
        if let Expression::CallExpression(call) = value.get_inner_expression()
            && let Some(function) = callable(self.semantic, &call.callee)
            && !self
                .owners
                .contains_key(&self.function_key(function.node_id()))
            && !self.uses_reader(call, function)
        {
            return false;
        }
        self.holds_reader(value.span())
            || self
                .sources(value)
                .into_iter()
                .any(|source| self.linked_to_reader(source.symbol))
            || self.this_holds_reader(value)
            || self.mentions_reader_parameter(value.node_id())
    }

    /// Whether `value` names a parameter for which a call in this file passes such a function.
    pub(super) fn mentions_reader_parameter(&self, value: NodeId) -> bool {
        self.inside(value).any(|node| {
            matches!(node.kind(), AstKind::IdentifierReference(id)
                if identifier_symbol(self.semantic.scoping(), id)
                    .is_some_and(|symbol| self.parameter_holds_reader(symbol)))
        })
    }

    /// Whether a call in this file passes a function that reads reactive state, or an object with
    /// one, for the parameter `symbol`.
    pub(super) fn parameter_holds_reader(&self, symbol: SymbolId) -> bool {
        let declaration = self.semantic.symbol_declaration(symbol);
        if !matches!(
            declaration.kind(),
            AstKind::FormalParameter(_) | AstKind::FormalParameterRest(_)
        ) {
            return false;
        }
        if let Some(&known) = self.answers().reader_parameters.borrow().get(&symbol) {
            return known;
        }
        // A recursive call passes on what another call has passed.
        let answers = &self.answers().reader_parameters;
        answers.borrow_mut().insert(symbol, false);
        let holds = owner(self.semantic, declaration.id()).is_some_and(|function| {
            let kind = self.semantic.nodes().get_node(function).kind();
            let Some((parameters, _)) = called_body(kind) else {
                return false;
            };
            let mut items = parameters.items.iter();
            let index = items.position(|item| item.node_id() == declaration.id());
            // A rest parameter takes all further arguments.
            let first = index.unwrap_or(parameters.items.len());
            let count = index.map_or(usize::MAX, |_| 1);
            self.calls_of(function)
                .into_iter()
                .filter(|(_, callback)| callback.is_none())
                .map(|(call, _)| call)
                .chain(self.calls_by_name(function))
                .flat_map(|call| call.arguments.iter().skip(first).take(count))
                .any(|argument| self.answers_with_state(argument))
        });
        answers.borrow_mut().insert(symbol, holds);
        holds
    }

    /// Whether `symbol` shares objects with a local that holds a function reading reactive state.
    pub(super) fn linked_to_reader(&self, symbol: SymbolId) -> bool {
        if let Some(&known) = self.answers().reader_links.borrow().get(&symbol) {
            return known;
        }
        // A function can pass on what it takes out of the container.
        self.answers()
            .reader_links
            .borrow_mut()
            .insert(symbol, false);
        let holders = &self.all_live_reads().holders;
        let mut pending = vec![symbol];
        let mut seen = BTreeSet::new();
        let mut found = false;
        while let Some(local) = pending.pop() {
            if holders.contains(&local) && !self.roots.contains(&local)
                || self.stores_received_reader(local)
            {
                found = true;
                break;
            }
            if seen.insert(local) {
                let linked = self.links().get(&local).into_iter().flatten();
                pending.extend(linked.map(|link| link.symbol));
            }
        }
        self.answers()
            .reader_links
            .borrow_mut()
            .insert(symbol, found);
        found
    }

    /// Whether a member of `object` can be an accessor that this file defined.
    pub(super) fn has_defined_reader(&self, object: &Expression<'a>) -> bool {
        let stores = self.reader_stores();
        !stores.defined.is_empty()
            && self
                .root_symbol(object)
                .is_some_and(|symbol| stores.defined.contains(&symbol))
    }

    /// The local that a member chain starts from.
    pub(super) fn root_symbol(&self, mut value: &Expression<'a>) -> Option<SymbolId> {
        loop {
            value = value.get_inner_expression();
            if let Expression::Identifier(id) = value {
                return identifier_symbol(self.semantic.scoping(), id);
            }
            value = value.get_member_expr()?.object();
        }
    }

    fn reader_stores(&self) -> &ReaderStores {
        self.reader_stores.get_or_init(|| {
            let mut stores = ReaderStores::default();
            for edit in self.edits().values() {
                if !edit
                    .inputs
                    .iter()
                    .any(|input| self.holds_reader(input.span()))
                {
                    continue;
                }
                if let AstKind::AssignmentExpression(assignment) =
                    self.semantic.nodes().get_node(edit.site).kind()
                {
                    stores.members.extend(self.stored_path(assignment));
                }
                // The read analysis follows the other descriptors.
                if matches!(edit.method, Some(Method::Global))
                    && edit.inputs.iter().any(|input| self.is_handed(input.span()))
                    && let Some(symbol) = self.root_symbol(edit.receiver)
                {
                    stores.defined.extend(self.names_of(symbol));
                }
            }
            stores
        })
    }

    /// The static path of the member that `assignment` writes.
    pub(super) fn stored_path(
        &self,
        assignment: &AssignmentExpression<'a>,
    ) -> Option<StaticAliasPath> {
        let place = planned_assignment_target_place(self.semantic.scoping(), &assignment.left)?;
        static_alias_path_from_place(&place, false)
    }

    /// Calls and constructions that pass each function of this file to unknown code, or to a
    /// function of this file that can run it: `each(rows, row => totals.push(row.price * rate))`.
    pub(super) fn handed_functions(&self) -> &BTreeMap<NodeId, Vec<NodeId>> {
        self.handed_functions.get_or_init(|| {
            let mut handed = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                let arguments: Vec<_> = match node.kind() {
                    AstKind::CallExpression(call) if self.is_unknown_call(call) => {
                        call.arguments.iter().collect()
                    }
                    AstKind::CallExpression(call) => self.used_arguments(call),
                    AstKind::NewExpression(new)
                        if callable(self.semantic, &new.callee).is_none() =>
                    {
                        new.arguments.iter().collect()
                    }
                    _ => continue,
                };
                let mut values: Vec<_> = arguments
                    .into_iter()
                    .filter_map(Argument::as_expression)
                    .collect();
                while let Some(value) = values.pop() {
                    match value.get_inner_expression() {
                        Expression::ObjectExpression(object) => {
                            values.extend(object.properties.iter().filter_map(|property| {
                                match property {
                                    OxcObjectPropertyKind::ObjectProperty(property) => {
                                        Some(&property.value)
                                    }
                                    OxcObjectPropertyKind::SpreadProperty(_) => None,
                                }
                            }));
                        }
                        Expression::ArrayExpression(array) => {
                            let elements = array.elements.iter();
                            values.extend(elements.filter_map(|element| element.as_expression()));
                        }
                        value => {
                            if let Some(function) = callable(self.semantic, value) {
                                handed
                                    .entry(function.node_id())
                                    .or_default()
                                    .push(node.id());
                            }
                        }
                    }
                }
            }
            handed
        })
    }

    /// The arguments that a function of this file, other than a component or hook, uses.
    fn used_arguments(&self, call: &'a CallExpression<'a>) -> Vec<&'a Argument<'a>> {
        let function = callable(self.semantic, &call.callee).filter(|function| {
            !self
                .owners
                .contains_key(&self.function_key(function.node_id()))
        });
        let Some((parameters, _)) = function.and_then(called_body) else {
            return Vec::new();
        };
        let used = |pattern: &BindingPattern<'a>| {
            pattern.get_binding_identifiers().into_iter().any(|id| {
                let mut references = self.semantic.symbol_references(id.symbol_id());
                references.any(|reference| reference.is_read())
            })
        };
        call.arguments
            .iter()
            .enumerate()
            .filter(|(index, _)| match parameters.items.get(*index) {
                Some(parameter) => used(&parameter.pattern),
                None => parameters
                    .rest
                    .as_ref()
                    .is_some_and(|rest| used(&rest.rest.argument)),
            })
            .map(|(_, argument)| argument)
            .collect()
    }

    /// An intact resource receives an ordinary value unless the argument is a marked getter.
    pub(super) fn request_argument<'r>(
        &self,
        call: &'r CallExpression<'a>,
    ) -> Option<&'r Expression<'a>> {
        if !self.requests.contains(&source_span(call.span))
            || factory_callbacks::skipped_request(self.semantic, call.node_id())
        {
            return None;
        }
        let input = call.arguments.first()?.as_expression()?;
        let span = input.get_inner_expression().span();
        (!self
            .aliases
            .request_getters
            .contains(&(span.start, span.end)))
        .then_some(input)
    }

    /// Only calls directly in a component or hook have a setup result we can trace.
    pub(super) fn setup_owner(&self, site: NodeId) -> Option<(NodeId, bool)> {
        let home = owner(self.semantic, site)?;
        Some((home, *self.owners.get(&self.function_key(home))?))
    }

    /// Whether nothing in this file tells when the call runs the functions that it receives.
    pub(super) fn is_unknown_call(&self, call: &CallExpression<'a>) -> bool {
        !call.arguments.is_empty()
            && (!self.containers.contains(&source_span(call.span))
                // A plain helper such as `key => users.read(key)` cannot tell its
                // caller when a function in `key` runs.
                || self.request_argument(call).is_some() && self.setup_owner(call.node_id()).is_none())
            && !self.macros.contains(&source_span(call.span))
            && callable(self.semantic, &call.callee).is_none()
            && bound_function(call).is_none()
            && !self.is_runtime_function(&call.callee)
            && implicit_reads::callback_index(self.semantic, self.aliases, call).is_none()
            && !invocation::skips_iteration(self.semantic, call, None)
            && self
                .imports
                .host(self.semantic.scoping(), self.aliases, &call.callee)
                .is_none()
            && literal_members::global_method(self.semantic, self.aliases, call).is_none_or(
                |(global, method)| method == "groupBy" || !INERT.contains(&global.as_str()),
            )
    }

    /// Whether the call is a function of the runtime that runs its callback once and returns the
    /// result: `const total = batch(() => price * rate)`.
    pub(super) fn returns_callback_result(&self, call: &CallExpression<'a>) -> bool {
        self.imports
            .resolve(self.semantic.scoping(), self.aliases, &call.callee)
            .is_some_and(|(_, name)| matches!(name.as_str(), "batch" | "runInScope"))
            && self
                .imports
                .host(self.semantic.scoping(), self.aliases, &call.callee)
                .is_some()
    }

    /// Whether the call takes functions in order to run them later: hooks and the runtime read
    /// them again, `bind` and `debounce` return a new function, and a timer returns its handle.
    pub(super) fn only_keeps_functions(&self, call: &CallExpression<'a>) -> bool {
        let callee = call.callee.get_inner_expression();
        let name = match callee {
            Expression::Identifier(id) => Some(id.name.as_str()),
            callee => callee
                .get_member_expr()
                .and_then(|member| member.static_property_name()),
        };
        self.hooks.contains(&source_span(call.span))
            || self.is_runtime_function(callee)
            || name.is_some_and(|name| WRAPPERS.contains(&name))
            || self.starts_timer(call)
            || bound_function(call).is_some_and(|bound| callable(self.semantic, bound).is_some())
    }

    /// Whether an argument can be, or contain, a function that answers with reactive state.
    pub(super) fn answers_with_state(&self, argument: &'a Argument<'a>) -> bool {
        argument
            .as_expression()
            .is_none_or(|argument| !self.only_acts(argument))
            && self.may_hold_reader(argument_source(argument))
    }

    /// Whether the function only acts when it runs, as in `poll(() => { refresh(filter) })`.
    /// Nothing that it reads becomes a part of what the call returns.
    pub(super) fn only_acts(&self, argument: &Expression<'a>) -> bool {
        let Some(function) = callable(self.semantic, argument) else {
            return false;
        };
        let answers =
            match called_body(function) {
                Some(_) => matches!(function, AstKind::ArrowFunctionExpression(f) if f.expression)
                    || self.inside(function.node_id()).any(|node| {
                        matches!(node.kind(), AstKind::ReturnStatement(s) if s.argument.is_some())
                            && owner(self.semantic, node.id()) == Some(function.node_id())
                    }),
                None => true,
            };
        !answers
            && !self.changes_inputs(function)
            && self
                .inside(function.node_id())
                .all(|node| !self.changes_factory(node.id(), function))
    }

    /// Whether the function passes state on through a value that it receives, as in
    /// `produce(base, draft => { draft.total = total })`.
    fn changes_inputs(&self, function: AstKind<'a>) -> bool {
        called_body(function).is_some_and(|(parameters, _)| {
            let rest = parameters.rest.iter().map(|rest| &rest.rest.argument);
            let items = parameters.items.iter().map(|item| &item.pattern);
            items
                .chain(rest)
                .flat_map(BindingPattern::get_binding_identifiers)
                .any(|id| self.takes_state(id.symbol_id(), &mut BTreeSet::new()))
        })
    }

    /// Whether code writes a member of the value of `symbol`, or passes state to it.
    fn takes_state(&self, symbol: SymbolId, seen: &mut BTreeSet<SymbolId>) -> bool {
        if !seen.insert(symbol) {
            return false;
        }
        let reads = |arguments: &[Argument<'a>], value: NodeId| {
            let mut others = arguments.iter().filter(|other| other.node_id() != value);
            others.any(|other| self.may_read(other.span()))
        };
        self.semantic.symbol_references(symbol).any(|reference| {
            let mut value = reference.node_id();
            let mut member = false;
            loop {
                let parent;
                (value, parent) = literal_members::outer(self.semantic, value);
                match parent {
                    AstKind::StaticMemberExpression(m) if m.object.node_id() == value => {}
                    AstKind::ComputedMemberExpression(m) if m.object.node_id() == value => {}
                    AstKind::PrivateFieldExpression(m) if m.object.node_id() == value => {}
                    AstKind::CallExpression(call) => return reads(&call.arguments, value),
                    AstKind::NewExpression(new) => return reads(&new.arguments, value),
                    AstKind::UnaryExpression(_) | AstKind::UpdateExpression(_) => return member,
                    AstKind::AssignmentExpression(assignment) => {
                        let target = assignment.left.span();
                        let read = self.semantic.nodes().get_node(value).kind().span();
                        return if target.contains_inclusive(read) {
                            member
                        } else {
                            direct_assignment_target_identifier(&assignment.left)
                                .and_then(|id| identifier_symbol(self.semantic.scoping(), id))
                                .is_none_or(|alias| self.takes_state(alias, seen))
                        };
                    }
                    AstKind::VariableDeclarator(declarator) => {
                        let names = declarator.id.get_binding_identifiers();
                        return names
                            .into_iter()
                            .any(|name| self.takes_state(name.symbol_id(), seen));
                    }
                    _ => return false,
                }
                member = true;
                value = parent.node_id();
            }
        })
    }

    /// Whether `node` writes a variable or container of a function that is neither a component
    /// nor a hook. That function can return it. Other writes have their own analysis.
    fn changes_factory(&self, node: NodeId, function: AstKind<'a>) -> bool {
        let written = match self.semantic.nodes().get_node(node).kind() {
            AstKind::IdentifierReference(id) => id
                .reference_id
                .get()
                .map(|reference| self.semantic.scoping().get_reference(reference))
                .filter(|reference| reference.is_write())
                .and_then(|reference| reference.symbol_id()),
            _ => self
                .edit(node)
                .filter(|edit| self.changes_unknown(edit) || self.only_acts_on_receiver(edit))
                .and_then(|edit| self.root_symbol(edit.receiver)),
        };
        written.is_some_and(|symbol| {
            let declaration = self.semantic.symbol_declaration(symbol);
            !function
                .span()
                .contains_inclusive(declaration.kind().span())
                && owner(self.semantic, declaration.id())
                    .is_some_and(|home| !self.owners.contains_key(&self.function_key(home)))
        })
    }

    /// Whether `callee` is a function of the runtime that does not run its callback at once.
    fn is_runtime_function(&self, callee: &Expression<'a>) -> bool {
        self.imports
            .resolve(self.semantic.scoping(), self.aliases, callee)
            .is_some_and(|(source, name)| {
                name != "effectScope"
                    && ["fict", "@fictjs/runtime"].iter().any(|package| {
                        source
                            .strip_prefix(package)
                            .is_some_and(|path| path.is_empty() || path.starts_with('/'))
                    })
            })
    }

    /// Whether a reactive consumer uses `symbol` other than by calling it for its effects:
    /// `$effect(() => { save() })` does not show what `const save = debounce(...)` returned.
    /// With `callable`, the value may be a function, and its calls read state again.
    pub(super) fn has_value_consumer(
        &self,
        symbol: SymbolId,
        (home, hook): (NodeId, bool),
        start: u32,
        callable: bool,
    ) -> bool {
        let mut pending = Vec::new();
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| {
                reference.is_read()
                    && self.call_through(reference.node_id()).is_none_or(|call| {
                        !callable && !self.discarded(call) && !self.returned_by_effect(call)
                    })
            })
            .any(|reference| {
                let interval = (start, u32::MAX);
                self.is_consumer_read(
                    reference.node_id(),
                    home,
                    hook,
                    None,
                    interval,
                    &mut pending,
                )
            })
            || self.follow_transfers(home, hook, pending)
    }

    /// The call that runs the local at `reference`, or one of its methods.
    pub(super) fn call_through(&self, reference: NodeId) -> Option<NodeId> {
        let (mut value, mut parent) = literal_members::outer(self.semantic, reference);
        loop {
            match parent {
                AstKind::StaticMemberExpression(m) if m.object.node_id() == value => {}
                AstKind::ComputedMemberExpression(m) if m.object.node_id() == value => {}
                AstKind::CallExpression(call) if call.callee.node_id() == value => {
                    return Some(call.node_id.get());
                }
                _ => return None,
            }
            (value, parent) = literal_members::outer(self.semantic, parent.node_id());
        }
    }

    /// `$effect(() => save())` ignores the result.
    fn returned_by_effect(&self, call: NodeId) -> bool {
        let Some(function) = owner(self.semantic, call) else {
            return false;
        };
        let nodes = self.semantic.nodes();
        let body = matches!(nodes.get_node(function).kind(), AstKind::ArrowFunctionExpression(f)
            if f.expression);
        let (statement, _) = literal_members::outer(self.semantic, call);
        body && matches!(
            nodes.parent_kind(statement),
            AstKind::ExpressionStatement(_)
        ) && matches!(literal_members::outer(self.semantic, function).1, AstKind::CallExpression(c)
                if self.effect_calls.contains(&source_span(c.span)))
    }

    /// The setup positions at which unknown code may run `node`.
    pub(super) fn handed_sites(&self, node: NodeId, home: NodeId) -> Vec<HandedSite> {
        let nodes = self.semantic.nodes();
        let mut found = Vec::new();
        let mut pending = vec![(node, false, false)];
        let mut seen = BTreeSet::new();
        while let Some((node, handed, varies)) = pending.pop() {
            let Some(function) = owner(self.semantic, node) else {
                continue;
            };
            if function == home {
                if handed {
                    let kind = nodes.get_node(node).kind();
                    // A function of this file can already return what the callback has changed.
                    let local = matches!(kind, AstKind::CallExpression(call)
                        if callable(self.semantic, &call.callee).is_some());
                    let span = kind.span();
                    let position = if local { span.start } else { span.end };
                    found.push(HandedSite { position, varies });
                }
                continue;
            }
            if !seen.insert((function, handed, varies)) {
                continue;
            }
            let hosts = self.handed_functions().get(&function);
            for &host in hosts.into_iter().flatten() {
                pending.push((host, true, varies || self.receives_source(host)));
            }
            let calls = self.calls_of(function);
            pending.extend(
                calls
                    .into_iter()
                    .map(|(call, _)| (call.node_id(), handed, varies)),
            );
        }
        found
    }

    fn receives_source(&self, host: NodeId) -> bool {
        let arguments = match self.semantic.nodes().get_node(host).kind() {
            AstKind::CallExpression(call) => &call.arguments,
            AstKind::NewExpression(new) => &new.arguments,
            _ => return false,
        };
        arguments
            .iter()
            .filter_map(Argument::as_expression)
            .any(|argument| self.reads_source(argument, &mut BTreeSet::new()))
    }

    /// Report the statements that pass an empty container to unknown code together with reactive
    /// input: `collect(items, rows);` has no other purpose than to fill `rows`. A function that
    /// changes what it receives can change the contents of any container:
    /// `each(rows, row => { row.active = row.id === selected })`.
    pub(super) fn validate_filled_containers(&self, diagnostics: &mut Vec<Diagnostic>) {
        for node in self.semantic.nodes().iter() {
            let AstKind::CallExpression(call) = node.kind() else {
                continue;
            };
            if !self.is_unknown_call(call) {
                continue;
            }
            let arguments = || call.arguments.iter().filter_map(Argument::as_expression);
            let edits = arguments().any(|argument| {
                self.is_handed(argument.span())
                    && self.holds_reader(argument.span())
                    && callable(self.semantic, argument)
                        .is_some_and(|function| self.changes_inputs(function))
            });
            let fills = self.discarded(node.id())
                && (self.receives_source(node.id())
                    || self.hands_over_reader(arguments().map(GetSpan::span)));
            if !edits && !fills {
                continue;
            }
            let named = arguments().filter_map(|argument| match argument.get_inner_expression() {
                Expression::Identifier(id) => identifier_symbol(self.semantic.scoping(), id),
                _ => None,
            });
            // `each(Object.values(rows), ...)` reaches the same objects.
            let shared = arguments().filter(|_| edits).flat_map(|argument| {
                let sources = self.sources(argument);
                sources.into_iter().map(|source| source.symbol)
            });
            let stale = named.chain(shared).any(|symbol| {
                let Some((symbol, home, hook)) = self.setup_container(symbol, edits) else {
                    return false;
                };
                let sites = self.setup_sites(node.id(), home, None);
                sites.first().is_some_and(|&start| {
                    self.find_stale(hook, || {
                        let changed = (Storage::Contents(symbol, None), start, None);
                        self.follow_transfers(home, hook, vec![changed])
                            .then_some(())
                    })
                    .is_some()
                })
            });
            if stale {
                diagnostics.push(mutations::edit_diagnostic(call.span, false));
            }
        }
    }

    /// Report values that setup stores outside of this file and reads back from there.
    pub(super) fn validate_external_storage(
        &self,
        stored: &[Span],
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        let nodes = self.semantic.nodes();
        let stored: Vec<_> = nodes
            .iter()
            .filter_map(|node| match node.kind() {
                AstKind::AssignmentExpression(assignment)
                    if stored.contains(&assignment.span)
                        && self.reads_source(&assignment.right, &mut BTreeSet::new()) =>
                {
                    let path = self.stored_path(assignment)?;
                    // A store, props or a hook result notifies its readers.
                    let tracked = path
                        .binding_root()
                        .is_some_and(|root| self.is_source(root, &mut BTreeSet::new()));
                    (!tracked).then_some((assignment, path))
                }
                _ => None,
            })
            .collect();
        if stored.is_empty() {
            return;
        }
        for node in nodes.iter() {
            let value = match node.kind() {
                AstKind::StaticMemberExpression(member) => member.span,
                AstKind::ComputedMemberExpression(member) => member.span,
                _ => continue,
            };
            let Some(path) = self.member_path(node.kind()) else {
                continue;
            };
            let Some((assignment, _)) = stored.iter().find(|(assignment, target)| {
                *target == path && !assignment.left.span().contains_inclusive(value)
            }) else {
                continue;
            };
            let Some(home) = owner(self.semantic, node.id()) else {
                continue;
            };
            let Some(&hook) = self.owners.get(&self.function_key(home)) else {
                continue;
            };
            if self
                .setup_sites(assignment.node_id.get(), home, None)
                .is_empty()
            {
                continue;
            }
            let mut pending = Vec::new();
            if self.is_consumer_read(node.id(), home, hook, None, (0, u32::MAX), &mut pending)
                || self.follow_transfers(home, hook, pending)
            {
                let span = source_span(assignment.span);
                if !diagnostics.iter().any(|d| d.primary_span == Some(span)) {
                    diagnostics.push(mutations::edit_diagnostic(assignment.span, false));
                }
            }
        }
    }

    fn member_path(&self, member: AstKind<'a>) -> Option<StaticAliasPath> {
        let (object, key) = match member {
            AstKind::StaticMemberExpression(m) => (&m.object, m.property.name.to_string()),
            AstKind::ComputedMemberExpression(m) => {
                (&m.object, static_from_entries_key_name(&m.expression)?)
            }
            _ => return None,
        };
        let mut path = static_alias_source_path(self.semantic.scoping(), object)?;
        path.properties.push(key);
        Some(path.canonicalized())
    }
}
