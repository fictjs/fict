//! Keep moved prop defaults in the lexical environment of the original parameters.
use super::*;

#[derive(Default)]
struct Names {
    declared: BTreeSet<String>,
    referenced: BTreeSet<String>,
}

impl<'a> Visit<'a> for Names {
    fn visit_binding_identifier(&mut self, id: &oxc::ast::ast::BindingIdentifier<'a>) {
        self.declared.insert(id.name.to_string());
    }

    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.referenced.insert(id.name.to_string());
    }
}

impl<'a> AstRewriter<'a, '_> {
    pub(super) fn prepare_prop_parameter_scope<'v>(
        &mut self,
        params: &mut FormalParameters<'a>,
        body: &mut FunctionBody<'a>,
        plan: &PropsRewrite,
        defaults: impl Iterator<Item = &'v Expression<'a>>,
    ) -> Vec<Statement<'a>>
    where
        'a: 'v,
    {
        let mut names = Names::default();
        for expression in defaults {
            names.visit_expression(expression);
        }
        let mut trailing = Names::default();
        for parameter in params.items.iter().skip(1) {
            trailing.visit_formal_parameter(parameter);
        }
        let move_trailing = plan
            .bindings
            .iter()
            .any(|binding| trailing.referenced.contains(&binding.local))
            || plan
                .rest
                .as_ref()
                .is_some_and(|rest| trailing.referenced.contains(&rest.local));
        if move_trailing {
            names.referenced.extend(trailing.referenced);
        }
        let builder = AstBuilder::new(self.allocator);
        if !names.referenced.is_empty() {
            let mut locals = Names::default();
            locals.visit_function_body(body);
            let body_parameters: Vec<_> = params
                .items
                .iter()
                .skip(1)
                .flat_map(|parameter| parameter.pattern.get_binding_identifiers())
                .map(|id| id.name.as_str())
                .filter(|name| locals.declared.contains(*name))
                .collect();
            if !names.referenced.is_disjoint(&locals.declared)
                || (move_trailing && !body_parameters.is_empty())
            {
                // Let, var and function declarations all remain inside the authored body.
                // An arrow preserves the original this, arguments, super and new.target.
                let span = body.span;
                let statements = body.statements.take_in(&self.allocator);
                let inner = FunctionBody::boxed(
                    span,
                    ArenaVec::new_in(&self.allocator),
                    statements,
                    &builder,
                );
                let parameters = FormalParameters::boxed(
                    span,
                    FormalParameterKind::ArrowFormalParameters,
                    ArenaVec::new_in(&self.allocator),
                    NONE,
                    &builder,
                );
                let mut arrow = ArrowFunctionExpression::boxed(
                    span, false, false, NONE, parameters, NONE, inner, &builder,
                );
                let mut arguments = ArenaVec::new_in(&self.allocator);
                // Body var bindings overlapping parameters start with their argument value.
                for name in body_parameters {
                    append_arrow_parameter(self.allocator, &mut arrow, name, span);
                    arguments.push(Argument::from(Expression::new_identifier(
                        span,
                        self.allocator.alloc_str(name),
                        &builder,
                    )));
                }
                let call = Expression::new_call_expression(
                    span,
                    Expression::ArrowFunctionExpression(arrow),
                    NONE,
                    arguments,
                    false,
                    &builder,
                );
                body.statements
                    .push(Statement::new_return_statement(span, Some(call), &builder));
            }
        }

        let mut statements = Vec::new();
        if !move_trailing {
            return statements;
        }
        // Initialize later patterns after the earlier prop getters exist. Keep their
        // physical argument positions and the first syntactic default (Function.length).
        for parameter in params.items.iter_mut().skip(1) {
            let span = parameter.span;
            let mut name = format!("__fict_arg_{}", span.start);
            while !self.generated_names.insert(name.clone()) {
                name.push('_');
            }
            let name = self.allocator.alloc_str(&name);
            let raw = BindingPattern::new_binding_identifier(span, name, &builder);
            let pattern = std::mem::replace(&mut parameter.pattern, raw);
            let input = Expression::new_identifier(span, name, &builder);
            let value = if let Some(default) = parameter.initializer.take() {
                parameter.initializer =
                    Some(ArenaBox::new_in(self.void_zero(span), &self.allocator));
                Expression::new_conditional_expression(
                    span,
                    self.identifier_is_undefined(name, span),
                    default.unbox(),
                    input,
                    &builder,
                )
            } else {
                input
            };
            let kind = VariableDeclarationKind::Let;
            let declarator =
                VariableDeclarator::new(span, kind, pattern, NONE, Some(value), false, &builder);
            statements.push(Statement::new_variable_declaration(
                span,
                kind,
                ArenaVec::from_value_in(declarator, &self.allocator),
                false,
                &builder,
            ));
        }
        statements
    }
}
