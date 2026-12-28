//! Production render contracts are valid only for the matching build output.
//! They are independent of reactive exports and never follow metadata barrels.
use std::collections::BTreeSet;

use fict_compiler_oxc::OxcTemplateLinks;
use fict_hir::{
    BindingKind, HirFile, ImportKind, ImportedName, ModuleExport, ModuleLocalExport, ModulePlan,
};
use fict_metadata::MetadataResolutionStatus;
use serde::{Deserialize, Serialize};

use crate::NormalizedCompileRequest;

/// Standalone HTML template exports certified by the producer's code generator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateExports {
    pub runtime: String,
    pub names: BTreeSet<String>,
}

pub(crate) fn links(
    request: &NormalizedCompileRequest,
    module: &ModulePlan,
    hir: &HirFile,
    runtime: &str,
) -> OxcTemplateLinks {
    let mut links = OxcTemplateLinks::default();
    if request.options.dev || !request.options.fine_grained_dom {
        return links;
    }
    for export in &module.exports {
        if let ModuleExport::Local {
            target, exported, ..
        } = export
        {
            match target {
                ModuleLocalExport::Binding(id) | ModuleLocalExport::DefaultReference(id) => {
                    links.exports.entry(*id).or_default().push(exported.clone());
                }
                ModuleLocalExport::DefaultExpression => links.default_expression = true,
            }
        }
    }
    let facts = &request.options.template_imports;
    if facts.is_empty() || request.options.typescript.rewrite_import_extensions {
        return links;
    }
    let resolved: BTreeSet<_> = request
        .metadata
        .iter()
        .filter(|m| m.status == MetadataResolutionStatus::Resolved)
        .map(|m| &m.request)
        .collect();
    for binding in &hir.bindings {
        let Some(import) = &binding.import else {
            continue;
        };
        if binding.kind != BindingKind::Import
            || import.kind != ImportKind::Value
            || !import.namespace_path.is_empty()
            || !resolved.contains(&import.source)
        {
            continue;
        }
        let name = match &import.imported {
            ImportedName::Named(name) => name.as_str(),
            ImportedName::Default => "default",
            _ => continue,
        };
        if facts
            .get(&import.source)
            .is_some_and(|e| e.runtime == runtime && e.names.contains(name))
        {
            links.imports.insert(binding.id);
        }
    }
    links
}
