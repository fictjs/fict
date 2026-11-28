//! Built-in array contracts of typed parameters, including destructured props.
use super::*;
use oxc::ast::{
    AstKind,
    ast::{TSSignature, TSType, TSTypeName},
};

pub(super) struct PropArrays<'a, 'facts> {
    semantic: &'a Semantic<'a>,
    project: &'facts BTreeSet<[u32; 2]>,
}

impl<'a, 'facts> PropArrays<'a, 'facts> {
    pub(super) fn new(semantic: &'a Semantic<'a>, project: &'facts BTreeSet<[u32; 2]>) -> Self {
        Self { semantic, project }
    }

    pub(super) fn certifies(&self, receiver: &Expression<'_>, aliases: &StaticHookAliases) -> bool {
        let scoping = self.semantic.scoping();
        let Some(raw) = static_alias_source_path(scoping, receiver) else {
            return false;
        };
        let path = aliases.resolve(&raw);
        let Some(symbol) = path.binding_root() else {
            return false;
        };
        if path.element_wildcard
            || scoping.symbol_is_mutated(symbol)
            || !aliases.path_is_intact(&raw)
            || !aliases.path_is_intact(&path)
        {
            return false;
        }
        let span = receiver.span();
        if self.project.contains(&[span.start, span.end]) {
            return true;
        }
        let declaration = self.semantic.symbol_declaration(symbol);
        let nodes = self.semantic.nodes();
        let parameter = std::iter::once(declaration.kind())
            .chain(nodes.ancestor_kinds(declaration.id()))
            .take_while(|kind| {
                !matches!(
                    kind,
                    AstKind::VariableDeclarator(_)
                        | AstKind::Function(_)
                        | AstKind::ArrowFunctionExpression(_)
                )
            })
            .find_map(|kind| match kind {
                AstKind::FormalParameter(parameter) => Some(parameter),
                _ => None,
            });
        let Some(parameter) = parameter else {
            return false;
        };
        let Some(annotation) = &parameter.type_annotation else {
            return false;
        };
        let mut keys = Vec::new();
        if !matches!(parameter.pattern, BindingPattern::BindingIdentifier(_)) {
            let Some((_, name, false)) = flat_pattern_bindings(&parameter.pattern)
                .into_iter()
                .find(|(binding, _, _)| *binding == symbol)
            else {
                return false;
            };
            keys.push(name);
        }
        keys.extend(path.properties);
        self.array_at(&annotation.type_annotation, &keys, 0)
    }

    fn array_at(&self, ty: &TSType<'_>, path: &[String], depth: u8) -> bool {
        if depth >= 24 {
            return false;
        }
        let scoping = self.semantic.scoping();
        if path.is_empty()
            && classify_state_receiver_type(scoping, ty) == Some(StateReceiverKind::Array)
        {
            return true;
        }
        match ty {
            TSType::TSTypeLiteral(object) => path.split_first().is_some_and(|(key, tail)| object.members.iter().any(|member| {
                matches!(member, TSSignature::TSPropertySignature(prop) if !prop.computed
                    && prop.key.static_name().as_deref() == Some(key.as_str())
                    && prop.type_annotation.as_ref().is_some_and(|a| self.array_at(&a.type_annotation, tail, depth + 1)))
            })),
            TSType::TSTypeReference(reference) => {
                let TSTypeName::IdentifierReference(name) = &reference.type_name else {return false};
                identifier_symbol(scoping, name).is_some_and(|id| {
                    matches!(self.semantic.symbol_declaration(id).kind(), AstKind::TSTypeAliasDeclaration(alias)
                            if self.array_at(&alias.type_annotation, path, depth + 1))
                })
            }
            TSType::TSParenthesizedType(parens) => self.array_at(&parens.type_annotation, path, depth + 1),
            _ => false,
        }
    }
}
