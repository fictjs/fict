//! A DOM template can claim its SSR node only while its insertion scope is active.

use std::collections::BTreeSet;

use oxc::{
    ast::{
        AstKind,
        ast::{BindingPattern, Expression, MemberExpression, Statement, VariableDeclarator},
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
        let mut slots = Vec::new();
        for ancestor in nodes.ancestors(site) {
            let declared = match ancestor.kind() {
                AstKind::ArrayExpression(_) => {
                    slots.push(Slot::Item);
                    continue;
                }
                AstKind::ObjectProperty(prop) => {
                    slots.push(Slot::Property(
                        prop.key.static_name().map(|name| name.into_owned()),
                    ));
                    continue;
                }
                AstKind::CallExpression(call) => {
                    if call.callee.get_member_expr().is_some_and(|member| {
                        matches!(
                            member.static_property_name(),
                            Some("map" | "flatMap" | "from")
                        )
                    }) {
                        slots.push(Slot::Item);
                    }
                    continue;
                }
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
                    if slots.is_empty() && immediately_returned(semantic, var, binding) {
                        // A helper may itself be invoked before the parent's insertion scope.
                        continue;
                    }
                    if !observes_dom(semantic, binding, &slots) {
                        return true;
                    }
                    break;
                }
                AstKind::AssignmentExpression(assignment) => {
                    let mut target = assignment.left.as_member_expression();
                    while let Some(member) = target {
                        slots.push(Slot::Property(member_key(member)));
                        target = member
                            .object()
                            .get_inner_expression()
                            .as_member_expression();
                    }
                    if let Some((binding, _)) =
                        super::assignment_target_symbol(semantic.scoping(), &assignment.left)
                        && !observes_dom(semantic, binding, &slots)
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
                Some(AstKind::CallExpression(_) | AstKind::ObjectProperty(_)) => continue,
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

enum Slot {
    Item,
    Property(Option<String>),
}

fn member_key(member: &MemberExpression<'_>) -> Option<String> {
    match member {
        MemberExpression::ComputedMemberExpression(member) => {
            super::static_member_name(&member.expression)
        }
        _ => member.static_property_name().map(str::to_owned),
    }
}

// Only a member read on the JSX value itself observes the template backend's DOM object.
// Container reads such as fields.length and slots.field may run before insertion.
fn observes_dom(semantic: &Semantic<'_>, binding: SymbolId, slots: &[Slot]) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![(binding, slots.len())];
    let mut seen = BTreeSet::new();
    while let Some((symbol, depth)) = pending.pop() {
        if !seen.insert((symbol, depth)) {
            continue;
        }
        for reference in semantic.symbol_references(symbol).filter(|r| r.is_read()) {
            let mut remaining = depth;
            let mut span = nodes.get_node(reference.node_id()).kind().span();
            for parent in nodes.ancestors(reference.node_id()) {
                let key = match parent.kind() {
                    AstKind::StaticMemberExpression(member) if member.object.span() == span => {
                        Some(member.property.name.to_string())
                    }
                    AstKind::ComputedMemberExpression(member) if member.object.span() == span => {
                        super::static_member_name(&member.expression)
                    }
                    AstKind::VariableDeclarator(var)
                        if var.init.as_ref().is_some_and(|init| init.span() == span) =>
                    {
                        if let BindingPattern::BindingIdentifier(alias) = &var.id
                            && let Some(alias) = alias.symbol_id.get()
                        {
                            pending.push((alias, remaining));
                        }
                        break;
                    }
                    AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSSatisfiesExpression(_)
                    | AstKind::TSNonNullExpression(_) => {
                        span = parent.kind().span();
                        continue;
                    }
                    AstKind::CallExpression(call)
                        if !slots.is_empty() && call.callee.span() == span =>
                    {
                        span = call.span;
                        continue;
                    }
                    _ => break,
                };
                if remaining == 0 {
                    return true;
                }
                let matches = match (&slots[remaining - 1], key.as_deref()) {
                    (Slot::Item, Some(key)) => key == "at" || key.parse::<usize>().is_ok(),
                    (Slot::Property(Some(expected)), Some(key)) => expected == key,
                    _ => true,
                };
                if !matches {
                    break;
                }
                remaining -= 1;
                span = parent.kind().span();
            }
        }
    }
    false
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
