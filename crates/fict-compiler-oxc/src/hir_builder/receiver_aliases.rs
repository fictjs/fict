//! Receiver reachability for cyclic sequences of property aliases.
use super::{
    BTreeMap, BTreeSet, ExternalStorageInvocationSnapshot, LocalParameterInvalidationKind,
    MAX_PRECISE_ARRAY_PROVENANCE_SLOTS, MAX_SYNTHESIZED_ALIAS_STATES, StaticAliasPath,
    StaticAliasRoot, StaticHookAliasCollector, SymbolFlags, VecDeque,
    dynamic_property_alias_marker, resolve_static_alias_path,
};

pub(super) enum StorageQuery<'a> {
    Invocation(&'a ExternalStorageInvocationSnapshot),
    Value,
    Receiver,
}

// A path from a binding to state 0 spells a possible receiver. An alias
// x.a -> y.b changes the prefix and preserves every possible suffix. For
// each state reached by x.a, link y.b to that same state. An empty prefix
// uses an epsilon edge. Cycles then cost edges instead of unrolled paths.
#[derive(Default)]
struct Receivers<'a> {
    roots: BTreeMap<&'a StaticAliasRoot, usize>,
    prefixes: BTreeMap<(usize, &'a str), usize>,
    transitions: Vec<BTreeMap<Option<&'a str>, BTreeSet<usize>>>,
    edges: usize,
}

impl<'a> Receivers<'a> {
    fn new(path: &'a StaticAliasPath) -> Option<Self> {
        let mut graph = Self::default();
        graph.transitions.push(BTreeMap::new());
        graph.add(path, &BTreeSet::from([0]))?;
        Some(graph)
    }

    fn edge(&mut self, from: usize, label: Option<&'a str>, to: usize) -> Option<()> {
        if self.transitions[from].entry(label).or_default().insert(to) {
            self.edges += 1;
        }
        (self.edges <= MAX_SYNTHESIZED_ALIAS_STATES).then_some(())
    }

    fn add(&mut self, path: &'a StaticAliasPath, tails: &BTreeSet<usize>) -> Option<()> {
        if path.element_wildcard
            || path.is_global_object_root()
            || dynamic_property_alias_marker(path).is_some()
        {
            return None;
        }
        let mut at = *self.roots.entry(&path.root).or_insert_with(|| {
            self.transitions.push(BTreeMap::new());
            self.transitions.len() - 1
        });
        let (last, prefix) = path
            .properties
            .split_last()
            .map_or((None, &[][..]), |(key, base)| (Some(key.as_str()), base));
        for key in prefix {
            let next = *self.prefixes.entry((at, key)).or_insert_with(|| {
                self.transitions.push(BTreeMap::new());
                self.transitions.len() - 1
            });
            self.edge(at, Some(key), next)?;
            at = next;
        }
        for &tail in tails {
            self.edge(at, last, tail)?;
        }
        Some(())
    }

    fn closure(&self, mut positions: BTreeSet<usize>) -> BTreeSet<usize> {
        let mut pending: Vec<_> = positions.iter().copied().collect();
        while let Some(node) = pending.pop() {
            for &next in self.transitions[node].get(&None).into_iter().flatten() {
                if positions.insert(next) {
                    pending.push(next);
                }
            }
        }
        positions
    }

    fn follow(&self, path: &StaticAliasPath) -> BTreeSet<usize> {
        let Some(&start) = self.roots.get(&path.root) else {
            return BTreeSet::new();
        };
        let mut positions = self.closure(BTreeSet::from([start]));
        for property in &path.properties {
            positions = self.closure(
                positions
                    .into_iter()
                    .flat_map(|q| {
                        self.transitions[q]
                            .get(&Some(property.as_str()))
                            .into_iter()
                            .flatten()
                            .copied()
                    })
                    .collect(),
            );
            if positions.is_empty() {
                break;
            }
        }
        positions
    }

    fn apply(&mut self, target: &StaticAliasPath, source: &'a StaticAliasPath) -> Option<()> {
        if !self.roots.contains_key(&target.root) {
            return Some(());
        }
        if target.element_wildcard || dynamic_property_alias_marker(target).is_some() {
            return None;
        }
        let tails = self.follow(target);
        if !tails.is_empty() {
            self.add(source, &tails)?;
        }
        Some(())
    }
}

impl StaticHookAliasCollector<'_> {
    pub(super) fn resolved_external_storage_alias_candidates(
        &self,
        path: &StaticAliasPath,
        query: StorageQuery<'_>,
    ) -> BTreeSet<StaticAliasPath> {
        // Only current queries can use returned instances created since a call.
        let (aliases, flow) = match query {
            StorageQuery::Invocation(snapshot) => (&snapshot.aliases, &snapshot.flow),
            StorageQuery::Value | StorageQuery::Receiver => {
                (&self.aliases, &self.external_storage_flow)
            }
        };
        let bind_returned_structures = !matches!(query, StorageQuery::Invocation(_));
        let mut check_cycle = matches!(query, StorageQuery::Receiver);
        let growth = std::cell::OnceCell::new();
        let mut candidates = BTreeSet::new();
        let mut pending = VecDeque::from([path.clone()]);
        while let Some(current) = pending.pop_front() {
            if check_cycle
                && current
                    .properties
                    .len()
                    .saturating_sub(path.properties.len())
                    > 8
                && candidates.iter().any(|seen: &StaticAliasPath| {
                    seen.root == current.root
                        && current.properties.len() > seen.properties.len()
                        && current.properties.ends_with(&seen.properties)
                })
            {
                check_cycle = false;
                if let Some(paths) = self.cyclic_receiver_paths(path) {
                    return paths;
                }
            }
            if flow.projection_exhausted(&current, path, &growth, || {
                let direct: usize = aliases.values().map(|source| source.properties.len()).sum();
                if bind_returned_structures {
                    direct.saturating_add(
                        self.returned_structured_value_instances
                            .values()
                            .flatten()
                            .map(|instance| instance.source.properties.len())
                            .sum(),
                    )
                } else {
                    direct
                }
            }) {
                break;
            }
            if !candidates.insert(current.clone()) {
                continue;
            }
            if candidates.len() >= MAX_PRECISE_ARRAY_PROVENANCE_SLOTS {
                candidates.insert(
                    StaticAliasPath::unresolved_global("<opaque-storage-alias>".to_string())
                        .with_property("value".to_string()),
                );
                break;
            }
            let resolved = resolve_static_alias_path(aliases, &current);
            if !candidates.contains(&resolved) {
                pending.push_back(resolved);
            }
            for candidate in flow.value_alias_candidates(&current) {
                if !candidates.contains(&candidate) {
                    pending.push_back(candidate);
                }
            }
            if bind_returned_structures {
                for (source, capture_invocations) in
                    self.returned_structured_instances_for_path(&current)
                {
                    let resolved_source = resolve_static_alias_path(aliases, &source);
                    if !candidates.contains(&source) {
                        pending.push_back(source);
                    }
                    if !candidates.contains(&resolved_source) {
                        pending.push_back(resolved_source.clone());
                    }
                    if let Some(mapped) = self.mapped_returned_callable_capture_paths(
                        &resolved_source,
                        LocalParameterInvalidationKind::Member,
                        std::slice::from_ref(&capture_invocations),
                    ) {
                        for candidate in mapped {
                            if candidates.len() >= MAX_PRECISE_ARRAY_PROVENANCE_SLOTS {
                                candidates.insert(
                                    StaticAliasPath::unresolved_global(
                                        "<opaque-storage-alias>".to_string(),
                                    )
                                    .with_property("value".to_string()),
                                );
                                return candidates;
                            }
                            candidates.insert(candidate);
                        }
                    }
                }
            }
        }
        candidates
    }

    pub(super) fn receiver_targets_external_storage(&self, path: &StaticAliasPath) -> bool {
        self.resolved_external_storage_alias_candidates(path, StorageQuery::Receiver)
            .into_iter()
            .any(|candidate| {
                if !self
                    .external_storage_flow
                    .storage_container_attached_roots(&candidate)
                    .is_empty()
                {
                    return true;
                }
                match candidate.root {
                    StaticAliasRoot::Binding(root) => {
                        // A parameter name can now hold a fresh container.
                        // References retained before replacement have their
                        // own attached roots and were checked above.
                        (self.external_callable_parameters.contains(&root)
                            && (self.attached_callable_parameters.contains(&root)
                                || !self.structured_own_properties.contains_key(&candidate)))
                            || self
                                .scoping
                                .symbol_flags(root)
                                .contains(SymbolFlags::Import)
                    }
                    StaticAliasRoot::UnresolvedGlobal(_) => true,
                    StaticAliasRoot::DynamicThis { .. } => false,
                }
            })
    }

    fn cyclic_receiver_paths(&self, path: &StaticAliasPath) -> Option<BTreeSet<StaticAliasPath>> {
        let flow = &self.external_storage_flow;
        let mut graph = Receivers::new(path)?;
        loop {
            let before = graph.edges;
            for (target, source) in &self.aliases {
                graph.apply(target, source)?;
            }
            for (target, sources) in flow.aliases.iter().chain(&flow.retained_identity_origins) {
                for source in sources {
                    graph.apply(target, source)?;
                }
            }
            if graph.edges == before {
                break;
            }
        }
        // A shallow copy can exclude overwritten keys. Returned values can
        // bind captures. Keep both on the ordinary flow-sensitive path.
        if self
            .returned_structured_value_instances
            .keys()
            .chain(flow.shallow_copies.keys())
            .any(|key| !graph.follow(key).is_empty())
        {
            return None;
        }

        // Write classification observes roots, whether an object is nested,
        // and the explicit prefixes at which a parameter is still attached.
        let mut paths = BTreeSet::new();
        for (&root, &start) in &graph.roots {
            let first = graph
                .closure(BTreeSet::from([start]))
                .iter()
                .find_map(|&q| graph.transitions[q].keys().flatten().next().copied());
            paths.insert(StaticAliasPath {
                root: root.clone(),
                properties: first.map(str::to_owned).into_iter().collect(),
                element_wildcard: false,
            });
        }
        for target in flow.attached_alias_roots.keys() {
            if !target.element_wildcard && !graph.follow(target).is_empty() {
                paths.insert(target.clone());
            }
        }
        Some(paths)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacing_prefixes_preserves_suffixes_across_arbitrarily_many_steps() {
        let cursor = StaticAliasPath::unresolved_global("cursor".to_owned());
        let output = StaticAliasPath::unresolved_global("out".to_owned());
        let field = |path: &StaticAliasPath, name: &str| path.with_property(name.to_owned());
        let initial = field(&cursor, "payload");
        let next = field(&cursor, "next");
        let mut graph = Receivers::new(&initial).unwrap();
        graph.apply(&cursor, &next).unwrap();
        let mut deep = cursor.clone();
        deep.properties = vec!["next".to_owned(); 64];
        assert!(graph.follow(&field(&deep, "payload")).contains(&0));
        assert!(graph.follow(&field(&deep, "other")).is_empty());
        graph.apply(&deep, &output).unwrap();
        assert!(graph.follow(&field(&output, "payload")).contains(&0));
        assert!(!graph.follow(&output).contains(&0));
        assert!(
            graph
                .apply(&cursor.with_element_wildcard(), &output)
                .is_none()
        );
    }
}
