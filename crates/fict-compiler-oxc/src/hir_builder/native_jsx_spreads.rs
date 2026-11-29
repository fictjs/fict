use std::collections::BTreeSet;

use fict_diagnostics::SourceSpan;
use oxc::{
    ast::ast::{
        Expression, JSXAttributeItem, JSXChild, JSXElement, JSXElementName, Program, Statement,
    },
    ast_visit::{Visit, walk::walk_jsx_element},
};

use super::source_span;

/// Return the first spread attribute on every intrinsic JSX element.
///
/// This intentionally follows the authored tag category instead of resolved binding names:
/// lowercase/custom-element and namespaced tags are native, while component/member/`this` tags
/// belong to component props lowering.
pub(super) fn collect(program: &Program<'_>) -> (Vec<SourceSpan>, Vec<(SourceSpan, &'static str)>) {
    let mut collector = NativeSpreadCollector {
        spans: BTreeSet::new(),
        invalid: Vec::new(),
    };
    collector.visit_program(program);
    (collector.spans.into_iter().collect(), collector.invalid)
}

struct NativeSpreadCollector {
    spans: BTreeSet<SourceSpan>,
    invalid: Vec<(SourceSpan, &'static str)>,
}

fn tag<'a>(element: &'a JSXElement<'_>) -> Option<&'a str> {
    if let JSXElementName::Identifier(name) = &element.opening_element.name {
        Some(name.name.as_str())
    } else {
        None
    }
}

fn auto_closes_paragraph(child: &JSXChild<'_>) -> bool {
    match child {
        JSXChild::Fragment(fragment) => fragment.children.iter().any(auto_closes_paragraph),
        JSXChild::Element(element) => match tag(element) {
            Some(
                "address" | "article" | "aside" | "blockquote" | "details" | "dialog" | "div"
                | "dl" | "fieldset" | "figcaption" | "figure" | "footer" | "form" | "h1" | "h2"
                | "h3" | "h4" | "h5" | "h6" | "header" | "hgroup" | "hr" | "main" | "menu" | "nav"
                | "ol" | "p" | "pre" | "search" | "section" | "summary" | "table" | "ul" | "li"
                | "dd" | "dt",
            ) => true,
            None | Some("svg" | "math" | "object" | "template" | "button") => false,
            _ => element.children.iter().any(auto_closes_paragraph),
        },
        _ => false,
    }
}

fn contains_nested_tag(child: &JSXChild<'_>, forbidden: &str) -> bool {
    match child {
        JSXChild::Fragment(fragment) => fragment
            .children
            .iter()
            .any(|nested| contains_nested_tag(nested, forbidden)),
        JSXChild::Element(element) => match tag(element) {
            Some(name) if name == forbidden => true,
            None | Some("svg" | "math" | "object" | "template") => false,
            _ => element
                .children
                .iter()
                .any(|nested| contains_nested_tag(nested, forbidden)),
        },
        _ => false,
    }
}

fn child_produces_rows(child: &JSXChild<'_>) -> bool {
    match child {
        JSXChild::Element(element) => matches!(tag(element), Some("tr" | "col")),
        JSXChild::Fragment(fragment) => fragment.children.iter().any(child_produces_rows),
        JSXChild::ExpressionContainer(container) => container
            .expression
            .as_expression()
            .is_some_and(directly_produces_rows),
        _ => false,
    }
}

fn statement_produces_rows(statement: &Statement<'_>) -> bool {
    match statement {
        Statement::ReturnStatement(ret) => {
            ret.argument.as_ref().is_some_and(directly_produces_rows)
        }
        Statement::BlockStatement(block) => block.body.iter().any(statement_produces_rows),
        Statement::IfStatement(stmt) => {
            statement_produces_rows(&stmt.consequent)
                || stmt
                    .alternate
                    .as_ref()
                    .is_some_and(|alt| statement_produces_rows(alt))
        }
        Statement::SwitchStatement(stmt) => stmt
            .cases
            .iter()
            .any(|case| case.consequent.iter().any(statement_produces_rows)),
        Statement::TryStatement(stmt) => {
            stmt.block.body.iter().any(statement_produces_rows)
                || stmt
                    .handler
                    .as_ref()
                    .is_some_and(|handler| handler.body.body.iter().any(statement_produces_rows))
                || stmt
                    .finalizer
                    .as_ref()
                    .is_some_and(|finalizer| finalizer.body.iter().any(statement_produces_rows))
        }
        Statement::LabeledStatement(stmt) => statement_produces_rows(&stmt.body),
        _ => false,
    }
}

fn directly_produces_rows(expression: &Expression<'_>) -> bool {
    match expression.get_inner_expression() {
        Expression::JSXElement(element) => matches!(tag(element), Some("tr" | "col")),
        Expression::JSXFragment(fragment) => fragment.children.iter().any(child_produces_rows),
        Expression::ConditionalExpression(expr) => {
            directly_produces_rows(&expr.consequent) || directly_produces_rows(&expr.alternate)
        }
        Expression::LogicalExpression(expr) => {
            directly_produces_rows(&expr.left) || directly_produces_rows(&expr.right)
        }
        Expression::CallExpression(call)
            if call.callee.get_member_expr().is_some_and(|member| {
                matches!(member.static_property_name(), Some("map" | "flatMap"))
            }) =>
        {
            match call
                .arguments
                .first()
                .and_then(|arg| arg.as_expression())
                .map(Expression::get_inner_expression)
            {
                Some(Expression::ArrowFunctionExpression(callback)) => {
                    callback
                        .get_expression()
                        .is_some_and(directly_produces_rows)
                        || callback.body.statements.iter().any(statement_produces_rows)
                }
                Some(Expression::FunctionExpression(callback)) => callback
                    .body
                    .as_ref()
                    .is_some_and(|body| body.statements.iter().any(statement_produces_rows)),
                _ => false,
            }
        }
        _ => false,
    }
}

impl<'a> Visit<'a> for NativeSpreadCollector {
    fn visit_jsx_element(&mut self, element: &JSXElement<'a>) {
        if tag(element) == Some("p") && element.children.iter().any(auto_closes_paragraph) {
            self.invalid.push((
                source_span(element.opening_element.span),
                "a block element closes its enclosing HTML paragraph; put it outside the paragraph",
            ));
        }
        if let Some(kind @ ("a" | "button" | "form")) = tag(element)
            && element
                .children
                .iter()
                .any(|child| contains_nested_tag(child, kind))
        {
            let message = match kind {
                "a" => "nested <a> elements are closed by the HTML parser; keep links separate",
                "button" => {
                    "nested <button> elements are closed by the HTML parser; keep buttons separate"
                }
                _ => "nested <form> elements are ignored by the HTML parser; keep forms separate",
            };
            self.invalid
                .push((source_span(element.opening_element.span), message));
        }
        if tag(element) == Some("table") && element.children.iter().any(|child| matches!(child,
            JSXChild::ExpressionContainer(container) if container.expression.as_expression().is_some_and(directly_produces_rows))) {
            self.invalid.push((source_span(element.opening_element.span), "dynamic table rows or columns require an explicit tbody or colgroup for consistent hydration"));
        }
        if matches!(
            element.opening_element.name,
            JSXElementName::Identifier(_) | JSXElementName::NamespacedName(_)
        ) && let Some(JSXAttributeItem::SpreadAttribute(spread)) = element
            .opening_element
            .attributes
            .iter()
            .find(|attribute| matches!(attribute, JSXAttributeItem::SpreadAttribute(_)))
        {
            self.spans.insert(source_span(spread.span));
        }
        walk_jsx_element(self, element);
    }
}
