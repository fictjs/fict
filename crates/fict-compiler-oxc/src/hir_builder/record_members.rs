//! Preserve callable identities, not the apparent types of object properties.
use super::*;
use crate::FrontendReaderTarget;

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
            // Last definition wins. An unknown key or spread may replace any earlier property.
            let mut seen = BTreeSet::new();
            for entry in object.properties.iter().rev() {
                let OxcObjectPropertyKind::ObjectProperty(prop) = entry else {
                    break;
                };
                let Some(key) = prop.key.static_name() else {
                    break;
                };
                if !seen.insert(key.clone())
                    || prop.kind != PropertyKind::Init
                    || (key == "__proto__" && !prop.computed && !prop.method && !prop.shorthand)
                    || root.as_ref().is_some_and(|path| {
                        !aliases.path_is_intact(&path.with_property(key.to_string()))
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
                    .insert(key.into_owned(), target);
            }
        }
    }
}
