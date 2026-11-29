use super::*;

impl<'a> AstRewriter<'a, '_> {
    pub(super) fn resolve_zero_argument_value_call(
        &self,
        call: &mut oxc::ast::ast::CallExpression<'a>,
    ) {
        // Read once. The legacy zero-argument spelling also reads scalar state.
        let span = call.span;
        let builder = AstBuilder::new(self.allocator);
        let name = self.allocator.alloc_str("__fictValue");
        let reference = || Expression::new_identifier(span, name, &builder);
        let callable = Expression::new_binary_expression(
            span,
            Expression::new_unary_expression(span, OxcUnaryOperator::Typeof, reference(), &builder),
            OxcBinaryOperator::StrictEquality,
            Expression::new_string_literal(span, "function", None, &builder),
            &builder,
        );
        let invoked = Expression::new_call_expression(
            span,
            reference(),
            NONE,
            ArenaVec::new_in(&self.allocator),
            false,
            &builder,
        );
        let fallback = if call.optional {
            Expression::new_logical_expression(
                span,
                reference(),
                OxcLogicalOperator::Coalesce,
                self.void_zero(span),
                &builder,
            )
        } else {
            reference()
        };
        let resolved =
            Expression::new_conditional_expression(span, callable, invoked, fallback, &builder);
        let read = std::mem::replace(
            &mut call.callee,
            expression_arrow(self.allocator, name, resolved, span),
        );
        call.arguments.push(Argument::from(read));
        call.optional = false;
    }
}
