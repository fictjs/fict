//! Browser registrations whose returned cleanup has the same receiver and identity.

use super::*;

fn direct_call<'node, 'ast>(value: &'node Expression<'ast>) -> Option<&'node CallExpression<'ast>> {
    match value.get_inner_expression() {
        Expression::CallExpression(call) if !call.optional => Some(call),
        _ => None,
    }
}

fn cleanup_call<'node, 'ast>(
    value: &'node Expression<'ast>,
) -> Option<&'node CallExpression<'ast>> {
    let parameters = match value.get_inner_expression() {
        Expression::ArrowFunctionExpression(function) => &function.params,
        Expression::FunctionExpression(function) => &function.params,
        _ => return None,
    };
    if parameters.rest.is_some() || !parameters.items.is_empty() {
        return None;
    }
    if let Expression::ArrowFunctionExpression(function) = value.get_inner_expression()
        && !function.r#async
        && let Some(expression) = function.get_expression()
    {
        return direct_call(expression);
    }
    let [statement] = explicit_snapshots::synchronous_callback_body(value)?
        .statements
        .as_slice()
    else {
        return None;
    };
    match statement {
        Statement::ExpressionStatement(statement) => direct_call(&statement.expression),
        Statement::ReturnStatement(statement) => direct_call(statement.argument.as_ref()?),
        _ => None,
    }
}

fn browser_method(path: &StaticAliasPath) -> Option<(&str, &str)> {
    let StaticAliasRoot::UnresolvedGlobal(root) = &path.root else {
        return None;
    };
    if path.element_wildcard {
        return None;
    }
    match path.properties.as_slice() {
        [method] if matches!(root.as_str(), "window" | "document" | "globalThis") => {
            Some((root, method))
        }
        [] => Some(("", root)),
        _ => None,
    }
}

impl ReactiveEscapeCollector<'_, '_, '_> {
    pub(super) fn lifecycle_pair(&self, call: &CallExpression<'_>) -> Option<[Span; 2]> {
        let (source, name) =
            self.runtime_imports
                .resolve(self.scoping, self.callback_aliases, &call.callee)?;
        if !matches!(
            source,
            "fict" | "fict/slim" | "fict/plus" | "@fictjs/runtime"
        ) || !matches!(name.as_str(), "$effect" | "onMount" | "createEffect")
            || call.optional
            || call.arguments.len() != 1
        {
            return None;
        }
        let setup = call.arguments[0].as_expression()?;
        let body = explicit_snapshots::synchronous_callback_body(setup)?;
        let [.., registration, Statement::ReturnStatement(returned)] = body.statements.as_slice()
        else {
            return None;
        };
        let cleanup = cleanup_call(returned.argument.as_ref()?)?;
        let (registration, handle) = match registration {
            Statement::ExpressionStatement(statement) => {
                (direct_call(&statement.expression)?, None)
            }
            Statement::VariableDeclaration(declaration)
                if declaration.kind == VariableDeclarationKind::Const =>
            {
                let [declarator] = declaration.declarations.as_slice() else {
                    return None;
                };
                let BindingPattern::BindingIdentifier(id) = &declarator.id else {
                    return None;
                };
                (
                    direct_call(declarator.init.as_ref()?)?,
                    Some(id.symbol_id.get()?),
                )
            }
            _ => return None,
        };
        let add = static_alias_source_path(self.scoping, &registration.callee)?;
        let remove = static_alias_source_path(self.scoping, &cleanup.callee)?;
        if !self.callback_aliases.path_is_intact(&add)
            || !self.callback_aliases.path_is_intact(&remove)
        {
            return None;
        }
        let (receiver, start) = browser_method(&add)?;
        let (cleanup_receiver, stop) = browser_method(&remove)?;
        if receiver != cleanup_receiver {
            return None;
        }
        if start == "addEventListener"
            && ["EventTarget", "Window", "Document", "Node"]
                .iter()
                .any(|constructor| {
                    [start, stop].iter().any(|method| {
                        let path = StaticAliasPath::unresolved_global((*constructor).to_owned())
                            .with_property("prototype".to_owned())
                            .with_property((*method).to_owned());
                        !self.callback_aliases.path_is_intact(&path)
                    })
                })
        {
            return None;
        }
        let args = &registration.arguments;
        let cleanup_args = &cleanup.arguments;
        let callback = match (start, stop, handle) {
            ("setInterval", "clearInterval", Some(handle))
            | ("setTimeout", "clearTimeout", Some(handle))
                if receiver != "document"
                    && (1..=2).contains(&args.len())
                    && cleanup_args.len() == 1 =>
            {
                if args.get(1).is_some_and(|arg| {
                    !matches!(
                        arg.as_expression().map(Expression::get_inner_expression),
                        Some(Expression::NumericLiteral(_))
                    )
                }) {
                    return None;
                }
                let Expression::Identifier(id) =
                    cleanup_args[0].as_expression()?.get_inner_expression()
                else {
                    return None;
                };
                if identifier_symbol(self.scoping, id) != Some(handle) {
                    return None;
                }
                args[0].as_expression()?
            }
            ("addEventListener", "removeEventListener", None)
                if !receiver.is_empty()
                    && (2..=3).contains(&args.len())
                    && (2..=3).contains(&cleanup_args.len()) =>
            {
                let event = |arg: &oxc::ast::ast::Argument<'_>| match arg
                    .as_expression()?
                    .get_inner_expression()
                {
                    Expression::StringLiteral(event) => Some(event.value.to_string()),
                    _ => None,
                };
                let capture = |args: &[oxc::ast::ast::Argument<'_>]| match args.get(2) {
                    None => Some(false),
                    Some(arg) => match arg.as_expression()?.get_inner_expression() {
                        Expression::BooleanLiteral(flag) => Some(flag.value),
                        _ => None,
                    },
                };
                if event(&args[0])? != event(&cleanup_args[0])?
                    || capture(args)? != capture(cleanup_args)?
                {
                    return None;
                }
                let callback = args[1].as_expression()?;
                let symbol = |expr: &Expression<'_>| match expr.get_inner_expression() {
                    Expression::Identifier(id) => identifier_symbol(self.scoping, id),
                    _ => None,
                };
                let handler = symbol(callback)?;
                if self.scoping.symbol_is_mutated(handler)
                    || symbol(cleanup_args[1].as_expression()?) != Some(handler)
                {
                    return None;
                }
                callback
            }
            _ => return None,
        };
        let timing = self.callback_timing(callback)?;
        (!timing.may_suspend && !timing.may_return_iterator)
            .then_some([registration.span, cleanup.span])
    }
}
