//! Immutable aliases retain the identity of namespaces, reader functions and destructured accessors.
use super::*;
use fict_hir::ImportedName;
use std::collections::VecDeque;

pub(super) fn propagate(
    frontend: &mut FrontendSummary,
    semantic: &Semantic<'_>,
    sources: &BTreeMap<&str, &ModuleReactiveMetadata>,
) -> BTreeMap<SourceSpan, String> {
    let is_namespace = |import: &fict_hir::ImportBinding| {
        sources
            .get(import.source.as_str())
            .and_then(|metadata| metadata.import_namespace(import))
            .is_some()
    };
    let is_reader = |import: &fict_hir::ImportBinding| {
        let name = match &import.imported {
            ImportedName::Named(name) => name.as_str(),
            ImportedName::Default | ImportedName::ImportEquals => "default",
            ImportedName::Namespace => return false,
        };
        sources
            .get(import.source.as_str())
            .and_then(|metadata| metadata.import_parent(import))
            .and_then(|parent| parent.exports.get(name))
            == Some(&ImportedReactiveKind::Reader)
    };
    let preserves_identity =
        |import: &fict_hir::ImportBinding| is_namespace(import) || is_reader(import);
    let mut queue = VecDeque::new();
    for binding in &frontend.bindings {
        if binding.import.as_ref().is_some_and(preserves_identity) {
            queue.push_back(binding.id.as_usize());
        }
    }
    let mut keys = BTreeMap::new();
    if queue.is_empty() {
        return keys;
    }
    let mut edges = BTreeMap::<_, Vec<_>>::new();
    let scoping = semantic.scoping();
    for node in semantic.nodes().iter() {
        let AstKind::VariableDeclarator(decl) = node.kind() else {
            continue;
        };
        if decl.kind != VariableDeclarationKind::Const {
            continue;
        }
        let Some(value) = decl.init.as_ref().map(Expression::get_inner_expression) else {
            continue;
        };
        if let (BindingPattern::BindingIdentifier(id), Expression::StringLiteral(text)) =
            (&decl.id, value)
            && let Some(symbol) = id.symbol_id.get()
            && !scoping.symbol_is_mutated(symbol)
        {
            for reference in scoping.get_resolved_reference_ids(symbol) {
                keys.insert(
                    source_span(semantic.reference_span(scoping.get_reference(*reference))),
                    text.value.to_string(),
                );
            }
            continue;
        }
        let Some(path) = static_alias_source_path(scoping, value) else {
            continue;
        };
        let Some(source) = path.binding_root() else {
            continue;
        };
        let mut connect = |target: SymbolId, member| {
            if !scoping.symbol_is_mutated(target) {
                edges.entry(source.index()).or_default().push((
                    target.index(),
                    path.properties.clone(),
                    member,
                ));
            }
        };
        match &decl.id {
            BindingPattern::BindingIdentifier(id) => {
                if let Some(target) = id.symbol_id.get() {
                    connect(target, None);
                }
            }
            BindingPattern::ObjectPattern(_) => {
                for (target, member, _) in flat_pattern_bindings(&decl.id) {
                    connect(target, Some(member));
                }
            }
            _ => {}
        }
    }
    while let Some(index) = queue.pop_front() {
        let Some(import) = frontend.bindings[index].import.clone() else {
            continue;
        };
        for (target, path, member) in edges.remove(&index).unwrap_or_default() {
            let mut alias = import.clone();
            for name in path {
                select_member(&mut alias, name);
            }
            // Copying a reader preserves a callable. Calling it or copying a
            // scalar member evaluates a value and cannot forward that contract.
            if !is_namespace(&alias) && (member.is_some() || !is_reader(&alias)) {
                continue;
            }
            if let Some(name) = member {
                select_member(&mut alias, name);
            }
            if preserves_identity(&alias) {
                queue.push_back(target);
            }
            frontend.bindings[target].import = Some(alias);
        }
    }
    keys
}

fn select_member(import: &mut fict_hir::ImportBinding, name: String) {
    match std::mem::replace(&mut import.imported, ImportedName::Named(name)) {
        ImportedName::Named(parent) => import.namespace_path.push(parent),
        ImportedName::Default => import.namespace_path.push("default".into()),
        ImportedName::Namespace | ImportedName::ImportEquals => {}
    }
}
