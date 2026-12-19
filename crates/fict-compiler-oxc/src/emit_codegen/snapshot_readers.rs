//! Share the code of simple projections, never their effect or listener state.
//! Analyze the emitted row after identifier and signal rewriting. Only the
//! immutable snapshot can move across the render callback as a parameter.
use super::*;

struct Scope {
    item: String,
    locals: BTreeSet<String>,
}

impl Scope {
    fn inspect<'a, 'r>(render: &'r mut Expression<'a>) -> Option<(Self, &'r mut [Statement<'a>])> {
        let Expression::ArrowFunctionExpression(callback) = render else {
            return None;
        };
        if callback.r#async
            || callback.params.rest.is_some()
            || !callback.body.directives.is_empty()
        {
            return None;
        }
        let mut locals = BTreeSet::new();
        for index in 0..callback.params.items.len() {
            locals.insert(simple_arrow_parameter_name(callback, index)?.to_owned());
        }
        let [
            Statement::VariableDeclaration(decl),
            Statement::ReturnStatement(ret),
        ] = callback.body.statements.as_mut_slice()
        else {
            return None;
        };
        if decl.kind != VariableDeclarationKind::Const {
            return None;
        }
        let [only] = decl.declarations.as_slice() else {
            return None;
        };
        let BindingPattern::BindingIdentifier(id) = &only.id else {
            return None;
        };
        let item = id.name.to_string();
        let Expression::CallExpression(call) = ret.argument.as_mut()?.get_inner_expression_mut()
        else {
            return None;
        };
        if call.optional || !call.arguments.is_empty() {
            return None;
        }
        let Expression::ArrowFunctionExpression(template) = call.callee.get_inner_expression_mut()
        else {
            return None;
        };
        if !template.params.items.is_empty() || template.params.rest.is_some() || template.r#async {
            return None;
        }
        for stmt in &template.body.statements {
            match stmt {
                Statement::VariableDeclaration(d) => {
                    for declarator in &d.declarations {
                        let BindingPattern::BindingIdentifier(id) = &declarator.id else {
                            return None;
                        };
                        locals.insert(id.name.to_string());
                    }
                }
                Statement::ExpressionStatement(_) | Statement::ReturnStatement(_) => (),
                _ => return None,
            }
        }
        if locals.contains(&item) || item == "arguments" {
            return None;
        }
        Some((
            Self { item, locals },
            template.body.statements.as_mut_slice(),
        ))
    }

    // Do not cross nested scopes, dynamic arguments, lexical receivers or
    // any other local. In particular a live index is not the raw item.
    fn accepts(&self, expr: &Expression<'_>, seen: &mut bool) -> bool {
        match expr.get_inner_expression() {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                *seen |= name == self.item;
                !matches!(name, "arguments" | "eval") && !self.locals.contains(name)
            }
            Expression::StringLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::NullLiteral(_) => true,
            Expression::StaticMemberExpression(member) => self.accepts(&member.object, seen),
            Expression::CallExpression(call) => {
                self.accepts(&call.callee, seen)
                    && call
                        .arguments
                        .iter()
                        .all(|arg| arg.as_expression().is_some_and(|e| self.accepts(e, seen)))
            }
            Expression::ConditionalExpression(test) => {
                self.accepts(&test.test, seen)
                    && self.accepts(&test.consequent, seen)
                    && self.accepts(&test.alternate, seen)
            }
            Expression::UnaryExpression(op) if op.operator == OxcUnaryOperator::Void => {
                self.accepts(&op.argument, seen)
            }
            _ => false,
        }
    }
}

struct Projection<'a> {
    method: &'static str,
    args: ArenaVec<'a, Argument<'a>>,
    read: Expression<'a>,
}

// A class map merges with prior keys, while a string replaces the class.
// Only specialize when every possible result is a literal string. Type
// annotations and the type of the condition cannot prove this at runtime.
fn returns_string(expr: &Expression<'_>) -> bool {
    match expr.get_inner_expression() {
        Expression::StringLiteral(_) => true,
        Expression::ConditionalExpression(test) => {
            returns_string(&test.consequent) && returns_string(&test.alternate)
        }
        _ => false,
    }
}

impl<'a> AstRewriter<'a, '_> {
    fn projection(&self, scope: &Scope, expr: &Expression<'a>) -> Option<Projection<'a>> {
        let Expression::CallExpression(call) = expr else {
            return None;
        };
        let Expression::Identifier(helper) = &call.callee else {
            return None;
        };
        let args = call.arguments.as_slice();
        let [
            Argument::Identifier(target),
            ..,
            Argument::BooleanLiteral(owner),
        ] = args
        else {
            return None;
        };
        if !owner.value || !scope.locals.contains(target.name.as_str()) {
            return None;
        }
        let uses = |kind| {
            self.binding_helpers
                .get(&kind)
                .is_some_and(|s| *s == helper.name.as_str())
        };
        let (method, getter) = match args {
            [_, Argument::ArrowFunctionExpression(getter), _] if uses(RuntimeHelper::BindClass) => {
                let method = if returns_string(getter.get_expression()?) {
                    "__fictRowStringClass"
                } else {
                    "__fictRowClass"
                };
                (method, getter)
            }
            [
                _,
                Argument::StringLiteral(key),
                Argument::ArrowFunctionExpression(getter),
                _,
            ] if uses(RuntimeHelper::BindProperty) && key.value == "textContent" => {
                ("__fictRowText", getter)
            }
            [
                _,
                Argument::StringLiteral(_),
                Argument::ArrowFunctionExpression(getter),
                _,
            ] if uses(RuntimeHelper::AddEventListener) => {
                // Handler accessors and callbacks returning another handler
                // require the ordinary dispatch protocol.
                let Expression::UnaryExpression(op) =
                    getter.get_expression()?.get_inner_expression()
                else {
                    return None;
                };
                if op.operator != OxcUnaryOperator::Void {
                    return None;
                }
                ("__fictRowEvent", getter)
            }
            _ => return None,
        };
        if call.optional
            || !getter.expression
            || getter.r#async
            || !getter.params.items.is_empty()
            || getter.params.rest.is_some()
        {
            return None;
        }
        let value = getter.get_expression()?;
        let mut seen = false;
        if !scope.accepts(value, &mut seen) || !seen {
            return None;
        }
        let mut forwarded = ArenaVec::new_in(&self.allocator);
        forwarded.push(args[0].clone_in(self.allocator));
        if uses(RuntimeHelper::AddEventListener) {
            forwarded.push(args[1].clone_in(self.allocator));
        }
        let read = expression_arrow(
            self.allocator,
            self.allocator.alloc_str(&scope.item),
            value.clone_in(self.allocator),
            getter.span,
        );
        Some(Projection {
            method,
            args: forwarded,
            read,
        })
    }

    pub(super) fn share_snapshot_readers(
        &mut self,
        render: &mut Expression<'a>,
        before: &mut ArenaVec<'a, Statement<'a>>,
    ) {
        let Some((scope, body)) = Scope::inspect(render) else {
            return;
        };
        let builder = AstBuilder::new(self.allocator);
        for stmt in body {
            let Statement::ExpressionStatement(stmt) = stmt else {
                continue;
            };
            let expr = &mut stmt.expression;
            let Some(Projection {
                method,
                mut args,
                read,
            }) = self.projection(&scope, expr)
            else {
                continue;
            };
            let span = expr.span();
            let mut name = format!("__fictRead{}", self.generated_names.len());
            while self.semantic_identities.has_reserved_name(&name)
                || !self.generated_names.insert(name.clone())
            {
                name.push('_');
            }
            before.push(const_statement(self.allocator, &name, read, span));
            args.push(Argument::from(self.local_ref(span, &name)));
            args.push(Argument::from(self.local_ref(span, &scope.item)));
            // Guard the entire call. An older runtime gets the original
            // binding with exactly its old argument list and local closure.
            let Expression::ConditionalExpression(mut choice) =
                self.template_method(method, expr.take_in(&self.allocator))
            else {
                unreachable!()
            };
            choice.consequent = Expression::new_call_expression(
                span,
                choice.consequent.take_in(&self.allocator),
                NONE,
                args,
                false,
                &builder,
            );
            *expr = Expression::ConditionalExpression(choice);
        }
    }
}
