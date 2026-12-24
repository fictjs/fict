//! State that an effect or memo reads only after it finished: in a callback that runs later, or
//! after an `await`. Selector comparisons and functions passed as request data are untracked too.
//!
//! `$effect(() => { setTimeout(() => save(draft), 500) })` does not run again when `draft`
//! changes, because the runtime tracks what the effect reads while it runs. A listener or an
//! interval is different: it runs again by itself and then reads the current value.
use super::*;
use invocation::owner;
use literal_members::{callable, outer};

/// Global functions that run their callback once, after the current code.
const DEFERRING: [&str; 5] = [
    "queueMicrotask",
    "requestAnimationFrame",
    "requestIdleCallback",
    "setImmediate",
    "setTimeout",
];
/// Global objects that own the standard functions, or name the global object itself.
const GLOBALS: [&str; 3] = ["globalThis", "self", "window"];

/// Reads of state that do not make an effect or memo run again.
pub(in super::super) struct LateRead {
    pub(in super::super) span: Span,
    /// The state, as this file names it.
    pub(in super::super) names: Vec<String>,
    pub(in super::super) place: LatePlace,
}

/// Where a late read is.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(in super::super) enum LatePlace {
    /// In a callback, which the span covers.
    #[default]
    Callback,
    /// After an `await`.
    Continuation,
    /// In the comparison function of `createSelector`.
    Comparison,
    /// In a function passed as data to a resource whose result the caller uses.
    Request,
    /// Behind a check for the element of this ref, which is not always rendered.
    Element(SymbolId),
    /// The same in an effect that setup runs before it creates the element.
    Unmounted(SymbolId),
}

/// A piece of state: a symbol, and the member that is read when each member changes by itself.
type State = (SymbolId, Option<String>);

fn covers(known: &BTreeSet<State>, (symbol, member): &State) -> bool {
    known.iter().any(|(other, name)| {
        other == symbol && (name == member || name.is_none() || member.is_none())
    })
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn late_reads(&self) -> Vec<LateRead> {
        let mut found = BTreeMap::<_, (LatePlace, BTreeSet<State>)>::new();
        for node in self.semantic.nodes().iter() {
            let AstKind::CallExpression(call) = node.kind() else {
                continue;
            };
            if let [source, comparison, ..] = call.arguments.as_slice()
                && let (Some(source), Some(comparison)) =
                    (source.as_expression(), comparison.as_expression())
                && self.host(call) == Some(runtime_callbacks::RuntimeCallbackHost::Selector)
            {
                let known = self.state_read_by(source, true);
                let read = self.state_read_by(comparison, false);
                let missing = read.into_iter().filter(|state| !covers(&known, state));
                let span = comparison.span();
                found.insert(
                    (span.start, span.end),
                    (LatePlace::Comparison, missing.collect()),
                );
            }
            if let Some(input) = self.request_argument(call)
                && !self.discarded(node.id())
                && !self.only_acts(input)
            {
                let read = self.state_read_by(input, false);
                if !read.is_empty() && !self.marked_before(input) {
                    let missing = self.missing_request_reads(call, read);
                    let span = input.span();
                    found.insert((span.start, span.end), (LatePlace::Request, missing));
                }
            }
            let callbacks = self.deferred_callbacks(call);
            let mut callbacks = callbacks
                .iter()
                .filter_map(Argument::as_expression)
                .filter(|callback| self.holds_reader(callback.span()))
                .peekable();
            if callbacks.peek().is_none() {
                continue;
            }
            let tracked = self.tracking_callbacks(node.id());
            for callback in callbacks {
                let read = self.state_read_by(callback, false);
                for tracked in &tracked {
                    let known = self.state_read_by(tracked, true);
                    let missing = read.iter().filter(|state| !covers(&known, state));
                    let span = callback.span();
                    let entry = found.entry((span.start, span.end)).or_default();
                    entry.1.extend(missing.cloned());
                }
            }
        }
        // A helper may run before suspension in one effect and only after it
        // in another. Check each tracked callback with and without its continuation.
        if !self.awaits().is_empty() {
            for callback in self.tracked_bodies().values() {
                let early = self.read_sites(callback, true);
                let all = self.read_sites(callback, false);
                if all.is_subset(&early) {
                    continue;
                }
                let known = self.states_at(early.iter().copied());
                for &(symbol, node) in all.difference(&early) {
                    let span = self.semantic.nodes().get_node(node).kind().span();
                    let state = self.states_at([(symbol, node)]);
                    let missing = state.into_iter().filter(|state| !covers(&known, state));
                    let entry = found.entry((span.start, span.end)).or_default();
                    entry.0 = LatePlace::Continuation;
                    entry.1.extend(missing);
                }
            }
        }
        found
            .into_iter()
            .filter(|(_, (_, state))| !state.is_empty())
            .map(|((start, end), (place, state))| LateRead {
                span: Span::new(start, end),
                names: self.state_names(state),
                place,
            })
            .chain(self.missing_elements())
            .collect()
    }

    /// An early return on `view.loading` also consumes the request.
    pub(super) fn keeps_request_function(&self, node: NodeId) -> bool {
        if !self.requests.is_empty()
            && let AstKind::IdentifierReference(id) = self.semantic.nodes().get_node(node).kind()
            && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            && let AstKind::VariableDeclarator(decl) =
                self.semantic.symbol_declaration(symbol).kind()
            && let Some(Expression::CallExpression(call)) =
                decl.init.as_ref().map(Expression::get_inner_expression)
        {
            return self
                .request_argument(call)
                .is_some_and(|input| callable(self.semantic, input).is_some());
        }
        false
    }

    /// `reactive(get)` marks the function itself, even if setup discards
    /// the return value and passes `get` to `read` afterwards.
    fn marked_before(&self, input: &Expression<'a>) -> bool {
        let Expression::Identifier(id) = input.get_inner_expression() else {
            return false;
        };
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        let Some(home) = owner(self.semantic, input.node_id()) else {
            return false;
        };
        self.semantic.symbol_references(symbol).any(|reference| {
            let (value, AstKind::CallExpression(call)) = outer(self.semantic, reference.node_id())
            else {
                return false;
            };
            call.span.end <= id.span.start
                && call.callee.node_id() != value
                && factory_callbacks::marks_getter(
                    self.semantic.scoping(),
                    self.aliases,
                    self.imports,
                    call,
                )
                && self.is_unconditional_setup(call.node_id(), home)
        })
    }

    /// A request passes a plain function to its fetcher as data. A setup
    /// result can go stale if a reactive consumer uses it. An enclosing
    /// computation may already read the same state synchronously.
    fn missing_request_reads(
        &self,
        call: &CallExpression<'a>,
        read: BTreeSet<State>,
    ) -> BTreeSet<State> {
        let site = call.node_id();
        if let Some((home, hook)) = self.setup_owner(site) {
            let consumed = self.find_stale(hook, || {
                let mut pending = Vec::new();
                (self.is_consumer_read(
                    site,
                    home,
                    hook,
                    None,
                    (call.span.start, u32::MAX),
                    &mut pending,
                ) || self.follow_transfers(home, hook, pending))
                .then_some(())
            });
            return if consumed.is_some() {
                read
            } else {
                BTreeSet::new()
            };
        }
        let mut missing = BTreeSet::new();
        for tracked in self.tracking_callbacks(site) {
            let known = self.state_read_by(tracked, true);
            missing.extend(read.iter().filter(|state| !covers(&known, state)).cloned());
        }
        missing
    }

    pub(super) fn state_names(&self, state: BTreeSet<State>) -> Vec<String> {
        state
            .into_iter()
            .map(|(symbol, member)| {
                let name = self.semantic.scoping().symbol_name(symbol);
                member.map_or_else(|| name.to_owned(), |member| format!("{name}.{member}"))
            })
            .collect()
    }

    /// The arguments that `call` runs once, after the current code finished.
    pub(super) fn deferred_callbacks<'r>(
        &self,
        call: &'r CallExpression<'a>,
    ) -> &'r [Argument<'a>] {
        let count = if let Some(member) = call.callee.get_member_expr()
            && matches!(
                member.static_property_name(),
                Some("then" | "catch" | "finally")
            ) {
            2
        } else {
            let path = static_alias_source_path(self.semantic.scoping(), &call.callee);
            let Some(path) = path.map(|path| self.aliases.resolve(&path)) else {
                return &[];
            };
            let StaticAliasRoot::UnresolvedGlobal(root) = &path.root else {
                return &[];
            };
            let deferring = match path.properties.as_slice() {
                [] => DEFERRING.contains(&root.as_str()),
                [name] if GLOBALS.contains(&root.as_str()) => DEFERRING.contains(&name.as_str()),
                [name] => root == "process" && name == "nextTick",
                _ => false,
            };
            usize::from(deferring)
        };
        &call.arguments[..count.min(call.arguments.len())]
    }

    fn host(&self, call: &CallExpression<'a>) -> Option<runtime_callbacks::RuntimeCallbackHost> {
        self.imports
            .host(self.semantic.scoping(), self.aliases, &call.callee)
    }

    /// Whether the call runs its first argument again when the state that it read changes.
    fn tracks_callback(&self, call: &CallExpression<'a>) -> bool {
        self.tracked_calls.contains(&source_span(call.span))
            || matches!(
                self.host(call),
                Some(
                    runtime_callbacks::RuntimeCallbackHost::Computation
                        | runtime_callbacks::RuntimeCallbackHost::AsyncComputation
                        | runtime_callbacks::RuntimeCallbackHost::Selector
                )
            )
    }

    fn tracked_bodies(&self) -> &BTreeMap<NodeId, &'a Expression<'a>> {
        self.tracked_bodies.get_or_init(|| {
            self.semantic
                .nodes()
                .iter()
                .filter_map(|node| {
                    let AstKind::CallExpression(call) = node.kind() else {
                        return None;
                    };
                    let callback = call.arguments.first()?.as_expression()?;
                    if !self.tracks_callback(call) {
                        return None;
                    }
                    Some((callable(self.semantic, callback)?.node_id(), callback))
                })
                .collect()
        })
    }

    /// The effect and memo callbacks that run `node`, before or after an `await`.
    pub(super) fn tracking_callbacks(&self, node: NodeId) -> Vec<&'a Expression<'a>> {
        let mut found = Vec::new();
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        while let Some(node) = pending.pop() {
            let Some(function) = owner(self.semantic, node) else {
                continue;
            };
            if !seen.insert(function) {
                continue;
            }
            if let Some(&callback) = self.tracked_bodies().get(&function) {
                found.push(callback);
            }
            let calls = self.calls_of(function);
            pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
        }
        found
    }

    /// The state that running `function` reads, or with `tracked` only what it reads before an
    /// `await` suspends it.
    pub(super) fn state_read_by(
        &self,
        function: &Expression<'a>,
        tracked: bool,
    ) -> BTreeSet<State> {
        self.states_at(self.read_sites(function, tracked))
    }

    fn read_sites(&self, function: &Expression<'a>, tracked: bool) -> BTreeSet<(SymbolId, NodeId)> {
        let Some(body) = callable(self.semantic, function) else {
            return BTreeSet::new();
        };
        let skip = |node| {
            tracked
                && !self.awaits().is_empty()
                && owner(self.semantic, node)
                    .is_some_and(|function| self.suspended_before(function, node))
        };
        implicit_reads::body_read_sites(self.semantic, self.aliases, &self.roots, body, &skip)
            .into_iter()
            .filter(|&(symbol, node)| self.can_change(symbol) && self.needs_value(symbol, node))
            .collect()
    }

    fn states_at(&self, reads: impl IntoIterator<Item = (SymbolId, NodeId)>) -> BTreeSet<State> {
        self.state_behind(
            reads
                .into_iter()
                .map(|(symbol, node)| (symbol, self.member(symbol, node)))
                .collect(),
        )
    }

    /// The state that decides the given values. A derived value changes only with its inputs.
    fn state_behind(&self, values: BTreeSet<State>) -> BTreeSet<State> {
        let mut pending: Vec<_> = values.into_iter().collect();
        let mut seen = BTreeSet::new();
        let mut state = BTreeSet::new();
        while let Some(value) = pending.pop() {
            if !seen.insert(value.clone()) {
                continue;
            }
            let symbol = value.0;
            let init = match self.semantic.symbol_declaration(symbol).kind() {
                AstKind::VariableDeclarator(declarator)
                    if !self.state.contains(&symbol)
                        && declarator.kind == VariableDeclarationKind::Const =>
                {
                    declarator.init.as_ref()
                }
                _ => None,
            };
            let inputs = init.map(|init| self.inputs(init)).unwrap_or_default();
            if inputs.is_empty() {
                state.insert(value);
            } else {
                pending.extend(inputs);
            }
        }
        state
    }

    fn inputs(&self, init: &Expression<'a>) -> Vec<State> {
        let nodes = self.semantic.nodes();
        implicit_reads::lexical_reads(self.semantic, self.aliases, &self.roots, init, true)
            .into_iter()
            .filter(|&symbol| self.can_change(symbol))
            .flat_map(|symbol| {
                let mut members: Vec<_> = self
                    .semantic
                    .symbol_references(symbol)
                    .map(|reference| reference.node_id())
                    .filter(|&node| {
                        let read = nodes.get_node(node).kind().span();
                        init.span().contains_inclusive(read)
                    })
                    .map(|node| self.member(symbol, node))
                    .collect();
                if members.is_empty() {
                    members.push(None);
                }
                members.into_iter().map(move |member| (symbol, member))
            })
            .collect()
    }

    /// The member that the reference reads, if each member of `symbol` changes by itself, as in
    /// props and stores. A `$state` value changes as a whole.
    fn member(&self, symbol: SymbolId, node: NodeId) -> Option<String> {
        if self.state.contains(&symbol) {
            return None;
        }
        match outer(self.semantic, node) {
            (value, AstKind::StaticMemberExpression(member))
                if member.object.node_id() == value =>
            {
                Some(member.property.name.to_string())
            }
            _ => None,
        }
    }

    /// Whether a change of the value read at `node` matters. It does not when the code only
    /// computes the next value of the same state, or calls a function that it received: a timer
    /// that runs `props.onClose()` calls the current handler.
    fn needs_value(&self, symbol: SymbolId, node: NodeId) -> bool {
        !self.updates_itself(symbol, node) && !self.runs_received_function(symbol, node)
    }

    fn runs_received_function(&self, symbol: SymbolId, node: NodeId) -> bool {
        // Props and what a hook returned: `onClose` and `api`, or `props.onClose` and `api.save`.
        let pattern = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::FormalParameter(parameter) => &parameter.pattern,
            AstKind::VariableDeclarator(declarator)
                if matches!(
                    declarator.init.as_ref().map(Expression::get_inner_expression),
                    Some(Expression::CallExpression(call))
                        if self.hooks.contains(&source_span(call.span))
                ) =>
            {
                &declarator.id
            }
            _ => return false,
        };
        let (mut value, mut parent) = outer(self.semantic, node);
        if matches!(pattern, BindingPattern::BindingIdentifier(_))
            && let AstKind::StaticMemberExpression(member) = parent
            && member.object.node_id() == value
            && !fict_hir::is_builtin_read_method(&member.property.name)
        {
            (value, parent) = outer(self.semantic, parent.node_id());
        }
        matches!(parent, AstKind::CallExpression(call) if call.callee.node_id() == value)
    }

    fn suspended_before(&self, function: NodeId, node: NodeId) -> bool {
        self.awaits()
            .get(&function)
            .is_some_and(|awaits| awaits.iter().any(|&point| self.precedes(point, node)))
    }

    /// Whether an `await` always suspends the code before it reaches `node`.
    pub(super) fn follows_await(&self, node: NodeId, seen: &mut BTreeSet<NodeId>) -> bool {
        let Some(function) = owner(self.semantic, node) else {
            return false;
        };
        if !seen.insert(function) {
            return false;
        }
        if self.suspended_before(function, node) {
            return true;
        }
        // `rows.filter(row => row.name === query)` after the `await`
        let calls = self.calls_of(function);
        !calls.is_empty()
            && calls
                .iter()
                .all(|(call, _)| self.follows_await(call.node_id(), seen))
    }

    /// The expressions and loops of each function that suspend it.
    fn awaits(&self) -> &BTreeMap<NodeId, Vec<NodeId>> {
        self.awaits.get_or_init(|| {
            let mut awaits = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                let suspends = match node.kind() {
                    AstKind::AwaitExpression(_) => true,
                    AstKind::ForOfStatement(each) => each.r#await,
                    _ => false,
                };
                if suspends && let Some(function) = owner(self.semantic, node.id()) {
                    awaits.entry(function).or_default().push(node.id());
                }
            }
            awaits
        })
    }

    /// Whether every run of `node` comes after `point` of the same function.
    fn precedes(&self, point: NodeId, node: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let read = nodes.get_node(node).kind().span();
        let after = match nodes.get_node(point).kind() {
            AstKind::ForOfStatement(each) => each.right.span().end,
            kind => kind.span().end,
        };
        if read.start < after {
            return false;
        }
        let mut child = nodes.get_node(point).kind().span();
        for ancestor in nodes.ancestors(point) {
            let kind = ancestor.kind();
            if kind.is_function_like() {
                break;
            }
            // Code that may not run suspends only what follows it in the same branch.
            let optional = match kind {
                AstKind::IfStatement(branch) if !branch.test.span().contains_inclusive(child) => {
                    child
                }
                AstKind::ConditionalExpression(choice)
                    if !choice.test.span().contains_inclusive(child) =>
                {
                    child
                }
                AstKind::LogicalExpression(logical)
                    if logical.right.span().contains_inclusive(child) =>
                {
                    child
                }
                AstKind::SwitchCase(_) | AstKind::CatchClause(_) => kind.span(),
                AstKind::WhileStatement(each) => each.body.span(),
                AstKind::ForStatement(each) => each.body.span(),
                AstKind::ForInStatement(each) => each.body.span(),
                AstKind::ForOfStatement(each) => each.body.span(),
                _ => read,
            };
            if optional.contains_inclusive(child) && !optional.contains_inclusive(read) {
                return false;
            }
            child = kind.span();
        }
        true
    }

    /// Whether the read at `node` only computes the next value of the same symbol, as in
    /// `count++` and `rows = [...rows, row]`.
    pub(super) fn updates_itself(&self, symbol: SymbolId, node: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                AstKind::UpdateExpression(_) => return true,
                AstKind::AssignmentExpression(assignment) => {
                    let target = direct_assignment_target_identifier(&assignment.left)
                        .and_then(|id| identifier_symbol(self.semantic.scoping(), id));
                    if target == Some(symbol) {
                        return true;
                    }
                }
                AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_) => {}
                kind if kind.is_statement() || kind.is_function_like() => return false,
                _ => {}
            }
        }
        false
    }
}
