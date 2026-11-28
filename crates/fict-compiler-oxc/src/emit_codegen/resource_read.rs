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
