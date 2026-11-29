use std::collections::BTreeMap;

use fict_hir::{ImportedHookReturn, ImportedReactiveKind, ImportedReactiveProperty};
use serde::{Deserialize, Serialize};

use crate::{MODULE_REACTIVE_METADATA_VERSION, MetadataValidationError};

/// Runtime representation exposed by a module export or hook return.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReactiveExportKind {
    /// Scalar signal accessor.
    Signal,
    /// Derived memo accessor.
    Memo,
    /// Compiler-owned async value accessor, distinct from a manual accessor.
    Async,
    /// Manual accessor: preserve authored calls and readiness/lifetime methods.
    #[serde(rename = "asyncAccessor")]
    AsyncAccessor,
    /// A handle created by the official resource factory.
    Resource,
    /// Deep reactive store.
    Store,
}

/// Serializable accessor shape returned by a hook.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HookReturnInfo {
    /// Reactive properties returned in an object.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub object_props: BTreeMap<String, ReactiveExportKind>,
    /// Reactive properties returned in a tuple/array, keyed by canonical JS index.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub array_props: BTreeMap<String, ReactiveExportKind>,
    /// Direct accessor returned by the hook.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_accessor: Option<ReactiveExportKind>,
}

impl From<&ReactiveExportKind> for ImportedReactiveKind {
    fn from(kind: &ReactiveExportKind) -> Self {
        match kind {
            ReactiveExportKind::Signal => Self::Signal,
            ReactiveExportKind::Memo => Self::Memo,
            ReactiveExportKind::Async => Self::Async,
            ReactiveExportKind::AsyncAccessor => Self::AsyncAccessor,
            ReactiveExportKind::Resource => Self::Resource,
            ReactiveExportKind::Store => Self::Store,
        }
    }
}

impl From<ImportedReactiveKind> for ReactiveExportKind {
    fn from(kind: ImportedReactiveKind) -> Self {
        match kind {
            ImportedReactiveKind::Signal => Self::Signal,
            ImportedReactiveKind::Memo => Self::Memo,
            ImportedReactiveKind::Async => Self::Async,
            ImportedReactiveKind::AsyncAccessor => Self::AsyncAccessor,
            ImportedReactiveKind::Resource => Self::Resource,
            ImportedReactiveKind::Store => Self::Store,
        }
    }
}

impl From<&HookReturnInfo> for ImportedHookReturn {
    fn from(info: &HookReturnInfo) -> Self {
        let properties = |props: &BTreeMap<String, ReactiveExportKind>| {
            props
                .iter()
                .map(|(key, kind)| ImportedReactiveProperty {
                    key: key.clone(),
                    kind: kind.into(),
                })
                .collect()
        };
        Self {
            direct_accessor: info.direct_accessor.as_ref().map(Into::into),
            object_properties: properties(&info.object_props),
            array_properties: properties(&info.array_props),
        }
    }
}

impl From<&ImportedHookReturn> for HookReturnInfo {
    fn from(info: &ImportedHookReturn) -> Self {
        let properties = |props: &[ImportedReactiveProperty]| {
            props
                .iter()
                .map(|property| (property.key.clone(), property.kind.into()))
                .collect()
        };
        Self {
            direct_accessor: info.direct_accessor.map(Into::into),
            object_props: properties(&info.object_properties),
            array_props: properties(&info.array_properties),
        }
    }
}

/// Deterministic module metadata exchanged with JavaScript graph hosts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModuleReactiveMetadata {
    /// Required schema version.
    pub version: u32,
    /// Reactive values exported by this module.
    pub exports: BTreeMap<String, ReactiveExportKind>,
    /// Reactive return shapes for exported hooks.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub hooks: BTreeMap<String, HookReturnInfo>,
    /// Metadata for exported TypeScript namespaces.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub namespaces: BTreeMap<String, ModuleReactiveMetadata>,
    /// Origin module identity and local export name, or None for an ambiguous star.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub origins: BTreeMap<String, Option<(String, String)>>,
}

impl ModuleReactiveMetadata {
    /// Create canonical metadata for native output.
    #[must_use]
    pub fn new() -> Self {
        Self {
            version: 1,
            exports: BTreeMap::new(),
            hooks: BTreeMap::new(),
            namespaces: BTreeMap::new(),
            origins: BTreeMap::new(),
        }
    }

    /// Metadata owning the selected export of a namespace alias.
    pub fn import_parent(&self, import: &fict_hir::ImportBinding) -> Option<&Self> {
        import
            .namespace_path
            .iter()
            .try_fold(self, |parent, key| parent.namespaces.get(key))
    }

    /// Contents of an import which itself denotes a namespace.
    pub fn import_namespace(&self, import: &fict_hir::ImportBinding) -> Option<&Self> {
        use fict_hir::ImportedName;
        let parent = self.import_parent(import)?;
        match &import.imported {
            ImportedName::Namespace | ImportedName::ImportEquals => Some(parent),
            ImportedName::Named(name) => parent.namespaces.get(name),
            ImportedName::Default => parent.namespaces.get("default"),
        }
    }

    pub(crate) fn has_resource_kind(&self) -> bool {
        self.exports
            .values()
            .chain(self.hooks.values().flat_map(|hook| {
                hook.direct_accessor
                    .iter()
                    .chain(hook.object_props.values())
                    .chain(hook.array_props.values())
            }))
            .any(|kind| *kind == ReactiveExportKind::Resource)
    }

    /// Stamp each generated namespace with the earliest wire schema that can represent it.
    pub fn select_output_version(&mut self) {
        for child in self.namespaces.values_mut() {
            child.select_output_version();
        }
        self.version = if !self.origins.is_empty()
            || self.has_resource_kind()
            || self.namespaces.values().any(|child| child.version > 1)
        {
            MODULE_REACTIVE_METADATA_VERSION
        } else {
            1
        };
    }

    /// Validate version, depth, and hook array-index invariants.
    pub fn validate(&self) -> Result<(), MetadataValidationError> {
        crate::validate::validate_module_metadata(self)
    }
}

impl Default for ModuleReactiveMetadata {
    fn default() -> Self {
        Self::new()
    }
}
