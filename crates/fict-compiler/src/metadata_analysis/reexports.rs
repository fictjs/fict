//! Resolve re-exports against the module graph and preserve lexical binding identities.
use super::*;

impl MetadataBuilder<'_> {
    pub(super) fn origin(
        &self,
        source: &str,
        metadata: &ModuleReactiveMetadata,
        name: &str,
    ) -> Option<(String, String)> {
        use sha2::{Digest, Sha256};
        let name = match metadata.origins.get(name) {
            Some(Some((module, _))) if !module.is_empty() => return metadata.origins[name].clone(),
            Some(Some((_, local))) => local,
            Some(None) => return None,
            None => name,
        };
        let id = self
            .snapshot
            .get(source)
            .and_then(|entry| entry.resolved_id.as_deref())
            .unwrap_or(source);
        Some((
            Sha256::digest(id.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            name.to_owned(),
        ))
    }

    pub(super) fn add_re_export(&mut self, exported: &str, source: &str, imported: &ImportedName) {
        self.mark_explicit(exported);
        let Some(metadata) = self.resolve_export(source) else {
            return;
        };
        if matches!(imported, ImportedName::Namespace) {
            let origin = self.origin(source, &ModuleReactiveMetadata::new(), "*namespace*");
            self.metadata.origins.insert(exported.to_owned(), origin);
            self.metadata
                .namespaces
                .insert(exported.to_owned(), metadata.clone());
            return;
        }
        let imported = imported_key(imported);
        if metadata.exports.contains_key(imported)
            || metadata.hooks.contains_key(imported)
            || metadata.namespaces.contains_key(imported)
            || metadata.origins.contains_key(imported)
        {
            let origin = self.origin(source, &metadata, imported);
            self.metadata.origins.insert(exported.to_owned(), origin);
        }
        if let Some(kind) = metadata.exports.get(imported).copied() {
            self.metadata.exports.insert(exported.to_owned(), kind);
        }
        if let Some(hook) = metadata.hooks.get(imported).cloned() {
            self.metadata.hooks.insert(exported.to_owned(), hook);
        }
        if let Some(namespace) = metadata.namespaces.get(imported).cloned() {
            self.metadata
                .namespaces
                .insert(exported.to_owned(), namespace);
        }
    }

    pub(super) fn add_star(&mut self, source: &str) {
        let Some(metadata) = self.resolve_export(source) else {
            return;
        };
        let mut names = BTreeSet::new();
        names.extend(metadata.exports.keys().cloned());
        names.extend(metadata.hooks.keys().cloned());
        names.extend(metadata.namespaces.keys().cloned());
        names.extend(metadata.origins.keys().cloned());
        for exported in names {
            if exported == "default" || self.explicit_names.contains(&exported) {
                continue;
            }
            let origin = self.origin(source, &metadata, &exported);
            if let Some(previous) = self.metadata.origins.get(&exported) {
                if previous == &origin {
                    continue;
                }
                self.metadata.origins.insert(exported.clone(), None);
                self.metadata.exports.remove(&exported);
                self.metadata.hooks.remove(&exported);
                self.metadata.namespaces.remove(&exported);
                continue;
            }
            self.metadata.origins.insert(exported.clone(), origin);
            if let Some(kind) = metadata.exports.get(&exported).copied() {
                self.metadata.exports.insert(exported.clone(), kind);
            }
            if let Some(hook) = metadata.hooks.get(&exported).cloned() {
                self.metadata.hooks.insert(exported.clone(), hook);
            }
            if let Some(namespace) = metadata.namespaces.get(&exported).cloned() {
                self.metadata.namespaces.insert(exported, namespace);
            }
        }
    }
}
