use std::collections::BTreeSet;

use fict_diagnostics::SourceSpan;
use oxc::{
    ast::ast::{Expression, JSXAttribute, JSXAttributeName, JSXAttributeValue, Program},
    ast_visit::{Visit, walk::walk_jsx_attribute},
};

use super::{
    RawJsxName, StaticAliasPath, StaticHookAliases, raw_jsx_name,
    runtime_callbacks::RuntimeImports, source_span,
};
use oxc::{ast::AstKind, semantic::Semantic};

/// Return non-event, non-ref JSX attributes whose authored value directly produces an inline
/// function. This mirrors the legacy shallow shape check: object/array/call contents are not
/// recursively classified, and only the final sequence expression value determines the prop.
pub(super) fn collect(
    program: &Program<'_>,
    semantic: &Semantic<'_>,
    imports: &RuntimeImports,
    aliases: &StaticHookAliases,
) -> Vec<SourceSpan> {
    let mut collector = InlineFunctionPropCollector {
        spans: BTreeSet::new(),
        semantic,
        imports,
        aliases,
    };
    collector.visit_program(program);
    collector.spans.into_iter().collect()
}

struct InlineFunctionPropCollector<'f, 's> {
    semantic: &'s Semantic<'s>,
    imports: &'f RuntimeImports,
    aliases: &'f StaticHookAliases,
    spans: BTreeSet<SourceSpan>,
}

impl InlineFunctionPropCollector<'_, '_> {
    fn owned_fallback(&self, attr: &JSXAttribute<'_>) -> bool {
        let AstKind::JSXOpeningElement(element) =
            self.semantic.nodes().parent_kind(attr.node_id.get())
        else {
            return false;
        };
        let scoping = self.semantic.scoping();
        let path = match raw_jsx_name(scoping, &element.name) {
            RawJsxName::Component(root) => StaticAliasPath::root(root),
            RawJsxName::Member { root, properties } => {
                let mut path = StaticAliasPath::root(root);
                path.properties = properties;
                path
            }
            _ => return false,
        };
        self.imports
            .resolve_path(scoping, self.aliases, path)
            .is_some_and(|(source, name)| {
                matches!(source, "fict" | "@fictjs/runtime") && name == "ErrorBoundary"
            })
    }
}

impl<'a> Visit<'a> for InlineFunctionPropCollector<'_, '_> {
    fn visit_jsx_attribute(&mut self, attribute: &JSXAttribute<'a>) {
        let JSXAttributeName::Identifier(name) = &attribute.name else {
            walk_jsx_attribute(self, attribute);
            return;
        };
        let name = name.name.as_str();
        let event = name.strip_prefix("on").is_some_and(|suffix| {
            suffix
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_uppercase())
        });
        if name != "ref"
            && !event
            && !(name == "fallback" && self.owned_fallback(attribute))
            && let Some(JSXAttributeValue::ExpressionContainer(container)) = &attribute.value
            && let Some(expression) = container.expression.as_expression()
            && expression_contains_inline_function(expression)
        {
            self.spans.insert(source_span(attribute.span));
        }
        walk_jsx_attribute(self, attribute);
    }
}

fn expression_contains_inline_function(expression: &Expression<'_>) -> bool {
    match expression.get_inner_expression() {
        Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => true,
        Expression::ConditionalExpression(conditional) => {
            expression_contains_inline_function(&conditional.consequent)
                || expression_contains_inline_function(&conditional.alternate)
        }
        Expression::LogicalExpression(logical) => {
            expression_contains_inline_function(&logical.left)
                || expression_contains_inline_function(&logical.right)
        }
        Expression::SequenceExpression(sequence) => sequence
            .expressions
            .last()
            .is_some_and(expression_contains_inline_function),
        _ => false,
    }
}
