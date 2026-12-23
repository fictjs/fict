//! A DOM template can claim its SSR node only while its insertion scope is active.

use std::collections::{BTreeMap, BTreeSet};

use fict_hir::JsxInsertion;
use oxc::{
    ast::{
        AstKind,
        ast::{
            Argument, ArrayExpression, AssignmentExpression, BindingPattern, CallExpression,
            Expression, JSXElementName, MemberExpression, Statement, VariableDeclarator,
        },
    },
    semantic::{Semantic, SymbolId},
    span::{GetSpan, Span},
    syntax::node::NodeId,
};

use super::function_abi::is_component_name;

/// JSX evaluated while preparing a value must remain a VNode until its consumer inserts it.
/// Follow ordinary invocations of named local render helpers as well as inline callbacks. The
/// callers of an exported function, or of one that is a value itself, stay unknown.
pub(super) fn insertion(semantic: &Semantic<'_>, jsx: NodeId) -> JsxInsertion {
    let stored = |observed| {
        if observed {
            JsxInsertion::Element
        } else {
            JsxInsertion::Later
        }
    };
    let nodes = semantic.nodes();
    let mut pending = vec![(jsx, false)];
    let mut seen = BTreeSet::new();
    let mut seen_functions = BTreeSet::new();
    let mut unknown_caller = false;
    while let Some((site, mut mixed)) = pending.pop() {
        if !seen.insert((site, mixed)) {
            continue;
        }
        let calls = pending.len();
        let mut slots = Vec::new();
        let mut callback = false;
        let mut method = false;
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
                        return stored(!only_used_as_child(semantic, binding, true, true));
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
                        let component = matches!(&var.id, BindingPattern::BindingIdentifier(id)
                            if is_component_name(Some(&id.name)));
                        unknown_caller |= method || callback && !component;
                        break;
                    }
                    let BindingPattern::BindingIdentifier(id) = &var.id else {
                        return JsxInsertion::Later;
                    };
                    let Some(binding) = id.symbol_id.get() else {
                        return JsxInsertion::Later;
                    };
                    if slots.is_empty() && immediately_returned(semantic, var, binding) {
                        // A helper may itself be invoked before the parent's insertion scope.
                        continue;
                    }
                    return stored(observes_dom(semantic, binding, &slots, false));
                }
                AstKind::AssignmentExpression(assignment) => {
                    if let Some(binding) = assigned_binding(semantic, assignment, &mut slots) {
                        return stored(observes_dom(semantic, binding, &slots, false));
                    }
                    unknown_caller |= method;
                    break;
                }
                AstKind::JSXExpressionContainer(_) | AstKind::JSXOpeningElement(_) => {
                    unknown_caller |= method;
                    break;
                }
                AstKind::ExportDefaultDeclaration(_) => break,
                AstKind::Program(_) => {
                    unknown_caller |= callback || method;
                    break;
                }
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
                Some(AstKind::CallExpression(call)) => {
                    if declared.is_some_and(|name| is_component(semantic, name)) {
                        break;
                    }
                    callback = true;
                    // The default value of a context is a value, whatever the name of the context.
                    method |= call.callee.is_specific_id("createContext");
                    continue;
                }
                Some(AstKind::ObjectProperty(property)) => {
                    let key = property.key.static_name();
                    method |= !key.is_some_and(|key| {
                        is_component_name(Some(&key)) || key.ends_with("omponent")
                    });
                    continue;
                }
                Some(AstKind::VariableDeclarator(var)) => match &var.id {
                    BindingPattern::BindingIdentifier(id) => id.symbol_id.get(),
                    _ => None,
                },
                _ => declared,
            };
            let mut aliases: Vec<_> = binding.into_iter().collect();
            unknown_caller |= aliases.is_empty() || is_exported(semantic, ancestor.id());
            while let Some(binding) = aliases.pop() {
                if !seen_functions.insert((binding, mixed)) {
                    continue;
                }
                // Setup runs a hook before it evaluates the JSX that contains the call.
                unknown_caller |= super::is_hook_name(semantic.scoping().symbol_name(binding));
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
                        _ => unknown_caller = true,
                    }
                }
            }
            break;
        }
        if mixed && pending.len() == calls {
            return JsxInsertion::Later;
        }
    }
    if unknown_caller {
        JsxInsertion::Caller
    } else {
        JsxInsertion::Direct
    }
}

fn is_component(semantic: &Semantic<'_>, function: SymbolId) -> bool {
    is_component_name(Some(semantic.scoping().symbol_name(function)))
}

fn is_exported(semantic: &Semantic<'_>, function: NodeId) -> bool {
    let nodes = semantic.nodes();
    let mut parents = nodes.ancestors(function);
    parents
        .find(|parent| {
            !matches!(
                parent.kind(),
                AstKind::VariableDeclarator(_) | AstKind::VariableDeclaration(_)
            )
        })
        .is_some_and(|parent| {
            matches!(
                parent.kind(),
                AstKind::ExportNamedDeclaration(_) | AstKind::ExportDefaultDeclaration(_)
            )
        })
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
/// The value is `true` for a call whose result is read as a DOM element.
pub(crate) fn prepared_calls(semantic: &Semantic<'_>) -> BTreeMap<(u32, u32), bool> {
    let mut sites = BTreeMap::new();
    let mut record = |expr: &Expression<'_>| {
        if let Expression::CallExpression(call) = expr.get_inner_expression()
            && module_callable(semantic, &call.callee)
        {
            sites.insert((call.span.start, call.span.end), false);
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
                            && only_used_as_child(semantic, id, false, false)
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
                    && only_used_as_child(semantic, binding, true, false) =>
            {
                for arg in args.iter().filter_map(Argument::as_expression) {
                    record(arg);
                }
            }
            _ => {}
        }
    }
    for node in semantic.nodes().iter() {
        if let AstKind::CallExpression(call) = node.kind() {
            if read_as_element(semantic, node.id(), call) {
                sites.insert((call.span.start, call.span.end), true);
            }
            if let Some(span) = child_array(semantic, node.id()) {
                sites.insert((span.start, span.end), false);
            }
            if spreads_into_component(semantic, node.id()) {
                sites.insert((call.span.start, call.span.end), false);
            }
        }
    }
    sites
}

/// JSX of an unknown function stays a VNode for a later insertion, unless its caller uses the
/// result like `const badge = makeBadge(); badge.classList.add('new')`.
fn read_as_element(semantic: &Semantic<'_>, site: NodeId, call: &CallExpression<'_>) -> bool {
    let nodes = semantic.nodes();
    // Neither the runtime nor the DOM returns JSX.
    let mut function = call.callee.get_inner_expression();
    if let Some(member) = function.as_member_expression() {
        if member_key(member).is_some_and(|key| is_element_method(&key)) {
            return false;
        }
        function = member.object().get_inner_expression();
    }
    while let Some(member) = function.as_member_expression() {
        function = member.object().get_inner_expression();
    }
    match function {
        Expression::Identifier(id) => {
            let Some(root) = super::identifier_symbol(semantic.scoping(), id) else {
                return false;
            };
            if is_runtime_import(semantic, semantic.symbol_declaration(root).id()) {
                return false;
            }
        }
        Expression::CallExpression(_) => {}
        _ => return false,
    }
    let mut span = call.span;
    let mut slots = Vec::new();
    for parent in nodes.ancestors(site) {
        match parent.kind() {
            AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::ObjectExpression(_) => {}
            AstKind::ConditionalExpression(branch) if branch.test.span() != span => {}
            AstKind::ArrayExpression(_) => slots.push(Slot::Item),
            AstKind::ObjectProperty(prop) if prop.value.span() == span => slots.push(
                Slot::Property(prop.key.static_name().map(|name| name.into_owned())),
            ),
            AstKind::VariableDeclarator(var) => {
                return var.id.get_binding_identifiers().iter().any(|id| {
                    id.symbol_id
                        .get()
                        .is_some_and(|binding| observes_dom(semantic, binding, &slots, true))
                });
            }
            AstKind::AssignmentExpression(assignment) if assignment.right.span() == span => {
                return assigned_binding(semantic, assignment, &mut slots)
                    .is_some_and(|binding| observes_dom(semantic, binding, &slots, true));
            }
            AstKind::CallExpression(call) => {
                return slots.is_empty()
                    && call
                        .callee
                        .as_member_expression()
                        .and_then(member_key)
                        .is_some_and(|key| is_element_method(&key));
            }
            AstKind::StaticMemberExpression(member) => {
                return slots.is_empty()
                    && is_element_use(semantic, parent.id(), &member.property.name);
            }
            _ => return false,
        }
        span = parent.kind().span();
    }
    false
}

/// The local that an assignment writes, or whose member it writes.
fn assigned_binding(
    semantic: &Semantic<'_>,
    assignment: &AssignmentExpression<'_>,
    slots: &mut Vec<Slot>,
) -> Option<SymbolId> {
    let mut target = super::assignment_target_member(&assignment.left);
    while let Some(member) = target {
        slots.push(Slot::Property(member_key(member)));
        target = member
            .object()
            .get_inner_expression()
            .as_member_expression();
    }
    super::assignment_target_symbol(semantic.scoping(), &assignment.left).map(|(symbol, _)| symbol)
}

/// Members that elements have and plain data hardly uses in the same way.
fn is_element_use(semantic: &Semantic<'_>, member: NodeId, name: &str) -> bool {
    let nodes = semantic.nodes();
    let span = nodes.get_node(member).kind().span();
    match nodes.parent_kind(member) {
        AstKind::CallExpression(call) if call.callee.span() == span => is_element_method(name),
        AstKind::AssignmentExpression(write) if write.left.span() == span => {
            name.starts_with("on")
                || matches!(
                    name,
                    "className"
                        | "hidden"
                        | "id"
                        | "innerHTML"
                        | "innerText"
                        | "tabIndex"
                        | "textContent"
                        | "title"
                )
        }
        parent if parent.as_member_expression_kind().is_some() => {
            matches!(name, "attributes" | "classList" | "dataset" | "style")
        }
        _ => matches!(
            name,
            "childNodes"
                | "classList"
                | "firstChild"
                | "firstElementChild"
                | "innerHTML"
                | "innerText"
                | "nodeName"
                | "nodeType"
                | "outerHTML"
                | "ownerDocument"
                | "parentElement"
                | "parentNode"
                | "tagName"
                | "textContent"
        ),
    }
}

fn is_element_method(name: &str) -> bool {
    matches!(
        name,
        "addEventListener"
            | "after"
            | "animate"
            | "append"
            | "appendChild"
            | "before"
            | "blur"
            | "click"
            | "cloneNode"
            | "closest"
            | "dispatchEvent"
            | "focus"
            | "getAttribute"
            | "getBoundingClientRect"
            | "getContext"
            | "hasAttribute"
            | "insertAdjacentElement"
            | "insertAdjacentHTML"
            | "insertBefore"
            | "matches"
            | "prepend"
            | "querySelector"
            | "querySelectorAll"
            | "removeAttribute"
            | "removeChild"
            | "removeEventListener"
            | "replaceChildren"
            | "replaceWith"
            | "scrollIntoView"
            | "setAttribute"
            | "toggleAttribute"
    )
}

/// The outermost array literal around a call that a JSX child contains or a function returns. The
/// call can be a render prop, and it runs before the items in front of it are inserted.
fn child_array(semantic: &Semantic<'_>, call: NodeId) -> Option<Span> {
    let nodes = semantic.nodes();
    let mut array: Option<&ArrayExpression<'_>> = None;
    for node in nodes.ancestors(call) {
        match node.kind() {
            AstKind::ArrayExpression(list) => array = Some(list),
            AstKind::JSXExpressionContainer(_) => {
                return array.map(|list| list.span).filter(|_| {
                    matches!(
                        nodes.parent_kind(node.id()),
                        AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                    )
                });
            }
            AstKind::ReturnStatement(_) | AstKind::ArrowFunctionExpression(_)
                if let Some(list) = array
                    && list.elements.iter().any(|item| {
                        item.as_expression()
                            .is_some_and(|item| item.get_inner_expression().is_jsx())
                    }) =>
            {
                return Some(list.span);
            }
            _ => {}
        }
    }
    None
}

/// Whether a spread hands the result of a call to a component, as in
/// `<Row {...{ icon: renderIcon(row) }} />`.
fn spreads_into_component(semantic: &Semantic<'_>, call: NodeId) -> bool {
    let nodes = semantic.nodes();
    for node in nodes.ancestors(call) {
        match node.kind() {
            AstKind::ObjectProperty(_)
            | AstKind::ObjectExpression(_)
            | AstKind::ArrayExpression(_)
            | AstKind::ConditionalExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_) => {}
            AstKind::JSXSpreadAttribute(_) => {
                return matches!(nodes.parent_kind(node.id()), AstKind::JSXOpeningElement(element)
                    if !matches!(element.name, JSXElementName::Identifier(_)));
            }
            _ => return false,
        }
    }
    false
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
            return !is_runtime_import(semantic, declaration.id());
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

fn is_runtime_import(semantic: &Semantic<'_>, declaration: NodeId) -> bool {
    semantic.nodes().ancestors(declaration).any(|node| {
        matches!(node.kind(), AstKind::ImportDeclaration(d) if d.source.value == "fict" || d.source.value.starts_with("fict/") || d.source.value.starts_with("@fictjs/runtime"))
    })
}

/// `props` also accepts values that a component gets to insert.
fn only_used_as_child(
    semantic: &Semantic<'_>,
    binding: SymbolId,
    array: bool,
    props: bool,
) -> bool {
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
                    AstKind::ConditionalExpression(_) if props => break,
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
                    AstKind::ArrayExpression(_)
                    | AstKind::ObjectExpression(_)
                    | AstKind::ObjectProperty(_)
                        if props =>
                    {
                        span = parent.kind().span();
                    }
                    AstKind::JSXExpressionContainer(_) | AstKind::JSXSpreadAttribute(_)
                        if props
                            || matches!(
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
// Container reads such as fields.length and slots.field may run before insertion. The result of a
// call can be plain data: for it, only what one does with elements counts, and a statement such as
// `highlight(badge)` when the value is inserted, too.
fn observes_dom(
    semantic: &Semantic<'_>,
    binding: SymbolId,
    slots: &[Slot],
    from_call: bool,
) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![(binding, slots.len())];
    let mut seen = BTreeSet::new();
    let mut handed_over = false;
    let mut inserted = false;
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
                    kind => {
                        let next = nodes.parent_kind(parent.id());
                        match kind {
                            AstKind::CallExpression(_) if remaining == 0 => {
                                handed_over |= matches!(next, AstKind::ExpressionStatement(_));
                            }
                            AstKind::JSXExpressionContainer(_) => {
                                inserted |= matches!(
                                    next,
                                    AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                                );
                            }
                            AstKind::ReturnStatement(_) => inserted = true,
                            _ => {}
                        }
                        break;
                    }
                };
                if remaining == 0 {
                    if !from_call
                        || key.is_some_and(|key| is_element_use(semantic, parent.id(), &key))
                    {
                        return true;
                    }
                    break;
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
    from_call && handed_over && inserted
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
