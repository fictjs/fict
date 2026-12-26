//! Carry returned references into calls such as `consume(select(input))`.
use super::{
    BTreeSet, CallExpression, Expression, LocalCallableResult, LocalInvocationArgument,
    LocalInvocationFact, LocalInvocationSourceComponent as Component,
    LocalInvocationSourceProjection as Projection, LocalParameterInvalidationKind,
    OxcAssignmentOperator, Span, Statement, StaticAliasPath, StaticHookAliasCollector,
    analyze_direct_arrow_return, analyze_direct_function_return, assignment_target_symbol,
    identifier_symbol, invocation_source_prefix_contains_effect, resolve_static_alias_path,
    static_alias_source_path,
};

impl StaticHookAliasCollector<'_> {
    // During a direct invocation the visitor hasn't recorded the local
    // bindings and literal members in the body yet.
    fn inline_return_value<'a, 'b>(
        &self,
        callee: &'b Expression<'a>,
    ) -> Option<&'b Expression<'a>> {
        let (direct, body) = match callee.get_inner_expression() {
            Expression::ArrowFunctionExpression(f) => (analyze_direct_arrow_return(f), &*f.body),
            Expression::FunctionExpression(f) => {
                (analyze_direct_function_return(f), &**f.body.as_ref()?)
            }
            _ => return None,
        };
        if let Some(direct) = direct {
            if let Some((symbol, init)) = direct.key_alias
                && let Expression::Identifier(id) = direct.expression.get_inner_expression()
                && identifier_symbol(self.scoping, id) == Some(symbol)
            {
                return Some(init);
            }
            return Some(direct.expression);
        }
        if let [
            Statement::ExpressionStatement(write),
            Statement::ReturnStatement(ret),
        ] = body.statements.as_slice()
            && let Expression::AssignmentExpression(assign) =
                write.expression.get_inner_expression()
            && assign.operator == OxcAssignmentOperator::Assign
            && let Some((symbol, false)) = assignment_target_symbol(self.scoping, &assign.left)
            && let Some(Expression::Identifier(id)) =
                ret.argument.as_ref().map(Expression::get_inner_expression)
            && identifier_symbol(self.scoping, id) == Some(symbol)
        {
            return Some(&assign.right);
        }
        None
    }

    pub(super) fn collect_returned_arguments(
        &self,
        call: &CallExpression<'_>,
        prefix: &[Component],
        arguments: &mut Vec<LocalInvocationArgument>,
    ) {
        // Avoid descending into the arguments of unrelated library calls.
        if let Some(raw) = static_alias_source_path(self.scoping, &call.callee) {
            let mut target = resolve_static_alias_path(&self.aliases, &raw);
            let known = |path: &StaticAliasPath| {
                self.local_callable_result_history.contains_key(path)
                    || self.local_callable_results.contains_key(path)
            };
            if !known(&target)
                && (!matches!(target.properties.pop().as_deref(), Some("call" | "apply"))
                    || !known(&target))
            {
                return;
            }
        } else if !matches!(
            call.callee.get_inner_expression(),
            Expression::FunctionExpression(_) | Expression::ArrowFunctionExpression(_)
        ) && Self::invocation_branches(&call.callee).is_none()
        {
            return;
        }
        let Some(facts) = self.local_invocation_facts(&call.callee, &call.arguments) else {
            return;
        };
        for invocation in facts {
            let mut seen = BTreeSet::new();
            let results = self.call_result_candidates(&call.callee, &invocation);
            let single = results.len() == 1;
            for result in results {
                let mut sources = Vec::new();
                let mut captures = Vec::new();
                let inline = self.inline_return_value(&call.callee).filter(|e| {
                    matches!(
                        e.get_inner_expression(),
                        Expression::ObjectExpression(_)
                            | Expression::ArrayExpression(_)
                            | Expression::Identifier(_)
                    )
                });
                match (result, inline) {
                    (
                        LocalCallableResult::Reference(_) | LocalCallableResult::Structured { .. },
                        Some(body),
                    ) => {
                        self.collect_local_invocation_value_sources(body, prefix, &mut sources);
                    }
                    (LocalCallableResult::Reference(source), _) if seen.insert(source.clone()) => {
                        sources.push(self.collect_local_invocation_path_with_projection(
                            source,
                            false,
                            Projection::Value(prefix.to_vec()),
                        ));
                    }
                    (
                        LocalCallableResult::Structured {
                            span,
                            capture_invocations,
                        },
                        _,
                    ) => {
                        captures = capture_invocations;
                        let root = StaticAliasPath::dynamic_this(Span::new(span.0, span.1));
                        let members = self
                            .aliases
                            .range(root.clone()..)
                            .map(|(target, _)| target)
                            .take_while(|target| target.root == root.root);
                        for target in std::iter::once(&root).chain(members) {
                            let mut path = prefix.to_vec();
                            path.extend(target.properties.iter().cloned().map(Component::Exact));
                            sources.push(self.collect_local_invocation_path_with_projection(
                                target.clone(),
                                false,
                                Projection::Value(path),
                            ));
                        }
                    }
                    _ => continue,
                }
                for source in sources {
                    let forwarded = if captures.is_empty() {
                        vec![source]
                    } else {
                        self.map_returned_callable_invocation_argument(&source, &captures)
                    };
                    for value in forwarded {
                        // A reassigned parameter can now name a different object.
                        // Keep all alternatives when an earlier return could still use the original.
                        if single
                            && value.raw == value.resolved
                            && !value.parameter_attached
                            && value.raw.binding_root().is_some_and(|root| {
                                self.external_callable_parameters.contains(&root)
                            })
                        {
                            arguments.push(value);
                        } else {
                            self.forward_returned_argument(&value, &invocation, arguments);
                        }
                        if !self.storage_projection_fits(arguments.len()) {
                            return;
                        }
                    }
                }
            }
        }
    }

    fn forward_returned_argument(
        &self,
        value: &LocalInvocationArgument,
        invocation: &LocalInvocationFact,
        arguments: &mut Vec<LocalInvocationArgument>,
    ) {
        arguments.extend(
            self.map_returned_callable_invocation_argument(value, std::slice::from_ref(invocation)),
        );
        // An argument literal can contain the reference below the returned
        // path. Returning obj.child from {child: {data: ref}} leaves data.
        let Projection::Value(prefix) = &value.source_projection else {
            return;
        };
        for parameter in invocation.parameters.iter().flatten() {
            if Some(parameter.symbol) != value.resolved.binding_root() {
                continue;
            }
            let Some((index, properties, false)) =
                parameter.map_invalidation(&value.resolved, LocalParameterInvalidationKind::Member)
            else {
                continue;
            };
            for mut argument in self.parameter_arguments(invocation, parameter, index) {
                if argument.project_nested_argument(prefix, &properties) {
                    arguments.push(argument);
                }
            }
        }
    }
}

impl LocalInvocationArgument {
    pub(super) fn project_nested_argument(
        &mut self,
        prefix: &[Component],
        properties: &[String],
    ) -> bool {
        let path = match &mut self.source_projection {
            Projection::Value(path) if path.len() <= properties.len() => return false,
            Projection::Value(path) | Projection::ObjectSpread { prefix: path, .. } => path,
        };
        if !invocation_source_prefix_contains_effect(path, properties) {
            return false;
        }
        path.splice(..properties.len(), prefix.iter().cloned());
        true
    }
}
