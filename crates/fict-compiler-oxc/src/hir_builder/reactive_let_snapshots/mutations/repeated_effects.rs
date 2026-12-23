//! Setup statements that start each run from what their previous run left.
//!
//! `track(count);` reads state, so it runs again when `count` changes. If `track` executes
//! `hits++`, a consumer of `hits` shows how often the statement ran. If setup executes `hits = 0`
//! after it, the next run undoes that.
use super::*;

impl<'a> LetSnapshots<'_, 'a> {
    pub(in super::super) fn validate_repeated_effects(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.effects.is_empty() {
            return;
        }
        let mut reported: BTreeSet<_> = diagnostics.iter().filter_map(|d| d.primary_span).collect();
        for node in self.semantic.nodes().iter() {
            let site = if let AstKind::IdentifierReference(id) = node.kind() {
                self.local_write(node.id(), id)
                    .filter(|&(site, home, symbol)| {
                        self.shown_later(site, home, owners, |hook, statement| {
                            let writes = self.semantic.symbol_references(symbol);
                            let writes = writes.filter(|write| write.is_write());
                            if self.changed_later(home, statement, writes.map(|w| w.node_id())) {
                                self.read_after(symbol, home, hook, statement.end)
                            } else {
                                self.reads_previous(site, symbol)
                                    && self.has_consumer(symbol, home, hook, statement.end)
                            }
                        })
                    })
                    .map(|(site, ..)| site)
            } else {
                self.edit(node.id())
                    .filter(|edit| !self.derived_edit(edit.site))
                    .filter(|edit| {
                        self.observed(edit).iter().any(|(container, reach)| {
                            let (home, keys) = (container.home, reach.keys.as_deref());
                            self.declared_by(reach.symbol, home)
                                && self.shown_later(edit.site, home, owners, |hook, statement| {
                                    if self.adds_elements(edit, container) {
                                        let sites = self.setup_sites(edit.site, home, None);
                                        return self.growth_is_read(edit, container, hook, &sites);
                                    }
                                    // Lowering writes the later value of these keys again.
                                    let restored = self.overwrites.replayed.get(&statement.end);
                                    if restored.zip(keys).is_some_and(|(restored, keys)| {
                                        keys.iter().all(|key| restored.contains(key))
                                    }) {
                                        return false;
                                    }
                                    let mut start = statement.end;
                                    let edits = self.edits_of(container, keys);
                                    if self.changed_later(home, statement, edits) {
                                        // A reader follows the last of these edits.
                                        loop {
                                            let end = self.next_edit(container, keys, start);
                                            if end == u32::MAX {
                                                break;
                                            }
                                            start = end;
                                        }
                                    } else if !self.changes_again(edit, container, keys) {
                                        return false;
                                    }
                                    let mut pending = Vec::new();
                                    self.reads_contents(
                                        container,
                                        keys,
                                        hook,
                                        start,
                                        None,
                                        &mut pending,
                                    ) || self.follow_transfers(home, hook, pending)
                                })
                        })
                    })
                    .map(|edit| edit.site)
            };
            if let Some(site) = site {
                let span = self.edit_span(site);
                if reported.insert(source_span(span)) {
                    diagnostics.push(diagnostic(span));
                }
            }
        }
    }

    /// Whether a statement of `home` repeats the change at `site`, and `consumer` finds a reader
    /// after it.
    fn shown_later(
        &self,
        site: NodeId,
        home: NodeId,
        owners: &BTreeMap<(u32, u32), bool>,
        consumer: impl Fn(bool, Span) -> bool,
    ) -> bool {
        let Some(&hook) = owners.get(&self.function_key(home)) else {
            return false;
        };
        self.repeated_statement(site, home)
            .and_then(|statement| self.find_stale(hook, || consumer(hook, statement).then_some(())))
            .is_some()
    }

    /// Whether one of `changes` runs in setup after `statement`, and does not run again with it.
    fn changed_later(
        &self,
        home: NodeId,
        statement: Span,
        mut changes: impl Iterator<Item = NodeId>,
    ) -> bool {
        changes.any(|change| {
            let sites = self.setup_sites(change, home, None);
            sites.last().is_some_and(|&site| {
                site > statement.end
                    && !self.effects.iter().any(|later| {
                        let later = Span::new(later.start(), later.end());
                        // Effects run in the order of the source.
                        (later.start..=later.end).contains(&site)
                            && self.runs_again(later, home)
                            && self
                                .state_of(statement, home)
                                .is_subset(&self.state_of(later, home))
                    })
            })
        })
    }

    /// The edits that can change one of `keys` in the container.
    fn edits_of<'s>(
        &'s self,
        container: &'s Container,
        keys: Option<&'s [String]>,
    ) -> impl Iterator<Item = NodeId> + 's {
        self.edits()
            .values()
            .filter(move |edit| {
                self.observed(edit).iter().any(|(other, reach)| {
                    let same = reach.keys.as_deref().zip(keys);
                    !other.names.is_disjoint(&container.names)
                        && same.is_none_or(|(other, keys)| other.iter().any(|k| keys.contains(k)))
                })
            })
            .map(|edit| edit.site)
    }

    /// Whether a consumer reads one of the values that `symbol` holds after `start`.
    fn read_after(&self, symbol: SymbolId, home: NodeId, hook: bool, mut start: u32) -> bool {
        loop {
            if self.has_consumer(symbol, home, hook, start) {
                return true;
            }
            match self.next_overwrite(symbol, home, start) {
                Some(end) if end > start => start = end,
                _ => return false,
            }
        }
    }

    /// The setup statement that runs `node` again when the state that it reads changes.
    fn repeated_statement(&self, node: NodeId, home: NodeId) -> Option<Span> {
        let nodes = self.semantic.nodes();
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        while let Some(node) = pending.pop() {
            for ancestor in nodes.ancestors(node) {
                match ancestor.kind() {
                    AstKind::ExpressionStatement(statement)
                        if owner(self.semantic, ancestor.id()) == Some(home) =>
                    {
                        let statement = statement.expression.span();
                        if self.runs_again(statement, home) {
                            return Some(statement);
                        }
                        break;
                    }
                    AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                        if ancestor.id() == home {
                            break;
                        }
                        // A callback that runs during its call belongs to the outer statement.
                        let (value, parent) = outer(self.semantic, ancestor.id());
                        if matches!(parent, AstKind::CallExpression(call)
                            if call.callee.node_id() == value
                                || implicit_reads::callback_index(self.semantic, self.aliases, call)
                                    .and_then(|index| call.arguments.get(index))
                                    .is_some_and(|callback| callback.node_id() == value))
                        {
                            continue;
                        }
                        if seen.insert(ancestor.id()) {
                            let calls = self.calls_of(ancestor.id());
                            pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
                        }
                        break;
                    }
                    _ => {}
                }
            }
        }
        None
    }

    /// Whether lowering turns the setup statement into an effect: it reads state itself, and it
    /// does not write a local itself.
    fn runs_again(&self, statement: Span, home: NodeId) -> bool {
        let scoping = self.semantic.scoping();
        self.effects.contains(&source_span(statement))
            && !self.state_of(statement, home).is_empty()
            && !scoping
                .symbol_ids()
                .filter(|&symbol| scoping.symbol_is_mutated(symbol))
                .any(|symbol| {
                    self.semantic.symbol_references(symbol).any(|write| {
                        write.is_write() && self.runs_directly(write.node_id(), statement, home)
                    })
                })
    }

    /// The state that `statement` reads itself.
    fn state_of(&self, statement: Span, home: NodeId) -> BTreeSet<SymbolId> {
        let read = |&symbol: &SymbolId| {
            self.semantic
                .symbol_references(symbol)
                .any(|read| read.is_read() && self.runs_directly(read.node_id(), statement, home))
                && self.is_source(symbol, &mut BTreeSet::new())
        };
        self.roots.iter().copied().filter(read).collect()
    }

    /// Whether `node` belongs to `statement`, outside of functions and JSX. The values inside JSX
    /// are read again on their own.
    fn runs_directly(&self, node: NodeId, statement: Span, home: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        statement.contains_inclusive(nodes.get_node(node).kind().span())
            && nodes
                .ancestors(node)
                .take_while(|n| n.id() != home)
                .all(|n| {
                    !n.kind().is_function_like()
                        && !matches!(n.kind(), AstKind::JSXElement(_) | AstKind::JSXFragment(_))
                })
    }

    /// Whether the value that `site` stores in `symbol` depends on the previous run.
    fn reads_previous(&self, site: NodeId, symbol: SymbolId) -> bool {
        self.keeps_previous(site, symbol)
            && !self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_write())
                .filter_map(|write| literal_members::assignment(self.semantic, write.node_id()))
                .any(|reset| {
                    self.resets(reset, site) && !self.keeps_previous(reset.node_id(), symbol)
                })
    }

    /// Whether the function of `site` always runs `assignment` before it.
    fn resets(&self, assignment: &AssignmentExpression<'a>, site: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let statement = nodes.parent_id(assignment.node_id());
        let function = owner(self.semantic, site);
        assignment.span.end <= nodes.get_node(site).kind().span().start
            && matches!(
                nodes.get_node(statement).kind(),
                AstKind::ExpressionStatement(_)
            )
            && matches!(nodes.parent_kind(statement), AstKind::FunctionBody(_))
            && owner(self.semantic, statement) == function
    }

    /// Whether the assignment or update at `site` reads `symbol`, also through locals of the same
    /// function, as in `const next = hits + 1; hits = next;`.
    fn keeps_previous(&self, site: NodeId, symbol: SymbolId) -> bool {
        let nodes = self.semantic.nodes();
        let assignment = match nodes.get_node(site).kind() {
            AstKind::UpdateExpression(_) => return true,
            AstKind::AssignmentExpression(assignment) => assignment,
            _ => return false,
        };
        if assignment.operator.is_arithmetic() || assignment.operator.is_bitwise() {
            return true;
        }
        let function = owner(self.semantic, site);
        let mut pending = vec![symbol];
        let mut seen = BTreeSet::new();
        while let Some(symbol) = pending.pop() {
            if !seen.insert(symbol) {
                continue;
            }
            for read in self.semantic.symbol_references(symbol) {
                let node = read.node_id();
                if !read.is_read() || owner(self.semantic, node) != function {
                    continue;
                }
                let span = nodes.get_node(node).kind().span();
                if assignment.right.span().contains_inclusive(span) {
                    return true;
                }
                let declarator = nodes
                    .ancestors(node)
                    .take_while(|n| !matches!(n.kind(), AstKind::FunctionBody(_)))
                    .find_map(|n| match n.kind() {
                        AstKind::VariableDeclarator(declarator) => Some(declarator),
                        _ => None,
                    });
                let names = declarator.map(|d| d.id.get_binding_identifiers());
                pending.extend(names.into_iter().flatten().map(|id| id.symbol_id()));
            }
        }
        false
    }

    /// Whether `edit` adds elements to an array literal whose slots are followed one by one.
    fn adds_elements(&self, edit: &Edit<'a>, container: &Container) -> bool {
        container.literal.is_some()
            && matches!(container.contents, Contents::Array)
            && matches!(&edit.method, Some(Method::Own(method))
                if matches!(method.as_str(), "push" | "unshift" | "splice"))
    }

    /// Whether `edit` changes the container again when it is repeated.
    fn changes_again(
        &self,
        edit: &Edit<'a>,
        container: &Container,
        keys: Option<&[String]>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let grows = match (&edit.method, nodes.get_node(edit.site).kind()) {
            (Some(Method::Own(method)), _) => match method.as_str() {
                "push" | "unshift" | "pop" | "shift" | "splice" | "reverse" | "copyWithin" => true,
                "append" => matches!(container.contents, Contents::Collection(_)),
                _ => false,
            },
            (None, AstKind::UpdateExpression(_)) => true,
            (None, AstKind::AssignmentExpression(assignment)) => {
                assignment.operator.is_arithmetic() || assignment.operator.is_bitwise()
            }
            _ => false,
        };
        grows
            || container
                .names
                .iter()
                .flat_map(|&symbol| self.semantic.symbol_references(symbol))
                .filter(|reference| reference.is_read())
                .any(|reference| {
                    let node = reference.node_id();
                    let span = nodes.get_node(node).kind().span();
                    let mut inputs = edit.inputs.iter();
                    inputs.any(|input| input.span().contains_inclusive(span))
                        && self.observes(node, container.contents, keys)
                })
    }
}

fn diagnostic(site: Span) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        "The setup statement that makes this change reads reactive state, so it runs again when the state changes and repeats the change on top of what setup left. Consumers then show a result that one run of setup would not give.",
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(
        "compute the value from the state as a derived `const`, or run the statement once with untrack(() => ...)",
    )
}
