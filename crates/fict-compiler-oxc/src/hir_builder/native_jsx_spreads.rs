use std::collections::BTreeSet;

use fict_diagnostics::SourceSpan;
use oxc::{
    ast::ast::{
        Expression, JSXAttributeItem, JSXChild, JSXElement, JSXElementName, Program, Statement,
    },
    ast_visit::{Visit, walk::walk_jsx_element},
    syntax::operator::LogicalOperator,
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

#[derive(Clone, Copy)]
enum NestingRule<'a> {
    Paragraph,
    Nested(&'a str),
    TableRowOrColumn,
}

impl NestingRule<'_> {
    fn child_matches(self, child: &JSXChild<'_>) -> bool {
        match child {
            JSXChild::Element(element) => self.element_matches(element),
            JSXChild::Fragment(fragment) => fragment
                .children
                .iter()
                .any(|child| self.child_matches(child)),
            JSXChild::ExpressionContainer(container) => container
                .expression
                .as_expression()
                .is_some_and(|expr| self.expression_matches(expr)),
            _ => false,
        }
    }

    fn element_matches(self, element: &JSXElement<'_>) -> bool {
        let Some(name) = tag(element) else {
            return false;
        };
        match self {
            Self::TableRowOrColumn => return matches!(name, "tr" | "col"),
            Self::Nested(forbidden) if name == forbidden => return true,
            Self::Paragraph
                if matches!(
                    name,
                    "address"
                        | "article"
                        | "aside"
                        | "blockquote"
                        | "details"
                        | "dialog"
                        | "div"
                        | "dl"
                        | "fieldset"
                        | "figcaption"
                        | "figure"
                        | "footer"
                        | "form"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "header"
                        | "hgroup"
                        | "hr"
                        | "main"
                        | "menu"
                        | "nav"
                        | "ol"
                        | "p"
                        | "pre"
                        | "search"
                        | "section"
                        | "summary"
                        | "table"
                        | "ul"
                        | "li"
                        | "dd"
                        | "dt"
                ) =>
            {
                return true;
            }
            Self::Paragraph if name == "button" => return false,
            _ => {}
        }
        !matches!(name, "svg" | "math" | "object" | "template")
            && element
                .children
                .iter()
                .any(|child| self.child_matches(child))
    }

    fn statement_matches(self, statement: &Statement<'_>) -> bool {
        match statement {
            Statement::ReturnStatement(ret) => ret
                .argument
                .as_ref()
                .is_some_and(|expr| self.expression_matches(expr)),
            Statement::BlockStatement(block) => {
                block.body.iter().any(|stmt| self.statement_matches(stmt))
            }
            Statement::IfStatement(stmt) => {
                let test = known_truthiness(&stmt.test);
                (test != Some(false) && self.statement_matches(&stmt.consequent))
                    || (test != Some(true)
                        && stmt
                            .alternate
                            .as_ref()
                            .is_some_and(|alt| self.statement_matches(alt)))
            }
            Statement::SwitchStatement(stmt) => stmt.cases.iter().any(|case| {
                case.consequent
                    .iter()
                    .any(|stmt| self.statement_matches(stmt))
            }),
            Statement::TryStatement(stmt) => {
                stmt.block
                    .body
                    .iter()
                    .any(|stmt| self.statement_matches(stmt))
                    || stmt.handler.as_ref().is_some_and(|handler| {
                        handler
                            .body
                            .body
                            .iter()
                            .any(|stmt| self.statement_matches(stmt))
                    })
                    || stmt.finalizer.as_ref().is_some_and(|finalizer| {
                        finalizer
                            .body
                            .iter()
                            .any(|stmt| self.statement_matches(stmt))
                    })
            }
            Statement::LabeledStatement(stmt) => self.statement_matches(&stmt.body),
            _ => false,
        }
    }

    fn expression_matches(self, expression: &Expression<'_>) -> bool {
        match expression.get_inner_expression() {
            Expression::JSXElement(element) => self.element_matches(element),
            Expression::JSXFragment(fragment) => fragment
                .children
                .iter()
                .any(|child| self.child_matches(child)),
            Expression::ConditionalExpression(expr) => {
                let test = known_truthiness(&expr.test);
                (test != Some(false) && self.expression_matches(&expr.consequent))
                    || (test != Some(true) && self.expression_matches(&expr.alternate))
            }
            Expression::LogicalExpression(expr) => match expr.operator {
                LogicalOperator::And => {
                    known_truthiness(&expr.left) != Some(false)
                        && self.expression_matches(&expr.right)
                }
                LogicalOperator::Or => {
                    self.expression_matches(&expr.left)
                        || (known_truthiness(&expr.left) != Some(true)
                            && self.expression_matches(&expr.right))
                }
                LogicalOperator::Coalesce => {
                    self.expression_matches(&expr.left)
                        || ((!expr.left.get_inner_expression().is_literal()
                            || expr.left.get_inner_expression().is_null())
                            && known_truthiness(&expr.left) != Some(true)
                            && self.expression_matches(&expr.right))
                }
            },
            Expression::ArrayExpression(array) => array.elements.iter().any(|element| {
                element
                    .as_expression()
                    .is_some_and(|expr| self.expression_matches(expr))
            }),
            Expression::SequenceExpression(seq) => seq
                .expressions
                .last()
                .is_some_and(|expr| self.expression_matches(expr)),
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
                        callback.get_expression().map_or_else(
                            || {
                                callback
                                    .body
                                    .statements
                                    .iter()
                                    .any(|stmt| self.statement_matches(stmt))
                            },
                            |expr| self.expression_matches(expr),
                        )
                    }
                    Some(Expression::FunctionExpression(callback)) => {
                        callback.body.as_ref().is_some_and(|body| {
                            body.statements
                                .iter()
                                .any(|stmt| self.statement_matches(stmt))
                        })
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }
}

fn known_truthiness(expression: &Expression<'_>) -> Option<bool> {
    match expression.get_inner_expression() {
        Expression::BooleanLiteral(value) => Some(value.value),
        Expression::NullLiteral(_) => Some(false),
        Expression::StringLiteral(value) => Some(!value.value.is_empty()),
        Expression::NumericLiteral(value) => Some(value.value != 0.0),
        Expression::JSXElement(_)
        | Expression::JSXFragment(_)
        | Expression::ObjectExpression(_)
        | Expression::ArrayExpression(_) => Some(true),
        _ => None,
    }
}

// A static row can be normalized to a tbody. A dynamic row needs its markers inside that section.
fn dynamic_table_child(child: &JSXChild<'_>) -> bool {
    match child {
        JSXChild::Fragment(fragment) => fragment.children.iter().any(dynamic_table_child),
        JSXChild::ExpressionContainer(_) => NestingRule::TableRowOrColumn.child_matches(child),
        _ => false,
    }
}

impl<'a> Visit<'a> for NativeSpreadCollector {
    fn visit_jsx_element(&mut self, element: &JSXElement<'a>) {
        if tag(element) == Some("p")
            && element
                .children
                .iter()
                .any(|child| NestingRule::Paragraph.child_matches(child))
        {
            self.invalid.push((
                source_span(element.opening_element.span),
                "a block element closes its enclosing HTML paragraph; put it outside the paragraph",
            ));
        }
        if let Some(kind @ ("a" | "button" | "form")) = tag(element)
            && element
                .children
                .iter()
                .any(|child| NestingRule::Nested(kind).child_matches(child))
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
        if tag(element) == Some("table") && element.children.iter().any(dynamic_table_child) {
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
