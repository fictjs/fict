//! Locate writes executed during setup, including synchronous callbacks.
//! The storage lifetime starts at the call, not the callback declaration.

use super::*;

impl<'a> LetSnapshots<'_, 'a> {
    // For a branch controlled by a parameter, exclude a write only if
    // every possible visit takes the other branch.
    pub(super) fn unreachable_write(&self, node: NodeId, input: Option<(SymbolId, bool)>) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        for parent in nodes.ancestor_kinds(node) {
            let (test, taken) = match parent {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => break,
                AstKind::IfStatement(s) if !s.test.span().contains_inclusive(span) => {
                    (&s.test, s.consequent.span().contains_inclusive(span))
                }
                AstKind::ConditionalExpression(c) if !c.test.span().contains_inclusive(span) => {
                    (&c.test, c.consequent.span().contains_inclusive(span))
                }
                AstKind::LogicalExpression(e)
                    if e.right.span().contains_inclusive(span)
                        && matches!(
                            e.operator,
                            OxcLogicalOperator::And | OxcLogicalOperator::Or
                        ) =>
                {
                    (&e.left, e.operator == OxcLogicalOperator::And)
                }
                _ => continue,
            };
            let truth = literal_members::branch_truth(self.semantic, test, input);
            if truth.is_some_and(|actual| actual != taken) {
                return true;
            }
        }
        false
    }

    fn iteration_truth(
        &self,
        source: &Expression<'a>,
        method: &str,
        callback: &Expression<'a>,
        symbol: SymbolId,
    ) -> Option<bool> {
        use literal_members::{known_truthiness, stored};
        if !invocation::intact_array_prototypes(self.aliases)
            || !literal_members::single_use(self.semantic, source)
            || self.uses_argument(callback, 2)
        {
            return None;
        }
        let Expression::ArrayExpression(array) = stored(self.semantic, source) else {
            return None;
        };
        let truth = |element: &ArrayExpressionElement<'a>| {
            known_truthiness(stored(self.semantic, element.as_expression()?))
        };
        let first = truth(array.elements.first()?)?;
        if array.elements.iter().all(|e| truth(e) == Some(first)) {
            return Some(first);
        }
        // some/every stop after a decisive predicate. An identity return
        // proves that no later element can reach the guarded write.
        if matches!((method, first), ("some", true) | ("every", false)) {
            let function = literal_members::local_function(self.semantic, callback)?;
            let (_, body) = invocation::synchronous(function)?;
            let returns = literal_members::results(self.semantic, callback);
            if matches!(body.statements.last(), Some(Statement::ReturnStatement(_)))
                && !returns.is_empty()
                && returns.iter().all(|r| {
                    r.get_identifier_reference()
                        .and_then(|id| identifier_symbol(self.semantic.scoping(), id))
                        == Some(symbol)
                })
            {
                return Some(first);
            }
        }
        None
    }

    fn fixed_parameter(&self, params: &FormalParameters<'a>, i: usize) -> Option<SymbolId> {
        params
            .items
            .get(i)?
            .pattern
            .get_binding_identifier()
            .map(|id| id.symbol_id())
            .filter(|&s| !self.semantic.scoping().symbol_is_mutated(s))
    }

    pub(super) fn excluded_by_arguments(
        &self,
        node: NodeId,
        params: &FormalParameters<'a>,
        arg: impl Fn(usize) -> Option<&'a Expression<'a>>,
    ) -> bool {
        (0..params.items.len()).any(|i| {
            self.fixed_parameter(params, i)
                .zip(arg(i).and_then(|e| {
                    literal_members::known_truthiness(literal_members::stored(self.semantic, e))
                }))
                .is_some_and(|input| self.unreachable_write(node, Some(input)))
        })
    }

    pub(super) fn input_positions(
        &self,
        function: NodeId,
        params: &FormalParameters<'a>,
        value: &Expression<'a>,
    ) -> BTreeMap<usize, Vec<NodeId>> {
        let mut positions = BTreeMap::<usize, Vec<NodeId>>::new();

        let mut inputs = BTreeMap::new();
        for (i, p) in params.items.iter().enumerate() {
            for id in p.pattern.get_binding_identifiers() {
                if self
                    .next_overwrite(id.symbol_id(), function, 0)
                    .is_none_or(|end| end > value.span().start)
                {
                    inputs.insert(id.symbol_id(), (i, id.node_id.get()));
                }
            }
        }
        if !inputs.is_empty() {
            let reads = implicit_reads::lexical_reads(
                self.semantic,
                self.aliases,
                &inputs.keys().copied().collect(),
                literal_members::stored(self.semantic, value),
                true,
            );
            for (i, id) in reads.into_iter().filter_map(|id| inputs.get(&id).copied()) {
                positions.entry(i).or_default().push(id);
            }
        }
        positions
    }

    pub(in crate::hir_builder::reactive_let_snapshots) fn projected(
        &self,
        function: NodeId,
    ) -> bool {
        self.fields
            .get_or_init(|| self.index())
            .calls
            .contains_key(&function)
    }

    /// Direct calls and synchronous callback sites of `function`, also when an object, a pattern
    /// or the result of a local factory holds it.
    pub(in crate::hir_builder::reactive_let_snapshots) fn calls_of(
        &self,
        function: NodeId,
    ) -> Vec<(&'a CallExpression<'a>, Option<usize>)> {
        let callers = self.callers.get_or_init(|| {
            let mut callers = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                if let AstKind::CallExpression(call) = node.kind()
                    && let Some(target) =
                        literal_members::possible_function(self.semantic, &call.callee)
                {
                    callers.entry(target.node_id()).or_default().push(call);
                }
            }
            callers
        });
        let mut calls = literal_members::local_calls(self.semantic, function);
        for &call in callers.get(&function).into_iter().flatten() {
            if !calls.iter().any(|(known, _)| known.span == call.span) {
                calls.push((call, None));
            }
        }
        calls
    }

    /// The possible values of each argument, for the calls that name `function` statically.
    pub(in crate::hir_builder::reactive_let_snapshots) fn projected_arguments(
        &self,
        function: NodeId,
    ) -> Vec<(NodeId, &[Vec<&'a Expression<'a>>])> {
        let fields = self.fields.get_or_init(|| self.index());
        let calls = fields.calls.get(&function).into_iter().flatten();
        calls
            .map(|projected| (projected.call.node_id(), projected.args.as_slice()))
            .collect()
    }

    // A transfer from an already tracked binding starts with a known
    // source. Other writes must prove a reactive read at an actual site.
    pub(in crate::hir_builder::reactive_let_snapshots) fn setup_sites(
        &self,
        node: NodeId,
        home: NodeId,
        value: Option<&'a Expression<'a>>,
    ) -> BTreeSet<u32> {
        let key = (node, home, value.map(Expression::node_id));
        if let Some(known) = self.answers().sites.borrow().get(&key) {
            return known.clone();
        }
        let sites = self.find_setup_sites(node, home, value);
        let mut answers = self.answers().sites.borrow_mut();
        answers.insert(key, sites.clone());
        sites
    }

    fn find_setup_sites(
        &self,
        node: NodeId,
        home: NodeId,
        value: Option<&'a Expression<'a>>,
    ) -> BTreeSet<u32> {
        let nodes = self.semantic.nodes();
        let mut sites = BTreeSet::new();
        let mut pending = vec![(node, value)];
        let mut seen = BTreeSet::new();
        while let Some((node, value)) = pending.pop() {
            if self.unreachable_write(node, None) {
                continue;
            }
            let active = value.is_none_or(|v| self.reads_source(v, &mut BTreeSet::new()));
            let Some(function) = owner(self.semantic, node) else {
                continue;
            };
            if function == home {
                if active {
                    sites.insert(nodes.get_node(node).kind().span().end);
                }
                continue;
            }
            if !seen.insert((function, value.map(Expression::node_id))) {
                continue;
            }
            let kind = nodes.get_node(function).kind();
            let Some((params, _)) = invocation::synchronous(kind) else {
                continue;
            };
            let positions = value
                .filter(|_| !active)
                .map(|v| self.input_positions(function, params, v))
                .unwrap_or_default();
            let fields = self.fields.get_or_init(|| self.index());
            let projected = fields.calls.get(&function).map_or(&[][..], Vec::as_slice);
            let resolved: BTreeSet<_> = projected.iter().map(|p| p.call.node_id()).collect();
            let direct = self
                .calls_of(function)
                .into_iter()
                .filter(|(c, _)| !resolved.contains(&c.node_id()))
                .map(|(c, callback)| (c, callback, None));
            for (c, callback, args) in
                direct.chain(projected.iter().map(|p| (p.call, None, Some(&p.args))))
            {
                let site = c.node_id.get();
                let arg = |i: usize| match args {
                    Some(inputs) => match inputs.get(i)?.as_slice() {
                        [v] => Some(*v),
                        _ => None,
                    },
                    None => c.arguments.get(i)?.as_expression(),
                };
                if let Some(i) = callback {
                    if implicit_reads::callback_index(self.semantic, self.aliases, c) != Some(i) {
                        continue;
                    }
                    let Some(member) = c.callee.get_member_expr() else {
                        continue;
                    };
                    let name = member.static_property_name().unwrap_or_default();
                    let from = name == "from" && i == 1;
                    let source = if from {
                        let Some(source) = arg(0) else { continue };
                        source
                    } else {
                        member.object()
                    };
                    if from
                        && invocation::array_values(self.semantic, source, true, 1)
                            .is_some_and(|a| a.is_empty())
                        && literal_members::array_writes(self.semantic, source)
                            .is_none_or(|a| a.len == 0)
                    {
                        continue;
                    }
                    let reduction = matches!(name, "reduce" | "reduceRight");
                    let element = usize::from(reduction);
                    if !reduction
                        && name != "sort"
                        && name != "toSorted"
                        && let Some(symbol) = self.fixed_parameter(params, element)
                        && let Some(callback) = arg(i)
                        && let Some(truth) = self.iteration_truth(source, name, callback, symbol)
                        && self.unreachable_write(node, Some((symbol, truth)))
                    {
                        continue;
                    }
                    // The visit count alone can control a write, even
                    // if the callback ignores all its parameters.
                    let variable_length = !matches!(literal_members::stored(self.semantic,source),
                        Expression::ArrayExpression(a) if !a.elements.iter().any(|e|matches!(e,ArrayExpressionElement::SpreadElement(_))));
                    if variable_length
                        || positions.contains_key(&element)
                        || positions.contains_key(&(element + 2))
                        || reduction && positions.contains_key(&0)
                    {
                        pending.push((site, Some(source)));
                    }
                    if reduction
                        && positions.contains_key(&0)
                        && let Some(seed) = arg(1)
                    {
                        pending.push((site, Some(seed)));
                    }
                } else {
                    if !c.arguments.iter().any(Argument::is_spread)
                        && self.excluded_by_arguments(node, params, arg)
                    {
                        continue;
                    }
                    for (&i, ids) in &positions {
                        let p = &params.items[i];
                        let default = p.initializer.as_deref().filter(|_| {
                            !arg(i).is_some_and(|e| {
                                invocation::definitely_defined(self.semantic, e, None)
                            })
                        });
                        let projected = args.and_then(|a| a.get(i));
                        let values = projected
                            .into_iter()
                            .flatten()
                            .copied()
                            .chain(arg(i).filter(|_| projected.is_none()));
                        for input in values.chain(default) {
                            // The field transfer reports the original insertion.
                            // Do not treat that earlier expression as a new read.
                            if projected.is_some()
                                && self
                                    .updates(nodes.parent_kind(input.node_id()))
                                    .is_some_and(|(_, updates)| {
                                        updates
                                            .iter()
                                            .any(|u| u.key == Property::Element(input.node_id()))
                                    })
                            {
                                continue;
                            }
                            if p.pattern.get_binding_identifier().is_some() {
                                pending.push((site, Some(input)));
                            } else if ids.iter().any(|&id| {
                                self.pattern_reads_source(
                                    id,
                                    p.node_id.get(),
                                    input,
                                    &mut BTreeSet::new(),
                                )
                            }) {
                                pending.push((site, None));
                            }
                        }
                    }
                }
                // Captures can also belong to an enclosing helper.
                if active || owner(self.semantic, site) != Some(home) {
                    pending.push((site, value));
                }
            }
        }
        sites
    }
}
