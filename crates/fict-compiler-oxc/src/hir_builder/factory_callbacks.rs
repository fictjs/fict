//! Callback contracts of intact values returned by known runtime factories.

use super::*;
use fict_hir::{RuntimeBindingFact, RuntimeBindingKind};
use oxc::ast::ast::Argument;
use oxc::syntax::node::NodeId;
use runtime_callbacks::{RuntimeCallbackHost, RuntimeImports};

#[derive(Default)]
pub(super) struct FactoryCallbacks {
    hosts: BTreeMap<StaticAliasPath, RuntimeCallbackHost>,
    /// Local constant names such as `const field = "read"`.
    read_names: BTreeSet<SymbolId>,
    runtime_paths: BTreeMap<StaticAliasPath, RuntimeBindingKind>,
    module_bindings: BTreeMap<SymbolId, RuntimeBindingKind>,
    signal_receivers: BTreeMap<StaticAliasPath, StateReceiverKind>,
    /// Only getters owned by intact resources may suppress closure escape diagnostics.
    pub(super) owned_resource_getters: BTreeSet<(u32, u32)>,
}

impl FactoryCallbacks {
    /// Return the proven callback contracts separately from all marked inputs.
    /// A prop can supply a resource whose ownership we cannot verify here.
    pub(super) fn collect<'a>(
        program: &Program<'a>,
        semantic: &Semantic<'a>,
        aliases: &StaticHookAliases,
        imports: &RuntimeImports,
        exports: &[ModuleExport],
    ) -> (Self, BTreeSet<(u32, u32)>) {
        let scoping = semantic.scoping();
        let (exposed, external) = factory_exposure::collect(program, scoping, aliases, exports);
        let mut declarations = FactoryDeclarations {
            scoping,
            aliases,
            imports,
            exposed,
            external,
            facts: Self::default(),
        };
        for root in imports.resource_handles() {
            let path = root.with_property("read".to_owned());
            if aliases.path_is_intact(&path) {
                declarations
                    .facts
                    .hosts
                    .insert(path, RuntimeCallbackHost::ResourceRead);
            }
        }
        declarations.visit_program(program);
        let mut writes = SignalWrites {
            scoping,
            aliases,
            imports,
            receivers: &mut declarations.facts.signal_receivers,
        };
        writes.visit_program(program);
        let mut getters = ResourceGetters {
            semantic,
            aliases,
            imports,
            facts: &declarations.facts,
            marked: BTreeSet::new(),
            owned: BTreeSet::new(),
            inputs: BTreeSet::new(),
        };
        getters.visit_program(program);
        let ResourceGetters { owned, inputs, .. } = getters;
        declarations.facts.owned_resource_getters = owned;
        (declarations.facts, inputs)
    }

    pub(super) fn bindings(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        bindings: &[FrontendBinding],
        mapping: &BTreeMap<SymbolId, BindingId>,
    ) -> Vec<RuntimeBindingFact> {
        let mut facts = Vec::new();
        for binding in bindings {
            let symbol = SymbolId::from_usize(binding.id.as_usize());
            if !matches!(
                binding.kind,
                FrontendBindingKind::Const | FrontendBindingKind::Let | FrontendBindingKind::Var
            ) || scoping.symbol_is_mutated(symbol)
            {
                continue;
            }
            let raw = StaticAliasPath::root(symbol);
            let resolved = aliases.resolve(&raw);
            let intact = !raw.element_wildcard
                && !resolved.element_wildcard
                && aliases.path_is_intact(&raw)
                && aliases.path_is_intact(&resolved);
            // Property writes invalidate an alias path but preserve the factory result itself.
            let kind = intact
                .then(|| {
                    self.runtime_paths
                        .get(&resolved)
                        .or_else(|| self.runtime_paths.get(&raw))
                })
                .flatten()
                .or_else(|| self.module_bindings.get(&symbol));
            if let Some(kind) = kind
                && let Some(binding) = mapping.get(&symbol)
            {
                facts.push(RuntimeBindingFact {
                    binding: *binding,
                    kind: *kind,
                });
            }
        }
        facts.sort_unstable();
        facts
    }

    pub(super) fn has_signals(&self) -> bool {
        !self.signal_receivers.is_empty()
    }

    pub(super) fn host(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        callee: &Expression<'_>,
    ) -> Option<RuntimeCallbackHost> {
        self.resolve_host(scoping, aliases, callee)
            .map(|(_, host)| host)
    }

    fn resolve_host(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        callee: &Expression<'_>,
    ) -> Option<(StaticAliasPath, RuntimeCallbackHost)> {
        // Optional access and constant computed keys are only a proof for
        // resource reads. Leave the general alias and factory rules alone.
        let path = static_alias_source_path(scoping, callee);
        let requires_resource_read = path.is_none();
        let raw = path.or_else(|| {
            let receiver = self.read_receiver(scoping, callee)?;
            Some(static_alias_source_path(scoping, receiver)?.with_property("read".to_owned()))
        })?;
        let resolved = aliases.resolve(&raw);
        if raw.element_wildcard
            || resolved.element_wildcard
            || !aliases.path_is_intact(&raw)
            || !aliases.path_is_intact(&resolved)
        {
            return None;
        }
        let host = *self.hosts.get(&resolved).or_else(|| self.hosts.get(&raw))?;
        (!requires_resource_read || host == RuntimeCallbackHost::ResourceRead)
            .then_some((raw, host))
    }

    fn read_receiver<'e, 'a>(
        &self,
        scoping: &Scoping,
        callee: &'e Expression<'a>,
    ) -> Option<&'e Expression<'a>> {
        let member = callee.get_inner_expression().as_member_expression()?;
        let named = match member {
            MemberExpression::ComputedMemberExpression(access) => {
                match access.expression.get_inner_expression() {
                    Expression::Identifier(id) => identifier_symbol(scoping, id)
                        .is_some_and(|symbol| self.read_names.contains(&symbol)),
                    key => read_name(key),
                }
            }
            _ => member.static_property_name() == Some("read"),
        };
        named.then(|| member.object())
    }
}

fn read_name(value: &Expression<'_>) -> bool {
    match value.get_inner_expression() {
        Expression::StringLiteral(key) => key.value == "read",
        Expression::TemplateLiteral(template) => {
            template.single_quasi().is_some_and(|name| name == "read")
        }
        _ => false,
    }
}

struct FactoryDeclarations<'a> {
    scoping: &'a Scoping,
    aliases: &'a StaticHookAliases,
    imports: &'a RuntimeImports,
    exposed: BTreeSet<StaticAliasPath>,
    external: BTreeSet<StaticAliasPath>,
    facts: FactoryCallbacks,
}

impl FactoryDeclarations<'_> {
    fn path(
        &self,
        pattern: &BindingPattern<'_>,
        property: Option<&str>,
    ) -> Option<StaticAliasPath> {
        let BindingPattern::BindingIdentifier(binding) = pattern else {
            return None;
        };
        let symbol = binding.symbol_id.get()?;
        if self.scoping.symbol_is_mutated(symbol) {
            return None;
        }
        let mut path = StaticAliasPath::root(symbol);
        if property.is_some() && self.exposed.iter().any(|exposed| path.starts_with(exposed)) {
            return None;
        }
        if let Some(property) = property {
            path = path.with_property(property.to_owned());
        }
        self.aliases.path_is_intact(&path).then_some(path)
    }

    fn register(
        &mut self,
        pattern: &BindingPattern<'_>,
        property: Option<&str>,
        host: RuntimeCallbackHost,
    ) {
        let Some(path) = self.path(pattern, property) else {
            return;
        };
        self.facts.hosts.insert(self.aliases.resolve(&path), host);
        self.facts.hosts.insert(path.clone(), host);
        self.facts
            .runtime_paths
            .insert(self.aliases.resolve(&path), RuntimeBindingKind::Stable);
        self.facts
            .runtime_paths
            .insert(path, RuntimeBindingKind::Stable);
    }

    fn reactive(&mut self, pattern: &BindingPattern<'_>, property: Option<&str>) {
        let Some(path) = self.path(pattern, property) else {
            return;
        };
        self.facts
            .runtime_paths
            .insert(self.aliases.resolve(&path), RuntimeBindingKind::Accessor);
        self.facts
            .runtime_paths
            .insert(path.clone(), RuntimeBindingKind::Accessor);
        if property.is_some()
            && let Some(root) = path.binding_root()
        {
            self.facts
                .runtime_paths
                .insert(StaticAliasPath::root(root), RuntimeBindingKind::Container);
        }
    }
}

impl<'a> Visit<'a> for FactoryDeclarations<'_> {
    fn visit_variable_declaration(&mut self, declaration: &VariableDeclaration<'a>) {
        if matches!(
            declaration.kind,
            VariableDeclarationKind::Const
                | VariableDeclarationKind::Let
                | VariableDeclarationKind::Var
        ) {
            for declarator in &declaration.declarations {
                if declaration.kind == VariableDeclarationKind::Const
                    && declarator.init.as_ref().is_some_and(read_name)
                    && let BindingPattern::BindingIdentifier(binding) = &declarator.id
                    && let Some(symbol) = binding.symbol_id.get()
                    && !self.scoping.symbol_is_mutated(symbol)
                {
                    self.facts.read_names.insert(symbol);
                }
                let Some(Expression::CallExpression(call)) = declarator
                    .init
                    .as_ref()
                    .map(Expression::get_inner_expression)
                else {
                    continue;
                };
                if call.optional {
                    continue;
                }
                let Some((source, name)) =
                    self.imports
                        .resolve(self.scoping, self.aliases, &call.callee)
                else {
                    continue;
                };
                // Captures have no initializer in the consuming function. Carry the same
                // dependency fact into every reader without changing manual accessor calls.
                if is_fict_runtime_source(source)
                    && let BindingPattern::BindingIdentifier(identifier) = &declarator.id
                    && let Some(symbol) = identifier.symbol_id.get()
                    && self.scoping.symbol_scope_id(symbol) == self.scoping.root_scope_id()
                {
                    let kind = match name.as_str() {
                        "$store" | "createStore" => Some(RuntimeBindingKind::Container),
                        "createSignal" | "signal" | "createMemo" | "$memo" | "createAsyncMemo"
                        | "$async" | "createSelector" => Some(RuntimeBindingKind::Accessor),
                        _ => None,
                    };
                    if let Some(kind) = kind {
                        self.facts.module_bindings.insert(symbol, kind);
                        self.facts
                            .runtime_paths
                            .insert(StaticAliasPath::root(symbol), kind);
                    }
                }
                if name == "resource" && matches!(source, "fict" | "fict/plus") {
                    self.register(
                        &declarator.id,
                        Some("read"),
                        RuntimeCallbackHost::ResourceRead,
                    );
                    if let Some(root) = self.path(&declarator.id, None) {
                        let read = root.clone().with_property("read".to_owned());
                        if self.aliases.path_is_intact(&read) && !self.external.contains(&root) {
                            self.facts
                                .runtime_paths
                                .insert(root.clone(), RuntimeBindingKind::ResourceHandle);
                            self.facts
                                .hosts
                                .insert(read, RuntimeCallbackHost::ResourceRead);
                        }
                    }
                } else if name == "createSelector"
                    && matches!(
                        source,
                        "fict"
                            | "fict/advanced"
                            | "fict/internal"
                            | "@fictjs/runtime/advanced"
                            | "@fictjs/runtime/internal"
                    )
                    && call.arguments.len() == 1
                    && call.arguments[0].as_expression().is_some()
                {
                    // The default comparator compares keys by identity. A custom
                    // predicate can pass a key to arbitrary user code.
                    self.register(&declarator.id, None, RuntimeCallbackHost::SelectorKey);
                    if let Some(path) = self.path(&declarator.id, None) {
                        self.facts
                            .runtime_paths
                            .insert(self.aliases.resolve(&path), RuntimeBindingKind::Selector);
                        self.facts
                            .runtime_paths
                            .insert(path, RuntimeBindingKind::Selector);
                    }
                } else if matches!(name.as_str(), "createSignal" | "signal")
                    && matches!(
                        source,
                        "fict/advanced"
                            | "fict/internal"
                            | "@fictjs/runtime/advanced"
                            | "@fictjs/runtime/internal"
                    )
                {
                    self.reactive(&declarator.id, None);
                    if let Some(path) = self.path(&declarator.id, None) {
                        self.facts
                            .hosts
                            .insert(self.aliases.resolve(&path), RuntimeCallbackHost::Signal);
                        let receiver = call
                            .type_arguments
                            .as_ref()
                            .and_then(|types| types.params.first())
                            .and_then(|ty| classify_state_receiver_type(self.scoping, ty))
                            .or_else(|| {
                                call.arguments
                                    .first()
                                    .and_then(Argument::as_expression)
                                    .map(|value| {
                                        classify_state_receiver_expression(self.scoping, value)
                                    })
                            })
                            .unwrap_or(StateReceiverKind::Unknown);
                        self.facts
                            .signal_receivers
                            .insert(self.aliases.resolve(&path), receiver);
                    }
                } else if matches!(source, "fict" | "@fictjs/runtime")
                    && matches!(name.as_str(), "prop" | "useDeferredValue")
                {
                    self.reactive(&declarator.id, None);
                } else if matches!(source, "fict" | "@fictjs/runtime") && name == "mergeProps" {
                    if let Some(path) = self.path(&declarator.id, None) {
                        self.facts
                            .runtime_paths
                            .insert(self.aliases.resolve(&path), RuntimeBindingKind::Container);
                        self.facts
                            .runtime_paths
                            .insert(path, RuntimeBindingKind::Container);
                    }
                } else if name == "useTransition" && matches!(source, "fict" | "@fictjs/runtime") {
                    self.register(&declarator.id, Some("1"), RuntimeCallbackHost::Managed);
                    self.reactive(&declarator.id, Some("0"));
                    // Destructuring calls the array iterator. A modified prototype cannot
                    // certify which value becomes the second binding.
                    if let BindingPattern::ArrayPattern(pattern) = &declarator.id
                        && pattern.rest.is_none()
                        && self.aliases.path_is_intact(
                            &StaticAliasPath::unresolved_global("Array".to_owned())
                                .with_property("prototype".to_owned()),
                        )
                    {
                        if let Some(Some(start)) = pattern.elements.get(1) {
                            self.register(start, None, RuntimeCallbackHost::Managed);
                        }
                        if let Some(Some(pending)) = pattern.elements.first() {
                            self.reactive(pending, None);
                        }
                    }
                }
            }
        }
        walk_variable_declaration(self, declaration);
    }
}

struct ResourceGetters<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    imports: &'s RuntimeImports,
    facts: &'s FactoryCallbacks,
    /// The enclosing function and the local function already marked in its body.
    marked: BTreeSet<(NodeId, NodeId)>,
    owned: BTreeSet<(u32, u32)>,
    inputs: BTreeSet<(u32, u32)>,
}

/// A call of the runtime marker, including an import alias.
fn marks_getter(
    scoping: &Scoping,
    aliases: &StaticHookAliases,
    imports: &RuntimeImports,
    call: &CallExpression<'_>,
) -> bool {
    !call.optional
        && call.arguments.len() == 1
        && call.arguments[0].as_expression().is_some()
        && imports
            .resolve(scoping, aliases, &call.callee)
            .is_some_and(|(source, name)| {
                name == "reactive" && matches!(source, "fict/advanced" | "@fictjs/runtime/advanced")
            })
}

impl<'a> ResourceGetters<'_, 'a> {
    fn record(&mut self, call: &CallExpression<'a>, input: &Expression<'a>) {
        let scoping = self.semantic.scoping();
        // reactive(fn) marks the function itself, even if the return value
        // is discarded. A conditional mark cannot establish that fact.
        if matches!(input, Expression::Identifier(_))
            && marks_getter(scoping, self.aliases, self.imports, call)
            && let Some(owner) = invocation::direct_body(self.semantic, call.node_id())
            && let Some(function) = literal_members::local_function(self.semantic, input)
        {
            self.marked.insert((owner, function.node_id()));
            return;
        }
        let known = self.facts.host(scoping, self.aliases, &call.callee)
            == Some(RuntimeCallbackHost::ResourceRead);
        let value = if known {
            literal_members::stored(self.semantic, input)
        } else if self.facts.read_receiver(scoping, &call.callee).is_some() {
            // An opaque receiver only gets the dependency of an inline marker.
            input
        } else {
            return;
        };
        let marked = match value {
            Expression::CallExpression(marker) => {
                marks_getter(scoping, self.aliases, self.imports, marker)
            }
            _ => {
                known
                    && !self.marked.is_empty()
                    && invocation::owner(self.semantic, call.node_id()).is_some_and(|owner| {
                        literal_members::local_function(self.semantic, input).is_some_and(
                            |function| self.marked.contains(&(owner, function.node_id())),
                        )
                    })
            }
        };
        if marked {
            let span = (input.span().start, input.span().end);
            self.inputs.insert(span);
            if known {
                self.owned.insert(span);
            }
        }
    }
}

impl<'a> Visit<'a> for ResourceGetters<'_, 'a> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let [argument] = call.arguments.as_slice()
            && let Some(input) = argument.as_expression()
        {
            self.record(call, input.get_inner_expression());
        }
        walk_call_expression(self, call);
    }
}

// A named request object keeps its fields apart only when the fields are plain reads. Calls and
// other expressions in it run again with the object, like in every derived value.
fn plain_input(value: &Expression<'_>) -> bool {
    match value.get_inner_expression() {
        Expression::Identifier(_)
        | Expression::StringLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::StaticMemberExpression(member) => plain_input(&member.object),
        Expression::BinaryExpression(binary) => {
            !matches!(
                binary.operator,
                OxcBinaryOperator::In | OxcBinaryOperator::Instanceof
            ) && plain_input(&binary.left)
                && plain_input(&binary.right)
        }
        Expression::ObjectExpression(object) => {
            has_request_fields(object)
                && object.properties.iter().all(|entry| {
                    matches!(entry, OxcObjectPropertyKind::ObjectProperty(field)
                        if plain_input(&field.value))
                })
        }
        _ => false,
    }
}

/// Whether a request can follow the fields of an object literal one by one. A literal with a
/// spread, a computed key, a method or an accessor is one value.
pub(crate) fn has_request_fields(object: &ObjectExpression<'_>) -> bool {
    object.properties.iter().all(|entry| {
        matches!(entry, OxcObjectPropertyKind::ObjectProperty(field)
            if !field.computed && !field.method && field.kind == PropertyKind::Init)
    })
}

// Track direct reads, leaving functions to the same synchronous call analysis
// as other derived values. Do not move an await, a write or JSX into a new arrow.
struct InputReads<'s, Live> {
    scoping: &'s Scoping,
    live: &'s Live,
    reads: bool,
    once: bool,
}

impl<'a, Live: Fn(SymbolId, Span) -> bool> Visit<'a> for InputReads<'_, Live> {
    fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
        self.reads |= identifier_symbol(self.scoping, identifier)
            .is_some_and(|symbol| (self.live)(symbol, identifier.span));
    }

    fn visit_expression(&mut self, expression: &Expression<'a>) {
        self.once |= matches!(
            expression,
            Expression::AssignmentExpression(_)
                | Expression::UpdateExpression(_)
                | Expression::AwaitExpression(_)
                | Expression::YieldExpression(_)
                | Expression::ImportExpression(_)
                | Expression::ClassExpression(_)
                | Expression::JSXElement(_)
                | Expression::JSXFragment(_)
        ) || matches!(expression, Expression::UnaryExpression(unary) if unary.operator == OxcUnaryOperator::Delete);
        walk_expression(self, expression);
    }

    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}

/// Only this call shape can use the live-input dispatcher.
pub(crate) fn can_dispatch(call: &CallExpression<'_>) -> bool {
    let callee = call.callee.get_inner_expression();
    !call.optional
        && call.arguments.len() == 1
        && call.arguments[0].as_expression().is_some()
        && matches!(literal_method_parts(callee), Some((_, "read")))
        && callee
            .as_member_expression()
            .is_some_and(|member| !member.optional())
}

impl FactoryCallbacks {
    /// A view can depend on a state object without being that object. The
    /// resource's own refresh changes the cache, never the argument. A call
    /// on the view's data, or a replacement method, has no such guarantee.
    pub(super) fn refreshes_view(
        &self,
        semantic: &Semantic<'_>,
        aliases: &StaticHookAliases,
        fact: &CallFact,
    ) -> bool {
        let AstKind::CallExpression(call) = semantic.nodes().get_node(fact.node).kind() else {
            return false;
        };
        let Some(method) = call.callee.get_member_expr() else {
            return false;
        };
        if method.static_property_name() != Some("refresh") || !call.arguments.is_empty() {
            return false;
        }
        let scoping = semantic.scoping();
        if let Some(path) = static_alias_source_path(scoping, &call.callee)
            && (!aliases.path_is_intact(&path) || !aliases.path_is_intact(&aliases.resolve(&path)))
        {
            return false;
        }
        matches!(literal_members::stored(semantic, method.object()),
            Expression::CallExpression(read)
                if self.host(scoping, aliases, &read.callee) == Some(RuntimeCallbackHost::ResourceRead))
    }

    /// How a known resource follows the argument of `call`. The compiler passes a changed value on,
    /// see `refine_resource_inputs`. It leaves `users.read(reactive(() => id))` to the resource.
    /// Without an argument there is no key to track, but the request must still
    /// start in setup even when its first consumer is hidden.
    pub(super) fn request(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        call: &CallExpression<'_>,
    ) -> Option<(ReactiveCallKind, StaticAliasPath)> {
        let (path, RuntimeCallbackHost::ResourceRead) =
            self.resolve_host(scoping, aliases, &call.callee)?
        else {
            return None;
        };
        if call.arguments.is_empty() || self.passes_getter(call) {
            return Some((ReactiveCallKind::Resource, path));
        }
        if can_dispatch(call) {
            return Some((ReactiveCallKind::ResourceRead, path));
        }
        // Retain the original callee for aliases, optional chains and computed
        // names. Only an intact local method can accept a generated getter
        // without the runtime dispatcher.
        if call.arguments.len() == 1
            && call.arguments[0].as_expression().is_some()
            && (call.optional
                || self.read_receiver(scoping, &call.callee).is_some()
                || matches!(
                    call.callee.get_inner_expression(),
                    Expression::Identifier(_)
                ))
            && self.runtime_paths.get(&aliases.resolve(&path)) == Some(&RuntimeBindingKind::Stable)
        {
            return Some((ReactiveCallKind::ResourceRead, path));
        }
        None
    }

    /// Whether the argument is already a marked resource getter.
    pub(super) fn passes_getter(&self, call: &CallExpression<'_>) -> bool {
        let argument = call.arguments.first().and_then(Argument::as_expression);
        argument.is_some_and(|argument| {
            let span = argument.get_inner_expression().span();
            self.owned_resource_getters
                .contains(&(span.start, span.end))
        })
    }
}

struct ImportedInputReads<'s> {
    scoping: &'s Scoping,
    imports: &'s RuntimeImports,
    aliases: &'s StaticHookAliases,
    starts: BTreeSet<u32>,
}

impl<'a> Visit<'a> for ImportedInputReads<'_> {
    fn visit_expression(&mut self, expression: &Expression<'a>) {
        if let Some(path) = static_alias_source_path(self.scoping, expression)
            && self.imports.is_reactive_value(&self.aliases.resolve(&path))
        {
            self.starts.insert(expression.span().start);
            return;
        }
        walk_expression(self, expression);
    }
}

/// Restrict branch proofs to literals and direct const bindings. In
/// particular, a hoisted var can still be undefined at the request.
pub(super) fn skipped_request<'a>(semantic: &Semantic<'a>, mut child: NodeId) -> bool {
    let literal = |test: &'a Expression<'a>| {
        if let Expression::Identifier(id) = test.get_inner_expression()
            && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
            && let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind()
            && d.kind == VariableDeclarationKind::Const
            && matches!(d.id, BindingPattern::BindingIdentifier(_))
            && let Some(init) = &d.init
        {
            return init.get_inner_expression();
        }
        test.get_inner_expression()
    };
    let truth = |test| literal_members::known_truthiness(literal(test));
    for parent in semantic.nodes().ancestors(child) {
        let skipped = match parent.kind() {
            AstKind::ArrowFunctionExpression(_) | AstKind::Function(_) => break,
            AstKind::ConditionalExpression(branch) if branch.test.node_id() != child => {
                truth(&branch.test).is_some_and(|yes| yes != (branch.consequent.node_id() == child))
            }
            AstKind::IfStatement(branch) if branch.test.node_id() != child => {
                truth(&branch.test).is_some_and(|yes| yes != (branch.consequent.node_id() == child))
            }
            AstKind::LogicalExpression(branch) if branch.right.node_id() == child => {
                match branch.operator {
                    OxcLogicalOperator::And => truth(&branch.left) == Some(false),
                    OxcLogicalOperator::Or => truth(&branch.left) == Some(true),
                    OxcLogicalOperator::Coalesce => {
                        let left = literal(&branch.left);
                        !matches!(left, Expression::NullLiteral(_))
                            && literal_members::known_truthiness(left).is_some()
                    }
                }
            }
            _ => false,
        };
        if skipped {
            return true;
        }
        child = parent.id();
    }
    false
}

/// A resource evaluates a marked getter itself, even when no input rewrite
/// is needed. Only proven synchronous getters have this contract. Check the
/// same function once if several views use it.
fn resource_getter_effects<'a>(
    semantic: &Semantic<'a>,
    calls: &[CallFact],
    aliases: &StaticHookAliases,
    contracts: &memo_side_effects::RuntimeCallContracts,
) -> Vec<SourceSpan> {
    let mut checked = BTreeSet::new();
    calls
        .iter()
        .filter_map(|fact| {
            if !matches!(
                fact.reactive_kind,
                Some(ReactiveCallKind::Resource | ReactiveCallKind::ResourceRead)
            ) {
                return None;
            }
            let AstKind::CallExpression(call) = semantic.nodes().get_node(fact.node).kind() else {
                return None;
            };
            let input = call
                .arguments
                .first()?
                .as_expression()?
                .get_inner_expression();
            if !aliases
                .request_getters
                .contains(&(input.span().start, input.span().end))
                || skipped_request(semantic, fact.node)
            {
                return None;
            }
            // record() proved either a stored reactive(fn) call or an earlier
            // unconditional mark of this local function.
            let getter = match literal_members::stored(semantic, input) {
                Expression::CallExpression(marker) => marker.arguments.first()?.as_expression()?,
                _ => input,
            };
            let function = literal_members::callable(semantic, getter)?;
            invocation::synchronous(function)?;
            if !checked.insert(function.node_id()) {
                return None;
            }
            memo_side_effects::first_side_effectful_callback(getter, semantic, contracts)
        })
        .collect()
}

impl Builder<'_, '_> {
    pub(super) fn refine_resource_inputs(
        &mut self,
        program: &Program<'_>,
        calls: &mut [CallFact],
        analysis: &ReactiveSymbolAnalysis,
        imports: &RuntimeImports,
        aliases: &StaticHookAliases,
        contracts: &memo_side_effects::RuntimeCallContracts,
    ) -> BTreeMap<SourceSpan, fict_hir::ResourceInputPlan> {
        let mut snapshots = BTreeMap::new();
        let semantic = self.semantic;
        let severity = if self.strict_guarantee {
            DiagnosticSeverity::Error
        } else {
            DiagnosticSeverity::Warning
        };
        for span in resource_getter_effects(semantic, calls, aliases, contracts) {
            self.diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                    severity,
                    "This resource getter has side effects. Writing a dependency can trigger the getter again.",
                )
                .with_primary_span(span)
                .with_help("move the side effect into an event handler or effect and return only the request key from the getter")
                .with_guarantee_class(GuaranteeClass::Fallback),
            );
        }
        if !calls
            .iter()
            .any(|fact| fact.reactive_kind == Some(ReactiveCallKind::ResourceRead))
        {
            return snapshots;
        }
        let mut imported = ImportedInputReads {
            scoping: semantic.scoping(),
            imports,
            aliases,
            starts: BTreeSet::new(),
        };
        imported.visit_program(program);
        let reads_import =
            |range: std::ops::Range<u32>| imported.starts.range(range).next().is_some();
        let mut derived = BTreeSet::new();
        for dep in &analysis.dependencies {
            if reads_import(dep.source_span.start()..dep.source_span.end()) {
                derived.extend(&dep.targets);
            }
        }
        propagate_reactive_symbols(&mut derived, &analysis.dependencies, |_| true);
        for fact in calls
            .iter_mut()
            .filter(|fact| fact.reactive_kind == Some(ReactiveCallKind::ResourceRead))
        {
            let AstKind::CallExpression(call) = semantic.nodes().get_node(fact.node).kind() else {
                continue;
            };
            // A read in an event or a plain helper takes a value at call time.
            // Only the functions that emit ReadResource install a live argument.
            if matches!(
                self.functions[fact.owner.as_usize()].kind,
                FunctionKind::Plain | FunctionKind::Module
            ) || skipped_request(semantic, fact.node)
            {
                fact.reactive_kind = Some(ReactiveCallKind::Resource);
                continue;
            }
            let Some(argument) = call.arguments.first().and_then(Argument::as_expression) else {
                continue;
            };
            let named = named_input_object(semantic, argument);
            let input = named.unwrap_or(argument);
            let owner = named
                .map_or(fact.owner, |expr| {
                    self.function_owner_for_span(source_span(expr.span()))
                })
                .as_usize();
            let live = |symbol: SymbolId, span: Span| {
                let parameter_input = || {
                    let origin = aliases.resolve(&StaticAliasPath::root(symbol));
                    let stored = hook_input_alias(semantic, symbol);
                    self.function_facts[owner]
                        .parameters
                        .iter()
                        .flat_map(|p| &p.bindings)
                        .any(|&param| {
                            symbol == param
                                || stored == Some(param)
                                || origin == StaticAliasPath::root(param)
                        })
                };
                analysis.reactive.contains(&symbol)
                    || derived.contains(&symbol)
                    || reads_import(span.start..span.end)
                    || (self.functions[owner].kind == FunctionKind::Hook && parameter_input())
            };
            let mut follows = |value: &Expression<'_>| {
                // Function data is passed intact. Only the explicit reactive marker
                // lets the resource invoke an argument as a getter.
                if value.is_literal() || literal_members::callable(semantic, value).is_some() {
                    return false;
                }
                let mut reads = InputReads {
                    scoping: semantic.scoping(),
                    live: &live,
                    reads: false,
                    once: false,
                };
                reads.visit_expression(value);
                if !reads.reads
                    && !implicit_reads::reads_request_input(semantic, aliases, value, &live)
                {
                    return false;
                }
                if reads.once || memo_side_effects::has_effects(value, semantic, contracts) {
                    self.diagnostics.push(
                        Diagnostic::new(
                            DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                            severity,
                            "This resource argument cannot be evaluated again safely when its dependencies change.",
                        )
                        .with_primary_span(source_span(value.span()))
                        .with_help("move the side effect out of the request, or pass untrack(() => value) for an intentional snapshot")
                        .with_guarantee_class(GuaranteeClass::Fallback),
                    );
                    return false;
                }
                true
            };
            let mut fields = Vec::new();
            let tracked = resource_input_fields(input, &mut follows, &mut Vec::new(), &mut fields);
            if !(tracked || named.is_some() && follows(argument)) {
                fact.reactive_kind = Some(ReactiveCallKind::Resource);
            } else if tracked && (!fields.is_empty() || named.is_some()) {
                snapshots.insert(
                    fact.span,
                    fict_hir::ResourceInputPlan {
                        initializer: named.map(|expr| source_span(expr.span())),
                        snapshot_fields: fields,
                    },
                );
            }
        }
        snapshots
    }
}

/// A callback such as `untrack(() => state.page)` can invalidate the
/// compiler's knowledge of the object's members. A local `const alias = state`
/// still refers to the same object. Do not follow a copy of a member's value.
fn hook_input_alias(semantic: &Semantic<'_>, symbol: SymbolId) -> Option<SymbolId> {
    let scoping = semantic.scoping();
    if !scoping.symbol_is_mutated(symbol)
        && let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind()
        && matches!(decl.id, BindingPattern::BindingIdentifier(_))
        && let Expression::Identifier(id) = literal_members::stored(semantic, decl.init.as_ref()?)
        && let Some(source) = identifier_symbol(scoping, id)
        && !scoping.symbol_is_mutated(source)
    {
        return Some(source);
    }
    None
}

/// Follow immutable local aliases only. Computed keys, spreads, effectful
/// expressions and object patterns retain their normal initializer semantics.
fn named_input_object<'a>(
    semantic: &Semantic<'a>,
    argument: &'a Expression<'a>,
) -> Option<&'a Expression<'a>> {
    let mut value = argument.get_inner_expression();
    let mut seen = BTreeSet::new();
    while let Expression::Identifier(id) = value {
        let symbol = identifier_symbol(semantic.scoping(), id)?;
        if !seen.insert(symbol) || semantic.scoping().symbol_is_mutated(symbol) {
            return None;
        }
        let AstKind::VariableDeclarator(declaration) = semantic.symbol_declaration(symbol).kind()
        else {
            return None;
        };
        if declaration.kind != VariableDeclarationKind::Const
            || !matches!(&declaration.id, BindingPattern::BindingIdentifier(binding) if binding.symbol_id.get() == Some(symbol))
        {
            return None;
        }
        value = declaration.init.as_ref()?.get_inner_expression();
    }
    (!seen.is_empty() && matches!(value, Expression::ObjectExpression(_)) && plain_input(value))
        .then_some(value)
}

/// Whether a field of the input follows a value. `snapshots` receives the paths of the fields that
/// setup reads once.
fn resource_input_fields<'a>(
    input: &Expression<'a>,
    follows: &mut impl FnMut(&Expression<'a>) -> bool,
    path: &mut Vec<usize>,
    snapshots: &mut Vec<Vec<usize>>,
) -> bool {
    let value = input.get_inner_expression();
    if let Expression::ObjectExpression(object) = value
        && has_request_fields(object)
    {
        let mut tracked = false;
        for (index, entry) in object.properties.iter().enumerate() {
            if let OxcObjectPropertyKind::ObjectProperty(field) = entry {
                path.push(index);
                tracked |= resource_input_fields(&field.value, follows, path, snapshots);
                path.pop();
            }
        }
        return tracked;
    }
    if follows(value) {
        return true;
    }
    if !value.is_literal() {
        snapshots.push(path.clone());
    }
    false
}

impl ReactiveEscapeCollector<'_, '_, '_> {
    pub(super) fn resource_getter_is_owned(&self, arguments: &[EscapeArgument<'_, '_>]) -> bool {
        let [argument] = arguments else {
            return false;
        };
        if argument.spread {
            return false;
        }
        // A request keeps its input, but the compiler passes the next value to it.
        if self.callback_captures(*argument).is_empty() {
            return true;
        }
        let Expression::CallExpression(getter) = argument.expression.get_inner_expression() else {
            return false;
        };
        if !self
            .factory_callbacks
            .owned_resource_getters
            .contains(&(getter.span.start, getter.span.end))
        {
            return false;
        }
        getter.arguments.first().is_some_and(|argument| {
            argument.as_expression().is_some_and(|expression| {
                self.callback_timing(expression)
                    .is_some_and(|timing| !timing.may_suspend && !timing.may_return_iterator)
            })
        })
    }
}

struct SignalWrites<'a> {
    scoping: &'a Scoping,
    aliases: &'a StaticHookAliases,
    imports: &'a RuntimeImports,
    receivers: &'a mut BTreeMap<StaticAliasPath, StateReceiverKind>,
}

impl SignalWrites<'_> {
    fn signal_read(&self, expression: &Expression<'_>) -> Option<StaticAliasPath> {
        let Expression::CallExpression(call) = expression.get_inner_expression() else {
            return None;
        };
        if !call.arguments.is_empty() {
            return None;
        }
        let path = self
            .aliases
            .resolve(&static_alias_source_path(self.scoping, &call.callee)?);
        self.receivers.contains_key(&path).then_some(path)
    }

    fn invalidate_reads(&mut self, expression: &Expression<'_>) {
        struct Reads<'a, 'b>(&'a SignalWrites<'b>, BTreeSet<StaticAliasPath>);
        impl<'a> Visit<'a> for Reads<'_, '_> {
            fn visit_expression(&mut self, expression: &Expression<'a>) {
                if let Some(path) = self.0.signal_read(expression) {
                    self.1.insert(path);
                }
                oxc::ast_visit::walk::walk_expression(self, expression);
            }
        }
        let mut reads = Reads(self, BTreeSet::new());
        reads.visit_expression(expression);
        for path in reads.1 {
            self.receivers.insert(path, StateReceiverKind::Unknown);
        }
    }
}

impl<'a> Visit<'a> for SignalWrites<'_> {
    fn visit_variable_declarator(&mut self, declaration: &VariableDeclarator<'a>) {
        if let BindingPattern::BindingIdentifier(binding) = &declaration.id
            && let Some(symbol) = binding.symbol_id.get()
            && !self.aliases.path_is_intact(&StaticAliasPath::root(symbol))
            && let Some(value) = &declaration.init
            && let Some(path) = self.signal_read(value)
        {
            self.receivers.insert(path, StateReceiverKind::Unknown);
        }
        walk_variable_declarator(self, declaration);
    }

    fn visit_assignment_expression(&mut self, expression: &AssignmentExpression<'a>) {
        match &expression.left {
            AssignmentTarget::StaticMemberExpression(member) => {
                self.invalidate_reads(&member.object)
            }
            AssignmentTarget::ComputedMemberExpression(member) => {
                self.invalidate_reads(&member.object)
            }
            _ => {}
        }
        oxc::ast_visit::walk::walk_assignment_expression(self, expression);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let signal = static_alias_source_path(self.scoping, &call.callee)
            .map(|path| self.aliases.resolve(&path))
            .filter(|path| self.receivers.contains_key(path));
        if !call.arguments.is_empty()
            && let Some(path) = &signal
            && let Some(receiver) = self.receivers.get_mut(path)
        {
            let next = call
                .arguments
                .first()
                .and_then(Argument::as_expression)
                .map(|value| classify_state_receiver_expression(self.scoping, value));
            if next != Some(*receiver) {
                *receiver = StateReceiverKind::Unknown;
            }
        }
        let runtime_host = self
            .imports
            .host(self.scoping, self.aliases, &call.callee)
            .is_some();
        let member_receiver = call.callee.get_member_expr().and_then(|member| {
            let path = self.signal_read(member.object())?;
            let family = *self.receivers.get(&path)?;
            let method = member.static_property_name()?;
            Some((
                path,
                classify_state_method_call(family, method)
                    == StateMethodCallSemantics::ReadOnlyReceiver,
            ))
        });
        if signal.is_none()
            && !runtime_host
            && !member_receiver
                .as_ref()
                .is_some_and(|(_, readonly)| *readonly)
        {
            for argument in &call.arguments {
                if let Some(expression) = argument.as_expression() {
                    self.invalidate_reads(expression);
                }
            }
        }
        if let Some((path, false)) = member_receiver {
            self.receivers.insert(path, StateReceiverKind::Unknown);
        }
        walk_call_expression(self, call);
    }
}

impl FactoryCallbacks {
    pub(super) fn signal_value_family(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        call: &CallExpression<'_>,
    ) -> StateReceiverKind {
        static_alias_source_path(scoping, &call.callee)
            .and_then(|path| self.signal_receivers.get(&aliases.resolve(&path)).copied())
            .unwrap_or(StateReceiverKind::Unknown)
    }

    pub(super) fn expression_receiver(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        expression: &Expression<'_>,
    ) -> StateReceiverKind {
        let Expression::CallExpression(call) = expression.get_inner_expression() else {
            return StateReceiverKind::Unknown;
        };
        if call.optional {
            return StateReceiverKind::Unknown;
        }
        if call.arguments.is_empty()
            && let Some(path) = static_alias_source_path(scoping, &call.callee)
            && aliases.path_is_intact(&path)
            && aliases.path_is_intact(&aliases.resolve(&path))
            && let Some(receiver) = self.signal_receivers.get(&aliases.resolve(&path))
        {
            return *receiver;
        }
        let Some(member) = call.callee.get_member_expr() else {
            return StateReceiverKind::Unknown;
        };
        let Some(method) = member.static_property_name() else {
            return StateReceiverKind::Unknown;
        };
        let receiver = self.expression_receiver(scoping, aliases, member.object());
        if !aliases.builtin_prototype_method_is_intact(receiver, method) {
            return StateReceiverKind::Unknown;
        }
        classify_state_method_result(receiver, method)
    }

    pub(super) fn memo_contracts(
        &self,
        program: &Program<'_>,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
    ) -> memo_side_effects::RuntimeCallContracts {
        let mut collector = SignalMethodCalls {
            facts: self,
            scoping,
            aliases,
            contracts: Default::default(),
        };
        collector.contracts.member_writes = aliases.member_writes.clone();
        collector.contracts.intact_array_prototypes = invocation::intact_array_prototypes(aliases);
        collector.visit_program(program);
        collector.contracts
    }
}

struct SignalMethodCalls<'a> {
    facts: &'a FactoryCallbacks,
    scoping: &'a Scoping,
    aliases: &'a StaticHookAliases,
    contracts: memo_side_effects::RuntimeCallContracts,
}

impl SignalMethodCalls<'_> {
    /// An array literal is a fresh array whose built-in methods only read it, exactly like
    /// a signal holding an array. Chained calls keep the family their method returns.
    fn receiver(&self, expression: &Expression<'_>) -> StateReceiverKind {
        match expression.get_inner_expression() {
            Expression::ArrayExpression(_) => StateReceiverKind::Array,
            Expression::CallExpression(call)
                if !call.optional
                    && let Some(member) = call.callee.get_member_expr()
                    && let Some(method) = member.static_property_name()
                    && matches!(
                        member.object().get_inner_expression(),
                        Expression::ArrayExpression(_) | Expression::CallExpression(_)
                    ) =>
            {
                let receiver = self.receiver(member.object());
                if receiver == StateReceiverKind::Unknown
                    || !self
                        .aliases
                        .builtin_prototype_method_is_intact(receiver, method)
                {
                    return self
                        .facts
                        .expression_receiver(self.scoping, self.aliases, expression);
                }
                classify_state_method_result(receiver, method)
            }
            _ => self
                .facts
                .expression_receiver(self.scoping, self.aliases, expression),
        }
    }
}

impl<'a> Visit<'a> for SignalMethodCalls<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let span = (call.span.start, call.span.end);
        if invocation::reflect_target(self.scoping, self.aliases, call).is_some() {
            self.contracts.reflect_apply.insert(span);
        }
        if !call.arguments.is_empty()
            && let Some(path) = static_alias_source_path(self.scoping, &call.callee)
        {
            let resolved = self.aliases.resolve(&path);
            if self.facts.signal_receivers.contains_key(&resolved) {
                self.contracts.writes.insert(span);
            }
            if let StaticAliasRoot::UnresolvedGlobal(root) = &resolved.root
                && let [method] = resolved.properties.as_slice()
                && matches!(
                    (root.as_str(), method.as_str()),
                    ("Object", "assign" | "defineProperties" | "freeze" | "seal")
                        | (
                            "Object" | "Reflect",
                            "defineProperty" | "setPrototypeOf" | "preventExtensions"
                        )
                        | ("Reflect", "set" | "deleteProperty")
                )
            {
                self.contracts.writes_first.insert(span, method.clone());
            }
        }
        if let Some(member) = call.callee.get_member_expr()
            && let Some(method) = member.static_property_name()
        {
            if memo_side_effects::local_array_method(method) {
                if !self
                    .aliases
                    .builtin_prototype_method_is_intact(StateReceiverKind::Array, method)
                {
                    self.contracts
                        .replaced_array_prototypes
                        .insert(method.to_owned());
                } else if static_alias_source_path(self.scoping, &call.callee)
                    .is_none_or(|path| self.aliases.path_is_intact(&path))
                {
                    self.contracts.intact_array_methods.insert(span);
                }
            }
            let receiver = self.receiver(member.object());
            if classify_state_method_call(receiver, method)
                == StateMethodCallSemantics::ReadOnlyReceiver
                && self
                    .aliases
                    .builtin_prototype_method_is_intact(receiver, method)
            {
                self.contracts.readonly_methods.insert(span);
            }
        }
        walk_call_expression(self, call);
    }
}
