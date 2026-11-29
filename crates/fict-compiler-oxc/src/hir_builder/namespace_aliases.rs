//! Immutable namespace aliases retain their actual module object or destructured accessor.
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
    let mut queue = VecDeque::new();
    for binding in &frontend.bindings {
        if binding.import.as_ref().is_some_and(is_namespace) {
            queue.push_back(binding.id.as_usize());
        }
    }
    let mut keys = BTreeMap::new();
    if queue.is_empty() {
        return keys;
    }
    let mut edges: BTreeMap<usize, Vec<(usize, Option<String>)>> = BTreeMap::new();
    for binding in &frontend.bindings {
        if binding.kind != FrontendBindingKind::Const || binding.mutated {
            continue;
        }
        let symbol = SymbolId::from_usize(binding.id.as_usize());
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
            continue;
        };
        let Some(value) = decl.init.as_ref().map(Expression::get_inner_expression) else {
            continue;
        };
        if let Expression::StringLiteral(text) = value
            && matches!(decl.id, BindingPattern::BindingIdentifier(_))
        {
            for id in semantic.scoping().get_resolved_reference_ids(symbol) {
                keys.insert(
                    source_span(semantic.reference_span(semantic.scoping().get_reference(*id))),
                    text.value.to_string(),
                );
            }
        }
        let Expression::Identifier(source) = value else {
            continue;
        };
        let Some(source) = identifier_symbol(semantic.scoping(), source) else {
            continue;
        };
        let member = match &decl.id {
            BindingPattern::BindingIdentifier(_) => None,
            BindingPattern::ObjectPattern(pattern) => {
                let Some(property) = pattern.properties.iter().find(|property| {
                    !property.computed
                        && matches!(&property.value, BindingPattern::BindingIdentifier(id)
                        if id.symbol_id.get() == Some(symbol))
                }) else {
                    continue;
                };
                let Some(name) = property.key.static_name().map(|name| name.into_owned()) else {
                    continue;
                };
                Some(name)
            }
            _ => continue,
        };
        edges
            .entry(source.index())
            .or_default()
            .push((symbol.index(), member));
    }
    while let Some(index) = queue.pop_front() {
        let Some(import) = frontend.bindings[index].import.clone() else {
            continue;
        };
        for (target, name) in edges.remove(&index).unwrap_or_default() {
            let mut alias = import.clone();
            if let Some(name) = name {
                match &import.imported {
                    ImportedName::Named(parent) => alias.namespace_path.push(parent.clone()),
                    ImportedName::Default => alias.namespace_path.push("default".into()),
                    ImportedName::Namespace | ImportedName::ImportEquals => {}
                }
                alias.imported = ImportedName::Named(name);
            }
            if is_namespace(&alias) {
                queue.push_back(target);
            }
            frontend.bindings[target].import = Some(alias);
        }
    }
    keys
}
