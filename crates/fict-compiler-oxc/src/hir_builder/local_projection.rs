//! Synchronous local scalar projections cannot retain an argument as a callback.
use super::*;
use oxc::ast::ast::{Argument, TSType};

pub(super) fn reads_scalar(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    call: &CallExpression<'_>,
) -> bool {
    let scoping = semantic.scoping();
    let Expression::Identifier(identifier) = call.callee.get_inner_expression() else {
        return false;
    };
    let Some(symbol) = identifier_symbol(scoping, identifier) else {
        return false;
    };
    let AstKind::Function(function) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    if scoping.symbol_is_mutated(symbol)
        || function.r#async
        || function.generator
        || function.params.rest.is_some()
        || function.params.items.len() != call.arguments.len()
        || function.params.items.iter().any(|p| {
            p.initializer.is_some() || !matches!(p.pattern, BindingPattern::BindingIdentifier(_))
        })
    {
        return false;
    }
    let Some(body) = &function.body else {
        return false;
    };
    let [Statement::ReturnStatement(ret)] = body.statements.as_slice() else {
        return false;
    };
    let Some(result) = ret.argument.as_ref().map(Expression::get_inner_expression) else {
        return false;
    };
    let mut value = match result {
        Expression::UnaryExpression(unary) if unary.operator == OxcUnaryOperator::Typeof => {
            unary.argument.get_inner_expression()
        }
        Expression::CallExpression(convert) => {
            let Expression::Identifier(name) = convert.callee.get_inner_expression() else {
                return false;
            };
            let [arg] = convert.arguments.as_slice() else {
                return false;
            };
            if !matches!(name.name.as_str(), "String" | "Boolean" | "Number")
                || identifier_symbol(scoping, name).is_some()
                || !aliases
                    .path_is_intact(&StaticAliasPath::unresolved_global(name.name.to_string()))
            {
                return false;
            }
            let Some(value) = Argument::as_expression(arg) else {
                return false;
            };
            value.get_inner_expression()
        }
        _ => return false,
    };
    if let Expression::LogicalExpression(choice) = value {
        if !matches!(
            choice.right.get_inner_expression(),
            Expression::StringLiteral(_)
                | Expression::NumericLiteral(_)
                | Expression::BooleanLiteral(_)
        ) {
            return false;
        }
        value = choice.left.get_inner_expression();
    }
    let parameter = |expr: &Expression<'_>| {
        let Expression::Identifier(id) = expr.get_inner_expression() else {
            return None;
        };
        let symbol = identifier_symbol(scoping, id)?;
        function.params.items.iter().find(|p| matches!(&p.pattern, BindingPattern::BindingIdentifier(i) if i.symbol_id.get() == Some(symbol)))
    };
    match value {
        Expression::StaticMemberExpression(property) => parameter(&property.object).is_some(),
        Expression::ComputedMemberExpression(property) => {
            parameter(&property.object).is_some()
                && (matches!(
                    property.expression.get_inner_expression(),
                    Expression::StringLiteral(_) | Expression::NumericLiteral(_)
                ) || parameter(&property.expression)
                    .and_then(|p| p.type_annotation.as_ref())
                    .is_some_and(|a| {
                        matches!(
                            a.type_annotation,
                            TSType::TSStringKeyword(_) | TSType::TSNumberKeyword(_)
                        )
                    }))
        }
        _ => false,
    }
}
