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
        let analysis =
            LetSnapshots::new(self.semantic, reactive_symbols, state_symbols, owned_calls);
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
            let BindingPattern::BindingIdentifier(identifier) = &declarator.id else {
                continue;
            };
            let symbol = identifier.symbol_id();
            if state_symbols.contains(&symbol) || !self.semantic.scoping().symbol_is_mutated(symbol)
            {
                continue;
            }
            let Some(owner) = analysis.enclosing_function(node.id()) else {
                continue;
            };
            let owner_span = self.semantic.nodes().get_node(owner).kind().span();
            let Some(hook) = owners.get(&(owner_span.start, owner_span.end)).copied() else {
                continue;
            };
            let Some(write) = analysis.reactive_write(symbol, declarator, owner, hook) else {
                continue;
            };
            if !analysis.has_consumer(symbol, owner, hook, &mut BTreeSet::new()) {
                continue;
            }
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
        self.diagnostics.extend(diagnostics);
    }
}

struct LetSnapshots<'s, 'a> {
    semantic: &'s Semantic<'a>,
    owned_calls: BTreeSet<(u32, u32)>,
    reactive: &'s BTreeSet<SymbolId>,
    state: &'s BTreeSet<SymbolId>,
    /// Reads of possibly reactive symbols outside `untrack`, sorted by source position.
    reactive_reads: Vec<(u32, SymbolId, NodeId)>,
}

impl<'s, 'a> LetSnapshots<'s, 'a> {
    fn new(
        semantic: &'s Semantic<'a>,
        reactive: &'s BTreeSet<SymbolId>,
        state: &'s BTreeSet<SymbolId>,
        owned_calls: BTreeSet<(u32, u32)>,
    ) -> Self {
        let mut analysis = Self {
            semantic,
            owned_calls,
            reactive,
            state,
            reactive_reads: Vec::new(),
        };
        let mut reads = Vec::new();
        for symbol in reactive.union(state) {
            for reference in semantic.symbol_references(*symbol) {
                if !reference.is_read() || analysis.is_untracked(reference.node_id()) {
                    continue;
                }
                let span = semantic.nodes().get_node(reference.node_id()).kind().span();
                reads.push((span.start, *symbol, reference.node_id()));
            }
        }
        reads.sort();
        analysis.reactive_reads = reads;
        analysis
    }

    fn is_untracked(&self, node: NodeId) -> bool {
        self.semantic.nodes().ancestors(node).any(|ancestor| {
            let AstKind::CallExpression(call) = ancestor.kind() else {
                return false;
            };
            let Expression::Identifier(callee) = call.callee.get_inner_expression() else {
                return false;
            };
            callee.name == "untrack"
                && identifier_symbol(self.semantic.scoping(), callee)
                    .is_some_and(|symbol| self.semantic.scoping().symbol_flags(symbol).is_import())
        })
    }

    /// Whether reading `symbol` is a live reactive read. The builder's reactive set is a
    /// flow-insensitive over-approximation, so a value binding is a source only when its own
    /// initializer reads one; reassigned locals and functions are never sources.
    fn is_source(&self, symbol: SymbolId, visiting: &mut BTreeSet<SymbolId>) -> bool {
        if self.state.contains(&symbol) {
            return true;
        }
        if !self.reactive.contains(&symbol) || !visiting.insert(symbol) {
            return false;
        }
        let source = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::VariableDeclarator(declarator) => match (&declarator.id, &declarator.init) {
                (BindingPattern::BindingIdentifier(_), Some(init)) => {
                    match init.get_inner_expression() {
                        Expression::CallExpression(_) => true,
                        Expression::ArrowFunctionExpression(_)
                        | Expression::FunctionExpression(_) => false,
                        _ => {
                            (declarator.kind == VariableDeclarationKind::Const
                                || !self.semantic.scoping().symbol_is_mutated(symbol))
                                && self.reads_source(init.span(), visiting)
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
        symbol: SymbolId,
        declarator: &VariableDeclarator<'_>,
        owner: NodeId,
        hook: bool,
    ) -> Option<Span> {
        let nodes = self.semantic.nodes();
        let overwritten_before = self.last_statement_assignment(symbol, owner);
        let killed = |node: NodeId, span: Span| {
            overwritten_before.is_some_and(|position| span.end <= position)
                && self.enclosing_function(node) == Some(owner)
        };
        let declarator_node = self.semantic.symbol_declaration(symbol).id();
        if let Some(init) = &declarator.init
            && !killed(declarator_node, declarator.span)
            && !self.is_container_reference(init)
            && self.reads_source(init.span(), &mut BTreeSet::new())
        {
            return Some(declarator.span);
        }
        let mut writes: Vec<Span> = self
            .semantic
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
            .collect();
        writes.sort_by_key(|span| (span.start, span.end));
        writes.into_iter().next()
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
                AstKind::IfStatement(statement) => Some(statement.test.span()),
                AstKind::ConditionalExpression(expression) => Some(expression.test.span()),
                AstKind::SwitchStatement(statement) => Some(statement.discriminant.span()),
                AstKind::WhileStatement(statement) => Some(statement.test.span()),
                AstKind::DoWhileStatement(statement) => Some(statement.test.span()),
                AstKind::ForStatement(statement) => statement.test.as_ref().map(GetSpan::span),
                AstKind::ForOfStatement(statement) => Some(statement.right.span()),
                AstKind::ForInStatement(statement) => Some(statement.right.span()),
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
                AstKind::IfStatement(statement) => statement.test.span(),
                AstKind::SwitchStatement(statement) => statement.discriminant.span(),
                AstKind::ConditionalExpression(expression) => expression.test.span(),
                AstKind::WhileStatement(statement) => statement.test.span(),
                AstKind::DoWhileStatement(statement) => statement.test.span(),
                _ => return false,
            };
            span.start <= test.start
                && test.end <= span.end
                && self.reads_source(test, &mut BTreeSet::new())
        })
    }

    fn write_is_reactive(&self, assignment: &AssignmentExpression<'_>, reference: NodeId) -> bool {
        if self.is_container_reference(&assignment.right) {
            return false;
        }
        if self.reads_source(assignment.right.span(), &mut BTreeSet::new()) {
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
                && self.reads_source(call.callee.span(), &mut BTreeSet::new()))
    }

    /// Whether `expression` is a whole hook or factory result, such as `state = other` for
    /// `const other = useCounter()`. Storing the object keeps its accessors live; only the
    /// value macros `$state`, `$memo` and `$async` read a value.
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
                if !matches!(call.callee.get_inner_expression(),
                    Expression::Identifier(callee)
                        if matches!(callee.name.as_str(), "$state" | "$memo" | "$async"))
        )
    }

    /// Whether `span` reads a live reactive source outside functions nested in it.
    fn reads_source(&self, span: Span, visiting: &mut BTreeSet<SymbolId>) -> bool {
        let start = self
            .reactive_reads
            .partition_point(|(position, ..)| *position < span.start);
        self.reactive_reads[start..]
            .iter()
            .take_while(|(position, ..)| *position < span.end)
            .any(|(_, symbol, node)| {
                !self.enclosing_function(*node).is_some_and(|function| {
                    let function = self.semantic.nodes().get_node(function).kind().span();
                    span.start <= function.start && function.end <= span.end
                }) && self.is_source(*symbol, visiting)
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
