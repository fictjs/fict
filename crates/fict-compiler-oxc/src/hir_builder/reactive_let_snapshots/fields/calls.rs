//! Locate writes executed during setup, including synchronous callbacks.
//! The storage lifetime starts at the call, not the callback declaration.

use super::*;

impl<'a> LetSnapshots<'_, 'a> {
    // For a branch controlled by a parameter, exclude a write only if
    // every possible visit takes the other branch.
    fn unreachable_write(&self, node: NodeId, input: Option<(SymbolId, bool)>) -> bool {
        use literal_members::{known_truthiness, stored};
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        for parent in nodes.ancestor_kinds(node) {
            let (test, mut taken) = match parent {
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
            let mut value = stored(self.semantic, test);
            while let Expression::UnaryExpression(u) = value
                && u.operator == OxcUnaryOperator::LogicalNot
            {
                taken = !taken;
                value = stored(self.semantic, &u.argument);
            }
            let truth = known_truthiness(value).or_else(|| {
                let (symbol, truth) = input?;
                (identifier_symbol(self.semantic.scoping(), value.get_identifier_reference()?)?
                    == symbol)
                    .then_some(truth)
            });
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

    // A transfer from an already tracked binding starts with a known
    // source. Other writes must prove a reactive read at an actual site.
    pub(in crate::hir_builder::reactive_let_snapshots) fn setup_sites(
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
            let mut positions = BTreeSet::new();
            if let Some(value) = value
                && !active
            {
                let mut inputs = BTreeMap::new();
                for (i, p) in params.items.iter().enumerate() {
                    for id in p.pattern.get_binding_identifiers() {
                        inputs.insert(id.symbol_id(), i);
                    }
                }
                if !inputs.is_empty() {
                    let reads = implicit_reads::lexical_reads(
                        self.semantic,
                        self.aliases,
                        &inputs.keys().copied().collect(),
                        value,
                        true,
                    );
                    positions.extend(reads.into_iter().filter_map(|id| inputs.get(&id).copied()));
                }
            }
            let binding = |i: usize| {
                params
                    .items
                    .get(i)?
                    .pattern
                    .get_binding_identifier()
                    .map(|id| id.symbol_id())
                    .filter(|&s| !self.semantic.scoping().symbol_is_mutated(s))
            };
            for (c, callback) in literal_members::local_calls(self.semantic, function) {
                let site = c.node_id.get();
                let arg = |i: usize| c.arguments.get(i)?.as_expression();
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
                        && let Some(symbol) = binding(element)
                        && let Some(callback) = arg(i)
                        && let Some(truth) = self.iteration_truth(source, name, callback, symbol)
                        && self.unreachable_write(node, Some((symbol, truth)))
                    {
                        continue;
                    }
                    if positions.contains(&element)
                        || positions.contains(&(element + 2))
                        || reduction && positions.contains(&0)
                    {
                        pending.push((site, Some(source)));
                    }
                    if reduction
                        && positions.contains(&0)
                        && let Some(seed) = arg(1)
                    {
                        pending.push((site, Some(seed)));
                    }
                } else {
                    if !c.arguments.iter().any(Argument::is_spread)
                        && (0..params.items.len()).any(|i| {
                            binding(i)
                                .zip(arg(i).and_then(|e| {
                                    literal_members::known_truthiness(literal_members::stored(
                                        self.semantic,
                                        e,
                                    ))
                                }))
                                .is_some_and(|input| self.unreachable_write(node, Some(input)))
                        })
                    {
                        continue;
                    }
                    for &i in &positions {
                        if let Some(input) = arg(i) {
                            pending.push((site, Some(input)));
                        }
                        if !arg(i)
                            .is_some_and(|e| invocation::definitely_defined(self.semantic, e, None))
                            && let Some(default) = params.items[i].initializer.as_deref()
                        {
                            pending.push((site, Some(default)));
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
