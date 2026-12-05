//! Same-module hook parameters that are only read as synchronous accessors.
//!
//! `useDouble(() => count)` hands a getter to a hook declared in the same module. The getter
//! keeps its live read only when the hook calls it from a consumer it owns: a function it returns,
//! a getter or method of the object literal it returns, or the callback of a top-level `$memo` or
//! `$effect`. A parameter whose every reference is such a call (or is forwarded unchanged to the
//! same position of another certified local hook) cannot let the callback outlive its owner, so
//! the call site does not need the R005 fallback and the callbacks reading it are not dependency
//! free.
use super::*;
use oxc::syntax::node::NodeId;

pub(super) struct HookAccessors<'s, 'a> {
    semantic: &'s Semantic<'a>,
    hooks: BTreeSet<SymbolId>,
    owned_calls: BTreeSet<(u32, u32)>,
}

impl<'s, 'a> HookAccessors<'s, 'a> {
    pub(super) fn new(
        semantic: &'s Semantic<'a>,
        hooks: BTreeSet<SymbolId>,
        owned_calls: BTreeSet<(u32, u32)>,
    ) -> Self {
        Self {
            semantic,
            hooks,
            owned_calls,
        }
    }

    /// Whether `argument` at `index` of a local hook call is an inline synchronous callback the
    /// hook only reads as an owned accessor.
    pub(super) fn certifies_argument(
        &self,
        call: &CallExpression<'_>,
        index: usize,
        argument: &Expression<'_>,
    ) -> bool {
        let inline_sync = match argument.get_inner_expression() {
            Expression::ArrowFunctionExpression(arrow) => !arrow.r#async,
            Expression::FunctionExpression(function) => !function.r#async && !function.generator,
            _ => false,
        };
        if !inline_sync
            || call.arguments.iter().any(|argument| argument.is_spread())
            || call.optional
        {
            return false;
        }
        let Expression::Identifier(callee) = call.callee.get_inner_expression() else {
            return false;
        };
        identifier_symbol(self.semantic.scoping(), callee)
            .is_some_and(|hook| self.certifies(hook, index, &mut BTreeSet::new()))
    }

    /// Certified accessor parameters of every local hook.
    pub(super) fn parameter_symbols(&self) -> BTreeSet<SymbolId> {
        let mut symbols = BTreeSet::new();
        for hook in &self.hooks {
            let Some(function) = self.hook_function(*hook) else {
                continue;
            };
            for (index, parameter) in function.params.items.iter().enumerate() {
                if let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern
                    && self.certifies(*hook, index, &mut BTreeSet::new())
                {
                    symbols.insert(identifier.symbol_id());
                }
            }
        }
        symbols
    }

    fn hook_function(&self, hook: SymbolId) -> Option<HookFunction<'_, 'a>> {
        if !self.hooks.contains(&hook) || self.semantic.scoping().symbol_is_mutated(hook) {
            return None;
        }
        let declaration = self.semantic.symbol_declaration(hook);
        let function = match declaration.kind() {
            AstKind::Function(function) if !function.r#async && !function.generator => {
                HookFunction {
                    span: function.span,
                    params: &function.params,
                }
            }
            AstKind::VariableDeclarator(declarator) => {
                match declarator.init.as_ref()?.get_inner_expression() {
                    Expression::ArrowFunctionExpression(arrow) if !arrow.r#async => HookFunction {
                        span: arrow.span,
                        params: &arrow.params,
                    },
                    Expression::FunctionExpression(function)
                        if !function.r#async && !function.generator =>
                    {
                        HookFunction {
                            span: function.span,
                            params: &function.params,
                        }
                    }
                    _ => return None,
                }
            }
            _ => return None,
        };
        Some(function)
    }

    fn certifies(
        &self,
        hook: SymbolId,
        index: usize,
        active: &mut BTreeSet<(SymbolId, usize)>,
    ) -> bool {
        // A cycle forwards the accessor to itself; every other reference is still checked.
        if !active.insert((hook, index)) {
            return true;
        }
        let certified = self.hook_function(hook).is_some_and(|function| {
            let Some(parameter) = function.params.items.get(index) else {
                return false;
            };
            let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern else {
                return false;
            };
            let symbol = identifier.symbol_id();
            parameter.initializer.is_none()
                && !self.semantic.scoping().symbol_is_mutated(symbol)
                && self.semantic.symbol_references(symbol).all(|reference| {
                    reference.is_read()
                        && self.reference_is_owned_read(function.span, reference.node_id(), active)
                })
        });
        active.remove(&(hook, index));
        certified
    }

    fn reference_is_owned_read(
        &self,
        hook: Span,
        node: NodeId,
        active: &mut BTreeSet<(SymbolId, usize)>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let reference = nodes.get_node(node).kind().span();
        let AstKind::CallExpression(call) = nodes.parent_kind(node) else {
            return false;
        };
        if call.optional || call.arguments.iter().any(|argument| argument.is_spread()) {
            return false;
        }
        let call_node = nodes.parent_id(node);
        if call.callee.span() == reference {
            return call.arguments.is_empty()
                && self
                    .enclosing_function(call_node)
                    .is_some_and(|consumer| self.consumer_is_owned(hook, consumer));
        }
        let Some(position) = call
            .arguments
            .iter()
            .position(|argument| argument.span() == reference)
        else {
            return false;
        };
        let Expression::Identifier(callee) = &call.callee else {
            return false;
        };
        self.enclosing_function(call_node)
            .is_some_and(|owner| nodes.get_node(owner).kind().span() == hook)
            && identifier_symbol(self.semantic.scoping(), callee)
                .is_some_and(|next| self.certifies(next, position, active))
    }

    fn enclosing_function(&self, node: NodeId) -> Option<NodeId> {
        self.semantic
            .nodes()
            .ancestors(node)
            .find(|ancestor| {
                matches!(
                    ancestor.kind(),
                    AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
                )
            })
            .map(|ancestor| ancestor.id())
    }

    fn consumer_is_owned(&self, hook: Span, consumer: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let synchronous = match nodes.get_node(consumer).kind() {
            AstKind::Function(function) => !function.r#async && !function.generator,
            AstKind::ArrowFunctionExpression(arrow) => !arrow.r#async,
            _ => false,
        };
        if !synchronous || nodes.get_node(consumer).kind().span() == hook {
            return false;
        }
        let consumer_span = nodes.get_node(consumer).kind().span();
        let (site, parent) = self.skip_parentheses(consumer);
        match parent {
            AstKind::CallExpression(call) => {
                call.arguments
                    .first()
                    .is_some_and(|argument| argument.span() == consumer_span)
                    && self.owned_calls.contains(&(call.span.start, call.span.end))
                    && self.is_hook_statement_level(hook, nodes.parent_id(nodes.parent_id(site)))
            }
            AstKind::ObjectProperty(property) => {
                property.value.span() == consumer_span && {
                    let object = nodes.parent_id(nodes.parent_id(site));
                    matches!(nodes.get_node(object).kind(), AstKind::ObjectExpression(_))
                        && self.is_hook_result(hook, object)
                }
            }
            _ => self.is_hook_result(hook, consumer),
        }
    }

    /// Skips parenthesized wrappers above `node`, returning the outermost wrapped node and its
    /// parent kind.
    fn skip_parentheses(&self, mut node: NodeId) -> (NodeId, AstKind<'a>) {
        let nodes = self.semantic.nodes();
        loop {
            let parent = nodes.parent_kind(node);
            if matches!(parent, AstKind::ParenthesizedExpression(_)) {
                node = nodes.parent_id(node);
            } else {
                return (node, parent);
            }
        }
    }

    /// Whether the expression at `node` is the hook's returned value.
    fn is_hook_result(&self, hook: Span, node: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let (site, parent) = self.skip_parentheses(node);
        match parent {
            AstKind::ReturnStatement(_) => self
                .enclosing_function(site)
                .is_some_and(|owner| nodes.get_node(owner).kind().span() == hook),
            AstKind::ExpressionStatement(_) => {
                let body = nodes.parent_id(nodes.parent_id(site));
                matches!(nodes.get_node(body).kind(), AstKind::FunctionBody(_))
                    && matches!(
                        nodes.parent_kind(body),
                        AstKind::ArrowFunctionExpression(arrow)
                            if arrow.expression && arrow.span == hook
                    )
            }
            _ => false,
        }
    }

    /// Whether `node` (a call's parent) places it directly in the hook body: an expression
    /// statement or a variable initializer of a top-level declaration.
    fn is_hook_statement_level(&self, hook: Span, node: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let statement = match nodes.get_node(node).kind() {
            AstKind::ExpressionStatement(_) => node,
            AstKind::VariableDeclarator(_) => nodes.parent_id(node),
            _ => return false,
        };
        let body = nodes.parent_id(statement);
        matches!(nodes.get_node(body).kind(), AstKind::FunctionBody(_))
            && nodes.get_node(nodes.parent_id(body)).kind().span() == hook
    }
}

impl<'semantic> Builder<'_, 'semantic> {
    pub(super) fn hook_accessors(&self, calls: &[CallFact]) -> HookAccessors<'semantic, 'semantic> {
        let hook_bindings: BTreeSet<_> = self
            .functions
            .iter()
            .filter(|function| function.kind == FunctionKind::Hook)
            .filter_map(|function| function.binding)
            .collect();
        let hooks = self
            .symbol_to_binding
            .iter()
            .filter(|(_, binding)| hook_bindings.contains(binding))
            .map(|(symbol, _)| *symbol)
            .collect();
        let owned_calls = calls
            .iter()
            .filter(|call| {
                matches!(
                    self.reactive_callback_kind(call),
                    Some(FictMacroKind::Effect | FictMacroKind::Memo)
                )
            })
            .map(|call| (call.span.start(), call.span.end()))
            .collect();
        HookAccessors::new(self.semantic, hooks, owned_calls)
    }
}

struct HookFunction<'s, 'a> {
    span: Span,
    params: &'s FormalParameters<'a>,
}
