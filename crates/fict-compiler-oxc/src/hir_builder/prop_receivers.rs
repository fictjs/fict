//! Built-in contracts of typed values: arrays and primitives, as the host TypeScript project or the
//! annotation of a parameter states them, including destructured props.
use super::*;
use oxc::ast::{
    AstKind,
    ast::{TSSignature, TSType, TSTypeName},
};

/// Expressions, by position, whose types the host TypeScript project resolved.
#[derive(Default)]
pub(super) struct ProjectTypes {
    /// Receivers and indexed objects that are standard arrays.
    pub(super) arrays: BTreeSet<[u32; 2]>,
    /// Arguments, receivers and indexed values that are strings, numbers or other primitives.
    pub(super) primitives: BTreeSet<[u32; 2]>,
}

pub(super) struct DeclaredTypes<'a, 'facts> {
    semantic: &'a Semantic<'a>,
    project: &'facts ProjectTypes,
}

impl<'a, 'facts> DeclaredTypes<'a, 'facts> {
    pub(super) fn new(semantic: &'a Semantic<'a>, project: &'facts ProjectTypes) -> Self {
        Self { semantic, project }
    }

    pub(super) fn is_array(&self, receiver: &Expression<'_>, aliases: &StaticHookAliases) -> bool {
        let Some((symbol, path)) = self.intact_path(receiver, aliases) else {
            return false;
        };
        let span = receiver.span();
        self.project.arrays.contains(&[span.start, span.end])
            || self.parameter_type(symbol, path).is_some_and(|(ty, path)| {
                self.type_at(ty, &path, 0, &|ty| {
                    classify_state_receiver_type(self.semantic.scoping(), ty)
                        == Some(StateReceiverKind::Array)
                })
            })
    }

    /// Whether `value` is a string, a number or another value that no code can change.
    pub(super) fn is_primitive(&self, value: &Expression<'_>, aliases: &StaticHookAliases) -> bool {
        let span = value.get_inner_expression().span();
        self.project.primitives.contains(&[span.start, span.end])
            || self
                .intact_path(value, aliases)
                .and_then(|(symbol, path)| self.parameter_type(symbol, path))
                .is_some_and(|(ty, path)| {
                    self.type_at(ty, &path, 0, &|ty| self.is_primitive_type(ty))
                })
    }

    /// Method calls on a primitive value, which no method can change.
    pub(super) fn calls_of_primitives(&self, aliases: &StaticHookAliases) -> BTreeSet<SourceSpan> {
        let nodes = self.semantic.nodes().iter();
        nodes
            .filter_map(|node| {
                let AstKind::CallExpression(call) = node.kind() else {
                    return None;
                };
                let receiver = call.callee.get_member_expr()?.object();
                self.is_primitive(receiver, aliases)
                    .then(|| source_span(call.span))
            })
            .collect()
    }

    fn is_primitive_type(&self, ty: &TSType<'_>) -> bool {
        match ty {
            TSType::TSBooleanKeyword(_)
            | TSType::TSLiteralType(_)
            | TSType::TSNullKeyword(_)
            | TSType::TSSymbolKeyword(_)
            | TSType::TSUndefinedKeyword(_)
            | TSType::TSVoidKeyword(_) => true,
            TSType::TSUnionType(union) => union.types.iter().all(|ty| self.is_primitive_type(ty)),
            _ => matches!(
                ty,
                TSType::TSBigIntKeyword(_)
                    | TSType::TSNumberKeyword(_)
                    | TSType::TSStringKeyword(_)
                    | TSType::TSTemplateLiteralType(_)
            ),
        }
    }

    /// The local behind a member path that nothing reassigns or redefines, and the properties from
    /// there.
    fn intact_path(
        &self,
        value: &Expression<'_>,
        aliases: &StaticHookAliases,
    ) -> Option<(SymbolId, Vec<String>)> {
        let scoping = self.semantic.scoping();
        let raw = static_alias_source_path(scoping, value)?;
        let path = aliases.resolve(&raw);
        let symbol = path.binding_root()?;
        let intact = !path.element_wildcard
            && !scoping.symbol_is_mutated(symbol)
            && aliases.path_is_intact(&raw)
            && aliases.path_is_intact(&path);
        intact.then_some((symbol, path.properties))
    }

    /// The annotation of the parameter that declares `symbol`, and the properties to follow in it.
    fn parameter_type(
        &self,
        symbol: SymbolId,
        properties: Vec<String>,
    ) -> Option<(&'a TSType<'a>, Vec<String>)> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let parameter = std::iter::once(declaration.kind())
            .chain(self.semantic.nodes().ancestor_kinds(declaration.id()))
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
            })?;
        let annotation = parameter.type_annotation.as_ref()?;
        let mut path = Vec::new();
        if !matches!(parameter.pattern, BindingPattern::BindingIdentifier(_)) {
            let (_, name, false) = flat_pattern_bindings(&parameter.pattern)
                .into_iter()
                .find(|(binding, _, _)| *binding == symbol)?
            else {
                return None;
            };
            path.push(name);
        }
        path.extend(properties);
        Some((&annotation.type_annotation, path))
    }

    /// Whether the property of `ty` at `path` has a type that `matches`.
    fn type_at(
        &self,
        ty: &TSType<'_>,
        path: &[String],
        depth: u8,
        matches: &dyn Fn(&TSType<'_>) -> bool,
    ) -> bool {
        if depth >= 24 {
            return false;
        }
        if path.is_empty() && matches(ty) {
            return true;
        }
        match ty {
            TSType::TSTypeLiteral(object) => path.split_first().is_some_and(|(key, tail)| {
                object.members.iter().any(|member| {
                    matches!(member, TSSignature::TSPropertySignature(property)
                    if !property.computed
                        && property.key.static_name().as_deref() == Some(key.as_str())
                        && property.type_annotation.as_ref().is_some_and(|annotation| {
                            self.type_at(&annotation.type_annotation, tail, depth + 1, matches)
                        }))
                })
            }),
            TSType::TSTypeReference(reference) => {
                let TSTypeName::IdentifierReference(name) = &reference.type_name else {
                    return false;
                };
                identifier_symbol(self.semantic.scoping(), name).is_some_and(|id| {
                    matches!(self.semantic.symbol_declaration(id).kind(),
                        AstKind::TSTypeAliasDeclaration(alias)
                            if self.type_at(&alias.type_annotation, path, depth + 1, matches))
                })
            }
            TSType::TSParenthesizedType(parens) => {
                self.type_at(&parens.type_annotation, path, depth + 1, matches)
            }
            _ => false,
        }
    }
}
