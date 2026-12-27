//! Preserve callable identities, not the apparent types of object properties.
use super::*;
use crate::FrontendReaderTarget;
use oxc::ast::ast::{ObjectExpression, ObjectProperty};

/// Slot replay requires a stronger proof than finding the final data property.
/// An earlier getter can survive a spread, a computed key or a matching setter.
/// A custom prototype can supply a getter with the record as its receiver.
pub(super) fn may_replace_slots(semantic: &Semantic<'_>, object: &ObjectExpression<'_>) -> bool {
    object.properties.iter().any(|entry| {
        let OxcObjectPropertyKind::ObjectProperty(prop) = entry else {
            return false;
        };
        if prop.kind == PropertyKind::Get {
            return literal_members::local_function(semantic, &prop.value)
                .is_none_or(literal_members::uses_this);
        }
        !prop.computed
            && !prop.method
            && !prop.shorthand
            && prop.kind == PropertyKind::Init
            && prop.key.static_name().as_deref() == Some("__proto__")
            && !matches!(
                prop.value.get_inner_expression(),
                Expression::NullLiteral(_)
            )
    })
}

/// Last definition wins. An unknown key or spread may replace any earlier property.
pub(super) fn properties<'r, 'a>(
    object: &'r ObjectExpression<'a>,
) -> impl Iterator<Item = (String, &'r ObjectProperty<'a>)> {
    let mut seen = BTreeSet::new();
    object
        .properties
        .iter()
        .rev()
        .map_while(|entry| {
            let OxcObjectPropertyKind::ObjectProperty(prop) = entry else {
                return None;
            };
            Some((prop.key.static_name()?.into_owned(), prop.as_ref()))
        })
        .filter(move |(key, prop)| {
            seen.insert(key.clone())
                && !(key == "__proto__" && !prop.computed && !prop.method && !prop.shorthand)
        })
}

fn record_initializer<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    binding: BindingId,
) -> Option<(StaticAliasPath, &'a Expression<'a>)> {
    let symbol = SymbolId::from_usize(binding.as_usize());
    let path = aliases.resolve(&StaticAliasPath::root(symbol));
    let root = path.binding_root()?;
    if !path.properties.is_empty()
        || path.element_wildcard
        || semantic.scoping().symbol_is_mutated(root)
    {
        return None;
    }
    let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(root).kind() else {
        return None;
    };
    if decl.kind != VariableDeclarationKind::Const
        || !matches!(decl.id, BindingPattern::BindingIdentifier(_))
    {
        return None;
    }
    Some((path, decl.init.as_ref()?.get_inner_expression()))
}

impl<'a> Builder<'_, 'a> {
    pub(super) fn collect_record_members(
        &mut self,
        program: &Program<'a>,
        aliases: &StaticHookAliases,
        imports: &runtime_callbacks::RuntimeImports,
    ) {
        let scoping = self.semantic.scoping();
        for export in &self.frontend.module_exports {
            let ModuleExport::Local {
                exported, target, ..
            } = export
            else {
                continue;
            };
            let (root, init) = match target {
                ModuleLocalExport::Binding(id) | ModuleLocalExport::DefaultReference(id) => {
                    let Some((path, init)) = record_initializer(self.semantic, aliases, *id) else {
                        continue;
                    };
                    (Some(path), Some(init))
                }
                ModuleLocalExport::DefaultExpression => {
                    (None, crate::frontend::default_export_expression(program))
                }
            };
            let Some(Expression::ObjectExpression(object)) = init else {
                continue;
            };
            for (key, prop) in properties(object) {
                if prop.kind != PropertyKind::Init
                    || root.as_ref().is_some_and(|path| {
                        !aliases.path_is_intact(&path.with_property(key.clone()))
                    })
                {
                    continue;
                }
                let target = if let Some(function) =
                    literal_members::local_function(self.semantic, &prop.value)
                {
                    let span = function.span();
                    let Some(&id) = self.function_by_span.get(&(span.start, span.end)) else {
                        continue;
                    };
                    FrontendReaderTarget::Local(id)
                } else if let Some(source) = static_alias_source_path(scoping, &prop.value)
                    && aliases.path_is_intact(&source)
                    && imports.is_reader(&aliases.resolve(&source))
                {
                    FrontendReaderTarget::ImportedReader
                } else {
                    continue;
                };
                self.frontend
                    .record_members
                    .entry(exported.clone())
                    .or_default()
                    .insert(key, target);
            }
        }
    }
}
