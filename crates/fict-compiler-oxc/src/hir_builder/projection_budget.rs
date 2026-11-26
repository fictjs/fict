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

impl ExternalStorageFlowState {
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
