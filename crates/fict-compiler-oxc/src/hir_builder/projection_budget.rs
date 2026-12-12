use super::{
    AtomicBool, BTreeMap, BTreeSet, Diagnostic, DiagnosticCode, DiagnosticSeverity,
    ExternalStorageFlowState, GuaranteeClass, Ordering, StaticAliasPath, historical_aliases,
    resolve_historical_alias_paths_general,
};

// Bound synthesized states independently of the number of authored alias edges.
pub(super) const MAX_SYNTHESIZED_ALIAS_STATES: usize = 4096;

pub(super) fn resolve_storage_alias_paths(
    aliases: &BTreeMap<StaticAliasPath, BTreeSet<StaticAliasPath>>,
    original: &StaticAliasPath,
    exhausted: &AtomicBool,
) -> BTreeSet<StaticAliasPath> {
    historical_aliases::resolve_roots(aliases, original, true).unwrap_or_else(|| {
        resolve_historical_alias_paths_general(aliases, original, true, Some(exhausted))
    })
}

pub(super) fn alias_projection_diagnostic(analysis: &str) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new("FICT-PASS-BUDGET").expect("frontend pass budget diagnostic literal"),
        DiagnosticSeverity::Error,
        format!("{analysis} alias analysis exceeded its finite projection budget"),
    )
    .with_guarantee_class(GuaranteeClass::Unsupported)
}

/// Check immutable spread chains before collecting storage aliases. A short
/// chain can double the number of synthesized indices at each declaration.
/// Unknown lengths and mutable arrays are checked by the collector itself.
pub(super) fn repeated_spreads_exhausted(
    semantic: &super::Semantic<'_>,
    arrays: &BTreeSet<super::SymbolId>,
) -> bool {
    use super::{ArrayExpressionElement, AstKind, Expression, identifier_symbol};
    let nodes = semantic.nodes();
    let mut lengths = BTreeMap::new();
    'arrays: for &symbol in arrays {
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
            continue;
        };
        let Some(Expression::ArrayExpression(array)) =
            decl.init.as_ref().map(Expression::get_inner_expression)
        else {
            continue;
        };
        let mut length = 0usize;
        for element in &array.elements {
            let ArrayExpressionElement::SpreadElement(spread) = element else {
                length = length.saturating_add(1);
                continue;
            };
            let Some(width) = spread
                .argument
                .get_identifier_reference()
                .and_then(|id| identifier_symbol(semantic.scoping(), id))
                .and_then(|id| lengths.get(&id))
            else {
                continue 'arrays;
            };
            if length > MAX_SYNTHESIZED_ALIAS_STATES {
                return true;
            }
            length = length.saturating_add(*width);
        }
        if semantic
            .symbol_references(symbol)
            .all(|r| matches!(nodes.parent_kind(r.node_id()), AstKind::SpreadElement(_)))
        {
            lengths.insert(symbol, length);
        }
    }
    false
}

/// Fail through the same diagnostic as other storage projections. Array
/// lengths can be much larger than the number of nodes in the source.
impl super::StaticHookAliasCollector<'_> {
    /// JSON reads every array index, including non-enumerable getters. For a
    /// closed sparse array only own indices can run code. An open array or a
    /// custom prototype still needs a full projection.
    pub(super) fn json_array_indices(&self, source: &StaticAliasPath, length: usize) -> Vec<usize> {
        if length <= MAX_SYNTHESIZED_ALIAS_STATES {
            return (0..length).collect();
        }
        let resolved = super::resolve_static_alias_path(&self.aliases, source);
        if let Some(properties) = self.known_structured_own_properties(source)
            && [source, &resolved].into_iter().all(|p| {
                !self.local_object_prototypes.contains_key(p)
                    && !self.dynamic_getter_properties.contains_key(p)
            })
            && ["Object", "Array"].into_iter().all(|root| {
                let prototype = StaticAliasPath::unresolved_global(root.into())
                    .with_property("prototype".into());
                self.path_is_currently_intact(&prototype)
                    && !self
                        .member_invalidated
                        .iter()
                        .any(|p| p.starts_with(&prototype))
            })
        {
            let mut indices = properties
                .into_iter()
                .filter_map(|key| {
                    let index = key.parse::<usize>().ok()?;
                    (index < length && index.to_string() == key).then_some(index)
                })
                .collect::<Vec<_>>();
            indices.sort_unstable();
            return indices;
        }
        self.external_storage_flow
            .incomplete_projection
            .store(true, Ordering::Relaxed);
        Vec::new()
    }

    pub(super) fn storage_projection_fits(&self, count: usize) -> bool {
        let incomplete = &self.external_storage_flow.incomplete_projection;
        if count > MAX_SYNTHESIZED_ALIAS_STATES {
            incomplete.store(true, Ordering::Relaxed);
            return false;
        }
        !incomplete.load(Ordering::Relaxed)
    }
}

/// A cycle is active on the current path. A completed branch can also be
/// shared by multiple parents, but only a branch with no hooks can be reused
/// and only until the next getter or toJSON invocation.
#[derive(Default)]
pub(super) struct JsonTraversal {
    pub(super) active: BTreeSet<StaticAliasPath>,
    pub(super) completed: BTreeMap<StaticAliasPath, Option<usize>>,
}

impl ExternalStorageFlowState {
    // When all reachable edges replace an entire fixed-width slot, there is
    // no suffix to project and no history-dependent edge. Traverse both
    // tables together once, including cycles between the two tables.
    pub(super) fn uniform_slot_candidates(
        &self,
        path: &StaticAliasPath,
    ) -> Option<BTreeSet<StaticAliasPath>> {
        let width = path.properties.len();
        let exact = |p: &StaticAliasPath| {
            p.properties.len() == width
                && !p.element_wildcard
                && !matches!(&p.root, super::StaticAliasRoot::UnresolvedGlobal(name) if name == "globalThis")
                && super::dynamic_property_alias_marker(p).is_none()
        };
        if width == 0 || !exact(path) || !self.shallow_copies.is_empty() {
            return None;
        }
        // An unrelated binding (for example, the result of a state
        // initializer) may have root aliases without affecting this walk.
        let mixed = self
            .aliases
            .keys()
            .chain(self.retained_identity_origins.keys())
            .filter(|target| !exact(target))
            .map(|p| &p.root)
            .collect::<BTreeSet<_>>();
        let mut seen = BTreeSet::from([path]);
        let mut pending = vec![path];
        while let Some(current) = pending.pop() {
            if mixed.contains(&current.root) {
                return None;
            }
            for source in self
                .aliases
                .get(current)
                .into_iter()
                .chain(self.retained_identity_origins.get(current))
                .flatten()
            {
                if seen.insert(source) {
                    if !exact(source) || seen.len() > MAX_SYNTHESIZED_ALIAS_STATES {
                        return None;
                    }
                    pending.push(source);
                }
            }
        }
        Some(seen.into_iter().cloned().collect())
    }

    // An acyclic sequence can introduce at most the sum of the source projections.
    // Compute this only when a query starts synthesizing deeper paths.
    fn projection_growth(&self) -> usize {
        self.aliases
            .values()
            .chain(self.retained_identity_origins.values())
            .flatten()
            .chain(
                self.shallow_copies
                    .values()
                    .flatten()
                    .map(|copy| &copy.source),
            )
            .map(|source| source.properties.len().saturating_add(1))
            .sum()
    }

    pub(super) fn projection_exhausted(
        &self,
        path: &StaticAliasPath,
        initial: &StaticAliasPath,
        growth: &std::cell::OnceCell<usize>,
        extra_growth: impl FnOnce() -> usize,
    ) -> bool {
        let additional = path
            .properties
            .len()
            .saturating_sub(initial.properties.len());
        if additional > 8
            && additional
                > *growth.get_or_init(|| self.projection_growth().saturating_add(extra_growth()))
        {
            self.incomplete_projection.store(true, Ordering::Relaxed);
        }
        self.incomplete_projection.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::OnceCell;

    #[test]
    fn exact_slot_cycles_compose_but_mixed_projections_fall_back() {
        let slot = |name: &str| {
            StaticAliasPath::unresolved_global(name.to_owned()).with_property("x".into())
        };
        let (a, b, c) = (slot("a"), slot("b"), slot("c"));
        let mut flow = ExternalStorageFlowState::default();
        flow.aliases.insert(a.clone(), BTreeSet::from([b.clone()]));
        flow.retained_identity_origins
            .insert(b.clone(), BTreeSet::from([c.clone()]));
        flow.aliases.insert(c.clone(), BTreeSet::from([a.clone()]));
        assert_eq!(
            flow.uniform_slot_candidates(&a),
            Some(BTreeSet::from([a.clone(), b.clone(), c]))
        );
        for other in [
            StaticAliasPath::unresolved_global("a".into()),
            b.with_element_wildcard(),
            b.with_property("inner".into()),
            StaticAliasPath::unresolved_global("a".into())
                .with_property(super::super::DYNAMIC_DATA_PROPERTY.into()),
        ] {
            flow.aliases
                .insert(other.clone(), BTreeSet::from([b.clone()]));
            assert!(flow.uniform_slot_candidates(&a).is_none());
            flow.aliases.remove(&other);
            flow.aliases.get_mut(&a).unwrap().insert(other.clone());
            assert!(flow.uniform_slot_candidates(&a).is_none());
            flow.aliases.get_mut(&a).unwrap().remove(&other);
        }
    }

    #[test]
    fn a_discarded_branch_cannot_restore_an_incomplete_storage_proof() {
        let left = ExternalStorageFlowState::default();
        let right = ExternalStorageFlowState::default();
        let root = StaticAliasPath::unresolved_global("tree".to_owned());
        let mut path = root.clone();
        path.properties = vec!["child".to_owned(); 12];
        assert!(!right.projection_exhausted(&path, &root, &OnceCell::new(), || 12));
        assert!(right.projection_exhausted(&path, &root, &OnceCell::new(), || 1));
        let merged = ExternalStorageFlowState::merge(left, right);
        assert!(merged.incomplete_projection.load(Ordering::Relaxed));
        assert!(
            merged
                .clone()
                .projection_exhausted(&root, &root, &OnceCell::new(), || 0)
        );
    }
}
