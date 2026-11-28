//! Evaluate a certified handle once. Older resources understand the frozen v1
//! reactive-getter ABI. Current resources also preserve mutable method dispatch.
use super::*;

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

/// Capture ordinary fields in source order before handing the getter to the
/// resource. The remaining props and state reads run under resource tracking.
pub(super) fn getter<'a>(
    allocator: &'a Allocator,
    mut value: Expression<'a>,
    fields: &[Vec<usize>],
    names: &mut BTreeSet<String>,
    span: Span,
) -> Result<Expression<'a>, Expression<'a>> {
    if fields.is_empty() {
        return Ok(zero_parameter_expression_arrow(allocator, value, span));
    }
    // A previous rewrite may have replaced the object. Keep JavaScript
    // evaluation intact if the planned data shape no longer matches.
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
    let mut captures = ArenaVec::new_in(&allocator);
    for (index, path) in fields.iter().enumerate() {
        let field = field_at(&mut value, path).expect("validated object field");
        let original = field.value.take_in(&allocator);
        let source = original.span();
        field.shorthand = false;
        field.value = Expression::new_computed_member_expression(
            source,
            Expression::new_identifier(source, name, &builder),
            Expression::new_numeric_literal(
                source,
                index as f64,
                None,
                NumberBase::Decimal,
                &builder,
            ),
            false,
            &builder,
        );
        captures.push(ArrayExpressionElement::from(original));
    }
    let evaluate = zero_parameter_expression_arrow(allocator, value, span);
    let factory = expression_arrow(allocator, name, evaluate, span);
    let mut args = ArenaVec::new_in(&allocator);
    args.push(Argument::from(Expression::new_array_expression(
        span, captures, &builder,
    )));
    Ok(Expression::new_call_expression(
        span, factory, NONE, args, false, &builder,
    ))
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
