//! Values that setup takes out of the result of a hook or of a local factory.
//!
//! `const cart = useCart(() => rate); const total = cart.total();` runs a function of the result
//! once. A declaration only becomes a derived value when the hook returned an accessor. Any other
//! function or getter of the result can read state, or run a function that the hook received, and
//! then setup keeps a one-time snapshot.
use super::*;
use literal_members::{base, callable, lookup, results_of};

/// Accessors in the results of the hooks that this file calls.
#[derive(Clone, Copy)]
pub(in crate::hir_builder) struct HookResults<'f> {
    /// The calls whose result contains an accessor.
    pub(in crate::hir_builder) calls: &'f BTreeMap<(u32, u32), LocalHookReturnShape>,
    /// The local names of results, and of the accessors that a pattern takes out of them.
    pub(in crate::hir_builder) names: &'f BTreeMap<SymbolId, LocalHookReturnShape>,
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether the call returns an accessor, or an object that contains one. A declaration that
    /// reads such an object is a derived value.
    pub(super) fn returns_accessor(&self, call: &CallExpression<'a>) -> bool {
        let span = source_span(call.span);
        self.containers.contains(&span)
            && (!self.hooks.contains(&span)
                || self
                    .accessors
                    .calls
                    .get(&(call.span.start, call.span.end))
                    .is_some_and(LocalHookReturnShape::has_live_accessor))
    }

    /// Whether the call is a hook that runs once, whatever its setup reads. The compiler repeats a
    /// hook without state of its own, as it does with any other function.
    pub(super) fn runs_once(&self, call: &CallExpression<'a>) -> bool {
        self.setup_only.contains(&(call.span.start, call.span.end))
    }

    /// Whether the pattern that declares `symbol` takes a live value out of the result of `call`.
    pub(super) fn takes_accessor(&self, symbol: SymbolId, call: &CallExpression<'a>) -> bool {
        let span = source_span(call.span);
        if self.hooks.contains(&span) {
            return self.names_accessor(symbol) || self.stays_live(call, &[]);
        }
        self.containers.contains(&span) || callable(self.semantic, &call.callee).is_none()
    }

    /// Whether the result of a hook, or its member `keys`, is an accessor or a store. What a
    /// declaration takes out of it is a derived value.
    fn stays_live(&self, call: &CallExpression<'a>, keys: &[String]) -> bool {
        let shape = self.accessors.calls.get(&(call.span.start, call.span.end));
        shape.is_some_and(|shape| {
            if shape.direct {
                return !shape.function;
            }
            keys.last()
                .is_some_and(|key| shape.members.contains(key) && !shape.functions.contains(key))
        })
    }

    /// Whether `member` belongs to a store that a hook returns in the same expression, as in
    /// `usePosts().loading`. The hook runs once, so nothing reads the member again.
    pub(super) fn reads_called_store(&self, member: &MemberExpression<'a>) -> bool {
        let mut keys = vec![literal_members::member_key(self.semantic, member)];
        let mut object = member.object().get_inner_expression();
        while let Some(member) = object.as_member_expression() {
            keys.push(literal_members::member_key(self.semantic, member));
            object = member.object().get_inner_expression();
        }
        let Expression::CallExpression(call) = object else {
            return false;
        };
        let shape = self.accessors.calls.get(&(call.span.start, call.span.end));
        self.hooks.contains(&source_span(call.span))
            && shape.is_some_and(|shape| {
                if shape.direct {
                    return !shape.value && !shape.function;
                }
                let live = |key: &String| {
                    shape.members.contains(key)
                        && !shape.managed.contains(key)
                        && !shape.functions.contains(key)
                };
                keys.len() > 1 && keys.last().and_then(Option::as_ref).is_some_and(live)
            })
    }

    /// Whether a pattern takes an accessor, and not a function, out of the result of a hook.
    pub(super) fn names_accessor(&self, symbol: SymbolId) -> bool {
        self.accessors
            .names
            .get(&symbol)
            .is_some_and(|shape| !shape.function)
    }

    /// Whether running the member `keys` of the result of `call` may read reactive state. Keys
    /// are stored in reverse order.
    pub(super) fn result_may_read(
        &self,
        call: NodeId,
        keys: &[String],
        kind: PropertyKind,
    ) -> bool {
        let AstKind::CallExpression(call) = self.semantic.nodes().get_node(call).kind() else {
            return false;
        };
        let Some(function) = callable(self.semantic, &call.callee) else {
            return self.outside_hook_reads(call, keys, kind)
                || self.provided_member_may_read(call, keys, kind);
        };
        // A recursive function adds nothing to what its other results do.
        if !self.open_results.borrow_mut().insert(call.node_id()) {
            return false;
        }
        let reads = results_of(function)
            .into_iter()
            .flat_map(alternatives)
            .any(|result| self.member_of_result_may_read(call, function, result, keys, kind));
        self.open_results.borrow_mut().remove(&call.node_id());
        reads
    }

    fn member_of_result_may_read(
        &self,
        call: &'a CallExpression<'a>,
        function: AstKind<'a>,
        result: &'a Expression<'a>,
        keys: &[String],
        kind: PropertyKind,
    ) -> bool {
        self.member_may_read_state(result, keys, kind, &BTreeSet::new())
            .unwrap_or_else(|| {
                // The compiler does not find the function. It is one of those in the hook, or it
                // uses what the hook received.
                kind == PropertyKind::Init
                    && !result.is_literal()
                    && !result.is_undefined()
                    && (self.holds_reader(function.span())
                        || self.receives_readers(&call.arguments))
            })
    }

    /// Whether running the member `keys` of `value` may read state that can change without the
    /// `inputs` of the value. `None` when the compiler does not find the member.
    pub(super) fn member_may_read_state(
        &self,
        value: &'a Expression<'a>,
        keys: &[String],
        kind: PropertyKind,
        inputs: &BTreeSet<SymbolId>,
    ) -> Option<bool> {
        let member = if keys.is_empty() {
            (kind == PropertyKind::Init).then_some(value)
        } else {
            lookup(self.semantic, value, keys.to_vec(), kind, false)
        };
        match member {
            Some(member) => Some(
                alternatives(member)
                    .into_iter()
                    .any(|member| self.answer_may_read(member, inputs)),
            ),
            None => self.origin_may_read(value, keys.to_vec(), kind),
        }
    }

    /// Whether the function `answer`, which belongs to the result of a call, reads state, or runs
    /// a function that the call received and that reads state.
    fn answer_may_read(&self, answer: &'a Expression<'a>, inputs: &BTreeSet<SymbolId>) -> bool {
        let Some(function) = callable(self.semantic, answer) else {
            return self.may_hold_reader(answer)
                || self.primitive_may_read(answer, &[], PropertyKind::Init)
                || self.origin_may_read(answer, Vec::new(), PropertyKind::Init) == Some(true);
        };
        let mut inputs = inputs.clone();
        implicit_reads::getter_reads(self.semantic, self.aliases, &self.roots, answer)
            .into_iter()
            .any(|symbol| {
                self.can_change(symbol)
                    && !self.changes_with(symbol, &mut inputs, &mut BTreeSet::new())
            })
            || self.opaque_body(function)
    }

    /// Whether the call gives a function that reads state to a hook of another file, or returns a
    /// reader function declared in module metadata.
    fn outside_hook_reads(
        &self,
        call: &'a CallExpression<'a>,
        keys: &[String],
        kind: PropertyKind,
    ) -> bool {
        if self.stays_live(call, keys) {
            return false;
        }
        if self.is_reader_member(call, keys) {
            // Destructuring takes the function itself. Only a call runs its body.
            return kind == PropertyKind::Init;
        }
        self.hooks.contains(&source_span(call.span)) && self.receives_readers(&call.arguments)
    }

    fn is_reader_member(&self, call: &CallExpression<'a>, keys: &[String]) -> bool {
        self.accessors
            .calls
            .get(&(call.span.start, call.span.end))
            .is_some_and(|shape| {
                if keys.is_empty() {
                    shape.direct && shape.function
                } else {
                    keys.last().is_some_and(|key| shape.functions.contains(key))
                }
            })
    }

    pub(super) fn receives_readers(&self, arguments: &'a [Argument<'a>]) -> bool {
        arguments
            .iter()
            .any(|argument| self.answers_with_state(argument))
    }

    /// Whether the declaration only takes members out of the result of a hook of another file, as
    /// in `const { register } = useForm(() => defaults)`. They can be functions, which read state
    /// again in every call.
    pub(super) fn takes_member_of_outside_hook(
        &self,
        declarator: &VariableDeclarator<'a>,
        init: &Expression<'a>,
    ) -> bool {
        let mut keys = Vec::new();
        let source = base(self.semantic, init, &mut keys, &mut BTreeMap::new());
        let Some(Expression::CallExpression(call)) = source else {
            return false;
        };
        (!keys.is_empty() || !declarator.id.is_binding_identifier())
            && self.hooks.contains(&source_span(call.span))
            && callable(self.semantic, &call.callee).is_none()
    }
}

/// The values between which a conditional or logical expression chooses.
pub(super) fn alternatives<'r, 'a>(value: &'r Expression<'a>) -> Vec<&'r Expression<'a>> {
    match value.get_inner_expression() {
        Expression::ConditionalExpression(choice) => [&choice.consequent, &choice.alternate]
            .into_iter()
            .flat_map(alternatives)
            .collect(),
        Expression::LogicalExpression(choice) => [&choice.left, &choice.right]
            .into_iter()
            .flat_map(alternatives)
            .collect(),
        value => vec![value],
    }
}
