//! Evaluate a certified handle once. Older resources understand the frozen v1
//! reactive-getter ABI. Current resources also preserve mutable method dispatch.
use super::*;
use crate::hir_builder::factory_callbacks::{can_dispatch, has_request_fields};

/// Certified reads indexed by call span, and named argument objects by object span.
pub(super) struct Rewrites<'emit> {
    reads: BTreeMap<(u32, u32), &'emit [Vec<usize>]>,
    initializers: BTreeMap<(u32, u32), &'emit [Vec<usize>]>,
    memo: Option<&'emit str>,
    helper: Option<&'emit str>,
}

impl<'emit> Rewrites<'emit> {
    pub(super) fn new(emit: &'emit EmitProgram) -> Self {
        let import = |helper| {
            emit.imports
                .iter()
                .find(|intent| intent.helper == helper)
                .map(|intent| intent.local.as_str())
        };
        let mut rewrites = Self {
            reads: BTreeMap::new(),
            initializers: BTreeMap::new(),
            memo: import(RuntimeHelper::Memo),
            helper: import(RuntimeHelper::ReactiveGetter),
        };
        for operation in emit
            .functions
            .iter()
            .flat_map(|function| &function.operations)
        {
            if let EmitOperation::ReadResource {
                origin,
                initializer,
                snapshot_fields,
            } = operation
                && let Some(span) = origin.primary_span
            {
                let fields = if let Some(object) = initializer {
                    rewrites
                        .initializers
                        .insert((object.start(), object.end()), snapshot_fields.as_slice());
                    &[][..]
                } else {
                    snapshot_fields.as_slice()
                };
                rewrites.reads.insert((span.start(), span.end()), fields);
            }
        }
        rewrites
    }

    /// Wrap a derived initializer. A named request object keeps lazy field readers.
    pub(super) fn initializer<'a>(
        &self,
        allocator: &'a Allocator,
        initialized_getter: Option<&str>,
        names: &mut BTreeSet<String>,
        value: Expression<'a>,
        span: Span,
    ) -> Expression<'a> {
        let source = value.get_inner_expression().span();
        if let Some(fields) = self.initializers.get(&(source.start, source.end))
            && let Some(memo) = self.memo
        {
            return match getter(
                allocator,
                value,
                fields,
                memo,
                initialized_getter,
                names,
                span,
            ) {
                Ok(getter) => lazy_named(allocator, getter, span),
                Err(value) => zero_parameter_expression_arrow(allocator, value, span),
            };
        }
        zero_parameter_expression_arrow(allocator, value, span)
    }

    /// Route a certified `read(args)` call through the handle dispatcher.
    pub(super) fn rewrite_call<'a>(
        &self,
        allocator: &'a Allocator,
        initialized_getter: Option<&str>,
        names: &mut BTreeSet<String>,
        call: &mut CallExpression<'a>,
        location: (u32, u32),
    ) {
        if let Some(fields) = self.reads.get(&location)
            && let Some(helper) = self.helper
            && let Some(memo) = self.memo
        {
            let direct = can_dispatch(call);
            let Some(argument) = call.arguments.pop() else {
                return;
            };
            let value = argument.into_expression();
            let getter = match getter(
                allocator,
                value,
                fields,
                memo,
                initialized_getter,
                names,
                call.span,
            ) {
                Ok(getter) => getter,
                Err(value) => {
                    call.arguments.push(Argument::from(value));
                    return;
                }
            };
            if direct
                && let Some(member) = call
                    .callee
                    .get_inner_expression_mut()
                    .as_member_expression_mut()
            {
                let receiver = member.object_mut().take_in(&allocator);
                call.callee = dispatch(allocator, helper, call.span);
                call.arguments.push(Argument::from(receiver));
                call.arguments.push(Argument::from(getter));
            } else {
                // Keep the original callee and short-circuit behavior. The
                // compiler has verified the captured method is the original.
                let marker = Expression::new_identifier(
                    call.span,
                    allocator.alloc_str(helper),
                    &AstBuilder::new(allocator),
                );
                call.arguments
                    .push(Argument::from(self::call(allocator, marker, Some(getter))));
            }
        }
    }
}

pub(super) fn dispatch<'a>(allocator: &'a Allocator, helper: &str, span: Span) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let identifier =
        |name: &str| Expression::new_identifier(span, allocator.alloc_str(name), &builder);
    let member = |name: &'static str| {
        Expression::new_static_member_expression(
            span,
            identifier("r"),
            IdentifierName::new(span, name, &builder),
            false,
            &builder,
        )
    };
    let call = |callee, argument| {
        let mut arguments = ArenaVec::new_in(&allocator);
        arguments.push(Argument::from(argument));
        Expression::new_call_expression(span, callee, NONE, arguments, false, &builder)
    };
    let body = Expression::new_conditional_expression(
        span,
        member("__fictReadLive"),
        call(member("__fictReadLive"), identifier("g")),
        call(member("read"), call(identifier(helper), identifier("g"))),
        &builder,
    );
    let mut arrow = expression_arrow(allocator, "r", body, span);
    if let Expression::ArrowFunctionExpression(callback) = &mut arrow {
        append_arrow_parameter(allocator, callback, "g", span);
    }
    arrow
}

/// Each inferred field tracks its own dependencies. A refresh can read the
/// current request again without re-running an ordinary getter in a hook.
pub(super) fn getter<'a>(
    allocator: &'a Allocator,
    mut value: Expression<'a>,
    fields: &[Vec<usize>],
    memo: &str,
    initialized_getter: Option<&str>,
    names: &mut BTreeSet<String>,
    span: Span,
) -> Result<Expression<'a>, Expression<'a>> {
    if !matches!(value.get_inner_expression(),
        Expression::ObjectExpression(object) if has_request_fields(object))
    {
        return Ok(memoized(allocator, memo, value));
    }
    if !fields
        .iter()
        .all(|path| field_at(&mut value, path).is_some())
    {
        return Err(value);
    }
    let builder = AstBuilder::new(allocator);
    let mut name = format!("__fict_args_{}", span.start);
    while !names.insert(name.clone()) {
        name.push('_');
    }
    let name = allocator.alloc_str(&name);
    let mut inputs = InputFields {
        allocator,
        memo,
        initialized_getter: initialized_getter.filter(|_| !fields.is_empty()),
        name,
        snapshots: fields,
        values: ArenaVec::new_in(&allocator),
    };
    inputs.prepare(&mut value, &mut Vec::new());
    let evaluate = zero_parameter_expression_arrow(allocator, value, span);
    let factory = expression_arrow(allocator, name, evaluate, span);
    Ok(call(
        allocator,
        factory,
        Some(Expression::new_array_expression(
            span,
            inputs.values,
            &builder,
        )),
    ))
}

/// Keep the existing derived binding lazy. Capture its request fields when its
/// object is first observed; subsequent evaluations use the same field readers.
pub(super) fn lazy_named<'a>(
    allocator: &'a Allocator,
    getter: Expression<'a>,
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let read = AssignmentTarget::AssignmentTargetIdentifier(oxc::allocator::Box::new_in(
        IdentifierReference::new(span, "read", &builder),
        &allocator,
    ));
    let initialize = call(
        allocator,
        Expression::new_identifier(span, "init", &builder),
        None,
    );
    let cached = Expression::new_assignment_expression(
        span,
        oxc::syntax::operator::AssignmentOperator::LogicalOr,
        read,
        initialize,
        &builder,
    );
    let body = zero_parameter_expression_arrow(allocator, call(allocator, cached, None), span);
    let mut factory = expression_arrow(allocator, "init", body, span);
    if let Expression::ArrowFunctionExpression(arrow) = &mut factory {
        append_arrow_parameter(allocator, arrow, "read", span);
    }
    call(
        allocator,
        factory,
        Some(zero_parameter_expression_arrow(allocator, getter, span)),
    )
}

struct InputFields<'a, 's> {
    allocator: &'a Allocator,
    memo: &'s str,
    initialized_getter: Option<&'s str>,
    name: &'a str,
    snapshots: &'s [Vec<usize>],
    values: ArenaVec<'a, ArrayExpressionElement<'a>>,
}

impl<'a> InputFields<'a, '_> {
    fn prepare(&mut self, expr: &mut Expression<'a>, path: &mut Vec<usize>) {
        if let Expression::ObjectExpression(object) = expr.get_inner_expression_mut()
            && has_request_fields(object)
        {
            for (index, entry) in object.properties.iter_mut().enumerate() {
                if let ObjectPropertyKind::ObjectProperty(field) = entry {
                    path.push(index);
                    self.prepare(&mut field.value, path);
                    if field.shorthand && field.key.static_name().as_deref() == Some("__proto__") {
                        // Expanding this shorthand as a colon property would set the prototype.
                        field.key = PropertyKey::new_string_literal(
                            field.key.span(),
                            "__proto__",
                            None,
                            &AstBuilder::new(self.allocator),
                        );
                        field.computed = true;
                    }
                    field.shorthand = false;
                    path.pop();
                }
            }
            return;
        }
        if expr.get_inner_expression().is_literal() {
            return;
        }
        let span = expr.span();
        let allocator = self.allocator;
        let builder = AstBuilder::new(allocator);
        let field = Expression::new_computed_member_expression(
            span,
            Expression::new_identifier(span, self.name, &builder),
            Expression::new_numeric_literal(
                span,
                self.values.len() as f64,
                None,
                NumberBase::Decimal,
                &builder,
            ),
            false,
            &builder,
        );
        let original = expr.take_in(&allocator);
        let snapshot = self.snapshots.binary_search(path).is_ok();
        let input = if snapshot {
            original
        } else if let Some(helper) = self.initialized_getter {
            // Prime a tracked field at its authored position, without subscribing
            // the enclosing render. The resource consumes the same cached value.
            let callee = Expression::new_identifier(span, allocator.alloc_str(helper), &builder);
            let args = ArenaVec::from_iter_in(
                [
                    Argument::from(zero_parameter_expression_arrow(allocator, original, span)),
                    Argument::from(Expression::new_boolean_literal(span, true, &builder)),
                ],
                &allocator,
            );
            Expression::new_call_expression(span, callee, NONE, args, false, &builder)
        } else {
            memoized(allocator, self.memo, original)
        };
        self.values.push(ArrayExpressionElement::from(input));
        *expr = if snapshot {
            field
        } else {
            call(allocator, field, None)
        };
    }
}

fn memoized<'a>(allocator: &'a Allocator, memo: &str, value: Expression<'a>) -> Expression<'a> {
    let span = value.span();
    let callee =
        Expression::new_identifier(span, allocator.alloc_str(memo), &AstBuilder::new(allocator));
    call(
        allocator,
        callee,
        Some(zero_parameter_expression_arrow(allocator, value, span)),
    )
}

fn call<'a>(
    allocator: &'a Allocator,
    callee: Expression<'a>,
    arg: Option<Expression<'a>>,
) -> Expression<'a> {
    let mut args = ArenaVec::new_in(&allocator);
    if let Some(arg) = arg {
        args.push(Argument::from(arg));
    }
    Expression::new_call_expression(
        callee.span(),
        callee,
        NONE,
        args,
        false,
        &AstBuilder::new(allocator),
    )
}

fn field_at<'node, 'a>(
    mut value: &'node mut Expression<'a>,
    path: &[usize],
) -> Option<&'node mut ObjectProperty<'a>> {
    let (last, prefix) = path.split_last()?;
    for index in prefix {
        let Expression::ObjectExpression(object) = value.get_inner_expression_mut() else {
            return None;
        };
        let ObjectPropertyKind::ObjectProperty(field) = object.properties.get_mut(*index)? else {
            return None;
        };
        value = &mut field.value;
    }
    let Expression::ObjectExpression(object) = value.get_inner_expression_mut() else {
        return None;
    };
    let ObjectPropertyKind::ObjectProperty(field) = object.properties.get_mut(*last)? else {
        return None;
    };
    Some(field)
}
