//! Dynamic property access (`FICT-H`) validation for reactive bindings.
//!
//! A read follows every property of the object, so it is only a hint: the result is correct, but
//! it is computed again more often than a static property would need. A write cannot be tracked.
//! Store proxies, proven arrays, read-only JSX child property reads and fresh
//! plain containers created inside nested callbacks are exempt from `FICT-H`.
use super::*;

impl<'a> Builder<'_, 'a> {
    pub(super) fn validate_dynamic_property_access(
        &mut self,
        program: &Program<'a>,
        reactive_symbols: &BTreeSet<SymbolId>,
        receivers: &BTreeMap<SymbolId, StateReceiverKind>,
        calls: &[CallFact],
        aliases: &StaticHookAliases,
    ) {
        let mut stores = BTreeSet::new();
        let binding_symbols: BTreeMap<_, _> = self
            .symbol_to_binding
            .iter()
            .map(|(symbol, binding)| (*binding, *symbol))
            .collect();
        for call in calls {
            if call.reactive_kind == Some(ReactiveCallKind::Store)
                && let Some(binding) = call.direct_variable_binding
                && let Some(&symbol) = binding_symbols.get(&binding)
                && !self.semantic.scoping().symbol_is_mutated(symbol)
            {
                stores.insert(StaticAliasPath::root(symbol));
            }
        }
        for binding in &self.frontend.bindings {
            let Some(import) = &binding.import else {
                continue;
            };
            let path = StaticAliasPath::root(SymbolId::from_usize(binding.id.as_usize()));
            if import.reactive == Some(fict_hir::ImportedReactiveKind::Store) {
                stores.insert(path.clone());
            }
            for member in &import.reactive_members {
                if member.kind == fict_hir::ImportedReactiveKind::Store {
                    let mut member_path = path.clone();
                    for key in &member.path {
                        member_path = member_path.with_property(key.clone());
                    }
                    stores.insert(member_path);
                }
            }
        }
        extend_store_aliases(program, self.semantic.scoping(), &mut stores);
        let mut fresh_locals = FreshLocalContainerCollector {
            semantic: self.semantic,
            function_by_span: &self.function_by_span,
            functions: &self.functions,
            symbols: BTreeSet::new(),
        };
        fresh_locals.visit_program(program);
        let mut dynamic = DynamicReactivePropertyCollector {
            semantic: self.semantic,
            hook_constant_keys: &self.hook_constant_keys,
            scoping: self.semantic.scoping(),
            reactive_symbols,
            receivers,
            aliases,
            stores: &stores,
            fresh_locals: &fresh_locals.symbols,
            types: prop_receivers::DeclaredTypes::new(self.semantic, &self.project_types),
            origins: self.runtime_contracts.origins(self.semantic),
            spans: BTreeMap::new(),
        };
        dynamic.visit_program(program);
        for ((start, end), write) in dynamic.spans {
            let span = SourceSpan::new(start, end).expect("ordered OXC member span");
            let (severity, class, message, help) = if !write {
                (
                    DiagnosticSeverity::Info,
                    GuaranteeClass::Advisory,
                    "dynamic property access follows every property of this reactive object",
                    "use a static property when the key is known, or $store to follow single keys",
                )
            } else {
                (
                    if self.strict_guarantee {
                        DiagnosticSeverity::Error
                    } else {
                        DiagnosticSeverity::Warning
                    },
                    GuaranteeClass::Fallback,
                    "a write to a dynamic property of a reactive object does not notify its consumers",
                    "replace the whole object, for example `form = { ...form, [key]: value }`, or use $store",
                )
            };
            self.diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-H").expect("diagnostic literal"),
                    severity,
                    message,
                )
                .with_primary_span(span)
                .with_help(help)
                .with_guarantee_class(class),
            );
        }
    }
}

fn store_covers_path(stores: &BTreeSet<StaticAliasPath>, path: &StaticAliasPath) -> bool {
    let mut prefix = path.clone();
    loop {
        if stores.contains(&prefix) {
            return true;
        }
        if prefix.properties.pop().is_none() {
            return false;
        }
    }
}

fn extend_store_aliases(
    program: &Program<'_>,
    scoping: &Scoping,
    stores: &mut BTreeSet<StaticAliasPath>,
) {
    struct Collector<'a> {
        scoping: &'a Scoping,
        dependents: BTreeMap<SymbolId, Vec<(SymbolId, StaticAliasPath)>>,
    }
    impl<'a> Visit<'a> for Collector<'_> {
        fn visit_variable_declarator(&mut self, declaration: &VariableDeclarator<'a>) {
            if let BindingPattern::BindingIdentifier(binding) = &declaration.id
                && let Some(target) = binding.symbol_id.get()
                && !self.scoping.symbol_is_mutated(target)
                && let Some(source) = declaration.init.as_ref()
                && let Some(source) = static_alias_source_path(self.scoping, source)
                && let Some(root) = source.binding_root()
            {
                self.dependents
                    .entry(root)
                    .or_default()
                    .push((target, source));
            }
            walk_variable_declarator(self, declaration);
        }
    }
    let mut collector = Collector {
        scoping,
        dependents: BTreeMap::new(),
    };
    collector.visit_program(program);
    let mut pending: VecDeque<_> = stores
        .iter()
        .filter_map(StaticAliasPath::binding_root)
        .collect();
    while let Some(root) = pending.pop_front() {
        for (target, source) in collector.dependents.get(&root).into_iter().flatten() {
            if store_covers_path(stores, source) && stores.insert(StaticAliasPath::root(*target)) {
                pending.push_back(*target);
            }
        }
    }
}

struct DynamicReactivePropertyCollector<'semantic, 'reactive> {
    hook_constant_keys: &'reactive BTreeMap<SourceSpan, String>,
    semantic: &'reactive Semantic<'semantic>,
    scoping: &'reactive Scoping,
    reactive_symbols: &'reactive BTreeSet<SymbolId>,
    receivers: &'reactive BTreeMap<SymbolId, StateReceiverKind>,
    aliases: &'reactive StaticHookAliases,
    stores: &'reactive BTreeSet<StaticAliasPath>,
    fresh_locals: &'reactive BTreeSet<SymbolId>,
    types: prop_receivers::DeclaredTypes<'semantic, 'reactive>,
    origins: value_origins::ValueOrigins<'reactive, 'semantic>,
    /// Dynamic members, and whether each is the target of a write.
    spans: BTreeMap<(u32, u32), bool>,
}

/// Bindings that hold a plain object or array literal created inside a nested
/// function (a memo or effect callback, an event handler, a helper) and never
/// rebound. Writes such as `acc[key] = value` give the binding a reactive
/// dependency, but the container itself is rebuilt on every run and is no
/// signal, so a computed key on it tracks nothing. Component and hook bodies
/// are excluded: their bindings may be lowered into accessors.
struct FreshLocalContainerCollector<'semantic, 'facts> {
    semantic: &'semantic Semantic<'semantic>,
    function_by_span: &'facts BTreeMap<(u32, u32), FunctionId>,
    functions: &'facts [HirFunction],
    symbols: BTreeSet<SymbolId>,
}

impl<'a> Visit<'a> for FreshLocalContainerCollector<'_, '_> {
    fn visit_variable_declarator(&mut self, declarator: &VariableDeclarator<'a>) {
        if let BindingPattern::BindingIdentifier(identifier) = &declarator.id
            && let Some(symbol) = identifier.symbol_id.get()
            && declarator.init.as_ref().is_some_and(|init| {
                matches!(
                    init.get_inner_expression(),
                    Expression::ObjectExpression(_) | Expression::ArrayExpression(_)
                )
            })
            && !self.semantic.scoping().symbol_is_mutated(symbol)
            && self
                .semantic
                .nodes()
                .ancestors(declarator.node_id.get())
                .find(|ancestor| {
                    matches!(
                        ancestor.kind(),
                        AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
                    )
                })
                .and_then(|owner| {
                    let span = owner.kind().span();
                    self.function_by_span.get(&(span.start, span.end))
                })
                .is_some_and(|function| {
                    !matches!(
                        self.functions[function.as_usize()].kind,
                        FunctionKind::Module | FunctionKind::Component | FunctionKind::Hook
                    )
                })
        {
            self.symbols.insert(symbol);
        }
        walk_variable_declarator(self, declarator);
    }
}

/// Whether an assignment, an update or `delete` changes the member or something inside it.
pub(super) fn is_write_target(semantic: &Semantic<'_>, node: oxc::syntax::node::NodeId) -> bool {
    let mut current = node;
    loop {
        let (inner, parent) = literal_members::outer(semantic, current);
        let selected = match parent {
            AstKind::StaticMemberExpression(member) => member.object.node_id(),
            AstKind::ComputedMemberExpression(member) => member.object.node_id(),
            AstKind::ChainExpression(_) => inner,
            AstKind::AssignmentExpression(_) => {
                return literal_members::assignment(semantic, current).is_some();
            }
            AstKind::UpdateExpression(_)
            | AstKind::ArrayAssignmentTarget(_)
            | AstKind::AssignmentTargetPropertyProperty(_)
            | AstKind::AssignmentTargetRest(_)
            | AstKind::AssignmentTargetWithDefault(_) => return true,
            AstKind::UnaryExpression(unary) => return unary.operator == OxcUnaryOperator::Delete,
            AstKind::ForOfStatement(statement) => {
                return statement
                    .left
                    .span()
                    .contains_inclusive(node_span(semantic, inner));
            }
            AstKind::ForInStatement(statement) => {
                return statement
                    .left
                    .span()
                    .contains_inclusive(node_span(semantic, inner));
            }
            _ => return false,
        };
        if selected != inner {
            return false;
        }
        current = parent.node_id();
    }
}

fn node_span(semantic: &Semantic<'_>, node: oxc::syntax::node::NodeId) -> oxc::span::Span {
    semantic.nodes().get_node(node).kind().span()
}

/// A JSX child getter evaluates both the object and its computed key in the
/// live consumer. Calls through the member and projected mutations need their
/// own receiver/lifetime contract.
fn jsx_child_property_read(semantic: &Semantic<'_>, member: &ComputedMemberExpression<'_>) -> bool {
    let nodes = semantic.nodes();
    for ancestor in nodes.ancestors(member.node_id.get()) {
        match ancestor.kind() {
            AstKind::JSXExpressionContainer(_) => {
                return matches!(
                    nodes.parent_kind(ancestor.id()),
                    AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                );
            }
            AstKind::ArrowFunctionExpression(_)
            | AstKind::Function(_)
            | AstKind::AssignmentExpression(_)
            | AstKind::UpdateExpression(_)
            | AstKind::TaggedTemplateExpression(_) => return false,
            AstKind::UnaryExpression(unary) if unary.operator == OxcUnaryOperator::Delete => {
                return false;
            }
            AstKind::CallExpression(call) if call.callee.span().contains_inclusive(member.span) => {
                return false;
            }
            AstKind::NewExpression(call) if call.callee.span().contains_inclusive(member.span) => {
                return false;
            }
            _ => {}
        }
    }
    false
}

impl<'a> Visit<'a> for DynamicReactivePropertyCollector<'a, '_> {
    fn visit_computed_member_expression(&mut self, member: &ComputedMemberExpression<'a>) {
        let mut property = &member.expression;
        while let Expression::ParenthesizedExpression(parenthesized) = property {
            property = &parenthesized.expression;
        }
        let literal_property = matches!(
            property,
            Expression::StringLiteral(_) | Expression::NumericLiteral(_)
        );
        if !literal_property
            && !jsx_child_property_read(self.semantic, member)
            && !expression_root_symbol(self.scoping, &member.object).is_some_and(|symbol| {
                let path = self.aliases.resolve(&StaticAliasPath::root(symbol));
                store_covers_path(self.stores, &path)
                    || static_alias_source_path(self.scoping, &member.object).is_some_and(|path| {
                        let path = self.aliases.resolve(&path);
                        store_covers_path(self.stores, &path)
                    })
            })
            && !matches!(member.object.get_inner_expression(), Expression::Identifier(identifier)
                if identifier_symbol(self.scoping, identifier)
                    .and_then(|symbol| self.receivers.get(&symbol))
                    == Some(&StateReceiverKind::Array))
            && !matches!(member.object.get_inner_expression(), Expression::Identifier(identifier)
                if identifier_symbol(self.scoping, identifier)
                    .is_some_and(|symbol| self.fresh_locals.contains(&symbol)))
            && expression_root_symbol(self.scoping, &member.object)
                .is_some_and(|symbol| self.reactive_symbols.contains(&symbol))
            && !self.types.is_array(&member.object, self.aliases)
            && !self.types.is_primitive(&member.object, self.aliases)
            && !self.origins.creates(&member.object)
        {
            let write = is_write_target(self.semantic, member.node_id.get());
            if write
                || !self
                    .hook_constant_keys
                    .contains_key(&source_span(property.get_inner_expression().span()))
            {
                self.spans
                    .insert((member.span.start, member.span.end), write);
            }
        }
        oxc::ast_visit::walk::walk_computed_member_expression(self, member);
    }
}
