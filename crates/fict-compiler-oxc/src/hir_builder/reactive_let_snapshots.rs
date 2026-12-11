//! Mutable locals that store reactive reads and are then read by reactive consumers.
//!
//! A reassigned `let` (or `var`) is ordinary storage. `let total = 0; total = count * 2` stores
//! one value computed during setup, and a JSX child, `$memo`/`$effect` callback or returned
//! value that reads `total` later never observes another one. Such a consumer cannot be
//! guaranteed, so the shape reports `FICT-R006` and fails closed under `strictGuarantee`.
//! Writes that only read `untrack(...)` snapshots, and locals read only by setup code or event
//! handlers, keep ordinary JavaScript semantics.
use super::*;
use oxc::ast::ast::{
    AssignmentExpression, JSXAttributeName, VariableDeclarationKind, VariableDeclarator,
};
use oxc::syntax::node::NodeId;

impl Builder<'_, '_> {
    pub(super) fn validate_reactive_let_snapshots(
        &mut self,
        calls: &[CallFact],
        reactive_symbols: &BTreeSet<SymbolId>,
        state_symbols: &BTreeSet<SymbolId>,
        imports: &runtime_callbacks::RuntimeImports,
        aliases: &StaticHookAliases,
    ) {
        let owners: BTreeMap<(u32, u32), bool> = self
            .function_facts
            .iter()
            .filter_map(|function| {
                match self.functions[function.id.as_usize()].kind {
                    FunctionKind::Component => Some(false),
                    FunctionKind::Hook => Some(true),
                    _ => None,
                }
                .map(|hook| ((function.span.start(), function.span.end()), hook))
            })
            .collect();
        let owned_calls: BTreeSet<_> = calls
            .iter()
            .filter(|call| {
                matches!(
                    self.reactive_callback_kind(call),
                    Some(FictMacroKind::Effect | FictMacroKind::Memo)
                )
            })
            .map(|call| (call.span.start(), call.span.end()))
            .collect();
        let analysis = LetSnapshots {
            semantic: self.semantic,
            owned_calls,
            roots: reactive_symbols.union(state_symbols).copied().collect(),
            state: state_symbols,
            reader_calls: calls
                .iter()
                .filter(|call| {
                    call.hook.is_none() && self.synchronous_reads.contains_key(&call.span)
                })
                .map(|call| call.span)
                .collect(),
            imports,
            aliases,
        };
        let mut diagnostics = Vec::new();
        for node in self.semantic.nodes().iter() {
            let AstKind::VariableDeclarator(declarator) = node.kind() else {
                continue;
            };
            if !matches!(
                declarator.kind,
                VariableDeclarationKind::Let | VariableDeclarationKind::Var
            ) {
                continue;
            }
            let Some(owner) = analysis.enclosing_function(node.id()) else {
                continue;
            };
            let owner_span = self.semantic.nodes().get_node(owner).kind().span();
            let Some(hook) = owners.get(&(owner_span.start, owner_span.end)).copied() else {
                continue;
            };
            for identifier in declarator.id.get_binding_identifiers() {
                let symbol = identifier.symbol_id();
                if state_symbols.contains(&symbol)
                    || !self.semantic.scoping().symbol_is_mutated(symbol)
                    || !analysis.has_consumer(symbol, owner, hook, &mut BTreeSet::new())
                {
                    continue;
                }
                let Some(write) = analysis.reactive_write(identifier, declarator, owner, hook)
                else {
                    continue;
                };
                diagnostics.push(
                    Diagnostic::new(
                        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                        DiagnosticSeverity::Warning,
                        format!(
                            "Mutable local `{}` stores a reactive read, but it is plain storage; reactive consumers that read it keep a one-time snapshot.",
                            identifier.name
                        ),
                    )
                    .with_primary_span(source_span(write))
                    .with_guarantee_class(GuaranteeClass::Fallback)
                    .with_help(
                        "compute the value as a derived `const` (for example with reduce) or in JSX, or read an intentional snapshot with untrack(() => ...)",
                    ),
                );
            }
        }
        self.diagnostics.extend(diagnostics);
    }
}

struct LetSnapshots<'s, 'a> {
    semantic: &'s Semantic<'a>,
    owned_calls: BTreeSet<(u32, u32)>,
    roots: BTreeSet<SymbolId>,
    state: &'s BTreeSet<SymbolId>,
    reader_calls: BTreeSet<SourceSpan>,
    imports: &'s runtime_callbacks::RuntimeImports,
    aliases: &'s StaticHookAliases,
}

impl<'a> LetSnapshots<'_, 'a> {
    fn is_untrack(&self, call: &CallExpression<'_>) -> bool {
        self.imports
            .host(self.semantic.scoping(), self.aliases, &call.callee)
            == Some(runtime_callbacks::RuntimeCallbackHost::Snapshot)
    }

    /// Whether reading `symbol` is a live reactive read. The builder's reactive set is a
    /// flow-insensitive over-approximation, so a value binding is a source only when its own
    /// initializer reads one; reassigned locals and functions are never sources.
    fn is_source(&self, symbol: SymbolId, visiting: &mut BTreeSet<SymbolId>) -> bool {
        if self.state.contains(&symbol) {
            return true;
        }
        if !self.roots.contains(&symbol) || !visiting.insert(symbol) {
            return false;
        }
        let source = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::VariableDeclarator(declarator) => match (&declarator.id, &declarator.init) {
                (BindingPattern::BindingIdentifier(_), Some(init)) => {
                    match init.get_inner_expression() {
                        Expression::CallExpression(call) => !self.is_untrack(call),
                        Expression::ArrowFunctionExpression(_)
                        | Expression::FunctionExpression(_) => false,
                        _ => {
                            (declarator.kind == VariableDeclarationKind::Const
                                || !self.semantic.scoping().symbol_is_mutated(symbol))
                                && self.reads_source(init, visiting)
                        }
                    }
                }
                (BindingPattern::BindingIdentifier(_), None) => false,
                _ => true,
            },
            AstKind::Function(_) | AstKind::Class(_) => false,
            _ => true,
        };
        visiting.remove(&symbol);
        source
    }

    /// The first live write of `symbol` whose value reads reactive state.
    fn reactive_write(
        &self,
        identifier: &BindingIdentifier<'_>,
        declarator: &VariableDeclarator<'a>,
        owner: NodeId,
        hook: bool,
    ) -> Option<Span> {
        let nodes = self.semantic.nodes();
        let symbol = identifier.symbol_id();
        let overwritten_before = self.last_statement_assignment(symbol, owner);
        let killed = |node: NodeId, span: Span| {
            overwritten_before.is_some_and(|position| span.end <= position)
                && self.enclosing_function(node) == Some(owner)
        };
        if !killed(declarator.node_id.get(), declarator.span) {
            let init = literal_members::destructured_value(self.semantic, declarator, symbol)
                .or(declarator.init.as_ref());
            if init.is_some_and(|init| {
                !self.is_container_reference(init) && self.reads_source(init, &mut BTreeSet::new())
            }) {
                return Some(declarator.span);
            }
            // Defaults and computed keys belong only to the binding's own pattern path.
            for ancestor in nodes
                .ancestors(identifier.node_id.get())
                .take_while(|n| n.id() != declarator.node_id.get())
            {
                let input = match ancestor.kind() {
                    AstKind::AssignmentPattern(p) => Some(&p.right),
                    AstKind::BindingProperty(p) if p.computed => p.key.as_expression(),
                    _ => None,
                };
                if input.is_some_and(|expr| self.reads_source(expr, &mut BTreeSet::new())) {
                    return Some(ancestor.kind().span());
                }
            }
        }
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_write())
            .filter_map(|reference| {
                let (assignment_node, assignment) = nodes
                    .ancestors(reference.node_id())
                    .find_map(|ancestor| match ancestor.kind() {
                        AstKind::AssignmentExpression(assignment) => {
                            Some(Some((ancestor.id(), assignment)))
                        }
                        AstKind::UpdateExpression(_)
                        | AstKind::ExpressionStatement(_)
                        | AstKind::Function(_)
                        | AstKind::ArrowFunctionExpression(_) => Some(None),
                        _ => None,
                    })??;
                (!killed(assignment_node, assignment.span)
                    && !self.in_region_control_flow(assignment_node, hook)
                    && self.write_is_reactive(assignment, reference.node_id()))
                .then_some(assignment.span)
            })
            .min_by_key(|span| (span.start, span.end))
    }

    /// Start of the last unconditional `symbol = ...` statement in the owner body. Setup writes
    /// before it are overwritten before any later consumer can read them.
    fn last_statement_assignment(&self, symbol: SymbolId, owner: NodeId) -> Option<u32> {
        let nodes = self.semantic.nodes();
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_write())
            .filter_map(|reference| {
                let assignment = nodes.parent_id(reference.node_id());
                let AstKind::AssignmentExpression(expression) = nodes.get_node(assignment).kind()
                else {
                    return None;
                };
                (expression.operator == oxc::syntax::operator::AssignmentOperator::Assign
                    && self.is_unconditional_setup(assignment, owner))
                .then_some(expression.span.start)
            })
            .max()
    }

    /// Whether `node` is evaluated exactly once by a statement directly in the owner body.
    fn is_unconditional_setup(&self, node: NodeId, owner: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                AstKind::FunctionBody(_) => return nodes.parent_id(ancestor.id()) == owner,
                AstKind::ParenthesizedExpression(_)
                | AstKind::SequenceExpression(_)
                | AstKind::AssignmentExpression(_)
                | AstKind::ExpressionStatement(_)
                | AstKind::VariableDeclarator(_)
                | AstKind::VariableDeclaration(_) => {}
                _ => return false,
            }
        }
        false
    }

    /// Writes under owner-level control flow belong to the control-flow region analysis, which
    /// reports its own `FICT-R006`: in a component when the construct's test is reactive, and in
    /// a hook for any structured construct (its outputs are live when read through returned
    /// accessors).
    fn in_region_control_flow(&self, node: NodeId, hook: bool) -> bool {
        for ancestor in self.semantic.nodes().ancestors(node) {
            let control = match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    return false;
                }
                AstKind::IfStatement(statement) => Some(&statement.test),
                AstKind::ConditionalExpression(expression) => Some(&expression.test),
                AstKind::SwitchStatement(statement) => Some(&statement.discriminant),
                AstKind::WhileStatement(statement) => Some(&statement.test),
                AstKind::DoWhileStatement(statement) => Some(&statement.test),
                AstKind::ForStatement(statement) => statement.test.as_ref(),
                AstKind::ForOfStatement(statement) => Some(&statement.right),
                AstKind::ForInStatement(statement) => Some(&statement.right),
                AstKind::TryStatement(statement) if !hook => {
                    if self.contains_reactive_control(statement.span) {
                        return true;
                    }
                    continue;
                }
                AstKind::TryStatement(_) => None,
                _ => continue,
            };
            if hook
                || control.is_some_and(|control| self.reads_source(control, &mut BTreeSet::new()))
            {
                return true;
            }
        }
        false
    }

    /// Whether a construct inside `span` has a reactive test, making the enclosing statement a
    /// control-flow region.
    fn contains_reactive_control(&self, span: Span) -> bool {
        self.semantic.nodes().iter().any(|node| {
            let test = match node.kind() {
                AstKind::IfStatement(statement) => &statement.test,
                AstKind::SwitchStatement(statement) => &statement.discriminant,
                AstKind::ConditionalExpression(expression) => &expression.test,
                AstKind::WhileStatement(statement) => &statement.test,
                AstKind::DoWhileStatement(statement) => &statement.test,
                _ => return false,
            };
            span.start <= test.span().start
                && test.span().end <= span.end
                && self.reads_source(test, &mut BTreeSet::new())
        })
    }

    fn write_is_reactive(&self, assignment: &AssignmentExpression<'a>, reference: NodeId) -> bool {
        if self.is_container_reference(&assignment.right) {
            return false;
        }
        if self.reads_source(&assignment.right, &mut BTreeSet::new()) {
            return true;
        }
        // A synchronous iteration callback (`items.forEach(item => { total += item })`) stores
        // values derived from its reactive receiver.
        let nodes = self.semantic.nodes();
        let Some(callback) = self.enclosing_function(reference) else {
            return false;
        };
        let callback_span = nodes.get_node(callback).kind().span();
        let (_, parent) = self.skip_parentheses(callback);
        matches!(parent, AstKind::CallExpression(call)
            if call.arguments.iter().any(|argument| argument.span() == callback_span)
                && self.reads_source(&call.callee, &mut BTreeSet::new()))
    }

    /// Whether `expression` is a whole hook or factory result, such as `state = other` for
    /// `const other = useCounter()`. Storing the object keeps its accessors live; only the
    /// value macros and calls known to synchronously read captured state store a value.
    fn is_container_reference(&self, expression: &Expression<'_>) -> bool {
        let Expression::Identifier(identifier) = expression.get_inner_expression() else {
            return false;
        };
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), identifier) else {
            return false;
        };
        if self.state.contains(&symbol) {
            return false;
        }
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        matches!(
            declarator.init.as_ref().map(Expression::get_inner_expression),
            Some(Expression::CallExpression(call))
                if !self.reader_calls.contains(&source_span(call.span))
                    && !matches!(call.callee.get_inner_expression(),
                    Expression::Identifier(callee)
                        if matches!(callee.name.as_str(), "$state" | "$memo" | "$async"))
        )
    }

    fn reads_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
        let nodes = self.semantic.nodes();
        if nodes.ancestor_kinds(expr.node_id()).any(|kind| {
            matches!(kind, AstKind::CallExpression(call)
            if self.is_untrack(call) && call.arguments.first().and_then(Argument::as_expression)
                .and_then(explicit_snapshots::synchronous_callback_body)
                .is_some_and(|body| body.span.contains_inclusive(expr.span())))
        }) {
            return false;
        }
        let scope = nodes.get_node(expr.node_id()).scope_id();
        let scoping = self.semantic.scoping();
        implicit_reads::lexical_reads(self.semantic, &self.roots, expr, true)
            .into_iter()
            .any(|symbol| {
                scoping
                    .scope_ancestors(scope)
                    .any(|s| s == scoping.symbol_scope_id(symbol))
                    && self.is_source(symbol, visiting)
            })
    }

    fn has_consumer(
        &self,
        symbol: SymbolId,
        owner: NodeId,
        hook: bool,
        active: &mut BTreeSet<SymbolId>,
    ) -> bool {
        if !active.insert(symbol) {
            return false;
        }
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_read())
            .any(|reference| self.is_consumer_read(reference.node_id(), owner, hook, active))
    }

    fn is_consumer_read(
        &self,
        node: NodeId,
        owner: NodeId,
        hook: bool,
        active: &mut BTreeSet<SymbolId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let mut deferred = false;
        // A hook returns its own values: only a local returned unchanged, or as a member of the
        // returned object or array literal, becomes a returned accessor. A computed return is a
        // setup value either way.
        let mut bare = true;
        for ancestor in nodes.ancestors(node) {
            bare &= matches!(
                ancestor.kind(),
                AstKind::ParenthesizedExpression(_)
                    | AstKind::ObjectProperty(_)
                    | AstKind::ObjectExpression(_)
                    | AstKind::ArrayExpression(_)
                    | AstKind::ReturnStatement(_)
            );
            match ancestor.kind() {
                AstKind::JSXAttribute(attribute) => {
                    let JSXAttributeName::Identifier(name) = &attribute.name else {
                        return true;
                    };
                    let name = name.name.as_str();
                    let handler = name.len() > 2
                        && name.starts_with("on")
                        && name[2..].starts_with(|c: char| c.is_ascii_uppercase());
                    return !handler && name != "ref";
                }
                AstKind::JSXExpressionContainer(_) => {
                    if !matches!(nodes.parent_kind(ancestor.id()), AstKind::JSXAttribute(_)) {
                        return true;
                    }
                }
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == owner {
                        return false;
                    }
                    let span = ancestor.kind().span();
                    let (_, parent) = self.skip_parentheses(ancestor.id());
                    if let AstKind::CallExpression(call) = parent
                        && call
                            .arguments
                            .first()
                            .is_some_and(|first| first.span() == span)
                        && self.owned_calls.contains(&(call.span.start, call.span.end))
                    {
                        return true;
                    }
                    deferred = true;
                }
                AstKind::ReturnStatement(_) if !deferred => {
                    return (!hook || bare)
                        && self.enclosing_function(ancestor.id()) == Some(owner);
                }
                AstKind::VariableDeclarator(declarator) if !deferred => {
                    return declarator.kind == VariableDeclarationKind::Const
                        && declarator.init.is_some()
                        && self.enclosing_function(ancestor.id()) == Some(owner)
                        && matches!(&declarator.id, BindingPattern::BindingIdentifier(derived)
                            if self.has_consumer(derived.symbol_id(), owner, hook, active));
                }
                _ => {}
            }
        }
        false
    }

    fn enclosing_function(&self, node: NodeId) -> Option<NodeId> {
        self.semantic
            .nodes()
            .ancestors(node)
            .find(|ancestor| {
                matches!(
                    ancestor.kind(),
                    AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
                )
            })
            .map(|ancestor| ancestor.id())
    }

    fn skip_parentheses(&self, mut node: NodeId) -> (NodeId, AstKind<'a>) {
        let nodes = self.semantic.nodes();
        loop {
            let parent = nodes.parent_kind(node);
            if matches!(parent, AstKind::ParenthesizedExpression(_)) {
                node = nodes.parent_id(node);
            } else {
                return (node, parent);
            }
        }
    }
}
