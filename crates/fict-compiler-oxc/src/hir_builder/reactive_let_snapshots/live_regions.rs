//! Control flow of a component or hook whose results stay live.
//!
//! `let label = 'Save'; if (busy) label = 'Saving'` is lowered to one memo that runs the
//! statement again, and later reads of `label` read that memo. This keeps the authored meaning
//! only when the statement does nothing besides assigning these locals, when every later read of
//! them is repeated too, and when setup does not change what the statement reads.
use super::*;
use invocation::owner;
use literal_members::outer;

/// A statement of a component or hook that runs again as one memo.
pub(super) struct LiveRegion {
    pub(super) span: Span,
    /// The locals that the statement assigns.
    pub(super) outputs: BTreeSet<SymbolId>,
    /// Outputs whose initial value is computed in the memo as well.
    moved: BTreeSet<SymbolId>,
    /// Whether the body of a hook reads an output once, which has its own report.
    pub(super) read_by_setup: bool,
}

/// A local that only one control statement assigns.
struct RegionLocal<'r, 'a> {
    symbol: SymbolId,
    initial: Option<&'r Expression<'a>>,
    read_by_setup: bool,
}

/// When a read runs, from the best to the worst case.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Use {
    /// Again whenever the value changes, or on purpose only once.
    Repeated,
    /// After setup, with the value of that moment.
    Later,
    /// In a function that other code keeps.
    Unknown,
    /// Once, while the value can still change.
    Once,
}

/// What happened to the value on the way out of the closures that read it.
#[derive(Clone, Copy, Default)]
struct Path {
    /// A closure can run after the code around it finished.
    deferred: bool,
    /// An async function or a generator can continue after its caller finished.
    suspends: bool,
}

/// The expression that a statement or an assignment evaluates.
pub(super) fn evaluated<'r, 'a>(node: AstKind<'a>) -> Option<&'r Expression<'a>>
where
    'a: 'r,
{
    match node {
        AstKind::AssignmentExpression(assignment) => Some(&assignment.right),
        AstKind::VariableDeclarator(declarator) => declarator.init.as_ref(),
        AstKind::ExpressionStatement(statement) => Some(&statement.expression),
        kind => condition(kind),
    }
}

/// Whether a statement can choose what runs in it.
fn is_control(statement: AstKind<'_>) -> bool {
    matches!(statement, AstKind::TryStatement(_)) || condition(statement).is_some()
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn find_live_regions(
        &self,
        contracts: &memo_side_effects::RuntimeCallContracts,
    ) -> Vec<LiveRegion> {
        self.semantic
            .nodes()
            .iter()
            .filter(|node| is_control(node.kind()) && self.body_around(node.id()).is_some())
            .filter_map(|node| self.live_region(node.id(), contracts))
            .collect()
    }

    /// The function body that contains a statement directly, or behind a label.
    fn body_around(&self, statement: NodeId) -> Option<&'a FunctionBody<'a>> {
        self.semantic
            .nodes()
            .ancestor_kinds(statement)
            .find(|kind| !matches!(kind, AstKind::LabeledStatement(_)))
            .and_then(|kind| match kind {
                AstKind::FunctionBody(body) => Some(body),
                _ => None,
            })
    }

    fn live_region(
        &self,
        statement: NodeId,
        contracts: &memo_side_effects::RuntimeCallContracts,
    ) -> Option<LiveRegion> {
        let nodes = self.semantic.nodes();
        let home = owner(self.semantic, statement)?;
        let span = nodes.get_node(statement).kind().span();
        let hook = *self.owners.get(&self.function_key(home))?;
        // The statement runs again for the state that its tests and the assigned values read,
        // also when they call a function that the compiler does not follow.
        let mut reactive = false;
        // An error that depends on state selects what a `catch` clause does.
        let mut fails = false;
        for node in self.inside(statement) {
            let discarded = matches!(node.kind(), AstKind::ExpressionStatement(_));
            if (discarded && !self.caught(node.id(), statement))
                || owner(self.semantic, node.id()) != Some(home)
            {
                continue;
            }
            if evaluated(node.kind())
                .is_some_and(|value| self.reads_source(value, &mut BTreeSet::new()))
            {
                reactive = true;
                fails |= discarded;
            }
        }
        if !reactive {
            return None;
        }
        let mut outputs = BTreeSet::new();
        for node in self.inside(statement) {
            match node.kind() {
                AstKind::ReturnStatement(_)
                | AstKind::AwaitExpression(_)
                | AstKind::YieldExpression(_)
                    if owner(self.semantic, node.id()) == Some(home) =>
                {
                    return None;
                }
                AstKind::ThrowStatement(_)
                    if owner(self.semantic, node.id()) == Some(home)
                        && !self.caught(node.id(), statement) =>
                {
                    return None;
                }
                AstKind::ForOfStatement(s) if s.r#await => return None,
                AstKind::CallExpression(call) if self.sets_up(call) => return None,
                AstKind::IdentifierReference(id) => {
                    let reference = id.reference_id.get()?;
                    let reference = self.semantic.scoping().get_reference(reference);
                    // A closure that runs meanwhile is inspected together with its call.
                    if !reference.is_write() || owner(self.semantic, node.id()) != Some(home) {
                        continue;
                    }
                    let symbol = reference.symbol_id()?;
                    let declaration = self.semantic.symbol_declaration(symbol).kind().span();
                    if !span.contains_inclusive(declaration) {
                        outputs.insert(symbol);
                    }
                }
                _ => {}
            }
        }
        if outputs.is_empty() {
            return None;
        }
        let locals = outputs
            .iter()
            .map(|&symbol| self.region_local(symbol, span, (home, hook)))
            .collect::<Option<Vec<_>>>()?;
        let moved = self.moved_initials(statement, &outputs);
        let initials = locals
            .iter()
            .filter(|local| moved.contains(&local.symbol))
            .filter_map(|local| local.initial)
            .collect::<Vec<_>>();
        let code = memo_side_effects::Repeated {
            statement,
            initials: &initials,
            outputs: &outputs,
            unused_calls: !hook || fails,
        };
        code.has_no_effects(self.semantic, contracts)
            .then_some(LiveRegion {
                span,
                outputs,
                moved,
                read_by_setup: locals.iter().any(|local| local.read_by_setup),
            })
    }

    /// Whether a `catch` clause inside `statement` handles the errors of `node`.
    pub(super) fn caught(&self, node: NodeId, statement: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let outer = nodes.get_node(statement).kind().span();
        let span = nodes.get_node(node).kind().span();
        nodes
            .ancestor_kinds(node)
            .take_while(|kind| outer.contains_inclusive(kind.span()))
            .any(|kind| {
                matches!(kind, AstKind::TryStatement(s)
                    if s.handler.is_some() && s.block.span.contains_inclusive(span))
            })
    }

    /// The steps of a `try` block whose errors decide whether the code at `span` runs.
    pub(super) fn selected_by_error(
        &self,
        statement: &TryStatement<'a>,
        span: Span,
    ) -> Vec<NodeId> {
        let block = &statement.block;
        let Some(handler) = &statement.handler else {
            return Vec::new();
        };
        let end = if block.span.contains_inclusive(span) {
            span.start
        } else if handler.span.contains_inclusive(span) {
            block.span.end
        } else {
            return Vec::new();
        };
        let function = owner(self.semantic, block.node_id());
        self.inside(block.node_id())
            .filter(|node| {
                node.kind().span().end <= end && owner(self.semantic, node.id()) == function
            })
            .filter(|node| {
                matches!(node.kind(), AstKind::ThrowStatement(_))
                    || evaluated(node.kind()).is_some_and(|value| {
                        self.inside(value.node_id()).any(|part| {
                            matches!(
                                part.kind(),
                                AstKind::CallExpression(_)
                                    | AstKind::NewExpression(_)
                                    | AstKind::StaticMemberExpression(_)
                                    | AstKind::ComputedMemberExpression(_)
                            )
                        })
                    })
            })
            .map(|node| node.id())
            .collect()
    }

    pub(super) fn inside(&self, node: NodeId) -> impl Iterator<Item = &oxc::semantic::AstNode<'a>> {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        // Nodes are numbered in source order, parents first.
        nodes
            .iter()
            .skip(node.index())
            .take_while(move |inner| span.contains_inclusive(inner.kind().span()))
    }

    /// Whether the call belongs to setup, which runs once.
    fn sets_up(&self, call: &CallExpression<'_>) -> bool {
        let span = source_span(call.span);
        self.containers.contains(&span)
            || self.macros.contains(&span)
            || self.tracked_calls.contains(&span)
    }

    /// A local that only the statement at `region` assigns, and that nothing reads only once. The
    /// body of a hook may do so, because that has its own report.
    fn region_local(
        &self,
        symbol: SymbolId,
        region: Span,
        (home, hook): (NodeId, bool),
    ) -> Option<RegionLocal<'a, 'a>> {
        let nodes = self.semantic.nodes();
        let declaration = self.semantic.symbol_declaration(symbol);
        let AstKind::VariableDeclarator(declarator) = declaration.kind() else {
            return None;
        };
        let list = nodes.parent_id(declaration.id());
        let plain = declarator.id.is_binding_identifier()
            && declarator.span.end <= region.start
            // `var label = 'Save'` assigns hoisted storage, which stays outside of the memo.
            && (declarator.kind == VariableDeclarationKind::Let || declarator.init.is_none())
            && !self.state.contains(&symbol)
            && owner(self.semantic, list) == Some(home)
            && matches!(nodes.parent_kind(list), AstKind::FunctionBody(_));
        let mut read_by_setup = false;
        let live = plain
            && self.semantic.symbol_references(symbol).all(|reference| {
                let node = reference.node_id();
                let span = nodes.get_node(node).kind().span();
                let direct = owner(self.semantic, node) == Some(home);
                if region.contains_inclusive(span) {
                    return !reference.is_write() || direct;
                }
                if reference.is_write() || reference.is_read() && span.start < region.end {
                    return false;
                }
                if !reference.is_read() {
                    return true;
                }
                let used = self.use_of(node, (home, hook), Path::default(), &mut BTreeSet::new());
                if hook && direct {
                    read_by_setup |= used != Use::Repeated;
                    return true;
                }
                used <= Use::Later
                    || hook && used == Use::Unknown
                    || self.read_in_time(symbol, node)
            });
        let initial = declarator.init.as_ref();
        let repeatable = initial.is_none_or(|init| {
            self.inside(init.node_id()).all(
                |node| !matches!(node.kind(), AstKind::CallExpression(call) if self.sets_up(call)),
            )
        });
        (live && repeatable).then_some(RegionLocal {
            symbol,
            initial,
            read_by_setup,
        })
    }

    /// The outputs whose declarations directly precede the statement. Lowering moves these into
    /// the memo; it computes any other initial value once, where the source does.
    fn moved_initials(
        &self,
        statement: NodeId,
        outputs: &BTreeSet<SymbolId>,
    ) -> BTreeSet<SymbolId> {
        let nodes = self.semantic.nodes();
        let mut moved = BTreeSet::new();
        let Some(body) = self.body_around(statement) else {
            return moved;
        };
        let start = nodes.get_node(statement).kind().span().start;
        let before = body.statements.iter().filter(|s| s.span().end <= start);
        for statement in before.rev() {
            let Statement::VariableDeclaration(list) = statement else {
                break;
            };
            for declarator in list.declarations.iter().rev() {
                match declarator.id.get_binding_identifier() {
                    Some(id) if outputs.contains(&id.symbol_id()) => {
                        moved.insert(id.symbol_id());
                    }
                    _ => return moved,
                }
            }
        }
        moved
    }

    /// When the code that reads a local at `node` runs.
    fn use_of(
        &self,
        node: NodeId,
        (home, hook): (NodeId, bool),
        mut path: Path,
        seen: &mut BTreeSet<NodeId>,
    ) -> Use {
        let nodes = self.semantic.nodes();
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                // `<Tag/>` selects its component once.
                AstKind::JSXOpeningElement(_) => return Use::Once,
                AstKind::JSXExpressionContainer(_)
                    if matches!(nodes.parent_kind(ancestor.id()), AstKind::JSXAttribute(a)
                        if a.is_identifier("ref")) =>
                {
                    // `ref={value}` is applied once. A callback runs then and reads the local.
                    return if path.deferred { Use::Later } else { Use::Once };
                }
                AstKind::JSXExpressionContainer(_)
                | AstKind::JSXSpreadAttribute(_)
                | AstKind::JSXSpreadChild(_) => return Use::Repeated,
                AstKind::CallExpression(call) if self.is_untrack(call) => return Use::Repeated,
                AstKind::ReturnStatement(_)
                    if owner(self.semantic, ancestor.id()) == Some(home) =>
                {
                    return if hook && path.deferred {
                        Use::Later
                    } else if !hook
                        && matches!(nodes.parent_kind(ancestor.id()), AstKind::FunctionBody(_))
                    {
                        // The value that a component returns is a reactive child.
                        Use::Repeated
                    } else {
                        Use::Once
                    };
                }
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == home {
                        break;
                    }
                    path.suspends |= invocation::synchronous(ancestor.kind()).is_none();
                    if let Some(found) =
                        self.closure_use(ancestor.id(), (home, hook), &mut path, seen)
                    {
                        return found;
                    }
                }
                AstKind::Class(_) => return Use::Unknown,
                _ => {}
            }
        }
        if path.deferred {
            Use::Unknown
        } else {
            Use::Once
        }
    }

    /// When a closure runs, for the reads in it. `None` leaves it to the code around it.
    fn closure_use(
        &self,
        function: NodeId,
        owner: (NodeId, bool),
        path: &mut Path,
        seen: &mut BTreeSet<NodeId>,
    ) -> Option<Use> {
        if self.is_returned_cleanup(function) {
            return Some(Use::Later);
        }
        let (value, parent) = outer(self.semantic, function);
        let name = match (self.semantic.nodes().get_node(function).kind(), parent) {
            (AstKind::Function(f), _) if f.is_declaration() => f.id.as_ref(),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier(),
            (_, AstKind::CallExpression(call)) => {
                return self.call_use(call, value, function, path);
            }
            _ => {
                path.deferred = true;
                return None;
            }
        };
        let Some(symbol) = name
            .map(BindingIdentifier::symbol_id)
            .filter(|&symbol| !self.semantic.scoping().symbol_is_mutated(symbol))
        else {
            return Some(Use::Unknown);
        };
        if !seen.insert(function) {
            return Some(Use::Later);
        }
        let uses = self.semantic.symbol_references(symbol).map(|reference| {
            let node = reference.node_id();
            if self.is_returned_cleanup(node) {
                return Use::Later;
            }
            let (value, parent) = outer(self.semantic, node);
            let mut path = *path;
            if let AstKind::CallExpression(call) = parent {
                if let Some(found) = self.call_use(call, value, function, &mut path) {
                    return found;
                }
            } else {
                path.deferred = true;
            }
            self.use_of(node, owner, path, seen)
        });
        Some(uses.max().unwrap_or(Use::Later))
    }

    /// When `call` runs `function`, which it calls or receives as `value`.
    fn call_use(
        &self,
        call: &CallExpression<'a>,
        value: NodeId,
        function: NodeId,
        path: &mut Path,
    ) -> Option<Use> {
        if self.tracked_calls.contains(&source_span(call.span)) {
            return Some(if path.deferred || path.suspends {
                Use::Once
            } else {
                Use::Repeated
            });
        }
        let runs = call.callee.node_id() == value
            || implicit_reads::callback_index(self.semantic, self.aliases, call)
                .and_then(|index| call.arguments.get(index))
                .is_some_and(|argument| argument.node_id() == value);
        let deferred = self.defers(call, value);
        // A timer that an effect starts runs too late for the effect to follow what it reads.
        if deferred && !self.tracking_callbacks(call.node_id()).is_empty() {
            return Some(Use::Once);
        }
        // Nobody sees the result of `each(rows, read);`.
        if self.discarded(call.node_id()) && !self.writes_outside(function)
            || !runs && (deferred || self.keeps_callback(call))
        {
            return Some(Use::Later);
        }
        if !runs && path.deferred {
            return None;
        }
        path.deferred |= !runs;
        (!runs && self.is_unknown_call(call)).then_some(Use::Once)
    }

    /// Whether `call` runs the callback at `value` once, after the current code finished.
    fn defers(&self, call: &CallExpression<'a>, value: NodeId) -> bool {
        let span = self.semantic.nodes().get_node(value).kind().span();
        let mut callbacks = self.deferred_callbacks(call).iter();
        callbacks.any(|callback| callback.span() == span)
    }

    /// Whether every effect and memo that runs `node` also reads `symbol` while the runtime
    /// tracks it, and so runs again with the new value.
    fn read_in_time(&self, symbol: SymbolId, mut node: NodeId) -> bool {
        let mut callbacks = self.tracking_callbacks(node);
        while callbacks.is_empty()
            && let Some(function) = owner(self.semantic, node)
            && let (value, AstKind::CallExpression(call)) = outer(self.semantic, function)
            && self.defers(call, value)
        {
            node = call.node_id();
            callbacks = self.tracking_callbacks(node);
        }
        !callbacks.is_empty()
            && callbacks.into_iter().all(|callback| {
                self.semantic.symbol_references(symbol).any(|reference| {
                    let node = reference.node_id();
                    reference.is_read()
                        && owner(self.semantic, node) == Some(callback.node_id())
                        && !self.follows_await(node, &mut BTreeSet::new())
                })
            })
    }

    /// Whether the call runs its callback after setup, like `onDestroy` and `addEventListener`.
    fn keeps_callback(&self, call: &CallExpression<'a>) -> bool {
        let method = call
            .callee
            .get_member_expr()
            .and_then(MemberExpression::static_property_name);
        matches!(method, Some("addEventListener" | "removeEventListener"))
            || self.starts_timer(call)
            || self
                .imports
                .resolve(self.semantic.scoping(), self.aliases, &call.callee)
                .is_some_and(|(_, name)| {
                    matches!(name.as_str(), "onCleanup" | "onDestroy" | "onMount")
                })
    }

    /// Whether a function changes something else than itself and reactive state.
    pub(super) fn writes_outside(&self, function: NodeId) -> bool {
        let span = self.semantic.nodes().get_node(function).kind().span();
        let outside = |symbol: SymbolId| {
            let declaration = self.semantic.symbol_declaration(symbol).kind().span();
            !self.state.contains(&symbol) && !span.contains_inclusive(declaration)
        };
        self.inside(function).any(|node| {
            if let AstKind::IdentifierReference(id) = node.kind() {
                let reference = id.reference_id.get();
                return reference.is_some_and(|reference| {
                    let reference = self.semantic.scoping().get_reference(reference);
                    reference.is_write() && reference.symbol_id().is_none_or(outside)
                });
            }
            self.edit(node.id())
                .is_some_and(|edit| self.root_symbol(edit.receiver).is_none_or(outside))
        })
    }

    /// The region whose memo runs `node`: a statement, or the declaration of one of its outputs.
    pub(super) fn region_of(&self, node: AstKind<'a>) -> Option<&LiveRegion> {
        let regions = self.regions.iter();
        if let AstKind::VariableDeclarator(declarator) = node {
            let symbol = declarator.id.get_binding_identifier()?.symbol_id();
            return regions
                .into_iter()
                .find(|region| region.moved.contains(&symbol));
        }
        if !is_control(node) {
            return None;
        }
        let span = node.span();
        regions.into_iter().find(|region| region.span == span)
    }

    /// Whether the statement around `node` runs again and then assigns or declares `symbol`.
    pub(super) fn rebuilt_around(&self, symbol: SymbolId, node: NodeId) -> bool {
        let declaration = self.semantic.symbol_declaration(symbol).kind().span();
        let site = self.semantic.nodes().get_node(node).kind().span();
        self.regions.iter().any(|region| {
            region.span.contains_inclusive(site)
                && (region.outputs.contains(&symbol) || region.span.contains_inclusive(declaration))
        })
    }

    /// Whether code runs again as a whole, with everything declared in it.
    pub(super) fn in_live_region(&self, code: Span) -> bool {
        self.regions
            .iter()
            .any(|region| region.span.contains_inclusive(code))
    }

    /// The region that computes `symbol` again, and whether it does so from the initial value on.
    pub(super) fn recomputed(&self, symbol: SymbolId) -> Option<bool> {
        let region = self
            .regions
            .iter()
            .find(|region| region.outputs.contains(&symbol))?;
        Some(region.moved.contains(&symbol))
    }
}
