//! Mutable locals that store reactive reads and are then read by reactive consumers.
//!
//! A reassigned `let` (or `var`) is ordinary storage. `let total = 0; total = count * 2` stores
//! one value computed during setup, and a JSX child, `$memo`/`$effect` callback or returned
//! value that reads `total` later never observes another one. Such a consumer cannot be
//! guaranteed, so the shape reports `FICT-R006` and fails closed under `strictGuarantee`.
//! Writes that only read `untrack(...)` snapshots, and locals read only by setup code or event
//! handlers, keep ordinary JavaScript semantics.
mod fields;

use super::*;
use oxc::ast::ast::{JSXAttributeName, VariableDeclarationKind, VariableDeclarator};
use oxc::syntax::node::NodeId;

impl Builder<'_, '_> {
    pub(super) fn validate_reactive_let_snapshots(
        &mut self,
        calls: &[CallFact],
        reactive_symbols: &BTreeSet<SymbolId>,
        state_symbols: &BTreeSet<SymbolId>,
        imports: &runtime_callbacks::RuntimeImports,
        aliases: &StaticHookAliases,
        primitives: &BTreeSet<SymbolId>,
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
        let mut analysis = LetSnapshots {
            overwrites: setup_writes::Overwrites::default(),
            fields: std::cell::OnceCell::new(),
            receivers: std::cell::OnceCell::new(),
            semantic: self.semantic,
            owned_calls,
            roots: reactive_symbols.union(state_symbols).copied().collect(),
            state: state_symbols,
            containers: calls
                .iter()
                .filter(|call| {
                    call.hook.is_some()
                        || call.reactive_kind.is_some()
                        || call.runtime_creation_kind.is_some()
                })
                .map(|call| call.span)
                .collect(),
            imports,
            aliases,
        };
        analysis.overwrites = setup_writes::retain_effects(
            self.semantic,
            aliases,
            primitives,
            imports,
            &mut self.functions,
            |slot| analysis.captured(slot),
        );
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
            let Some(owner) = super::invocation::owner(self.semantic, node.id()) else {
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
        analysis.validate_fields(&owners, &mut diagnostics);
        self.diagnostics.extend(diagnostics);
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Storage {
    Local(SymbolId),
    Field(NodeId, fields::Property),
}

type Transfers = Vec<(Storage, u32, Option<Reader>)>;

struct LetSnapshots<'s, 'a> {
    overwrites: setup_writes::Overwrites,
    fields: std::cell::OnceCell<fields::Index<'a>>,
    receivers: std::cell::OnceCell<fields::receivers::Receivers>,
    semantic: &'s Semantic<'a>,
    owned_calls: BTreeSet<(u32, u32)>,
    roots: BTreeSet<SymbolId>,
    state: &'s BTreeSet<SymbolId>,
    containers: BTreeSet<SourceSpan>,
    imports: &'s runtime_callbacks::RuntimeImports,
    aliases: &'s StaticHookAliases,
}

// A closure captures a binding, not its current value. Preserve the live interval
// through aliases until the getter or callback actually runs.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Reader {
    property: Option<NodeId>,
    start: u32,
    end: u32,
}

impl Reader {
    fn live(self, pos: u32) -> bool {
        (self.start..self.end).contains(&pos)
    }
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
                        // Function creation is inert. The lexical call visitor
                        // checks the body and applicable defaults at invocation.
                        Expression::CallExpression(call) => {
                            !self.is_untrack(call)
                                && literal_members::callable(self.semantic, init).is_none()
                        }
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
        let used = |start| self.has_consumer(symbol, owner, hook, start);
        if let Some(init) = &declarator.init
            && used(declarator.span.end)
            && self.pattern_reads_source(identifier.node_id.get(), declarator.node_id.get(), init)
        {
            return Some(declarator.span);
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
                if self.in_region_control_flow(assignment_node, hook) {
                    return None;
                }
                let direct = self.pattern_reads_source(
                    reference.node_id(),
                    assignment_node,
                    &assignment.right,
                );
                let function = invocation::owner(self.semantic, assignment_node)?;
                let live = if function == owner {
                    direct && used(assignment.span.end)
                } else if !literal_members::local_calls(self.semantic, function).is_empty()
                    || self.projected(function)
                {
                    // A named helper can run after an overwrite, or receive a
                    // reactive argument on just one of several invocations.
                    self.setup_sites(
                        assignment_node,
                        owner,
                        (!direct).then_some(&assignment.right),
                    )
                    .into_iter()
                    .any(used)
                } else {
                    direct && !self.skipped_callback(function) && used(0)
                };
                live.then_some(assignment.span)
            })
            .min_by_key(|span| (span.start, span.end))
    }

    /// A setup write kills this value only after earlier readers have consumed it.
    fn next_overwrite(&self, symbol: SymbolId, owner: NodeId, start: u32) -> Option<u32> {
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
                    && expression.span.start >= start
                    && self.is_unconditional_setup(assignment, owner))
                .then_some(expression.span.end)
            })
            .min()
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

    fn pattern_reads_source(&self, target: NodeId, root: NodeId, source: &Expression<'a>) -> bool {
        let input = literal_members::pattern_input(self.semantic, target, root, source);
        let reads = |e: &Expression<'a>| self.reads_source(e, &mut BTreeSet::new());
        input.evaluated.into_iter().any(reads)
            || input.getters.into_iter().any(|getter| {
                implicit_reads::getter_reads(self.semantic, self.aliases, &self.roots, getter)
                    .into_iter()
                    .any(|symbol| self.is_source(symbol, &mut BTreeSet::new()))
            })
            || (!self.is_container_reference(input.value) && reads(input.value))
    }

    fn skipped_callback(&self, callback: NodeId) -> bool {
        let skipped = |node| {
            let (node, parent) = self.skip_parentheses(node);
            let nodes = self.semantic.nodes();
            // Merely creating a bound function does not execute its body.
            if matches!(parent,AstKind::StaticMemberExpression(m) if m.object.node_id()==node && m.property.name=="bind")
                && let AstKind::CallExpression(c) = nodes.parent_kind(parent.node_id())
                && c.callee.node_id() == parent.node_id()
            {
                return match nodes.parent_kind(c.node_id()) {
                    AstKind::VariableDeclarator(d) => {
                        d.id.get_binding_identifier().is_some_and(|id| {
                            self.semantic
                                .symbol_references(id.symbol_id())
                                .next()
                                .is_none()
                        })
                    }
                    AstKind::ExpressionStatement(_) => true,
                    _ => false,
                };
            }
            matches!(parent,AstKind::CallExpression(call)
                if call.arguments.first().is_some_and(|arg|arg.node_id()==node)
                && super::invocation::skips_iteration(self.semantic,call,None)
                && super::invocation::intact_array_prototypes(self.aliases))
        };
        if skipped(callback) {
            return true;
        }
        if super::invocation::owner(self.semantic, callback).is_none() {
            return false;
        }
        let (id, parent) = self.skip_parentheses(callback);
        let binding = match parent {
            AstKind::VariableDeclarator(d)
                if d.kind == VariableDeclarationKind::Const
                    && d.init.as_ref().is_some_and(|init| init.node_id() == id) =>
            {
                d.id.get_binding_identifier()
            }
            _ => match self.semantic.nodes().get_node(callback).kind() {
                AstKind::Function(f) if f.is_declaration() => f.id.as_ref(),
                _ => None,
            },
        };
        let Some(binding) = binding else {
            return false;
        };
        self.semantic
            .symbol_references(binding.symbol_id())
            .all(|r| skipped(r.node_id()))
    }

    /// Whether `expression` is a whole hook or factory result, such as `state = other` for
    /// `const other = useCounter()`. Only recognized containers preserve live accessors.
    /// Ordinary calls such as String(n) and Math.max(n, 0) can produce scalar values.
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
                if self.containers.contains(&source_span(call.span))
        )
    }

    fn reads_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
        let nodes = self.semantic.nodes();
        // Assignment defaults and zero-argument reads of a literal signal
        // cannot go stale if the handle has no writer or other escape.
        let value = expr.get_inner_expression();
        let read = match value {
            Expression::CallExpression(call) if call.arguments.is_empty() => {
                call.callee.get_inner_expression()
            }
            _ => value,
        };
        if let Expression::Identifier(id) = read
            && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            && self.state.contains(&symbol)
            && let AstKind::VariableDeclarator(decl) =
                self.semantic.symbol_declaration(symbol).kind()
            && let Some(Expression::CallExpression(init)) =
                decl.init.as_ref().map(Expression::get_inner_expression)
            && init
                .arguments
                .first()
                .and_then(Argument::as_expression)
                .is_some_and(|arg| arg.get_inner_expression().is_literal())
            && self.semantic.symbol_references(symbol).all(|reference| {
                let (target, parent) = self.skip_parentheses(reference.node_id());
                matches!(parent, AstKind::CallExpression(call)
                    if call.arguments.is_empty() && call.callee.node_id() == target)
                    || (reference.node_id() == value.node_id()
                        && matches!(
                            parent,
                            AstKind::AssignmentTargetWithDefault(_)
                                | AstKind::AssignmentTargetPropertyIdentifier(_)
                        ))
            })
        {
            return false;
        }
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
        implicit_reads::lexical_reads(self.semantic, self.aliases, &self.roots, expr, true)
            .into_iter()
            .any(|symbol| {
                scoping
                    .scope_ancestors(scope)
                    .any(|s| s == scoping.symbol_scope_id(symbol))
                    && self.is_source(symbol, visiting)
            })
    }

    /// Follow transfers in source order. An alias can outlive an overwrite of the
    /// original. Use a worklist so long chains and cycles cannot recurse indefinitely.
    fn has_consumer(&self, symbol: SymbolId, owner: NodeId, hook: bool, start: u32) -> bool {
        self.follow_transfers(owner, hook, vec![(Storage::Local(symbol), start, None)])
    }

    fn follow_transfers(&self, owner: NodeId, hook: bool, mut pending: Transfers) -> bool {
        let mut visited = BTreeSet::new();
        while let Some((storage, start, reader)) = pending.pop() {
            if !visited.insert((storage.clone(), start, reader)) {
                continue;
            }
            let symbol = match storage {
                Storage::Local(symbol) => symbol,
                Storage::Field(root, key) => {
                    if self.field_consumer((root, key), owner, hook, start, reader, &mut pending) {
                        return true;
                    }
                    continue;
                }
            };
            // A parameter receives this value only on this invocation.
            // A later call of the same helper has its own arguments.
            let decl = self.semantic.symbol_declaration(symbol);
            let parameter = matches!(
                decl.kind(),
                AstKind::FormalParameter(_) | AstKind::FormalParameterRest(_)
            );
            let replaced = parameter
                .then(|| {
                    invocation::owner(self.semantic, decl.id())
                        .and_then(|f| self.next_overwrite(symbol, f, 0))
                })
                .flatten();
            let end = if parameter {
                start.saturating_add(1)
            } else {
                self.next_overwrite(symbol, owner, start)
                    .unwrap_or(u32::MAX)
            };
            for reference in self
                .semantic
                .symbol_references(symbol)
                .filter(|r| r.is_read())
            {
                let node = reference.node_id();
                let pos = self.semantic.nodes().get_node(node).kind().span().start;
                if replaced.is_some_and(|end| pos >= end)
                    || (super::invocation::owner(self.semantic, node) == Some(owner)
                        && !(start..end).contains(&pos))
                {
                    continue;
                }
                if self.is_consumer_read(node, owner, hook, reader, (start, end), &mut pending) {
                    return true;
                }
            }
        }
        false
    }

    fn is_consumer_read(
        &self,
        node: NodeId,
        owner: NodeId,
        hook: bool,
        mut reader: Option<Reader>,
        (start, end): (u32, u32),
        pending: &mut Transfers,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let read = nodes.get_node(node).kind().span();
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
            if reader.is_none()
                && self.forward_field(ancestor.kind(), owner, read, start..end, pending)
            {
                return false;
            }
            match ancestor.kind() {
                AstKind::JSXAttribute(attribute) => {
                    let JSXAttributeName::Identifier(name) = &attribute.name else {
                        return true;
                    };
                    let name = name.name.as_str();
                    let handler = name.len() > 2
                        && name.starts_with("on")
                        && name[2..].starts_with(|c: char| c.is_ascii_uppercase());
                    return reader.is_none() && !handler && name != "ref";
                }
                AstKind::JSXExpressionContainer(_) => {
                    if !matches!(nodes.parent_kind(ancestor.id()), AstKind::JSXAttribute(_)) {
                        return reader.is_none();
                    }
                }
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == owner {
                        return false;
                    }
                    let deferred = reader.get_or_insert(Reader {
                        property: None,
                        start,
                        end,
                    });
                    deferred.property = Some(nodes.parent_id(ancestor.id()));
                    if let AstKind::Function(f) = ancestor.kind()
                        && f.is_declaration()
                        && let Some(id) = &f.id
                    {
                        pending.push((Storage::Local(id.symbol_id()), 0, reader));
                        return false;
                    }
                }
                AstKind::StaticMemberExpression(m) if m.object.span().contains_inclusive(read) => {
                    if !self.select_reader(
                        &mut reader,
                        Some(m.property.name.as_str()),
                        m.span.start,
                    ) {
                        return false;
                    }
                }
                AstKind::ComputedMemberExpression(m)
                    if m.object.span().contains_inclusive(read) =>
                {
                    if !self.select_reader(
                        &mut reader,
                        static_from_entries_key_name(&m.expression).as_deref(),
                        m.span.start,
                    ) {
                        return false;
                    }
                }
                AstKind::CallExpression(call) => {
                    if self.is_untrack(call) {
                        return false;
                    }
                    if self.owned_calls.contains(&(call.span.start, call.span.end)) {
                        return true;
                    }
                    if reader.is_none()
                        && let Some(i) = call
                            .arguments
                            .iter()
                            .position(|a| a.span().contains_inclusive(read))
                        && !call.arguments.iter().take(i + 1).any(Argument::is_spread)
                    {
                        for symbol in self.input_symbols(&call.callee, i) {
                            for site in self
                                .setup_sites(ancestor.id(), owner, None)
                                .range(start..end)
                            {
                                pending.push((Storage::Local(symbol), *site, None));
                            }
                        }
                    }
                    if let Some(deferred) = reader
                        && (call.callee.span().contains_inclusive(read)
                            || implicit_reads::callback_index(self.semantic, self.aliases, call)
                                .and_then(|i| call.arguments.get(i))
                                .is_some_and(|arg| arg.span().contains_inclusive(read)))
                    {
                        if super::invocation::owner(self.semantic, ancestor.id()) == Some(owner)
                            && !deferred.live(call.span.start)
                        {
                            return false;
                        }
                        reader = None;
                    }
                }
                AstKind::ReturnStatement(_)
                    if super::invocation::owner(self.semantic, ancestor.id()) == Some(owner) =>
                {
                    return reader.is_none() && (!hook || bare);
                }
                AstKind::AssignmentExpression(a) if a.right.span().contains_inclusive(read) => {
                    if let Some(id) = direct_assignment_target_identifier(&a.left)
                        && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
                    {
                        for site in self
                            .setup_sites(ancestor.id(), owner, None)
                            .range(start..end)
                        {
                            pending.push((Storage::Local(symbol), *site, reader));
                        }
                    }
                }
                AstKind::VariableDeclarator(decl)
                    if reader.is_none()
                        || super::invocation::owner(self.semantic, ancestor.id())
                            == Some(owner) =>
                {
                    for id in decl.id.get_binding_identifiers() {
                        if let Some(init) = &decl.init
                            && init.span().contains_inclusive(read)
                            && let Some(value) = literal_members::destructured_value(
                                self.semantic,
                                decl,
                                id.symbol_id(),
                            )
                            && init.span().contains_inclusive(value.span())
                            && !value.span().contains_inclusive(read)
                        {
                            continue;
                        }
                        let mut selected = reader;
                        if let Some(path) = literal_members::binding_path(&decl.id, id.symbol_id())
                            && let Some(key) = path.first()
                            && !self.select_reader(&mut selected, Some(key), decl.span.start)
                        {
                            continue;
                        }
                        pending.push((Storage::Local(id.symbol_id()), decl.span.end, selected));
                    }
                    return false;
                }
                _ => {}
            }
        }
        false
    }

    // Accessing a matching getter runs it immediately. A data method still
    // requires a call, and a different property never evaluates this reader.
    fn select_reader(&self, reader: &mut Option<Reader>, key: Option<&str>, pos: u32) -> bool {
        if let Some(deferred) = reader
            && let Some(id) = deferred.property.take()
            && let AstKind::ObjectProperty(property) = self.semantic.nodes().get_node(id).kind()
        {
            if let (Some(actual), Some(expected)) = (key, property.key.static_name())
                && actual != expected
            {
                return false;
            }
            if property.kind == PropertyKind::Get {
                let live = deferred.live(pos);
                *reader = None;
                return live;
            }
        }
        true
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
