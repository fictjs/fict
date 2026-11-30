//! A DOM template can claim its SSR node only while its insertion scope is active.

use std::collections::BTreeSet;

use oxc::{
    ast::{
        AstKind,
        ast::{BindingPattern, Expression, Statement, VariableDeclarator},
    },
    semantic::{Semantic, SymbolId},
    span::GetSpan,
    syntax::node::NodeId,
};

/// JSX evaluated while preparing a value must remain a VNode until its consumer inserts it.
/// Follow ordinary invocations of named local render helpers as well as inline callbacks.
pub(super) fn before_insertion(semantic: &Semantic<'_>, jsx: NodeId) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![jsx];
    let mut seen = BTreeSet::new();
    let mut seen_functions = BTreeSet::new();
    while let Some(site) = pending.pop() {
        if !seen.insert(site) {
            continue;
        }
        for ancestor in nodes.ancestors(site) {
            let declared = match ancestor.kind() {
                AstKind::VariableDeclarator(var) => {
                    let span = nodes.get_node(site).kind().span();
                    if !var
                        .init
                        .as_ref()
                        .is_some_and(|init| init.span().contains_inclusive(span))
                    {
                        break;
                    }
                    // Module initialization runs outside a component's hydration scope.
                    if !nodes.ancestors(ancestor.id()).any(|node| {
                        matches!(
                            node.kind(),
                            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
                        )
                    }) {
                        break;
                    }
                    let BindingPattern::BindingIdentifier(id) = &var.id else {
                        return true;
                    };
                    let Some(binding) = id.symbol_id.get() else {
                        return true;
                    };
                    if immediately_returned(semantic, var, binding) {
                        // A helper may itself be invoked before the parent's insertion scope.
                        continue;
                    }
                    if !observes_dom(semantic, binding) {
                        return true;
                    }
                    break;
                }
                AstKind::AssignmentExpression(assignment) => {
                    if let Some((binding, false)) =
                        super::assignment_target_symbol(semantic.scoping(), &assignment.left)
                        && !observes_dom(semantic, binding)
                    {
                        return true;
                    }
                    break;
                }
                AstKind::JSXExpressionContainer(_) | AstKind::JSXOpeningElement(_) => break,
                AstKind::Function(function) => {
                    function.id.as_ref().and_then(|id| id.symbol_id.get())
                }
                AstKind::ArrowFunctionExpression(_) => None,
                _ => continue,
            };
            let parent = nodes.ancestors(ancestor.id()).find(|parent| {
                !matches!(
                    parent.kind(),
                    AstKind::ParenthesizedExpression(_)
                        | AstKind::TSAsExpression(_)
                        | AstKind::TSSatisfiesExpression(_)
                        | AstKind::TSNonNullExpression(_)
                )
            });
            let binding = match parent.map(|node| node.kind()) {
                Some(AstKind::CallExpression(_)) => continue,
                Some(AstKind::VariableDeclarator(var)) => match &var.id {
                    BindingPattern::BindingIdentifier(id) => id.symbol_id.get(),
                    _ => None,
                },
                _ => declared,
            };
            let mut aliases: Vec<_> = binding.into_iter().collect();
            while let Some(binding) = aliases.pop() {
                if !seen_functions.insert(binding) {
                    continue;
                }
                for reference in semantic
                    .symbol_references(binding)
                    .filter(|reference| reference.is_read())
                {
                    let site = reference.node_id();
                    match nodes.parent_kind(site) {
                        AstKind::CallExpression(_) => pending.push(site),
                        AstKind::VariableDeclarator(var)
                            if let BindingPattern::BindingIdentifier(alias) = &var.id
                                && let Some(alias) = alias.symbol_id.get()
                                && !semantic.scoping().symbol_is_mutated(alias) =>
                        {
                            aliases.push(alias)
                        }
                        _ => {}
                    }
                }
            }
            break;
        }
    }
    false
}

// Preserve the template backend's DOM object contract for imperative JSX locals.
fn observes_dom(semantic: &Semantic<'_>, binding: SymbolId) -> bool {
    semantic.symbol_references(binding).any(|reference| {
        reference.is_read()
            && matches!(
                semantic.nodes().parent_kind(reference.node_id()),
                AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)
            )
    })
}

fn immediately_returned(
    semantic: &Semantic<'_>,
    var: &VariableDeclarator<'_>,
    binding: SymbolId,
) -> bool {
    let nodes = semantic.nodes();
    let declaration = nodes.parent_node(var.node_id.get());
    let statements = match nodes.parent_kind(declaration.id()) {
        AstKind::FunctionBody(body) => &body.statements,
        AstKind::BlockStatement(block) => &block.body,
        _ => return false,
    };
    let position = statements.partition_point(|statement| statement.span().start <= var.span.start);
    matches!(statements.get(position), Some(Statement::ReturnStatement(ret))
        if matches!(ret.argument.as_ref().map(Expression::get_inner_expression), Some(Expression::Identifier(id))
            if super::identifier_symbol(semantic.scoping(), id) == Some(binding)))
}
