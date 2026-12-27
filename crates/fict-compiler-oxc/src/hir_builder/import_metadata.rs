//! Attach validated module contracts before runtime bindings are collected.
//! A partial cycle can supply known members but cannot rule out missing reads.
use super::*;
use fict_hir::{
    ImportBinding, ImportedHookMember, ImportedHookReturn, ImportedName, ImportedReactiveMember,
    ImportedReactiveMemberMatch,
};
use fict_metadata::{MetadataResolutionStatus, ModuleReactiveMetadata};

mod aliases;

#[derive(Default)]
pub(super) struct ImportMetadata {
    pub(super) constant_keys: BTreeMap<SourceSpan, String>,
    pub(super) reader_sources: BTreeSet<String>,
    unavailable_sources: BTreeSet<String>,
}

fn export_name(import: &ImportBinding) -> Option<&str> {
    match &import.imported {
        ImportedName::Named(name) => Some(name),
        ImportedName::Default | ImportedName::ImportEquals => Some("default"),
        ImportedName::Namespace => None,
    }
}

pub(super) fn apply(
    frontend: &mut FrontendSummary,
    resolved_metadata: &[ResolvedMetadataInput],
    semantic: &Semantic<'_>,
) -> ImportMetadata {
    use MetadataResolutionStatus::{IncompleteCycle, Missing, Resolved};

    let mut imports = ImportMetadata::default();
    let mut snapshot = BTreeMap::new();
    for entry in resolved_metadata {
        if matches!(entry.status, Missing | IncompleteCycle) {
            imports.unavailable_sources.insert(entry.request.clone());
        }
        if !matches!(entry.status, Resolved | IncompleteCycle) || entry.validate().is_err() {
            continue;
        }
        if let Some(metadata) = &entry.metadata {
            if entry.status == Resolved && metadata.version >= 3 {
                imports.reader_sources.insert(entry.request.clone());
            }
            snapshot.insert(entry.request.as_str(), metadata);
        }
    }

    imports.constant_keys = aliases::propagate(frontend, semantic, &snapshot);
    for binding in &mut frontend.bindings {
        let Some(import) = binding.import.as_mut() else {
            continue;
        };
        if import.kind != fict_hir::ImportKind::Value {
            continue;
        }
        let Some(metadata) = snapshot.get(import.source.as_str()).copied() else {
            continue;
        };
        let Some(parent) = metadata.import_parent(import) else {
            continue;
        };
        (import.reactive, import.hook_return) = match export_name(import) {
            Some(name) => (
                parent.exports.get(name).copied(),
                parent.hooks.get(name).map(ImportedHookReturn::from),
            ),
            None => (None, None),
        };
        (import.reactive_members, import.hook_members) = metadata
            .import_namespace(import)
            .map(namespace_members)
            .unwrap_or_default();
    }
    imports
}

fn namespace_members(
    metadata: &ModuleReactiveMetadata,
) -> (Vec<ImportedReactiveMember>, Vec<ImportedHookMember>) {
    let mut reactive = Vec::new();
    let mut hooks = Vec::new();
    let mut stack = vec![(Vec::new(), metadata)];
    while let Some((path, metadata)) = stack.pop() {
        let child_path = |key: &String| {
            let mut result = path.clone();
            result.push(key.clone());
            result
        };
        for (name, kind) in &metadata.exports {
            reactive.push(ImportedReactiveMember {
                path: child_path(name),
                kind: *kind,
            });
        }
        for (name, shape) in &metadata.hooks {
            hooks.push(ImportedHookMember {
                path: child_path(name),
                return_shape: shape.into(),
            });
        }
        for (name, namespace) in &metadata.namespaces {
            stack.push((child_path(name), namespace));
        }
    }
    reactive.sort_unstable_by(|left, right| left.path.cmp(&right.path));
    hooks.sort_unstable_by(|left, right| left.path.cmp(&right.path));
    (reactive, hooks)
}

impl Builder<'_, '_> {
    pub(super) fn imported_reactive_kind(
        &self,
        binding: BindingId,
    ) -> Option<ImportedReactiveKind> {
        self.runtime_binding(binding)
            .and_then(|binding| binding.import.as_ref())
            .and_then(|import| import.reactive)
    }

    pub(super) fn imported_hook_direct_kind(
        &self,
        binding: BindingId,
        callee_reference: Option<&PlannedPlace>,
    ) -> Option<ImportedReactiveKind> {
        let import = self.runtime_binding(binding)?.import.as_ref()?;
        let shape = match callee_reference {
            Some(place) if !place.projections.is_empty() => {
                let path: Option<Vec<_>> = place
                    .projections
                    .iter()
                    .map(|projection| match projection {
                        PlannedProjection::Static { name, .. } => Some(name.clone()),
                        PlannedProjection::Index { index, .. } => Some(index.to_string()),
                        PlannedProjection::Computed { .. } => None,
                    })
                    .collect();
                import.resolve_hook_member_path(&path?)
            }
            Some(_) | None => import.hook_return.as_ref(),
        };
        shape.and_then(|hook| hook.direct_accessor)
    }

    pub(super) fn planned_imported_reactive_member(
        &self,
        place: &PlannedPlace,
    ) -> Option<(String, ImportedReactiveMemberMatch)> {
        let PlannedPlaceBase::Binding(symbol) = place.base else {
            return None;
        };
        let frontend = self.runtime_binding_for_symbol(symbol)?;
        let import = frontend.import.as_ref()?;
        let mut path = Vec::new();
        for projection in &place.projections {
            match projection {
                PlannedProjection::Static { name, .. } => path.push(name.clone()),
                PlannedProjection::Index { index, .. } => path.push(index.to_string()),
                PlannedProjection::Computed { key, .. } => {
                    if let Some(name) = self.import_metadata.constant_keys.get(key) {
                        path.push(name.clone());
                    } else {
                        break;
                    }
                }
            }
        }
        let resolved = import.resolve_reactive_member_path(&path)?;
        let member = import.reactive_members.get(resolved.member_index)?;
        let mut name = frontend.display_name.clone();
        for segment in &member.path {
            name.push('.');
            name.push_str(segment);
        }
        Some((name, resolved))
    }

    pub(super) fn validate_missing_hook_metadata(
        &mut self,
        calls: &[CallFact],
        aliases: &StaticHookAliases,
    ) {
        let unavailable = &self.import_metadata.unavailable_sources;
        if unavailable.is_empty() {
            return;
        }
        for call in calls {
            let target = call
                .callee_reference
                .as_ref()
                .and_then(|place| static_alias_path_from_place(place, true))
                .or_else(|| {
                    self.symbol_for_binding(call.binding?)
                        .map(StaticAliasPath::root)
                });
            let Some(target) = target else {
                continue;
            };
            let target_is_hook_like = call.hook.is_some()
                || target
                    .properties
                    .last()
                    .is_some_and(|name| is_hook_name(name))
                || (target.properties.is_empty()
                    && target
                        .binding_root()
                        .and_then(|root| self.runtime_binding_for_symbol(root))
                        .is_some_and(|binding| is_hook_name(&binding.display_name)));
            let resolved = aliases.resolve(&target);
            let Some(frontend_binding) = resolved
                .binding_root()
                .and_then(|root| self.runtime_binding_for_symbol(root))
            else {
                continue;
            };
            let Some(import) = frontend_binding.import.as_ref() else {
                continue;
            };
            if !unavailable.contains(&import.source)
                || (!target_is_hook_like
                    && !requires_imported_hook_metadata(frontend_binding, import))
                || imported_hook_metadata_available(import, &resolved.properties)
            {
                continue;
            }
            self.diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-H003").expect("diagnostic literal"),
                    DiagnosticSeverity::Warning,
                    "imported hook metadata is unavailable or belongs to an unresolved module boundary",
                )
                .with_primary_span(call.callee_span)
                .with_help(
                    "provide an authoritative resolved metadata snapshot or make the bundler resolution unambiguous",
                )
                .with_guarantee_class(GuaranteeClass::Fallback),
            );
        }
    }
}

pub(super) fn requires_imported_hook_metadata(
    binding: &FrontendBinding,
    import: &ImportBinding,
) -> bool {
    if is_fict_runtime_source(&import.source) {
        return false;
    }
    match &import.imported {
        ImportedName::Named(imported) => {
            is_hook_name(imported) || is_hook_name(&binding.display_name)
        }
        ImportedName::Default => is_hook_name(&binding.display_name),
        ImportedName::Namespace | ImportedName::ImportEquals => false,
    }
}

fn imported_hook_metadata_available(import: &ImportBinding, properties: &[String]) -> bool {
    if properties.is_empty() {
        return import.hook_return.is_some();
    }
    import.resolve_hook_member_path(properties).is_some()
}
