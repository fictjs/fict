//! Mutable locals that store reactive reads and are then read by reactive consumers.
//!
//! A reassigned `let` (or `var`) is ordinary storage. `let total = 0; total = count * 2` stores
//! one value computed during setup, and a JSX child, `$memo`/`$effect` callback or returned
//! value that reads `total` later never observes another one. Such a consumer cannot be
//! guaranteed, so the shape reports `FICT-R006` and fails closed under `strictGuarantee`.
//! Writes that only read `untrack(...)` snapshots, and locals read only by setup code or event
//! handlers, keep ordinary JavaScript semantics.
mod aliases;
mod fields;
mod initializers;
mod mutations;
mod opaque_reads;
mod private_storage;

use super::*;
use oxc::ast::ast::{JSXAttributeName, VariableDeclarationKind, VariableDeclarator};
use oxc::syntax::node::NodeId;
use std::rc::Rc;

impl Builder<'_, '_> {
    /// State of a component or hook that nothing can write after setup, and the values derived
    /// from it alone: no nested function writes the state, and its accessor does not leave the
    /// function.
    pub(super) fn settled_state(
        &self,
        symbols: &ReactiveSymbolAnalysis,
        aliases: &StaticHookAliases,
    ) -> BTreeSet<SymbolId> {
        let mut settled: BTreeSet<_> = symbols
            .state
            .iter()
            .copied()
            .filter(|symbol| {
                let declaration = self.semantic.symbol_declaration(*symbol);
                let owner = invocation::owner(self.semantic, declaration.id());
                matches!(declaration.kind(), AstKind::VariableDeclarator(_))
                    && owner.is_some()
                    && self
                        .semantic
                        .symbol_references(*symbol)
                        .all(|reference| !self.may_write_later(reference, owner))
            })
            .collect();
        if settled.is_empty() {
            return settled;
        }
        let roots = symbols.state.union(&symbols.reactive).copied().collect();
        for node in self.semantic.nodes().iter() {
            let AstKind::VariableDeclarator(declarator) = node.kind() else {
                continue;
            };
            let (BindingPattern::BindingIdentifier(id), Some(init)) =
                (&declarator.id, &declarator.init)
            else {
                continue;
            };
            let symbol = id.symbol_id();
            if symbols.reactive.contains(&symbol)
                && !self.semantic.scoping().symbol_is_mutated(symbol)
            {
                let reads =
                    implicit_reads::lexical_reads(self.semantic, aliases, &roots, init, true);
                if !reads.is_empty() && reads.is_subset(&settled) {
                    settled.insert(symbol);
                }
            }
        }
        settled
    }

    /// Whether code that runs after setup may write state through `reference`.
    fn may_write_later(
        &self,
        reference: &oxc::syntax::reference::Reference,
        owner: Option<NodeId>,
    ) -> bool {
        let node = reference.node_id();
        let (mut value, mut parent) = literal_members::outer(self.semantic, node);
        if invocation::owner(self.semantic, node) != owner {
            // Inside another function, `count` is the current value, and `count(2)` writes
            // through the accessor.
            return reference.is_write()
                || matches!(parent, AstKind::CallExpression(call)
                    if call.callee.node_id() == value && !call.arguments.is_empty());
        }
        loop {
            let selected = match parent {
                AstKind::ReturnStatement(_)
                | AstKind::ObjectProperty(_)
                | AstKind::ArrayExpression(_)
                | AstKind::SpreadElement(_)
                // `ref={element}` hands the accessor to the runtime.
                | AstKind::JSXExpressionContainer(_) => return true,
                AstKind::LogicalExpression(expression) => expression.node_id(),
                AstKind::ConditionalExpression(expression)
                    if expression.test.node_id() != value =>
                {
                    expression.node_id()
                }
                AstKind::SequenceExpression(sequence)
                    if sequence
                        .expressions
                        .last()
                        .is_some_and(|last| last.node_id() == value) =>
                {
                    sequence.node_id()
                }
                _ => return false,
            };
            (value, parent) = literal_members::outer(self.semantic, selected);
        }
    }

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
            computed_returns: std::cell::Cell::new(false),
            settled: &self.settled_state,
            owners: &owners,
            live_reads: std::cell::OnceCell::new(),
            overwrites: setup_writes::Overwrites::default(),
            derived_edits: BTreeMap::new(),
            holders: std::cell::OnceCell::new(),
            last_edits: std::cell::OnceCell::new(),
            fields: std::cell::OnceCell::new(),
            callers: std::cell::OnceCell::new(),
            links: std::cell::OnceCell::new(),
            answers: Answers::default(),
            edits: std::cell::OnceCell::new(),
            edit_inputs: std::cell::OnceCell::new(),
            receivers: std::cell::OnceCell::new(),
            jumps: std::cell::OnceCell::new(),
            ordered: std::cell::OnceCell::new(),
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
        // These answers did not know the overwrites yet.
        analysis.answers = Answers::default();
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
            let owner = super::invocation::owner(self.semantic, node.id());
            for identifier in declarator.id.get_binding_identifiers() {
                let symbol = identifier.symbol_id();
                if state_symbols.contains(&symbol)
                    || !self.semantic.scoping().symbol_is_mutated(symbol)
                {
                    continue;
                }
                let homes: BTreeSet<_> = self
                    .semantic
                    .symbol_references(symbol)
                    .filter(|reference| reference.is_write())
                    .flat_map(|write| analysis.homes(symbol, write.node_id()))
                    .collect();
                let written = homes.into_iter().find_map(|owner| {
                    let span = self.semantic.nodes().get_node(owner).kind().span();
                    let hook = *owners.get(&(span.start, span.end))?;
                    analysis
                        .reactive_write(identifier, declarator, owner, hook)
                        .or_else(|| {
                            // A hook also hands over a value that it computes from the local.
                            // That value goes stale unless nothing ever changes the state
                            // behind it.
                            hook.then(|| {
                                analysis.computed_returns.set(true);
                                let write =
                                    analysis.reactive_write(identifier, declarator, owner, hook);
                                analysis.computed_returns.set(false);
                                write
                            })
                            .flatten()
                        })
                });
                let Some((write, stores)) = written else {
                    continue;
                };
                let cause = if stores {
                    "stores a reactive read, but it is plain storage"
                } else {
                    "is written under a reactive condition, but setup runs the write once"
                };
                diagnostics.push(
                    Diagnostic::new(
                        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                        DiagnosticSeverity::Warning,
                        format!(
                            "{} `{}` {cause}; reactive consumers that read it keep a one-time snapshot.",
                            if owner.is_some() {
                                "Mutable local"
                            } else {
                                "Module variable"
                            },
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
        for function in &self.function_facts {
            if self.functions[function.id.as_usize()].kind != FunctionKind::Component {
                continue;
            }
            let props = function.parameters.first().and_then(|p| p.direct_binding);
            let Some(write) = props.and_then(|props| analysis.props_copy(props)) else {
                continue;
            };
            diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                    DiagnosticSeverity::Warning,
                    "This assignment replaces the component props with a copy of their current values; reactive consumers that read them later keep a one-time snapshot.",
                )
                .with_primary_span(source_span(write))
                .with_guarantee_class(GuaranteeClass::Fallback)
                .with_help(
                    "use mergeProps(defaults, props), which stays reactive, or declare the copy as a derived `const`",
                ),
            );
        }
        let resource_inputs = self
            .resource_input_snapshots
            .values()
            .filter_map(|plan| plan.initializer)
            .collect();
        analysis.validate_initializers(&mut diagnostics);
        analysis.derived_edits = analysis.derived_edits(&owners, &resource_inputs);
        analysis.answers = Answers::default();
        analysis.validate_fields(&owners, &mut diagnostics);
        analysis.validate_mutations(&owners, &mut diagnostics);
        let (kept_locals, stale) = analysis.later_writes(&owners);
        analysis.validate_replays(&owners, &stale, &mut diagnostics);
        let binding = |symbol: &SymbolId| self.symbol_to_binding.get(symbol).copied();
        let mut derivations = BTreeMap::<_, fict_hir::DerivationPlan>::new();
        for (symbol, locals) in &kept_locals {
            if let Some(id) = binding(symbol) {
                derivations.entry(id).or_default().kept_locals =
                    locals.iter().filter_map(binding).collect();
            }
        }
        for (symbol, edits) in &analysis.derived_edits {
            if let Some(id) = binding(symbol) {
                derivations.entry(id).or_default().edits =
                    edits.iter().copied().map(source_span).collect();
            }
        }
        self.derivations = derivations;
        self.diagnostics.extend(diagnostics);
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Storage {
    Local(SymbolId),
    Field(NodeId, fields::Property),
    /// The container that a local holds, with the edited properties when they are known.
    Contents(SymbolId, Option<Vec<String>>),
}

type Transfers = Vec<(Storage, u32, Option<Reader>)>;

type Cache<K, V> = std::cell::RefCell<BTreeMap<K, V>>;

/// Answers that the search for consumers needs many times. They do not change once the setup
/// writes are known.
#[derive(Default)]
struct Answers {
    sources: Cache<(SymbolId, bool), bool>,
    consumers: Cache<(SymbolId, NodeId, u32, bool), bool>,
    slots: Cache<NodeId, bool>,
    replays: Cache<(NodeId, NodeId), Rc<[mutations::Replay]>>,
    sites: Cache<(NodeId, NodeId, Option<NodeId>), BTreeSet<u32>>,
    edited: Cache<NodeId, Rc<[(mutations::Container, aliases::Reach)]>>,
    hidden: Cache<SymbolId, Option<NodeId>>,
}

struct LetSnapshots<'s, 'a> {
    answers: Answers,
    edits: std::cell::OnceCell<BTreeMap<NodeId, mutations::Edit<'a>>>,
    /// Whether a value that a hook computes and returns counts as a consumer. State that nothing
    /// writes is not a source then.
    computed_returns: std::cell::Cell<bool>,
    settled: &'s BTreeSet<SymbolId>,
    /// Components and hooks by position, and whether each one is a hook.
    owners: &'s BTreeMap<(u32, u32), bool>,
    live_reads: std::cell::OnceCell<Vec<u32>>,
    overwrites: setup_writes::Overwrites,
    /// Statements that run inside the derivation of the container they edit.
    derived_edits: BTreeMap<SymbolId, Vec<Span>>,
    holders: std::cell::OnceCell<BTreeMap<NodeId, Vec<SymbolId>>>,
    last_edits: std::cell::OnceCell<BTreeMap<SymbolId, u32>>,
    fields: std::cell::OnceCell<fields::Index<'a>>,
    callers: std::cell::OnceCell<BTreeMap<NodeId, Vec<&'a CallExpression<'a>>>>,
    links: std::cell::OnceCell<aliases::Links>,
    /// Edits of a container by the expressions whose values they store.
    edit_inputs: std::cell::OnceCell<BTreeMap<NodeId, Vec<NodeId>>>,
    receivers: std::cell::OnceCell<fields::receivers::Receivers>,
    jumps: std::cell::OnceCell<Vec<NodeId>>,
    /// Declarations that keep setup order instead of becoming derived values.
    ordered: std::cell::OnceCell<BTreeSet<NodeId>>,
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
    /// How many calls it takes to run the read. A factory that returns a closure needs two.
    depth: u8,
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
        if !visiting.is_empty() {
            return self.finds_source(symbol, visiting);
        }
        let key = (symbol, self.computed_returns.get());
        if let Some(&known) = self.answers.sources.borrow().get(&key) {
            return known;
        }
        let source = self.finds_source(symbol, visiting);
        self.answers.sources.borrow_mut().insert(key, source);
        source
    }

    fn finds_source(&self, symbol: SymbolId, visiting: &mut BTreeSet<SymbolId>) -> bool {
        if self.state.contains(&symbol) {
            return !visiting.contains(&symbol)
                && (!self.computed_returns.get() || !self.settled.contains(&symbol));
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
                                && (self.containers.contains(&source_span(call.span))
                                    || !self.semantic.scoping().symbol_is_mutated(symbol)
                                        && literal_members::callable(self.semantic, &call.callee)
                                            .is_none()
                                    || self.follows_source(init, visiting))
                        }
                        Expression::ArrowFunctionExpression(_)
                        | Expression::FunctionExpression(_) => false,
                        _ => {
                            (declarator.kind == VariableDeclarationKind::Const
                                || !self.semantic.scoping().symbol_is_mutated(symbol))
                                && self.follows_source(init, visiting)
                        }
                    }
                }
                (BindingPattern::BindingIdentifier(_), None) => false,
                (pattern, Some(init)) => {
                    // The names of an object that a hook or unknown code returned may be live.
                    let source = literal_members::stored(self.semantic, init);
                    let returned = matches!(source, Expression::CallExpression(call)
                        if !self.is_untrack(call)
                            && (self.containers.contains(&source_span(call.span))
                                || literal_members::callable(self.semantic, &call.callee).is_none()));
                    let names = pattern.get_binding_identifiers();
                    let name = names.iter().find(|id| id.symbol_id() == symbol);
                    returned
                        || name.is_none_or(|id| {
                            let (target, root) = (id.node_id.get(), declarator.node_id.get());
                            self.pattern_reads_source(target, root, init, visiting)
                        })
                }
                _ => true,
            },
            AstKind::Function(_) | AstKind::Class(_) => false,
            _ => true,
        };
        visiting.remove(&symbol);
        source
    }

    /// The first live write of `symbol` that depends on reactive state, and whether its value
    /// does. A constant can also be written under a reactive condition.
    fn reactive_write(
        &self,
        identifier: &BindingIdentifier<'_>,
        declarator: &VariableDeclarator<'a>,
        owner: NodeId,
        hook: bool,
    ) -> Option<(Span, bool)> {
        let nodes = self.semantic.nodes();
        let symbol = identifier.symbol_id();
        let used = |start| self.has_consumer(symbol, owner, hook, start);
        if let Some(init) = &declarator.init
            && used(declarator.span.end)
            && self.pattern_reads_source(
                identifier.node_id.get(),
                declarator.node_id.get(),
                init,
                &mut BTreeSet::new(),
            )
        {
            return Some((declarator.span, true));
        }
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_write())
            .filter_map(|reference| {
                let (assignment_node, assigned) = nodes.ancestors(reference.node_id()).find_map(
                    |ancestor| match ancestor.kind() {
                        AstKind::AssignmentExpression(assignment) => {
                            Some(Some((ancestor.id(), Some(&assignment.right))))
                        }
                        AstKind::UpdateExpression(_) => Some(Some((ancestor.id(), None))),
                        AstKind::ExpressionStatement(_)
                        | AstKind::Function(_)
                        | AstKind::ArrowFunctionExpression(_) => Some(None),
                        _ => None,
                    },
                )??;
                if self.leaves_no_trace(symbol, assignment_node, None)
                    || !self.declared_by(symbol, owner)
                        && !self.replays(assignment_node, owner).is_empty()
                {
                    return None;
                }
                if self.in_region_control_flow(assignment_node, hook)
                    && (!hook || self.region_output(symbol, assignment_node, owner))
                {
                    return None;
                }
                let span = nodes.get_node(assignment_node).kind().span();
                let direct = assigned.is_some_and(|value| {
                    self.pattern_reads_source(
                        reference.node_id(),
                        assignment_node,
                        value,
                        &mut BTreeSet::new(),
                    )
                });
                let varies = self.conditional_write(assignment_node, owner, symbol);
                let function = invocation::owner(self.semantic, assignment_node)?;
                let live = if function == owner {
                    (direct || varies) && used(span.end)
                } else if !self.calls_of(function).is_empty() || self.projected(function) {
                    // A named helper can run after an overwrite, or receive a
                    // reactive argument on just one of several invocations.
                    (direct || varies || assigned.is_some())
                        && self
                            .setup_sites(
                                assignment_node,
                                owner,
                                assigned.filter(|_| !direct && !varies),
                            )
                            .into_iter()
                            .any(used)
                } else {
                    direct && !self.skipped_callback(function) && used(0)
                };
                live.then_some((span, direct || !varies))
            })
            .min_by_key(|(span, _)| (span.start, span.end))
    }

    /// The first setup write that replaces the props of a component with copied values.
    fn props_copy(&self, props: SymbolId) -> Option<Span> {
        let owner = invocation::owner(self.semantic, self.semantic.symbol_declaration(props).id())?;
        self.semantic
            .symbol_references(props)
            .filter(|reference| reference.is_write())
            .filter_map(|reference| literal_members::assignment(self.semantic, reference.node_id()))
            .filter(|assignment| {
                !self.forwards_props(&assignment.right)
                    && self
                        .setup_sites(assignment.node_id(), owner, None)
                        .into_iter()
                        .any(|site| self.has_consumer(props, owner, false, site))
            })
            .map(|assignment| assignment.span)
            .min_by_key(|span| (span.start, span.end))
    }

    /// Whether `value` still reads props when a consumer runs, or never read them.
    fn forwards_props(&self, value: &Expression<'a>) -> bool {
        let stored = literal_members::stored(self.semantic, value);
        match stored {
            Expression::CallExpression(call)
                if self.containers.contains(&source_span(call.span))
                    || self
                        .imports
                        .host(self.semantic.scoping(), self.aliases, &call.callee)
                        == Some(runtime_callbacks::RuntimeCallbackHost::Props) =>
            {
                return true;
            }
            Expression::Identifier(id) => {
                let parameter = identifier_symbol(self.semantic.scoping(), id).is_some_and(|s| {
                    let declaration = self.semantic.symbol_declaration(s);
                    matches!(declaration.kind(), AstKind::FormalParameter(p)
                        if matches!(p.pattern, BindingPattern::BindingIdentifier(_)))
                });
                if parameter {
                    return true;
                }
            }
            Expression::LogicalExpression(e) => {
                return self.forwards_props(&e.left) && self.forwards_props(&e.right);
            }
            _ => {}
        }
        !self.reads_source(value, &mut BTreeSet::new())
    }

    /// A setup write kills this value only after earlier readers have consumed it.
    fn next_overwrite(&self, symbol: SymbolId, owner: NodeId, start: u32) -> Option<u32> {
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_write())
            .filter_map(|reference| {
                let expression = literal_members::assignment(self.semantic, reference.node_id())?;
                (expression.operator == oxc::syntax::operator::AssignmentOperator::Assign
                    && expression.span.start >= start
                    && self.is_unconditional_setup(expression.node_id(), owner))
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
                kind if literal_members::transparent(kind) => {}
                AstKind::SequenceExpression(_)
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
    /// reports its own `FICT-R006` in a component when the construct's test is reactive. A hook
    /// instead recomputes the construct and returns live accessors for the locals it assigns.
    fn in_region_control_flow(&self, node: NodeId, hook: bool) -> bool {
        for ancestor in self.semantic.nodes().ancestors(node) {
            let control = match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    return false;
                }
                AstKind::IfStatement(statement) => Some(&statement.test),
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

    /// Whether the outermost construct around `write` can own `symbol` as a recomputed output:
    /// nothing outside the construct writes the local, and nothing reads it earlier.
    fn region_output(&self, symbol: SymbolId, write: NodeId, owner: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let Some(region) = nodes
            .ancestors(write)
            .take_while(|n| n.id() != owner)
            .filter(|n| {
                matches!(
                    n.kind(),
                    AstKind::IfStatement(_)
                        | AstKind::SwitchStatement(_)
                        | AstKind::WhileStatement(_)
                        | AstKind::DoWhileStatement(_)
                        | AstKind::ForStatement(_)
                        | AstKind::ForOfStatement(_)
                        | AstKind::ForInStatement(_)
                        | AstKind::TryStatement(_)
                )
            })
            .last()
            .map(|n| n.kind().span())
        else {
            return false;
        };
        let exits = nodes.iter().any(|n| {
            matches!(
                n.kind(),
                AstKind::ReturnStatement(_) | AstKind::ThrowStatement(_)
            ) && region.contains_inclusive(n.kind().span())
                && invocation::owner(self.semantic, n.id()) == Some(owner)
        });
        !exits
            && self.contains_reactive_control(region)
            && self.semantic.symbol_references(symbol).all(|reference| {
                let span = nodes.get_node(reference.node_id()).kind().span();
                let local = invocation::owner(self.semantic, reference.node_id()) == Some(owner);
                region.contains_inclusive(span) && (local || !reference.is_write())
                    || !reference.is_write() && span.start >= region.end
            })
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
                AstKind::ForStatement(statement) => match &statement.test {
                    Some(test) => test,
                    None => return false,
                },
                AstKind::ForOfStatement(statement) => &statement.right,
                AstKind::ForInStatement(statement) => &statement.right,
                AstKind::LogicalExpression(expression) => &expression.left,
                _ => return false,
            };
            span.start <= test.span().start
                && test.span().end <= span.end
                && self.reads_source(test, &mut BTreeSet::new())
        })
    }

    fn pattern_reads_source(
        &self,
        target: NodeId,
        root: NodeId,
        source: &Expression<'a>,
        visiting: &mut BTreeSet<SymbolId>,
    ) -> bool {
        let input = literal_members::pattern_input(self.semantic, target, root, source);
        input
            .evaluated
            .into_iter()
            .any(|value| self.reads_source(value, visiting))
            || input.getters.into_iter().any(|getter| {
                implicit_reads::getter_reads(self.semantic, self.aliases, &self.roots, getter)
                    .into_iter()
                    .any(|symbol| self.is_source(symbol, visiting))
            })
            || (!self.is_container_reference(input.value)
                && self.reads_source(input.value, visiting))
    }

    fn skipped_callback(&self, callback: NodeId) -> bool {
        let skipped = |node| {
            let (node, parent) = literal_members::outer(self.semantic, node);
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
        let (id, parent) = literal_members::outer(self.semantic, callback);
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

    /// Whether evaluating `expr` reads reactive state, or runs code that may read it.
    fn reads_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
        self.follows_source(expr, visiting) || self.opaque_read(expr)
    }

    /// Whether the read analysis proves a reactive read, which makes a declaration derived.
    fn proven_read(&self, expr: &Expression<'a>) -> bool {
        self.follows_source(expr, &mut BTreeSet::new())
    }

    fn follows_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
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
                let (target, parent) = literal_members::outer(self.semantic, reference.node_id());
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
        let key = (symbol, owner, start, self.computed_returns.get());
        if let Some(&known) = self.answers.consumers.borrow().get(&key) {
            return known;
        }
        let pending = vec![(Storage::Local(symbol), start, None)];
        let found = self.follow_transfers(owner, hook, pending);
        self.answers.consumers.borrow_mut().insert(key, found);
        found
    }

    fn follow_transfers(&self, owner: NodeId, hook: bool, mut pending: Transfers) -> bool {
        let mut visited = BTreeSet::new();
        while let Some((storage, start, reader)) = pending.pop() {
            // Nothing ends the search for unknown keys, so it covers all later positions.
            if matches!(storage, Storage::Contents(_, None))
                && visited
                    .range((storage.clone(), 0, None)..(storage.clone(), start, None))
                    .any(|(_, _, earlier)| *earlier == reader)
            {
                continue;
            }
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
                Storage::Contents(symbol, keys) => {
                    if self.contents_consumer(
                        (symbol, keys),
                        owner,
                        hook,
                        start,
                        reader,
                        &mut pending,
                    ) {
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
            ) && invocation::owner(self.semantic, decl.id()) != Some(owner);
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
        // A hook returns its own values: a local returned unchanged, or as a member of the
        // returned object or array literal, looks like a returned accessor.
        let mut bare = true;
        let mut value = node;
        for ancestor in nodes.ancestors(node) {
            self.forward_edit(value, owner, reader, (start, end), pending);
            value = ancestor.id();
            bare &= matches!(
                ancestor.kind(),
                AstKind::ParenthesizedExpression(_)
                    | AstKind::ObjectProperty(_)
                    | AstKind::ObjectExpression(_)
                    | AstKind::ArrayExpression(_)
                    | AstKind::ReturnStatement(_)
            );
            if reader.is_none()
                && self.forward_field(ancestor.kind(), owner, read, &(start..end), pending)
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
                        depth: 0,
                        property: None,
                        start,
                        end,
                    });
                    // Recursive closures must not make the search endless.
                    deferred.depth = (deferred.depth + 1).min(3);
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
                                .range(start..=end)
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
                        if deferred.depth > 1 {
                            reader = Some(Reader {
                                depth: deferred.depth - 1,
                                ..deferred
                            });
                            continue;
                        }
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
                    return reader.is_none() && (!hook || bare || self.computed_returns.get());
                }
                AstKind::AssignmentExpression(a) if a.right.span().contains_inclusive(read) => {
                    if let Some(id) = direct_assignment_target_identifier(&a.left)
                        && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
                    {
                        // The write that replaces this value can still read it:
                        // `p = Math.min(p, 100)` ends exactly where the interval does.
                        for site in self
                            .setup_sites(ancestor.id(), owner, None)
                            .range(start..=end)
                        {
                            pending.push((Storage::Local(symbol), *site, reader));
                        }
                    }
                }
                AstKind::VariableDeclarator(decl)
                    if reader.is_none()
                        || super::invocation::owner(self.semantic, ancestor.id())
                            .is_none_or(|declared| declared == owner) =>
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
                        if let Some(path) = literal_members::slot_path(&decl.id, id.symbol_id())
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
}
