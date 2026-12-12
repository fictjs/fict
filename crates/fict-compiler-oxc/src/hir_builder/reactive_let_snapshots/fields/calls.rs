//! Locate writes executed during setup, including synchronous callbacks.
//! The storage lifetime starts at the call, not the callback declaration.

use super::*;

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn setup_sites(
        &self,
        node: NodeId,
        home: NodeId,
        value: &'a Expression<'a>,
    ) -> BTreeSet<u32> {
        let nodes = self.semantic.nodes();
        let mut sites = BTreeSet::new();
        let mut pending = vec![(node, value)];
        let mut seen = BTreeSet::new();
        while let Some((node, value)) = pending.pop() {
            let active = self.reads_source(value, &mut BTreeSet::new());
            let Some(function) = owner(self.semantic, node) else {
                continue;
            };
            if function == home {
                if active {
                    sites.insert(nodes.get_node(node).kind().span().end);
                }
                continue;
            }
            if !seen.insert((function, value.node_id())) {
                continue;
            }
            let kind = nodes.get_node(function).kind();
            let Some((params, _)) = invocation::synchronous(kind) else {
                continue;
            };
            let mut positions = BTreeSet::new();
            if !active {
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
                    if positions.contains(&element)
                        || positions.contains(&(element + 2))
                        || reduction && positions.contains(&0)
                    {
                        pending.push((site, source));
                    }
                    if reduction
                        && positions.contains(&0)
                        && let Some(seed) = arg(1)
                    {
                        pending.push((site, seed));
                    }
                } else {
                    for &i in &positions {
                        if let Some(input) = arg(i) {
                            pending.push((site, input));
                        }
                        if !arg(i)
                            .is_some_and(|e| invocation::definitely_defined(self.semantic, e, None))
                            && let Some(default) = params.items[i].initializer.as_deref()
                        {
                            pending.push((site, default));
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
