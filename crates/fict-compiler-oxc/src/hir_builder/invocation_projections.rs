//! Finitely represent effects forwarded by a recursive call.
use super::{
    BTreeMap, BTreeSet, ExternalStorageInvocationSnapshot, LocalInvocationEffectAdditions,
    LocalParameterInvalidationKind, StaticAliasPath, StaticHookAliasCollector, StorageQuery,
    VecDeque,
};

#[derive(Default)]
pub(super) struct InvocationProjections {
    // The first derivation of each effect forms a forest. A parameter can be
    // reached again through an arbitrary number of different local functions.
    synthesized: usize,
    widened: BTreeSet<StaticAliasPath>,
    parents: BTreeMap<StaticAliasPath, Option<StaticAliasPath>>,
}

impl InvocationProjections {
    pub(super) fn within_budget(&self, collector: &StaticHookAliasCollector<'_>) -> bool {
        // Even an acyclic chain of calls can double its projections at each step.
        collector.storage_projection_fits(
            self.synthesized
                .saturating_sub(collector.local_invocations.len()),
        )
    }

    // Once a recursive subtree has escaped, forwarding its descendants
    // separately cannot expose another member of that subtree.
    pub(super) fn subsumes(
        &self,
        path: &StaticAliasPath,
        exposed: &BTreeSet<StaticAliasPath>,
    ) -> bool {
        if self.widened.is_empty() {
            return false;
        }
        let mut prefix = path.clone();
        prefix.element_wildcard = false;
        while prefix.properties.pop().is_some() {
            if self.widened.contains(&prefix) && exposed.contains(&prefix) {
                return true;
            }
        }
        false
    }

    pub(super) fn wide_count(&self) -> usize {
        self.widened.len()
    }

    pub(super) fn is_wide(&self, path: &StaticAliasPath) -> bool {
        self.widened.contains(path)
    }

    pub(super) fn project(
        &mut self,
        source: &StaticAliasPath,
        mut path: StaticAliasPath,
    ) -> (StaticAliasPath, bool) {
        self.parents.entry(source.clone()).or_insert(None);
        let mut previous = Some(source);
        let mut widened = false;
        // Retain the first growth in full. On a second growth through
        // the same parameter, the new prefix identifies a recursive
        // subtree. Further turns through it need no additional depth.
        let mut projected = None;
        while let Some(ancestor) = previous {
            if ancestor.root == path.root {
                let prior = ancestor.properties.len();
                if path.properties.len() <= prior {
                    break;
                }
                let coverage = if self.widened.contains(ancestor) {
                    prior
                } else if let Some(last) = projected {
                    if last <= prior {
                        break;
                    }
                    path.properties.len() - prior
                } else {
                    projected = Some(prior);
                    previous = self.parents.get(ancestor).and_then(Option::as_ref);
                    continue;
                };
                path.properties.truncate(coverage);
                path.element_wildcard = false;
                widened = true;
                break;
            }
            previous = self.parents.get(ancestor).and_then(Option::as_ref);
        }
        if widened || self.widened.contains(source) {
            self.widened.insert(path.clone());
        }
        self.parents.entry(path.clone()).or_insert_with(|| {
            self.synthesized += 1;
            Some(source.clone())
        });
        (path, widened)
    }

    pub(super) fn merge(
        &mut self,
        source: &StaticAliasPath,
        mapped: LocalInvocationEffectAdditions,
        additions: &mut LocalInvocationEffectAdditions,
    ) {
        for (path, (kind, attached)) in mapped {
            let (path, widened) = self.project(source, path);
            let (kind, attached) = if widened {
                let exposed = LocalParameterInvalidationKind::Exposure;
                (exposed, attached.map(|_| exposed))
            } else {
                (kind, attached)
            };
            StaticHookAliasCollector::merge_local_invocation_effect_additions(
                additions,
                [(path, (kind, attached))],
            );
        }
    }
}

// A forwarding call normally preserves the callee's requested field and
// prepends a receiver path. Track these separately so that a walk through
// node.left and node.right which stores node.data does not store node.other.
#[derive(Default)]
pub(super) struct StoredFields {
    suffixes: BTreeSet<Vec<String>>,
    steps: BTreeSet<String>,
    unknown: bool,
}

impl StoredFields {
    pub(super) fn new<'a>(effects: impl Iterator<Item = &'a StaticAliasPath>) -> Self {
        let mut fields = Self::default();
        for effect in effects {
            if effect.element_wildcard
                || effect.properties.is_empty()
                || super::dynamic_property_alias_marker(effect).is_some()
            {
                fields.unknown = true;
                break;
            }
            fields.suffixes.insert(effect.properties.clone());
        }
        fields
    }

    pub(super) fn forward(&mut self, source: &StaticAliasPath, path: &StaticAliasPath) {
        if self.unknown {
            return;
        }
        if !path.element_wildcard
            && super::dynamic_property_alias_marker(path).is_none()
            && let Some(prefix) = path.properties.strip_suffix(source.properties.as_slice())
        {
            self.steps.extend(prefix.iter().cloned());
        } else {
            self.unknown = true;
        }
    }

    pub(super) fn size(&self) -> usize {
        self.steps.len() + usize::from(self.unknown)
    }
}

impl StaticHookAliasCollector<'_> {
    pub(super) fn record_storage_subtree(
        &mut self,
        path: StaticAliasPath,
        snapshot: &ExternalStorageInvocationSnapshot,
        fields: &StoredFields,
    ) {
        // Only visit paths present in this invocation's snapshot. There
        // may be infinitely many recursive paths but finitely many slots.
        let mut seen = BTreeSet::from([path.clone()]);
        let mut pending = VecDeque::from([path]);
        let precise = !fields.unknown
            && snapshot.flow.shallow_copies.is_empty()
            && snapshot.local_object_prototypes.is_empty();
        while let Some(path) = pending.pop_front() {
            if precise {
                if !self.storage_projection_fits(seen.len().saturating_mul(fields.suffixes.len())) {
                    return;
                }
                for suffix in &fields.suffixes {
                    let mut stored = path.clone();
                    stored.properties.extend_from_slice(suffix);
                    self.record_invoked_external_storage_path(stored, snapshot);
                }
            }
            for read in Self::invocation_snapshot_value_read_paths(snapshot, &path) {
                for source in self.resolved_external_storage_alias_candidates(
                    &read,
                    StorageQuery::Invocation(snapshot),
                ) {
                    if !precise {
                        let detached =
                            super::resolve_static_alias_path(&snapshot.detached_aliases, &source);
                        self.record_resolved_externally_stored_path(detached);
                    }
                    for target in snapshot
                        .aliases
                        .keys()
                        .chain(snapshot.flow.aliases.keys())
                        .chain(snapshot.flow.retained_identity_origins.keys())
                        .chain(snapshot.flow.shallow_copies.keys())
                        .filter(|p| p.starts_with(&source))
                    {
                        let child = if precise {
                            let Some(step) = target.properties.get(source.properties.len()) else {
                                continue;
                            };
                            if !fields.steps.contains(step) {
                                continue;
                            }
                            source.with_property(step.clone())
                        } else {
                            target.clone()
                        };
                        if seen.insert(child.clone()) {
                            pending.push_back(child);
                        }
                    }
                }
            }
        }
    }
}
