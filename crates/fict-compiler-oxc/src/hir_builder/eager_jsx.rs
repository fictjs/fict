//! A DOM template can claim its SSR node only while its insertion scope is active.

use std::collections::BTreeSet;

use oxc::{
    ast::{
        AstKind,
        ast::{
            Argument, ArrayExpression, BindingPattern, CallExpression, Expression, JSXElementName,
            MemberExpression, Statement, VariableDeclarator,
        },
    },
    semantic::{Semantic, SymbolId},
    span::{GetSpan, Span},
    syntax::node::NodeId,
};

/// JSX evaluated while preparing a value must remain a VNode until its consumer inserts it.
/// Follow ordinary invocations of named local render helpers as well as inline callbacks.
pub(super) fn before_insertion(semantic: &Semantic<'_>, jsx: NodeId) -> Option<bool> {
    let nodes = semantic.nodes();
    let mut pending = vec![(jsx, false)];
    let mut seen = BTreeSet::new();
    let mut seen_functions = BTreeSet::new();
    while let Some((site, mut mixed)) = pending.pop() {
        if !seen.insert((site, mixed)) {
            continue;
        }
        let calls = pending.len();
        let mut slots = Vec::new();
        for ancestor in nodes.ancestors(site) {
            let declared = match ancestor.kind() {
                AstKind::ArrayExpression(array) => {
                    slots.push(Slot::Item);
                    mixed |= !is_template_list(array);
                    continue;
                }
                AstKind::ObjectProperty(prop) => {
                    slots.push(Slot::Property(
                        prop.key.static_name().map(|name| name.into_owned()),
                    ));
                    continue;
                }
                AstKind::CallExpression(call) => {
                    if let Some((binding, args)) = array_insertion(semantic, call)
                        && args.iter().any(|arg| {
                            arg.span()
                                .contains_inclusive(nodes.get_node(site).kind().span())
                        })
                    {
                        return Some(only_used_as_child(semantic, binding, true));
                    }
                    if call.callee.get_member_expr().is_some_and(|m| {
                        matches!(member_key(m).as_deref(), Some("map" | "flatMap" | "from"))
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
                        return Some(true);
                    };
                    let Some(binding) = id.symbol_id.get() else {
                        return Some(true);
                    };
                    if slots.is_empty() && immediately_returned(semantic, var, binding) {
                        // A helper may itself be invoked before the parent's insertion scope.
                        continue;
                    }
                    return Some(!observes_dom(semantic, binding, &slots));
                }
                AstKind::AssignmentExpression(assignment) => {
                    let mut target = super::assignment_target_member(&assignment.left);
                    while let Some(member) = target {
                        slots.push(Slot::Property(member_key(member)));
                        target = member
                            .object()
                            .get_inner_expression()
                            .as_member_expression();
                    }
                    if let Some((binding, _)) =
                        super::assignment_target_symbol(semantic.scoping(), &assignment.left)
                    {
                        return Some(!observes_dom(semantic, binding, &slots));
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
                if !seen_functions.insert((binding, mixed)) {
                    continue;
                }
                for reference in semantic
                    .symbol_references(binding)
                    .filter(|reference| reference.is_read())
                {
                    let site = reference.node_id();
                    match nodes.parent_kind(site) {
                        AstKind::CallExpression(_) => pending.push((site, mixed)),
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
        if mixed && pending.len() == calls {
            return Some(true);
        }
    }
    None
}

/// An array literal is evaluated before its items are inserted. Templates claim their SSR nodes in
/// document order only when there is no text, component or call result between them.
fn is_template_list(array: &ArrayExpression<'_>) -> bool {
    array.elements.len() < 2
        || array.elements.iter().all(|item| {
            match item.as_expression().map(Expression::get_inner_expression) {
                Some(Expression::JSXFragment(_)) => true,
                Some(Expression::JSXElement(element)) => {
                    matches!(element.opening_element.name, JSXElementName::Identifier(_))
                }
                _ => false,
            }
        })
}

fn array_insertion<'r, 'a>(
    semantic: &Semantic<'a>,
    call: &'r CallExpression<'a>,
) -> Option<(SymbolId, &'r [Argument<'a>])> {
    let member = call.callee.get_member_expr()?;
    let start = match member_key(member)?.as_str() {
        "push" | "unshift" => 0,
        "splice" => 2,
        _ => return None,
    };
    let Expression::Identifier(id) = member.object().get_inner_expression() else {
        return None;
    };
    Some((array_root(semantic, id)?, call.arguments.get(start..)?))
}

fn array_root(
    semantic: &Semantic<'_>,
    id: &oxc::ast::ast::IdentifierReference<'_>,
) -> Option<SymbolId> {
    let mut binding = super::identifier_symbol(semantic.scoping(), id)?;
    let mut seen = BTreeSet::new();
    while seen.insert(binding) && !semantic.scoping().symbol_is_mutated(binding) {
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(binding).kind() else {
            break;
        };
        if !matches!(&decl.id, BindingPattern::BindingIdentifier(id) if id.symbol_id.get() == Some(binding))
        {
            break;
        }
        match decl.init.as_ref()?.get_inner_expression() {
            Expression::ArrayExpression(_) => return Some(binding),
            Expression::Identifier(id) => {
                binding = super::identifier_symbol(semantic.scoping(), id)?
            }
            _ => break,
        }
    }
    None
}

/// Only the caller can see how the result of a module-level factory is consumed.
/// Keep calls eager and preserve their receiver and argument evaluation order.
pub(crate) fn prepared_calls(semantic: &Semantic<'_>) -> BTreeSet<(u32, u32)> {
    let mut sites = BTreeSet::new();
    let mut record = |expr: &Expression<'_>| {
        if let Expression::CallExpression(call) = expr.get_inner_expression()
            && module_callable(semantic, &call.callee)
        {
            sites.insert((call.span.start, call.span.end));
        }
    };
    for node in semantic.nodes().iter() {
        match node.kind() {
            AstKind::VariableDeclarator(decl)
                if let Some(init) = &decl.init
                    && matches!(init.get_inner_expression(), Expression::CallExpression(_))
                    && let BindingPattern::BindingIdentifier(id) = &decl.id
                    && id.symbol_id.get().is_some_and(|id| {
                        semantic.scoping().symbol_scope_id(id) != semantic.scoping().root_scope_id()
                            && only_used_as_child(semantic, id, false)
                    }) =>
            {
                record(init)
            }
            AstKind::CallExpression(call)
                if let Some((binding, args)) = array_insertion(semantic, call)
                    && args.iter().any(|arg| {
                        arg.as_expression().is_some_and(|expr| {
                            matches!(expr.get_inner_expression(), Expression::CallExpression(_))
                        })
                    })
                    && only_used_as_child(semantic, binding, true) =>
            {
                for arg in args.iter().filter_map(Argument::as_expression) {
                    record(arg);
                }
            }
            _ => {}
        }
    }
    let calls = semantic
        .nodes()
        .iter()
        .filter(|node| matches!(node.kind(), AstKind::CallExpression(_)));
    sites.extend(
        calls
            .filter_map(|node| child_array(semantic, node.id()))
            .map(|span| (span.start, span.end)),
    );
    sites
}

/// The outermost array literal around a call in a JSX child. The call can be a render prop.
fn child_array(semantic: &Semantic<'_>, call: NodeId) -> Option<Span> {
    let nodes = semantic.nodes();
    let mut array = None;
    for node in nodes.ancestors(call) {
        match node.kind() {
            AstKind::ArrayExpression(list) => array = Some(list.span),
            AstKind::JSXExpressionContainer(_) => {
                return array.filter(|_| {
                    matches!(
                        nodes.parent_kind(node.id()),
                        AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                    )
                });
            }
            _ => {}
        }
    }
    None
}

fn module_callable(semantic: &Semantic<'_>, callee: &Expression<'_>) -> bool {
    let scoping = semantic.scoping();
    let mut seen = BTreeSet::new();
    let mut source = super::static_alias_source_path(scoping, callee);
    while let Some(path) = source
        && let super::StaticAliasRoot::Binding(binding) = path.root
        && seen.insert(binding)
    {
        if scoping.symbol_scope_id(binding) == scoping.root_scope_id() {
            let declaration = semantic.symbol_declaration(binding);
            if matches!(callee.get_inner_expression(), Expression::Identifier(id)
                if super::identifier_symbol(scoping, id) == Some(binding))
                && !scoping.symbol_is_mutated(binding)
                && let AstKind::Function(function) = declaration.kind()
                && let Some(body) = &function.body
                && matches!(body.statements.as_slice(), [Statement::ReturnStatement(ret)]
                    if ret.argument.as_ref().is_none_or(|value| value.get_inner_expression().is_literal()))
            {
                return false;
            }
            return !semantic.nodes().ancestors(declaration.id()).any(|node| {
                matches!(node.kind(), AstKind::ImportDeclaration(d) if d.source.value == "fict" || d.source.value.starts_with("fict/") || d.source.value.starts_with("@fictjs/runtime"))
            });
        }
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(binding).kind() else {
            break;
        };
        if scoping.symbol_is_mutated(binding) {
            break;
        }
        source = decl
            .init
            .as_ref()
            .and_then(|init| super::static_alias_source_path(scoping, init));
    }
    false
}

fn only_used_as_child(semantic: &Semantic<'_>, binding: SymbolId, array: bool) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![binding];
    let mut seen = BTreeSet::new();
    let mut inserted = false;
    while let Some(binding) = pending.pop() {
        if !seen.insert(binding) {
            continue;
        }
        if semantic.scoping().symbol_is_mutated(binding) {
            return false;
        }
        for reference in semantic.symbol_references(binding) {
            let site = reference.node_id();
            let mut span = nodes.get_node(site).kind().span();
            let mut parents = nodes.ancestors(site);
            while let Some(parent) = parents.next() {
                match parent.kind() {
                    AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSNonNullExpression(_)
                    | AstKind::TSSatisfiesExpression(_) => span = parent.kind().span(),
                    AstKind::ConditionalExpression(branch) if branch.test.span() != span => {
                        span = branch.span
                    }
                    AstKind::LogicalExpression(branch) => span = branch.span,
                    kind if array
                        && let Some(member) = kind.as_member_expression_kind()
                        && member.object().span() == span =>
                    {
                        let key = member.static_property_name();
                        match key.as_deref() {
                            Some("length") => break,
                            Some("push" | "unshift" | "splice") if parents.next().is_some_and(|node|
                                matches!(node.kind(), AstKind::CallExpression(call) if call.callee.span() == parent.kind().span()))
                                && (key.as_deref() != Some("splice") || parents.next().is_some_and(|node| matches!(node.kind(), AstKind::ExpressionStatement(_)))) => break,
                            _ => return false,
                        }
                    }
                    AstKind::VariableDeclarator(decl)
                        if decl.init.as_ref().is_some_and(|init| init.span() == span)
                            && let BindingPattern::BindingIdentifier(id) = &decl.id
                            && let Some(alias) = id.symbol_id.get() =>
                    {
                        pending.push(alias);
                        break;
                    }
                    AstKind::JSXExpressionContainer(_)
                        if matches!(
                            nodes.parent_kind(parent.id()),
                            AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                        ) =>
                    {
                        inserted = true;
                        break;
                    }
                    _ => return false,
                }
            }
        }
    }
    inserted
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
