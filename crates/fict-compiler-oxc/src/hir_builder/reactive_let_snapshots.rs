//! Mutable locals that store reactive reads and are then read by reactive consumers.
//!
//! A reassigned `let` (or `var`) is ordinary storage. `let total = 0; total = count * 2` stores
//! one value computed during setup, and a JSX child, `$memo`/`$effect` callback or returned
//! value that reads `total` later never observes another one. Such a consumer cannot be
//! guaranteed, so the shape reports `FICT-R006` and fails closed under `strictGuarantee`.
//! Writes that only read `untrack(...)` snapshots, and locals read only by setup code or event
//! handlers, keep ordinary JavaScript semantics.
mod aliases;
mod context_values;
mod dropped_answers;
mod fields;
mod handed_readers;
pub(super) mod hook_results;
mod idle_declarations;
mod initializers;
mod late_reads;
mod live_regions;
mod missing_elements;
mod mutations;
mod opaque_reads;
mod private_storage;
mod returned_readers;
mod state_edits;
mod stored_readers;

pub(super) use late_reads::LatePlace;

use super::*;
use oxc::ast::ast::{
    JSXAttributeName, MemberExpression, VariableDeclarationKind, VariableDeclarator,
};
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
        setup: SetupFacts<'_>,
    ) -> Vec<late_reads::LateRead> {
        let SetupFacts {
            calls,
            reactive: reactive_symbols,
            state: state_symbols,
            imports,
            aliases,
            primitives,
            escapes,
            accessors,
        } = setup;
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
            handed: &escapes.functions,
            handed_functions: std::cell::OnceCell::new(),
            stored_parameters: std::cell::OnceCell::new(),
            methods_by_name: std::cell::OnceCell::new(),
            reader_stores: std::cell::OnceCell::new(),
            live_reads: std::cell::OnceCell::new(),
            collecting_reads: std::cell::Cell::new(false),
            overwrites: setup_writes::Overwrites::default(),
            effects: BTreeSet::new(),
            regions: Vec::new(),
            derived_edits: BTreeMap::new(),
            holders: std::cell::OnceCell::new(),
            last_edits: std::cell::OnceCell::new(),
            fields: std::cell::OnceCell::new(),
            callers: std::cell::OnceCell::new(),
            links: std::cell::OnceCell::new(),
            answers: Default::default(),
            contexts: std::cell::OnceCell::new(),
            open_results: Default::default(),
            edits: std::cell::OnceCell::new(),
            edit_inputs: std::cell::OnceCell::new(),
            receivers: std::cell::OnceCell::new(),
            jumps: std::cell::OnceCell::new(),
            awaits: std::cell::OnceCell::new(),
            tracked_bodies: std::cell::OnceCell::new(),
            ordered: &self.ordered_declarations,
            semantic: self.semantic,
            owned_calls,
            effect_calls: calls
                .iter()
                .filter(|call| self.reactive_callback_kind(call) == Some(FictMacroKind::Effect))
                .map(|call| call.span)
                .collect(),
            roots: reactive_symbols.union(state_symbols).copied().collect(),
            state: state_symbols,
            hooks: calls
                .iter()
                .filter(|call| call.hook.is_some())
                .map(|call| call.span)
                .collect(),
            setup_only: &self.stateful_hook_calls,
            tracked_calls: calls
                .iter()
                .filter(|call| {
                    matches!(
                        self.reactive_callback_kind(call),
                        Some(FictMacroKind::Effect | FictMacroKind::Memo | FictMacroKind::Async)
                    )
                })
                .map(|call| call.span)
                .collect(),
            macros: calls
                .iter()
                .filter(|call| {
                    call.binding
                        .is_some_and(|binding| self.macro_bindings.contains_key(&binding))
                })
                .map(|call| call.span)
                .collect(),
            containers: calls
                .iter()
                .filter(|call| {
                    call.hook.is_some()
                        || call.reactive_kind.is_some()
                        || call.runtime_creation_kind.is_some()
                })
                .map(|call| call.span)
                .collect(),
            requests: calls
                .iter()
                .filter(|call| call.reactive_kind == Some(ReactiveCallKind::Resource))
                .map(|call| call.span)
                .collect(),
            accessors,
            imports,
            aliases,
            origins: self.runtime_contracts.origins(self.semantic),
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
        analysis.answers = Default::default();
        analysis.regions = analysis.find_live_regions(&self.runtime_contracts);
        // The memo of a region runs its statements itself.
        for function in &mut self.functions {
            function.effect_statements.retain(|statement| {
                statement.primary_span.is_none_or(|span| {
                    !analysis.in_live_region(Span::new(span.start(), span.end()))
                })
            });
        }
        analysis.effects = self
            .functions
            .iter()
            .filter(|function| {
                matches!(function.kind, FunctionKind::Component | FunctionKind::Hook)
            })
            .flat_map(|function| &function.effect_statements)
            .filter_map(|statement| statement.primary_span)
            .collect();
        self.live_regions = analysis
            .regions
            .iter()
            .map(|region| {
                let outputs = region.outputs.iter();
                let live = fict_hir::LiveRegion {
                    outputs: outputs
                        .filter_map(|id| self.symbol_to_binding.get(id).copied())
                        .collect(),
                    read_by_setup: region.read_by_setup,
                };
                (source_span(region.span), live)
            })
            .collect();
        let outputs = analysis.regions.iter().flat_map(|region| &region.outputs);
        let outputs: BTreeSet<_> = outputs.copied().collect();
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
                    analysis.find_stale(hook, || {
                        analysis.reactive_write(identifier, declarator, owner, hook)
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
        analysis.validate_conditions(&mut diagnostics);
        analysis.derived_edits =
            analysis.derived_edits(&owners, &resource_inputs, &self.runtime_contracts);
        analysis.answers = Default::default();
        analysis.validate_fields(&owners, &mut diagnostics);
        analysis.validate_mutations(&owners, &mut diagnostics);
        analysis.validate_filled_containers(&mut diagnostics);
        analysis.validate_external_storage(&escapes.stored, &mut diagnostics);
        let state_edits = analysis.validate_state_edits(&mut diagnostics);
        let late_reads = analysis.late_reads();
        analysis.validate_request_keys(calls, &late_reads, &mut diagnostics);
        let (kept_locals, stale) = analysis.later_writes(&owners);
        analysis.validate_replays(&owners, &stale, &mut diagnostics);
        for idle in analysis.idle_declarations(&owners, |init| {
            memo_side_effects::has_effects(init, self.semantic, &self.runtime_contracts)
        }) {
            diagnostics.push(idle.diagnostic());
        }
        analysis.validate_repeated_effects(&owners, &mut diagnostics);
        let tracking: Vec<_> = outputs
            .iter()
            .flat_map(|&symbol| self.semantic.symbol_references(symbol))
            .filter(|reference| reference.is_read())
            .flat_map(|read| analysis.tracking_callbacks(read.node_id()))
            .map(|callback| source_span(callback.span()))
            .collect();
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
        for span in state_edits {
            self.known_edits.insert(span, fict_hir::EditTarget::State);
        }
        self.withdraw_dependency_advisories(&tracking);
        self.diagnostics.extend(diagnostics);
        late_reads
    }
}

/// What the builder already knows about the code that setup runs.
pub(super) struct SetupFacts<'f> {
    pub(super) calls: &'f [CallFact],
    pub(super) reactive: &'f BTreeSet<SymbolId>,
    pub(super) state: &'f BTreeSet<SymbolId>,
    pub(super) imports: &'f runtime_callbacks::RuntimeImports,
    pub(super) aliases: &'f StaticHookAliases,
    pub(super) primitives: &'f BTreeSet<SymbolId>,
    pub(super) escapes: &'f Escapes,
    pub(super) accessors: hook_results::HookResults<'f>,
}

/// Reactive values and functions that leave the code that the compiler follows.
#[derive(Default)]
pub(super) struct Escapes {
    /// Arguments that contain a function reading reactive state.
    pub(super) functions: BTreeSet<(u32, u32)>,
    /// Assignments to storage outside of this file.
    pub(super) stored: Vec<Span>,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Storage {
    Local(SymbolId),
    Field(NodeId, fields::Property),
    /// The container that a local holds, with the edited properties when they are known.
    Contents(SymbolId, Option<Vec<String>>),
    /// The same for a property that `Field` follows: only the readers of the whole container.
    Whole(SymbolId, Option<Vec<String>>),
}

type Transfers = Vec<(Storage, u32, Option<Reader>)>;

type Cache<K, V> = std::cell::RefCell<BTreeMap<K, V>>;

/// Answers that the search for consumers needs many times. They do not change once the setup
/// writes are known.
#[derive(Default)]
struct Answers {
    sources: Cache<SymbolId, bool>,
    containers: Cache<SymbolId, Option<mutations::Container>>,
    consumers: Cache<(SymbolId, NodeId, u32), bool>,
    slots: Cache<NodeId, bool>,
    replays: Cache<(NodeId, NodeId), Rc<[mutations::Replay]>>,
    sites: Cache<(NodeId, NodeId, Option<NodeId>), BTreeSet<u32>>,
    edited: Cache<NodeId, Rc<[(mutations::Container, aliases::Reach)]>>,
    observed: Cache<NodeId, Rc<[(mutations::Container, aliases::Reach)]>>,
    run_locals: Cache<SymbolId, bool>,
    created_locals: Cache<SymbolId, bool>,
    hidden: Cache<SymbolId, Option<NodeId>>,
    opaque_bodies: Cache<NodeId, bool>,
    reader_links: Cache<SymbolId, bool>,
    named_answers: Cache<SymbolId, bool>,
    reader_parameters: Cache<SymbolId, bool>,
    context_members: Cache<context_values::ContextMember, bool>,
}

struct LetSnapshots<'s, 'a> {
    /// One set of answers for each value of `computed_returns`.
    answers: [Answers; 2],
    edits: std::cell::OnceCell<BTreeMap<NodeId, mutations::Edit<'a>>>,
    /// Whether a value that a hook computes and returns counts as a consumer. State that nothing
    /// writes is not a source then.
    computed_returns: std::cell::Cell<bool>,
    settled: &'s BTreeSet<SymbolId>,
    /// Components and hooks by position, and whether each one is a hook.
    owners: &'s BTreeMap<(u32, u32), bool>,
    /// Arguments that hand a function reading reactive state to unknown code.
    handed: &'s BTreeSet<(u32, u32)>,
    handed_functions: std::cell::OnceCell<BTreeMap<NodeId, Vec<NodeId>>>,
    stored_parameters: std::cell::OnceCell<stored_readers::StoredParameters>,
    methods_by_name: std::cell::OnceCell<BTreeMap<&'a str, Vec<&'a CallExpression<'a>>>>,
    reader_stores: std::cell::OnceCell<handed_readers::ReaderStores>,
    live_reads: std::cell::OnceCell<opaque_reads::LiveReads>,
    /// Set while `live_reads` is built. Opaque reads are defined in terms of it.
    collecting_reads: std::cell::Cell<bool>,
    overwrites: setup_writes::Overwrites,
    /// Setup statements that run again when they read state.
    effects: BTreeSet<SourceSpan>,
    /// Control statements that run again as one memo.
    regions: Vec<live_regions::LiveRegion>,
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
    /// The expressions and loops that suspend each async function.
    awaits: std::cell::OnceCell<BTreeMap<NodeId, Vec<NodeId>>>,
    /// Tracked callback expressions by the function they invoke, including named callbacks.
    tracked_bodies: std::cell::OnceCell<BTreeMap<NodeId, &'a Expression<'a>>>,
    /// Declarations that keep setup order instead of becoming derived values.
    ordered: &'s BTreeSet<NodeId>,
    semantic: &'s Semantic<'a>,
    owned_calls: BTreeSet<(u32, u32)>,
    /// Calls that ignore what their callback returns.
    effect_calls: BTreeSet<SourceSpan>,
    roots: BTreeSet<SymbolId>,
    state: &'s BTreeSet<SymbolId>,
    hooks: BTreeSet<SourceSpan>,
    /// The hook calls that no derived value may repeat.
    setup_only: &'s BTreeSet<(u32, u32)>,
    /// Calls that run their callback again when the state that it read changes.
    tracked_calls: BTreeSet<SourceSpan>,
    /// Calls of `$state`, `$effect`, `$memo` and `$async`.
    macros: BTreeSet<SourceSpan>,
    /// Calls of hooks and of the reactive runtime.
    containers: BTreeSet<SourceSpan>,
    /// Known resource views without a compiler-generated argument getter.
    requests: BTreeSet<SourceSpan>,
    accessors: hook_results::HookResults<'s>,
    contexts: std::cell::OnceCell<context_values::ContextValues<'a>>,
    /// The calls whose results are being inspected.
    open_results: std::cell::RefCell<BTreeSet<NodeId>>,
    imports: &'s runtime_callbacks::RuntimeImports,
    aliases: &'s StaticHookAliases,
    origins: value_origins::ValueOrigins<'s, 'a>,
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
    /// Whether the functions return a value that depends on the read.
    answers: bool,
    /// Whether the function itself declares the local. Then a call that `start` ends has filled it.
    filled: bool,
}

impl Reader {
    fn live(self, pos: u32) -> bool {
        (self.start..self.end).contains(&pos)
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    fn answers(&self) -> &Answers {
        &self.answers[usize::from(self.computed_returns.get())]
    }

    /// What `find` reports for code of a component or hook. A hook also hands over values that it
    /// computes in its `return`, and functions that answer with a local. These go stale unless
    /// nothing ever changes the state behind them.
    fn find_stale<T>(&self, hook: bool, find: impl Fn() -> Option<T>) -> Option<T> {
        find().or_else(|| {
            hook.then(|| {
                self.computed_returns.set(true);
                let found = find();
                self.computed_returns.set(false);
                found
            })
            .flatten()
        })
    }

    fn is_untrack(&self, call: &CallExpression<'_>) -> bool {
        self.imports
            .host(self.semantic.scoping(), self.aliases, &call.callee)
            == Some(runtime_callbacks::RuntimeCallbackHost::Snapshot)
    }

    /// Whether reading `symbol` is a live reactive read. The builder's reactive set is a
    /// flow-insensitive over-approximation, so a value binding is a source only when its own
    /// initializer reads one; reassigned locals and functions are never sources.
    fn is_source(&self, symbol: SymbolId, visiting: &mut BTreeSet<SymbolId>) -> bool {
        if !visiting.is_empty() || self.collecting_reads.get() {
            return self.finds_source(symbol, visiting);
        }
        if let Some(&known) = self.answers().sources.borrow().get(&symbol) {
            return known;
        }
        let source = self.finds_source(symbol, visiting);
        self.answers().sources.borrow_mut().insert(symbol, source);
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
                                && (self.returns_accessor(call)
                                    || !self.semantic.scoping().symbol_is_mutated(symbol)
                                        && literal_members::callable(self.semantic, &call.callee)
                                            .is_none()
                                        // A function that reads state does not make the
                                        // declaration derived.
                                        && !call.arguments.iter().any(|a| self.is_handed(a.span()))
                                    || !self.runs_once(call) && self.follows_source(init, visiting))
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
                    // The names of an object that unknown code returned may be live.
                    let source = literal_members::stored(self.semantic, init);
                    let call = match source {
                        Expression::CallExpression(call) if !self.is_untrack(call) => Some(call),
                        _ => None,
                    };
                    let names = pattern.get_binding_identifiers();
                    let name = names.iter().find(|id| id.symbol_id() == symbol);
                    // The functions of a hook result read state only when they are called.
                    let hook = call.is_some_and(|call| self.runs_once(call));
                    call.is_some_and(|call| self.takes_accessor(symbol, call))
                        || !hook
                            && name.is_none_or(|id| {
                                let (target, root) = (id.node_id.get(), declarator.node_id.get());
                                // Only a proven read makes the declaration derived.
                                self.pattern_reads(
                                    target,
                                    root,
                                    init,
                                    visiting,
                                    Self::follows_source,
                                )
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
        let recomputed = self.recomputed(symbol);
        if self.in_live_region(declarator.span) {
            return None;
        }
        if let Some(init) = &declarator.init
            && recomputed != Some(true)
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
        if recomputed.is_some() {
            return None;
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
                if !hook && self.in_region_control_flow(assignment_node, owner) {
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
                let handed = self.handed_sites(assignment_node, owner);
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
                } || handed
                    .iter()
                    .any(|site| (direct || varies || site.varies) && used(site.position));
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

    /// Writes of a component under its own reactive control flow belong to the control-flow
    /// analysis, which has its own `FICT-R006`. A hook or a function that setup calls has no such
    /// report.
    fn in_region_control_flow(&self, node: NodeId, component: NodeId) -> bool {
        invocation::owner(self.semantic, node) == Some(component)
            && self
                .semantic
                .nodes()
                .ancestors(node)
                .take_while(|ancestor| ancestor.id() != component)
                .any(|ancestor| match ancestor.kind() {
                    AstKind::TryStatement(statement) => {
                        self.contains_reactive_control(statement.span, component)
                    }
                    kind => condition(kind).is_some_and(|test| self.proven_read(test)),
                })
    }

    /// Whether a statement of `component` inside `span` runs its body under a reactive test.
    fn contains_reactive_control(&self, span: Span, component: NodeId) -> bool {
        self.semantic.nodes().iter().any(|node| {
            condition(node.kind()).is_some_and(|test| {
                span.contains_inclusive(test.span())
                    && invocation::owner(self.semantic, node.id()) == Some(component)
                    && self.proven_read(test)
            })
        })
    }

    fn pattern_reads_source(
        &self,
        target: NodeId,
        root: NodeId,
        source: &Expression<'a>,
        visiting: &mut BTreeSet<SymbolId>,
    ) -> bool {
        self.pattern_reads(target, root, source, visiting, Self::reads_source)
    }

    fn pattern_reads(
        &self,
        target: NodeId,
        root: NodeId,
        source: &Expression<'a>,
        visiting: &mut BTreeSet<SymbolId>,
        reads: impl Fn(&Self, &Expression<'a>, &mut BTreeSet<SymbolId>) -> bool,
    ) -> bool {
        let input = literal_members::pattern_input(self.semantic, target, root, source);
        input
            .evaluated
            .into_iter()
            .any(|value| reads(self, value, visiting))
            || input.getters.into_iter().any(|getter| {
                implicit_reads::getter_reads(self.semantic, self.aliases, &self.roots, getter)
                    .into_iter()
                    .any(|symbol| self.is_source(symbol, visiting))
            })
            || (!self.is_container_reference(input.value) && reads(self, input.value, visiting))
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
        // Reading the name of an accessor yields its current value, not a container.
        let accessor = self.accessors.names.get(&symbol);
        if self.state.contains(&symbol) || accessor.is_some_and(|shape| shape.value) {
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

    /// The same for what a declaration keeps. One that setup runs in order is never derived.
    fn follows_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
        !self.runs_in_order(expr) && self.evaluates_source(expr, visiting)
    }

    /// Whether `expr` is the value, or a part of the literal, of a declaration that keeps setup
    /// order.
    fn runs_in_order(&self, expr: &Expression<'a>) -> bool {
        !self.ordered.is_empty()
            && self
                .semantic
                .nodes()
                .ancestors(expr.node_id())
                .take_while(|ancestor| {
                    let kind = ancestor.kind();
                    !kind.is_function_like()
                        && !matches!(kind, AstKind::CallExpression(_) | AstKind::NewExpression(_))
                })
                .any(|ancestor| self.ordered.contains(&ancestor.id()))
    }

    fn evaluates_source(&self, expr: &Expression<'a>, visiting: &mut BTreeSet<SymbolId>) -> bool {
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
        implicit_reads::kept_reads(self.semantic, self.aliases, &self.roots, expr)
            .into_iter()
            .any(|symbol| {
                scoping
                    .scope_ancestors(scope)
                    .any(|s| s == scoping.symbol_scope_id(symbol))
                    && self.is_source(symbol, visiting)
                    && !self.lost_initial_value(symbol, expr)
            })
    }

    /// Whether setup has replaced the live initial value of a local before it evaluates `expr`.
    fn lost_initial_value(&self, symbol: SymbolId, expr: &Expression<'a>) -> bool {
        if self.state.contains(&symbol) || !self.semantic.scoping().symbol_is_mutated(symbol) {
            return false;
        }
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        let owner = invocation::owner(self.semantic, declarator.node_id());
        owner == invocation::owner(self.semantic, expr.node_id())
            && owner
                .and_then(|owner| self.next_overwrite(symbol, owner, declarator.span.end))
                .is_some_and(|end| end <= expr.span().start)
    }

    /// Follow transfers in source order. An alias can outlive an overwrite of the
    /// original. Use a worklist so long chains and cycles cannot recurse indefinitely.
    fn has_consumer(&self, symbol: SymbolId, owner: NodeId, hook: bool, start: u32) -> bool {
        let key = (symbol, owner, start);
        if let Some(&known) = self.answers().consumers.borrow().get(&key) {
            return known;
        }
        let pending = vec![(Storage::Local(symbol), start, None)];
        let found = self.follow_transfers(owner, hook, pending);
        self.answers().consumers.borrow_mut().insert(key, found);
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
                Storage::Whole(symbol, keys) => {
                    if self.whole_consumer((symbol, keys), owner, hook, start, &mut pending) {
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
        // Whether the result of the function around the read depends on it, and whether that
        // function is then handed over unchanged.
        let mut answers = false;
        let mut offered = true;
        let direct = reader.is_none();
        let mut value = node;
        for ancestor in nodes.ancestors(node) {
            self.forward_edit(value, owner, reader, (start, end), pending);
            value = ancestor.id();
            let member = matches!(
                ancestor.kind(),
                AstKind::ParenthesizedExpression(_)
                    | AstKind::ObjectProperty(_)
                    | AstKind::ObjectExpression(_)
                    | AstKind::ArrayExpression(_)
                    | AstKind::ReturnStatement(_)
            );
            bare &= member;
            offered &= member
                || literal_members::transparent(ancestor.kind())
                || matches!(
                    ancestor.kind(),
                    AstKind::ConditionalExpression(_) | AstKind::LogicalExpression(_)
                );
            if reader.is_none()
                && self.forward_field(ancestor.kind(), owner, read, &(start..end), pending)
            {
                return false;
            }
            // Conditions that read tracked state have their own analysis. A
            // resource view tracks loading, but a plain function key can go stale.
            if direct
                && let Some(test) = condition(ancestor.kind())
                && test.span().contains_inclusive(read)
                && (self.is_plain_storage(node) || self.keeps_request_function(node))
            {
                if self.leaves_owner(ancestor.id(), owner) {
                    return true;
                }
                self.follow_condition(ancestor.id(), end, pending);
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
                    let deferred = reader.get_or_insert_with(|| Reader {
                        depth: 0,
                        property: None,
                        start,
                        end,
                        answers: !self.changes_later(node, owner),
                        filled: self.names_variable_of(node, ancestor.id()),
                    });
                    deferred.answers &= self.answers_with_read(ancestor.kind(), answers);
                    (answers, offered) = (false, true);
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
                            && !(deferred.filled && deferred.start == call.span.end)
                        {
                            return false;
                        }
                        reader = None;
                    } else if reader.is_some_and(|reader| reader.answers)
                        && self.is_unknown_call(call)
                    {
                        // Unknown code may call the function now and use what it answers.
                        reader = None;
                    }
                }
                AstKind::ReturnStatement(_)
                    if super::invocation::owner(self.semantic, ancestor.id()) == Some(owner) =>
                {
                    return match reader {
                        None => !hook || bare || self.computed_returns.get(),
                        Some(reader) => {
                            hook && offered && reader.answers && self.computed_returns.get()
                        }
                    };
                }
                AstKind::ReturnStatement(_) => answers = true,
                kind if condition(kind)
                    .is_some_and(|test| test.span().contains_inclusive(read)) =>
                {
                    let function = invocation::owner(self.semantic, ancestor.id());
                    answers |= function.is_some_and(|function| {
                        function != owner && self.leaves_owner(ancestor.id(), function)
                    });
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
                AstKind::VariableDeclarator(decl) => {
                    let starts = self.filled_at(ancestor.id(), owner, start..=end);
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
                        for &start in &starts {
                            pending.push((Storage::Local(id.symbol_id()), start, selected));
                        }
                    }
                    return false;
                }
                _ => {}
            }
        }
        false
    }

    /// Whether `node` names a variable that `function` declares, other than a parameter.
    fn names_variable_of(&self, node: NodeId, function: NodeId) -> bool {
        let AstKind::IdentifierReference(id) = self.semantic.nodes().get_node(node).kind() else {
            return false;
        };
        identifier_symbol(self.semantic.scoping(), id).is_some_and(|symbol| {
            let declaration = self.semantic.symbol_declaration(symbol);
            matches!(declaration.kind(), AstKind::VariableDeclarator(_))
                && invocation::owner(self.semantic, declaration.id()) == Some(function)
        })
    }

    /// The positions after which a local has the value that the declaration at `node` reads during
    /// `interval`. An inline callback, or a function that is written further down, runs before its
    /// own position, so its locals get their values at the call.
    fn filled_at(
        &self,
        node: NodeId,
        owner: NodeId,
        interval: std::ops::RangeInclusive<u32>,
    ) -> Vec<u32> {
        let mut positions = vec![self.semantic.nodes().get_node(node).kind().span().end];
        if invocation::owner(self.semantic, node) != Some(owner) {
            positions.extend(self.setup_sites(node, owner, None).range(interval));
        }
        positions
    }

    /// Whether `node` names a local that no analysis tracks as reactive.
    fn is_plain_storage(&self, node: NodeId) -> bool {
        match self.semantic.nodes().get_node(node).kind() {
            AstKind::IdentifierReference(id) => identifier_symbol(self.semantic.scoping(), id)
                .is_some_and(|symbol| {
                    !self.semantic.scoping().symbol_is_mutated(symbol)
                        && !self.is_tracked(symbol, &mut BTreeSet::new())
                }),
            _ => true,
        }
    }

    /// Whether `symbol` certainly follows reactive state. What unknown code returned is a source
    /// too, because it may be live, but nothing tracks it.
    fn is_tracked(&self, symbol: SymbolId, seen: &mut BTreeSet<SymbolId>) -> bool {
        if !seen.insert(symbol) || !self.is_source(symbol, &mut BTreeSet::new()) {
            return false;
        }
        let init = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::VariableDeclarator(declarator) if !self.state.contains(&symbol) => {
                &declarator.init
            }
            _ => return true,
        };
        init.as_ref().is_none_or(|init| {
            self.names_accessor(symbol)
                || matches!(
                    literal_members::stored(self.semantic, init),
                    Expression::CallExpression(call) if self.returns_accessor(call)
                )
                || implicit_reads::kept_reads(self.semantic, self.aliases, &self.roots, init)
                    .into_iter()
                    .any(|read| self.is_tracked(read, seen))
        })
    }

    /// Whether a statement inside `node` returns from the component or hook.
    fn leaves_owner(&self, node: NodeId, owner: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        nodes.iter().any(|n| {
            matches!(n.kind(), AstKind::ReturnStatement(_))
                && span.contains_inclusive(n.kind().span())
                && invocation::owner(self.semantic, n.id()) == Some(owner)
        })
    }

    /// The locals and containers that a branch writes depend on its condition.
    fn follow_condition(&self, node: NodeId, end: u32, pending: &mut Transfers) {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        if span.end > end {
            return;
        }
        for inner in nodes
            .iter()
            .filter(|n| span.contains_inclusive(n.kind().span()))
        {
            if let AstKind::IdentifierReference(id) = inner.kind() {
                let scoping = self.semantic.scoping();
                let written = id
                    .reference_id
                    .get()
                    .map(|reference| scoping.get_reference(reference))
                    .filter(|reference| reference.is_write())
                    .and_then(|reference| reference.symbol_id());
                if let Some(symbol) = written.filter(|symbol| !self.state.contains(symbol)) {
                    pending.push((Storage::Local(symbol), span.end, None));
                }
            } else if let Some(edit) = self.edit(inner.id())
                && self.changes_unknown(edit)
                && let Some(symbol) = self.root_symbol(edit.receiver)
                && !self.state.contains(&symbol)
            {
                pending.push((Storage::Contents(symbol, None), span.end, None));
            }
        }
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

/// The expression that decides whether, or how often, a statement runs its body.
fn condition<'r, 'a>(statement: AstKind<'a>) -> Option<&'r Expression<'a>>
where
    'a: 'r,
{
    Some(match statement {
        AstKind::IfStatement(s) => &s.test,
        AstKind::SwitchStatement(s) => &s.discriminant,
        AstKind::WhileStatement(s) => &s.test,
        AstKind::DoWhileStatement(s) => &s.test,
        AstKind::ForStatement(s) => s.test.as_ref()?,
        AstKind::ForOfStatement(s) => &s.right,
        AstKind::ForInStatement(s) => &s.right,
        _ => return None,
    })
}
