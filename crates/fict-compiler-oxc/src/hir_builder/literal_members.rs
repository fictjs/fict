//! Resolve a statically selected slot of a local literal whose contents cannot have changed.

use std::collections::{BTreeMap, BTreeSet};

use oxc::{
    ast::{AstKind, ast::*},
    ast_visit::Visit,
    semantic::{Semantic, SymbolId},
    span::{GetSpan, Span},
    syntax::node::NodeId,
};

use super::{identifier_symbol, static_from_entries_key_name};

pub(super) fn known_truthiness(expression: &Expression<'_>) -> Option<bool> {
    match expression.get_inner_expression() {
        Expression::BooleanLiteral(value) => Some(value.value),
        Expression::NullLiteral(_) => Some(false),
        Expression::StringLiteral(value) => Some(!value.value.is_empty()),
        Expression::NumericLiteral(value) => Some(value.value != 0.0),
        Expression::JSXElement(_)
        | Expression::JSXFragment(_)
        | Expression::ObjectExpression(_)
        | Expression::ArrayExpression(_) => Some(true),
        _ => None,
    }
}

/// Follow immutable boolean aliases without re-visiting a negation through a cycle.
pub(super) fn branch_truth<'a>(
    semantic: &Semantic<'a>,
    test: &Expression<'a>,
    input: Option<(SymbolId, bool)>,
) -> Option<bool> {
    let mut value = stored(semantic, test);
    let mut seen = BTreeSet::new();
    let mut invert = false;
    while let Expression::UnaryExpression(u) = value
        && u.operator == super::OxcUnaryOperator::LogicalNot
    {
        if !seen.insert(u.node_id.get()) {
            return None;
        }
        invert = !invert;
        value = stored(semantic, &u.argument);
    }
    let truth = known_truthiness(value).or_else(|| {
        let (symbol, truth) = input?;
        (identifier_symbol(semantic.scoping(), value.get_identifier_reference()?)? == symbol)
            .then_some(truth)
    })?;
    Some(invert != truth)
}

pub(super) fn getters(
    semantic: &Semantic<'_>,
    bindings: &BTreeMap<SymbolId, fict_hir::BindingId>,
    functions: &BTreeMap<(u32, u32), fict_hir::FunctionId>,
) -> fict_hir::LocalGetterMap {
    let mut getters = fict_hir::LocalGetterMap::new();
    let names: BTreeSet<_> = semantic
        .nodes()
        .iter()
        .filter_map(|node| match node.kind() {
            AstKind::ObjectProperty(p) if p.kind == PropertyKind::Get => p.key.static_name(),
            _ => None,
        })
        .collect();
    if names.is_empty() {
        return getters;
    }
    for node in semantic.nodes().iter() {
        let (receiver, key) = match node.kind() {
            AstKind::StaticMemberExpression(m) => (&m.object, m.property.name.to_string()),
            AstKind::ComputedMemberExpression(m) => {
                let Some(key) = static_from_entries_key_name(stored(semantic, &m.expression))
                else {
                    continue;
                };
                (&m.object, key)
            }
            _ => continue,
        };
        if !names.contains(key.as_str()) {
            continue;
        }
        let Some(mut path) = super::static_alias_source_path(semantic.scoping(), receiver) else {
            continue;
        };
        let super::StaticAliasRoot::Binding(symbol) = path.root else {
            continue;
        };
        let Some(&binding) = bindings.get(&symbol) else {
            continue;
        };
        path.properties.push(key.clone());
        if getters
            .get(&binding)
            .is_some_and(|paths| paths.contains_key(&path.properties))
        {
            continue;
        }
        if let Some(getter) = select(semantic, receiver, vec![key], PropertyKind::Get)
            && let Some(&id) = functions.get(&(getter.span().start, getter.span().end))
        {
            getters
                .entry(binding)
                .or_default()
                .insert(path.properties, id);
        }
    }
    getters
}

pub(super) fn value<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    expression: &'r Expression<'a>,
) -> Option<&'r Expression<'a>> {
    select(semantic, expression, Vec::new(), PropertyKind::Init)
}

pub(super) fn destructured_value<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    decl: &'r VariableDeclarator<'a>,
    symbol: SymbolId,
) -> Option<&'r Expression<'a>> {
    let path = binding_path(&decl.id, symbol)?;
    select(
        semantic,
        decl.init.as_ref()?,
        path.into_iter().rev().collect(),
        PropertyKind::Init,
    )
}

/// Only specialize calls through a literal slot. Ordinary lexical calls keep their binding host.
pub(super) fn callable_span(semantic: &Semantic<'_>, expression: &Expression<'_>) -> Option<Span> {
    let source = match expression.get_inner_expression() {
        Expression::Identifier(id) => {
            let symbol = identifier_symbol(semantic.scoping(), id)?;
            if semantic.scoping().symbol_is_mutated(symbol) {
                return None;
            }
            let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind()
            else {
                return None;
            };
            if matches!(decl.id, BindingPattern::BindingIdentifier(_)) {
                return None;
            }
            destructured_value(semantic, decl, symbol)?
        }
        member if member.is_member_expression() => value(semantic, member)?,
        _ => return None,
    };
    Some(local_function(semantic, source)?.span())
}

pub(super) fn local_function<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
) -> Option<AstKind<'a>> {
    resolve_function(semantic, source, false)
}

/// Allow stable member slots at the call site. Slot validation itself uses
/// local_function, which never recursively attempts another slot proof.
pub(super) fn callable<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
) -> Option<AstKind<'a>> {
    resolve_function(semantic, source, true)
}

/// The function that `callee` may name through slots, patterns and results of local factories.
/// It is enough to detect effects, but it does not prove that a slot still holds the function.
pub(super) fn possible_function<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    callee: &'r Expression<'a>,
) -> Option<AstKind<'a>> {
    if let Some(function) = callable(semantic, callee) {
        return Some(function);
    }
    let mut keys = Vec::new();
    let mut factories = BTreeSet::new();
    let mut root = callee;
    loop {
        root = base(semantic, root, &mut keys, &mut BTreeMap::new())?;
        let source = match root {
            Expression::CallExpression(call) if factories.insert(call.node_id.get()) => {
                root = returned(semantic, &call.callee)?;
                continue;
            }
            _ if keys.is_empty() => root,
            _ => lookup(semantic, root, keys, PropertyKind::Init, false)?,
        };
        return local_function(semantic, source);
    }
}

/// Identify a stored function result without executing the factory again.
/// Branching exits and suspended bodies do not establish a single return value.
pub(super) fn returned<'a>(
    semantic: &Semantic<'a>,
    function: &Expression<'a>,
) -> Option<&'a Expression<'a>> {
    return_expression(local_function(semantic, function)?)
}

pub(super) fn return_expression(function: AstKind<'_>) -> Option<&Expression<'_>> {
    let (body, implicit) = match function {
        AstKind::ArrowFunctionExpression(f) if !f.r#async => (&*f.body, f.expression),
        AstKind::Function(f) if !f.r#async && !f.generator => (f.body.as_deref()?, false),
        _ => return None,
    };
    let (last, prefix) = body.statements.split_last()?;
    if !prefix.iter().all(|s| {
        matches!(
            s,
            Statement::VariableDeclaration(_)
                | Statement::ExpressionStatement(_)
                | Statement::FunctionDeclaration(_)
        )
    }) {
        return None;
    }
    match last {
        Statement::ReturnStatement(s) => s.argument.as_ref(),
        Statement::ExpressionStatement(s) if implicit => Some(&s.expression),
        _ => None,
    }
}

/// A caller may invoke the result of any reachable return. Only collect
/// exits from this body, never from a nested declaration or lazy expression.
pub(super) fn results<'a>(
    semantic: &Semantic<'a>,
    function: &Expression<'a>,
) -> Vec<&'a Expression<'a>> {
    local_function(semantic, function).map_or_else(Vec::new, results_of)
}

/// The expressions that the function `function` can return.
pub(super) fn results_of(function: AstKind<'_>) -> Vec<&Expression<'_>> {
    if let Some(value) = return_expression(function) {
        return vec![value];
    }
    struct Exits<'a>(Vec<&'a Expression<'a>>);
    impl<'a> Visit<'a> for Exits<'a> {
        fn visit_return_statement(&mut self, s: &ReturnStatement<'a>) {
            if let Some(value) = &s.argument {
                self.0.push(self.alloc(value));
            }
        }
        fn visit_expression(&mut self, _: &Expression<'a>) {}
        fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
    }
    let mut exits = Exits(Vec::new());
    if let Some((_, body)) = super::invocation::synchronous(function) {
        exits.visit_function_body(body);
    }
    exits.0
}

fn resolve_function<'a>(
    semantic: &Semantic<'a>,
    mut source: &Expression<'a>,
    slots: bool,
) -> Option<AstKind<'a>> {
    let mut seen = BTreeSet::new();
    let mut members = BTreeSet::new();
    loop {
        match source.get_inner_expression() {
            expression @ (Expression::FunctionExpression(_)
            | Expression::ArrowFunctionExpression(_)) => {
                return Some(semantic.nodes().get_node(expression.node_id()).kind());
            }
            Expression::Identifier(id) => {
                let binding = identifier_symbol(semantic.scoping(), id)?;
                if !seen.insert(binding) || semantic.scoping().symbol_is_mutated(binding) {
                    return None;
                }
                match semantic.symbol_declaration(binding).kind() {
                    AstKind::Function(f) => return Some(AstKind::Function(f)),
                    AstKind::VariableDeclarator(decl)
                        if matches!(decl.id, BindingPattern::BindingIdentifier(_)) =>
                    {
                        source = decl.init.as_ref()?
                    }
                    AstKind::VariableDeclarator(decl) if slots => {
                        source = destructured_value(semantic, decl, binding)?;
                    }
                    _ => return None,
                }
            }
            Expression::CallExpression(call) if slots && members.insert(call.node_id.get()) => {
                source = match call.callee.get_member_expr() {
                    Some(m) if m.static_property_name() == Some("bind") => m.object(),
                    _ => returned(semantic, &call.callee)?,
                };
            }
            member
                if slots && member.is_member_expression() && members.insert(member.node_id()) =>
            {
                source = value(semantic, member).or_else(|| {
                    returned(
                        semantic,
                        select(semantic, member, Vec::new(), PropertyKind::Get)?,
                    )
                })?;
            }
            _ => return None,
        }
    }
}

fn select<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    expression: &'r Expression<'a>,
    keys: Vec<String>,
    kind: PropertyKind,
) -> Option<&'r Expression<'a>> {
    lookup(semantic, expression, keys, kind, true)
}

/// Follow stored aliases without re-evaluating the initializer.
pub(super) fn stored<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    mut expr: &'r Expression<'a>,
) -> &'r Expression<'a> {
    let mut seen = BTreeSet::new();
    while let Expression::Identifier(id) = expr.get_inner_expression()
        && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
        && seen.insert(symbol)
        && !semantic.scoping().symbol_is_mutated(symbol)
        && let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind()
        && matches!(d.id, BindingPattern::BindingIdentifier(_))
        && let Some(init) = &d.init
    {
        expr = init;
    }
    expr.get_inner_expression()
}

pub(super) fn copied_getters<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    expr: &'r Expression<'a>,
) -> Vec<&'r Expression<'a>> {
    let mut getters = Vec::new();
    let source = lookup(semantic, expr, Vec::new(), PropertyKind::Init, false).unwrap_or(expr);
    if let Expression::ObjectExpression(object) = stored(semantic, source) {
        let mut keys = BTreeSet::new();
        for entry in object.properties.iter().rev() {
            if let ObjectPropertyKind::ObjectProperty(p) = entry
                && p.kind != PropertyKind::Set
                && p.key.static_name().is_none_or(|key| keys.insert(key))
                && p.kind == PropertyKind::Get
            {
                getters.push(&p.value);
            }
        }
    }
    getters
}

pub(super) fn reflected<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    call: &'r CallExpression<'a>,
) -> Option<(&'r Expression<'a>, String)> {
    let callee = stored(semantic, &call.callee);
    let path = super::static_alias_source_path(semantic.scoping(), callee)?;
    if !matches!(&path.root,super::StaticAliasRoot::UnresolvedGlobal(root) if root=="Reflect")
        || path.properties != ["get"]
    {
        return None;
    }
    let source = call.arguments.first()?.as_expression()?;
    let key = stored(semantic, call.arguments.get(1)?.as_expression()?);
    Some((source, static_from_entries_key_name(key)?))
}

/// Each alias has exactly one use, so there is no other occurrence on
/// which the receiver could have escaped or the slot could have changed.
pub(super) fn single_use(semantic: &Semantic<'_>, source: &Expression<'_>) -> bool {
    let mut bindings = BTreeMap::new();
    let mut path = Vec::new();
    base(semantic, source, &mut path, &mut bindings).is_some()
        && path.is_empty()
        && bindings
            .keys()
            .all(|&id| semantic.symbol_references(id).count() == 1)
}

pub(super) enum Slot<'r, 'a> {
    Receiver(&'r Expression<'a>),
    Field(&'r ObjectProperty<'a>),
}

/// Push candidate definitions in source order. Popping the stack checks the
/// last writer first. An unrelated property does not hide an earlier method.
pub(super) fn copy_sources<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    source: &'r Expression<'a>,
    key: &str,
    pending: &mut Vec<Slot<'r, 'a>>,
) -> bool {
    match stored(semantic, source) {
        Expression::ObjectExpression(obj)
            if obj
                .properties
                .iter()
                .any(|p| matches!(p, ObjectPropertyKind::SpreadProperty(_))) =>
        {
            for entry in &obj.properties {
                match entry {
                    ObjectPropertyKind::SpreadProperty(s) => {
                        pending.push(Slot::Receiver(&s.argument))
                    }
                    ObjectPropertyKind::ObjectProperty(p)
                        if p.key.static_name().as_deref() == Some(key)
                            && p.kind != PropertyKind::Set =>
                    {
                        pending.push(Slot::Field(p));
                    }
                    _ => {}
                }
            }
        }
        Expression::CallExpression(call)
            if let Some(dest) = call.arguments.first().and_then(Argument::as_expression)
                && matches!(dest.get_inner_expression(), Expression::ObjectExpression(_))
                && let Some(path) = super::static_alias_source_path(
                    semantic.scoping(),
                    stored(semantic, &call.callee),
                )
                && matches!(&path.root, super::StaticAliasRoot::UnresolvedGlobal(root) if root == "Object")
                && path.properties == ["assign"] =>
        {
            pending.extend(
                call.arguments
                    .iter()
                    .filter_map(Argument::as_expression)
                    .map(Slot::Receiver),
            );
        }
        _ => return false,
    }
    true
}

pub(super) fn invoked_slot<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    value: &'r Expression<'a>,
) -> Option<(&'r Expression<'a>, String)> {
    if let Some(member) = value.get_member_expr() {
        return Some((member.object(), member_key(semantic, member)?));
    }
    if let Expression::CallExpression(call) = value {
        return reflected(semantic, call);
    }
    let symbol = identifier_symbol(semantic.scoping(), value.get_identifier_reference()?)?;
    if !semantic.scoping().symbol_is_mutated(symbol)
        && let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind()
        && let [key] = binding_path(&d.id, symbol)?.as_slice()
    {
        return Some((d.init.as_ref()?, key.clone()));
    }
    None
}

pub(super) fn access<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    member: &'r MemberExpression<'a>,
    kind: PropertyKind,
) -> Option<&'r Expression<'a>> {
    let key = member_key(semantic, member)?;
    possible_member(semantic, member.object(), &key, kind)
}

pub(super) fn member_key<'a>(
    semantic: &Semantic<'a>,
    member: &MemberExpression<'a>,
) -> Option<String> {
    match member {
        MemberExpression::ComputedMemberExpression(m) => {
            static_from_entries_key_name(stored(semantic, &m.expression))
        }
        _ => member.static_property_name().map(str::to_owned),
    }
}

pub(super) type Replacements<'a> = (Vec<&'a Expression<'a>>, bool);

pub(super) fn replacements<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
    key: &str,
) -> Replacements<'a> {
    if let Some(i) = array_index(key)
        && let Some(mut array) = projected_array(semantic, source, true)
    {
        return (
            array
                .slots
                .remove(&i)
                .into_iter()
                .flatten()
                .flatten()
                .collect(),
            true,
        );
    }
    let (mut values, mut replaced) = Replacements::default();
    for (_, definite, _, write) in writes_to_slots(semantic, source, Some(key)) {
        if let Write::Value(value) = write {
            if definite {
                values.clear();
                replaced = true;
            }
            values.push(value);
        }
    }
    (values, replaced)
}

type Edit<'a> = (u32, bool, String, Write<'a>);
type Copies<'a> = BTreeMap<NodeId, ArrayState<'a>>;
type Alternatives<'a> = Vec<Option<&'a Expression<'a>>>;

// Missing keys are holes. A present key can carry an explicit undefined,
// and an array can retain trailing holes after its last occupied index.
#[derive(Clone, Default)]
pub(super) struct ArrayState<'a> {
    pub len: usize,
    pub widths: BTreeSet<usize>,
    pub slots: BTreeMap<usize, Alternatives<'a>>,
}

/// Keep sparse assignments sparse. A large numeric key must never determine
/// the amount of memory allocated while inspecting a literal array.
pub(super) fn array_writes<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
) -> Option<ArrayState<'a>> {
    projected_array(semantic, source, false)
}

// An empty iteration proof must account for every reference. Restrict replay
// to straight-line, statically sized edits on a single unescaped literal.
pub(super) fn isolated_edit_count<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
    holes: bool,
) -> Option<usize> {
    use super::{StaticHookAliasCollector as Static, invocation::owner};
    let id = source.get_identifier_reference()?;
    let symbol = identifier_symbol(semantic.scoping(), id)?;
    let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind() else {
        return None;
    };
    let Expression::ArrayExpression(array) = d.init.as_ref()?.get_inner_expression() else {
        return None;
    };
    let home = owner(semantic, id.node_id.get())?;
    if !matches!(d.id, BindingPattern::BindingIdentifier(_))
        || d.kind != VariableDeclarationKind::Const
        || owner(semantic, d.node_id.get()) != Some(home)
        || array
            .elements
            .iter()
            .any(|e| matches!(e, ArrayExpressionElement::SpreadElement(_)))
    {
        return None;
    }
    let mut writes = Vec::new();
    for r in semantic.symbol_references(symbol) {
        if r.node_id() == id.node_id.get() {
            continue;
        }
        let (node, key, action) = slot_write(semantic, r.node_id(), None)?;
        let span = semantic.nodes().get_node(node).kind().span();
        if span.end > source.span().start
            || !unconditional(semantic, node)
            || owner(semantic, node) != Some(home)
        {
            return None;
        }
        match action {
            Write::Delete => return None,
            Write::Value(rhs) if key == "length" => {
                Static::static_array_length(stored(semantic, rhs))?;
            }
            Write::Value(_) => {
                array_index(&key)?;
            }
            Write::Method(c) => {
                if c.arguments.iter().any(Argument::is_spread)
                    || !matches!(
                        key.as_str(),
                        "push" | "pop" | "shift" | "unshift" | "reverse" | "splice"
                    )
                {
                    return None;
                }
                if key == "splice" {
                    for bound in c.arguments.iter().take(2) {
                        Static::static_array_integer(stored(semantic, bound.as_expression()?))?;
                    }
                }
            }
        }
        writes.push((span.start, true, key, action));
    }
    writes.sort_by_key(|w| w.0);
    let result = mutated_array(semantic, array, writes, &Copies::new());
    Some(if holes {
        result.len
    } else {
        result.slots.len()
    })
}

fn projected_array<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
    indexed: bool,
) -> Option<ArrayState<'a>> {
    // A spread takes its snapshot before later writes to the source. Walk
    // dependencies in postorder by occurrence, never by binding. The same
    // array can be copied at several different points in the program.
    enum Step<'r, 'a> {
        Read(&'r Expression<'a>),
        Replay(
            NodeId,
            &'a ArrayExpression<'a>,
            Vec<Edit<'a>>,
            Vec<&'a Expression<'a>>,
        ),
    }
    let root = source.node_id();
    let mut unknown = BTreeSet::new();
    let mut copies = Copies::new();
    let mut seen = BTreeSet::new();
    let mut pending = vec![Step::Read(source)];
    while let Some(step) = pending.pop() {
        let source = match step {
            Step::Read(e) => e,
            Step::Replay(id, array, writes, inputs) => {
                // An ordinary literal lookup cannot walk past a spread.
                // Only treat its offsets as fixed if all inputs are known.
                if inputs.iter().any(|e| unknown.contains(&e.node_id())) {
                    unknown.insert(id);
                }
                if (indexed && id == root && !unknown.contains(&id))
                    || !writes.is_empty()
                    || inputs.iter().any(|e| copies.contains_key(&e.node_id()))
                {
                    let state = mutated_array(semantic, array, writes, &copies);
                    copies.insert(id, state);
                }
                continue;
            }
        };
        let id = source.node_id();
        if !seen.insert(id) {
            continue;
        }
        let Expression::ArrayExpression(a) = stored(semantic, source) else {
            unknown.insert(id);
            continue;
        };
        let AstKind::ArrayExpression(array) = semantic.nodes().get_node(a.node_id.get()).kind()
        else {
            continue;
        };
        let writes = writes_to_slots(semantic, source, None);
        let mut inputs = array
            .elements
            .iter()
            .filter_map(|e| match e {
                ArrayExpressionElement::SpreadElement(s) => Some(&s.argument),
                _ => None,
            })
            .collect::<Vec<_>>();
        for (_, _, _, action) in &writes {
            if let Write::Method(call) = action {
                inputs.extend(call.arguments.iter().filter_map(|arg| match arg {
                    Argument::SpreadElement(s)
                        if stored(semantic, &s.argument).node_id() != array.node_id.get() =>
                    {
                        Some(&s.argument)
                    }
                    _ => None,
                }));
            }
        }
        if !inputs.is_empty() || !writes.is_empty() {
            pending.push(Step::Replay(id, array, writes, inputs.clone()));
            pending.extend(inputs.into_iter().map(Step::Read));
        }
    }
    copies.remove(&root)
}

pub(super) fn array_index(key: &str) -> Option<usize> {
    let i = key.parse::<u32>().ok()?;
    (i != u32::MAX && i.to_string() == key).then_some(i as usize)
}

pub(super) fn receiver_id(semantic: &Semantic<'_>, source: &Expression<'_>) -> Option<NodeId> {
    let value = stored(semantic, source);
    let object = if let Some((parent, key)) = invoked_slot(semantic, value) {
        let (values, replaced) = replacements(semantic, parent, &key);
        match (values.as_slice(), replaced) {
            ([v], true) => *v,
            ([], false) => possible_member(semantic, parent, &key, PropertyKind::Init)?,
            _ => return None,
        }
    } else {
        value
    };
    let Expression::ObjectExpression(o) = stored(semantic, object) else {
        return None;
    };
    Some(o.node_id.get())
}

/// Walk up exactly the wrappers erased by Expression::get_inner_expression.
pub(super) fn transparent(kind: AstKind<'_>) -> bool {
    matches!(
        kind,
        AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSInstantiationExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::TSTypeAssertion(_)
    )
}

pub(super) fn outer<'a>(semantic: &Semantic<'a>, mut node: NodeId) -> (NodeId, AstKind<'a>) {
    let nodes = semantic.nodes();
    while transparent(nodes.parent_kind(node)) {
        node = nodes.parent_id(node);
    }
    (node, nodes.parent_kind(node))
}

/// A node is a direct assignment target only when the entire left side
/// reduces to it. A receiver or computed key is still a read.
pub(super) fn assignment<'a>(
    semantic: &Semantic<'a>,
    node: NodeId,
) -> Option<&'a AssignmentExpression<'a>> {
    let (target, AstKind::AssignmentExpression(a)) = outer(semantic, node) else {
        return None;
    };
    (a.left.span() == semantic.nodes().get_node(target).kind().span()).then_some(a)
}

pub(super) fn unconditional(semantic: &Semantic<'_>, node: NodeId) -> bool {
    let (_, stmt) = outer(semantic, node);
    matches!(stmt, AstKind::ExpressionStatement(_))
        && matches!(
            semantic.nodes().parent_kind(stmt.node_id()),
            AstKind::FunctionBody(_) | AstKind::Program(_)
        )
}

/// Direct invocations and candidate synchronous callback sites, including
/// immutable function aliases. Callers check whether an iteration is empty.
pub(super) fn local_calls<'a>(
    semantic: &Semantic<'a>,
    function: NodeId,
) -> Vec<(&'a CallExpression<'a>, Option<usize>)> {
    let nodes = semantic.nodes();
    let mut pending = vec![function];
    let mut seen = BTreeSet::new();
    let mut calls = Vec::new();
    while let Some(id) = pending.pop() {
        if !seen.insert(id) {
            continue;
        }
        let (current, parent) = outer(semantic, id);
        let binding = match (nodes.get_node(id).kind(), parent) {
            (AstKind::Function(f), _) if f.is_declaration() => f.id.as_ref(),
            (_, AstKind::VariableDeclarator(d))
                if d.init.as_ref().is_some_and(|v| v.node_id() == current) =>
            {
                d.id.get_binding_identifier()
            }
            (_, AstKind::CallExpression(c)) => {
                if c.callee.node_id() == current {
                    calls.push((c, None));
                } else if let Some(method) = c
                    .callee
                    .get_member_expr()
                    .and_then(MemberExpression::static_property_name)
                {
                    let i = usize::from(method == "from");
                    if (i == 1
                        || super::invocation::ARRAY_CALLBACK_METHODS.contains(&method)
                        || method == "sort")
                        && c.arguments.get(i).is_some_and(|a| a.node_id() == current)
                    {
                        calls.push((c, Some(i)));
                    }
                }
                None
            }
            _ => None,
        };
        if let Some(binding) = binding
            && !semantic.scoping().symbol_is_mutated(binding.symbol_id())
        {
            pending.extend(
                semantic
                    .symbol_references(binding.symbol_id())
                    .filter(|r| r.is_read())
                    .map(|r| r.node_id()),
            );
        }
    }
    calls
}

/// Find writes that can reach a member read. A straight-line assignment kills
/// the previous value only if it precedes every use of a deferred reader.
fn writes_to_slots<'a>(
    semantic: &Semantic<'a>,
    source: &Expression<'a>,
    key: Option<&str>,
) -> Vec<Edit<'a>> {
    let mut bindings = BTreeMap::new();
    if !matches!(source.get_inner_expression(), Expression::Identifier(_)) {
        return Vec::new();
    }
    match base(semantic, source, &mut Vec::new(), &mut bindings) {
        Some(Expression::ObjectExpression(_)) if key.is_some() => (),
        Some(Expression::ArrayExpression(_)) => (),
        _ => return Vec::new(),
    }
    let nodes = semantic.nodes();
    let mut writes = Vec::new();
    let mut pending: Vec<_> = bindings
        .into_iter()
        .filter_map(|(symbol, depth)| (depth == 0).then_some(symbol))
        .filter(|&symbol| semantic.symbol_references(symbol).nth(1).is_some())
        .collect();
    let mut seen = BTreeSet::new();
    while let Some(symbol) = pending.pop() {
        if !seen.insert(symbol) {
            continue;
        }
        let home = super::invocation::owner(semantic, semantic.symbol_declaration(symbol).id());
        let positions = |node: NodeId| {
            let mut pending = vec![node];
            let mut sites = BTreeSet::new();
            let mut seen = BTreeSet::new();
            while let Some(at) = pending.pop() {
                if let Some(helper) =
                    super::invocation::owner(semantic, at).filter(|&f| Some(f) != home)
                {
                    if !seen.insert(helper) {
                        continue;
                    }
                    let calls = local_calls(semantic, helper);
                    if !calls.is_empty()
                        || matches!(nodes.parent_kind(helper), AstKind::VariableDeclarator(_))
                        || matches!(nodes.get_node(helper).kind(),AstKind::Function(f) if f.is_declaration())
                    {
                        pending.extend(calls.into_iter().map(|(c, _)| c.node_id.get()));
                        continue;
                    }
                }
                sites.insert(nodes.get_node(at).kind().span().start);
            }
            sites
        };
        let reads = positions(source.node_id());
        let (Some(&first), Some(&last)) = (reads.iter().min(), reads.iter().max()) else {
            continue;
        };
        for r in semantic.symbol_references(symbol) {
            let (reference, parent) = outer(semantic, r.node_id());
            if let AstKind::VariableDeclarator(d) = parent
                && let Some(id) = d.id.get_binding_identifier()
                && d.init
                    .as_ref()
                    .is_some_and(|init| init.node_id() == reference)
                && !semantic.scoping().symbol_is_mutated(id.symbol_id())
            {
                pending.push(id.symbol_id());
            }
            let Some((node, name, value)) = slot_write(semantic, reference, key) else {
                continue;
            };
            // In a.push(...a), the argument observes the pre-call contents.
            if nodes
                .get_node(node)
                .kind()
                .span()
                .contains_inclusive(source.span())
            {
                continue;
            }
            let straight =
                unconditional(semantic, node) && super::invocation::owner(semantic, node) == home;
            for pos in positions(node).into_iter().filter(|&pos| pos < last) {
                writes.push((pos, straight && pos < first, name.clone(), value));
            }
        }
    }
    writes.sort_by_key(|w| w.0);
    writes
}

pub(super) fn global_method(
    semantic: &Semantic<'_>,
    aliases: &super::StaticHookAliases,
    c: &CallExpression<'_>,
) -> Option<(String, String)> {
    let path = super::static_alias_source_path(semantic.scoping(), &c.callee)?;
    let resolved = aliases.resolve(&path);
    if !aliases.path_is_intact(&path) || !aliases.path_is_intact(&resolved) {
        return None;
    }
    let (super::StaticAliasRoot::UnresolvedGlobal(g), [k]) =
        (resolved.root, resolved.properties.as_slice())
    else {
        return None;
    };
    Some((g, k.clone()))
}

pub(super) fn descriptors<'a>(
    semantic: &Semantic<'a>,
    c: &'a CallExpression<'a>,
    global: &str,
    method: &str,
) -> Option<Vec<(String, &'a Expression<'a>)>> {
    let arg = |i: usize| c.arguments.get(i)?.as_expression();
    let mut descriptors = Vec::new();
    match (global, method) {
        ("Object" | "Reflect", "defineProperty") => {
            let key = static_from_entries_key_name(stored(semantic, arg(1)?))?;
            descriptors.push((key, arg(2)?));
        }
        ("Object", "defineProperties") => {
            let Expression::ObjectExpression(o) = stored(semantic, arg(1)?) else {
                return None;
            };
            for entry in &o.properties {
                if let ObjectPropertyKind::ObjectProperty(p) = entry
                    && let Some(key) = p.key.static_name()
                {
                    descriptors.push((key.into_owned(), &p.value));
                }
            }
        }
        _ => return None,
    }
    Some(descriptors)
}

#[derive(Clone, Copy)]
enum Write<'a> {
    Delete,
    Value(&'a Expression<'a>),
    Method(&'a CallExpression<'a>),
}

fn slot_write<'a>(
    semantic: &Semantic<'a>,
    reference: NodeId,
    key: Option<&str>,
) -> Option<(NodeId, String, Write<'a>)> {
    let (reference, member) = outer(semantic, reference);
    let parent = member.node_id();
    let name = match member {
        AstKind::CallExpression(c) => {
            let path =
                super::static_alias_source_path(semantic.scoping(), stored(semantic, &c.callee))?;
            let (super::StaticAliasRoot::UnresolvedGlobal(global), [method]) =
                (&path.root, path.properties.as_slice())
            else {
                return None;
            };
            let set = global == "Reflect" && method == "set";
            let receiver = if set && c.arguments.len() >= 4 { 3 } else { 0 };
            if c.arguments.get(receiver)?.as_expression()?.node_id() != reference {
                return None;
            }
            if global != "Object" || method != "assign" {
                if key.is_some() {
                    return None;
                }
                return match (global.as_str(), method.as_str()) {
                    ("Reflect", "set" | "deleteProperty")
                    | ("Object" | "Reflect", "defineProperty")
                    | ("Object", "defineProperties" | "freeze" | "seal" | "preventExtensions") => {
                        Some((parent, method.clone(), Write::Method(c)))
                    }
                    _ => None,
                };
            }
            let Some(key) = key else {
                return Some((parent, "assign".into(), Write::Method(c)));
            };
            let value = c
                .arguments
                .iter()
                .skip(1)
                .rev()
                .filter_map(Argument::as_expression)
                .find_map(|source| possible_member(semantic, source, key, PropertyKind::Init))?;
            return Some((parent, key.to_string(), Write::Value(value)));
        }
        AstKind::StaticMemberExpression(m) => m.property.name.to_string(),
        AstKind::ComputedMemberExpression(m) => {
            static_from_entries_key_name(stored(semantic, &m.expression))?
        }
        _ => return None,
    };
    let (access, usage) = outer(semantic, parent);
    if key.is_none()
        && matches!(
            name.as_str(),
            "push" | "unshift" | "splice" | "pop" | "shift" | "fill" | "reverse" | "copyWithin"
        )
        && let AstKind::CallExpression(c) = usage
        && c.callee.node_id() == access
    {
        return Some((c.node_id.get(), name, Write::Method(c)));
    }
    if key.is_none()
        && let AstKind::UnaryExpression(u) = usage
        && u.operator == oxc::syntax::operator::UnaryOperator::Delete
    {
        return Some((u.node_id.get(), name, Write::Delete));
    }
    let AstKind::AssignmentExpression(a) = usage else {
        return None;
    };
    (key.is_none_or(|key| name == key)
        && a.left.span() == semantic.nodes().get_node(access).kind().span()
        && a.operator == oxc::syntax::operator::AssignmentOperator::Assign)
        .then_some((a.node_id.get(), name, Write::Value(&a.right)))
}

// Only statically resolved entries can prove which array properties Object.assign
// writes. Within each source JavaScript enumerates indices before length.
pub(super) fn assigned_indices<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    call: &'r CallExpression<'a>,
) -> Option<Vec<(String, &'r Expression<'a>)>> {
    let mut writes = Vec::new();
    for arg in call.arguments.iter().skip(1) {
        let source = arg.as_expression()?;
        if !single_use(semantic, source) {
            return None;
        }
        match stored(semantic, source) {
            Expression::ArrayExpression(a) => {
                for (i, entry) in a.elements.iter().enumerate() {
                    if !matches!(entry, ArrayExpressionElement::Elision(_)) {
                        writes.push((i.to_string(), entry.as_expression()?));
                    }
                }
            }
            Expression::ObjectExpression(o) => {
                let mut length = None;
                for entry in &o.properties {
                    let ObjectPropertyKind::ObjectProperty(p) = entry else {
                        return None;
                    };
                    let rhs = match p.kind {
                        PropertyKind::Init => &p.value,
                        PropertyKind::Get => returned(semantic, &p.value)?,
                        _ => return None,
                    };
                    let key = p.key.static_name()?;
                    if key == "length" {
                        super::StaticHookAliasCollector::static_array_length(stored(
                            semantic, rhs,
                        ))?;
                        length = Some((key.into_owned(), rhs));
                    } else {
                        array_index(&key)?;
                        writes.push((key.into_owned(), rhs));
                    }
                }
                writes.extend(length);
            }
            _ => return None,
        }
    }
    Some(writes)
}

pub(super) fn sets_array_length(semantic: &Semantic<'_>, node: NodeId) -> bool {
    matches!(slot_write(semantic, node, None), Some((_, key, Write::Value(rhs))) if
        key == "length" && super::StaticHookAliasCollector::static_array_length(stored(semantic, rhs)).is_some())
}

/// Replay local array edits in source order. Keep the original alternatives
/// across branches, and remove old slots only for unconditional operations.
fn mutated_array<'a>(
    semantic: &Semantic<'a>,
    array: &'a ArrayExpression<'a>,
    writes: Vec<Edit<'a>>,
    copies: &Copies<'a>,
) -> ArrayState<'a> {
    let mut state = ArrayState::default();
    for item in &array.elements {
        if let ArrayExpressionElement::SpreadElement(s) = item {
            state.spread(semantic, &s.argument, copies);
        } else {
            if let Some(value) = item.as_expression() {
                state.slots.insert(state.len, vec![Some(value)]);
            }
            state.resize(|n| n + 1);
        }
    }
    let mut restricted = false;
    for (_, definite, key, write) in writes {
        // Reflect can fail without throwing after a descriptor change.
        // Preserve the prior contents if the target might be read-only.
        let fallible = restricted
            && matches!(write, Write::Method(_))
            && matches!(key.as_str(), "set" | "deleteProperty" | "defineProperty");
        let before = (!definite || fallible).then(|| state.clone());
        restricted |= matches!(write, Write::Method(_))
            && matches!(
                key.as_str(),
                "defineProperty" | "defineProperties" | "freeze" | "seal" | "preventExtensions"
            );
        state.apply(semantic, array.node_id.get(), &key, write, copies);
        if let Some(before) = before {
            let written_len = state.len;
            state.widths.extend(before.widths);
            state.widths.insert(state.len.min(before.len));
            state.len = state.len.max(before.len);
            state.widths.remove(&state.len);
            // Repeated edits can reach the same expression along many paths.
            // Retain each alternative only once at a given position.
            // A conditional insertion can fill a hole without changing
            // the width. The path without the write still evaluates a default.
            for (i, values) in state.slots.range_mut(..before.len) {
                if !before.slots.contains_key(i) && !values.iter().any(Option::is_none) {
                    values.push(None);
                }
            }
            for (i, old) in before.slots {
                // A shorter spread supplies fewer arguments, not undefined
                // arguments. Its trailing positions are handled by widths.
                let current = state.slots.entry(i).or_insert_with(|| {
                    if i < written_len {
                        vec![None]
                    } else {
                        Vec::new()
                    }
                });
                current.extend(old);
                current.sort_unstable_by_key(|v| v.map(Expression::node_id));
                current.dedup_by_key(|v| v.map(Expression::node_id));
            }
        }
    }
    state
}

impl<'a> ArrayState<'a> {
    fn resize(&mut self, change: impl Fn(usize) -> usize) {
        self.len = change(self.len);
        if !self.widths.is_empty() {
            self.widths = self
                .widths
                .iter()
                .copied()
                .map(change)
                .filter(|&w| w != self.len)
                .take(super::MAX_PRECISE_ARRAY_PROVENANCE_SLOTS)
                .collect();
        }
    }

    fn spread(&mut self, semantic: &Semantic<'a>, input: &'a Expression<'a>, copies: &Copies<'a>) {
        let Some(source) = copies.get(&input.node_id()) else {
            for item in super::invocation::array_values(semantic, input, true, usize::MAX)
                .unwrap_or_else(|| vec![None])
            {
                self.slots.insert(self.len, vec![item]);
                self.resize(|n| n + 1);
            }
            return;
        };
        self.copy_from(source);
    }

    fn copy_from(&mut self, source: &Self) {
        // Holes become explicit undefined entries. Above the precision limit
        // keep the true indices of distinct values without materializing an
        // arbitrary sparse length or doubling repeated copies indefinitely.
        let limit = source.len.min(super::MAX_PRECISE_ARRAY_PROVENANCE_SLOTS);
        for i in 0..limit {
            self.slots.insert(
                self.len + i,
                source.slots.get(&i).cloned().unwrap_or_else(|| vec![None]),
            );
        }
        let mut seen = BTreeSet::new();
        for (&i, values) in source.slots.range(limit..) {
            if i >= u32::MAX as usize {
                break;
            }
            if i + 1 == source.len
                || values
                    .iter()
                    .any(|v| seen.insert(v.map(Expression::node_id)))
            {
                self.slots.insert(self.len + i, values.clone());
            }
        }
        let offset = self.len;
        self.resize(|len| len + source.len.min(u32::MAX as usize));
        self.widths.extend(source.widths.iter().map(|n| offset + n));
    }

    fn apply(
        &mut self,
        semantic: &Semantic<'a>,
        root: NodeId,
        key: &str,
        write: Write<'a>,
        copies: &Copies<'a>,
    ) {
        let slots = &mut self.slots;
        let len = self.len;
        let call = match write {
            Write::Delete => {
                if let Some(i) = array_index(key) {
                    slots.remove(&i);
                }
                return;
            }
            Write::Value(value) => {
                if let Some(i) = array_index(key) {
                    slots.insert(i, vec![Some(value)]);
                    self.resize(|n| n.max(i + 1));
                } else if key == "length"
                    && let Some(width) = super::StaticHookAliasCollector::static_array_length(
                        stored(semantic, value),
                    )
                {
                    if width < len {
                        slots.split_off(&width);
                    }
                    self.resize(|_| width);
                }
                return;
            }
            Write::Method(c) => c,
        };
        let number = |i: usize, default: usize| {
            let Some(arg) = call.arguments.get(i) else {
                return Some(default);
            };
            let n = super::StaticHookAliasCollector::static_array_integer(stored(
                semantic,
                arg.as_expression()?,
            ))?;
            Some(if n >= 0 {
                len.min(n as usize)
            } else if key == "splice" && i == 1 {
                0
            } else {
                len.saturating_sub(n.unsigned_abs() as usize)
            })
        };
        let bounds = match key {
            "set" | "deleteProperty" => {
                let arg = |i: usize| call.arguments.get(i)?.as_expression();
                if let Some(name) =
                    arg(1).and_then(|e| static_from_entries_key_name(stored(semantic, e)))
                {
                    if key == "deleteProperty" {
                        self.apply(semantic, root, &name, Write::Delete, copies);
                    } else if let Some(rhs) = arg(2) {
                        self.apply(semantic, root, &name, Write::Value(rhs), copies);
                    }
                }
                return;
            }
            "defineProperty" | "defineProperties" => {
                if let Some(mut properties) = descriptors(semantic, call, "Object", key) {
                    // Own integer keys are defined before the length descriptor.
                    properties.sort_by_key(|(k, _)| k == "length");
                    for (name, d) in properties {
                        if let Some(rhs) = possible_member(semantic, d, "value", PropertyKind::Init)
                        {
                            self.apply(semantic, root, &name, Write::Value(rhs), copies);
                        }
                    }
                }
                return;
            }
            "assign" => {
                if let Some(fields) = assigned_indices(semantic, call) {
                    for (name, rhs) in fields {
                        self.apply(semantic, root, &name, Write::Value(rhs), copies);
                    }
                }
                return;
            }
            "unshift" => Some((0, 0)),
            "push" => Some((len, 0)),
            "shift" => Some((0, 1)),
            "pop" => Some((len.saturating_sub(1), 1)),
            "splice" if !call.arguments.is_empty() => number(0, 0).zip(number(1, len)),
            "reverse" => {
                *slots = std::mem::take(slots)
                    .into_iter()
                    .map(|(i, s)| (len - 1 - i, s))
                    .collect();
                return;
            }
            "copyWithin" => {
                if let (Some(to), Some(from), Some(end)) =
                    (number(0, 0), number(1, 0), number(2, len))
                {
                    // Copy the input range before changing overlapping destinations.
                    let size = end.saturating_sub(from).min(len - to);
                    let copied: Vec<_> = slots
                        .range(from..from + size)
                        .map(|(&i, vs)| (to + i - from, vs.clone()))
                        .collect();
                    slots.retain(|i, _| !(to..to + size).contains(i));
                    slots.extend(copied);
                }
                return;
            }
            "fill" => {
                let value = call.arguments.first().and_then(Argument::as_expression);
                let bounds = number(1, 0).zip(number(2, len));
                let (start, end) = bounds.unwrap_or((0, len));
                if start < end {
                    // A fill creates own properties, even when no position
                    // was previously occupied. Never allocate the full extent
                    // of an arbitrarily large length assignment.
                    for i in (start..end).take(super::MAX_PRECISE_ARRAY_PROVENANCE_SLOTS) {
                        slots.entry(i).or_default();
                    }
                    slots.entry(end - 1).or_default();
                    for (_, values) in slots.range_mut(start..end) {
                        if bounds.is_some() {
                            values.clear();
                        }
                        values.push(value);
                    }
                }
                return;
            }
            _ => return,
        };
        let mut args = ArrayState::default();
        if matches!(key, "push" | "unshift" | "splice") {
            for argument in call
                .arguments
                .iter()
                .skip(if key == "splice" { 2 } else { 0 })
            {
                if let Argument::SpreadElement(s) = argument {
                    if stored(semantic, &s.argument).node_id() == root {
                        // Reuse the pre-call state instead of replaying all
                        // earlier edits again for every push(...self).
                        args.copy_from(self);
                    } else {
                        args.spread(semantic, &s.argument, copies);
                    }
                } else {
                    args.slots.insert(args.len, vec![argument.as_expression()]);
                    args.resize(|n| n + 1);
                }
            }
        }
        let (start, delete) = bounds.unwrap_or((len, 0));
        let end = (start + delete).min(len);
        let slots = &mut self.slots;
        let tail = slots.split_off(&end);
        slots.split_off(&start);
        let next = start + args.len;
        slots.extend(args.slots.into_iter().map(|(i, v)| (start + i, v)));
        slots.extend(tail.into_iter().map(|(i, v)| (next + (i - end), v)));
        self.resize(|w| {
            if key == "pop" {
                w.saturating_sub(1)
            } else {
                w - (end.min(w) - start.min(w)) + args.len
            }
        });
        self.widths
            .extend(args.widths.into_iter().map(|n| len - (end - start) + n));
    }
}

/// A named argument may already have escaped before its default was tested.
/// Destructuring it in another local call does not expose the container.
pub(super) fn may_have_changed(
    semantic: &Semantic<'_>,
    source: &Expression<'_>,
    key: &str,
) -> bool {
    let mut bindings = BTreeMap::new();
    base(semantic, source, &mut Vec::new(), &mut bindings);
    let nodes = semantic.nodes();
    bindings.keys().any(|&symbol| {
        semantic.symbol_references(symbol).any(|r| {
            let id = r.node_id();
            if nodes.get_node(id).kind().span().start >= source.span().start {
                return false;
            }
            // Extracting a bound method does not mutate the receiver, even
            // when the same object is also supplied as its thisArg.
            if let Some(c) = nodes.ancestors(id).take(3).find_map(|n| match n.kind() {
                AstKind::CallExpression(c) => Some(c),
                _ => None,
            }) && let Some(bind) = c.callee.get_member_expr()
                && bind.static_property_name() == Some("bind")
                && let Some(method) = bind.object().get_member_expr()
                && method.static_property_name() == Some(key)
                && method
                    .object()
                    .get_identifier_reference()
                    .and_then(|r| identifier_symbol(semantic.scoping(), r))
                    == Some(symbol)
                && (method.object().node_id() == id
                    || c.arguments
                        .first()
                        .and_then(Argument::as_expression)
                        .is_some_and(|arg| arg.node_id() == id))
            {
                return false;
            }
            match nodes.parent_kind(id) {
                AstKind::StaticMemberExpression(m) => m.property.name == key,
                AstKind::VariableDeclarator(d) => {
                    d.id.get_binding_identifier()
                        .is_none_or(|a| !bindings.contains_key(&a.symbol_id()))
                }
                AstKind::CallExpression(c) => !local_function(semantic, &c.callee)
                    .and_then(super::invocation::synchronous)
                    .is_some_and(|(params, _)| {
                        params.items.iter().zip(&c.arguments).any(|(p, a)| {
                            matches!(p.pattern, BindingPattern::ObjectPattern(_))
                                && a.as_expression().is_some_and(|e| e.node_id() == id)
                        })
                    }),
                _ => true,
            }
        })
    })
}

/// A possible body is sufficient to detect effects. It is not proof that a slot
/// still holds the original function, so never use this to certify a pure call.
pub(super) fn possible_member<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    object: &'r Expression<'a>,
    key: &str,
    kind: PropertyKind,
) -> Option<&'r Expression<'a>> {
    lookup(semantic, object, vec![key.to_owned()], kind, false)
}

/// Resolve a member chain through local aliases until reaching a literal or
/// a parameter. Keys are stored in reverse order, ready to pop from the root.
pub(super) fn base<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    mut current: &'r Expression<'a>,
    keys: &mut Vec<String>,
    bindings: &mut BTreeMap<SymbolId, usize>,
) -> Option<&'r Expression<'a>> {
    loop {
        current = current.get_inner_expression();
        if let Some(member) = current.get_member_expr() {
            keys.push(member_key(semantic, member)?);
            current = member.object();
        } else if let Expression::Identifier(id) = current
            && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
            && let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind()
        {
            if bindings.insert(symbol, keys.len()).is_some()
                || semantic.scoping().symbol_is_mutated(symbol)
            {
                return None;
            }
            keys.extend(binding_path(&decl.id, symbol)?.into_iter().rev());
            current = decl.init.as_ref()?;
        } else {
            return Some(current);
        }
    }
}

/// Like `base`, but also follow the members that literals store.
pub(super) fn origin<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    mut current: &'r Expression<'a>,
    keys: &mut Vec<String>,
) -> Option<&'r Expression<'a>> {
    let mut bindings = BTreeMap::new();
    loop {
        current = base(semantic, current, keys, &mut bindings)?;
        let slot = match (current, keys.last()) {
            (Expression::ObjectExpression(_) | Expression::ArrayExpression(_), Some(key)) => {
                lookup(
                    semantic,
                    current,
                    vec![key.clone()],
                    PropertyKind::Init,
                    false,
                )
            }
            _ => None,
        };
        let Some(slot) = slot else {
            return Some(current);
        };
        keys.pop();
        current = slot;
    }
}

pub(super) fn lookup<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    expression: &'r Expression<'a>,
    mut keys: Vec<String>,
    kind: PropertyKind,
    require_stable: bool,
) -> Option<&'r Expression<'a>> {
    let mut current = expression.get_inner_expression();
    let mut bindings = BTreeMap::new();
    loop {
        current = base(semantic, current, &mut keys, &mut bindings)?;
        let key = keys.last()?;
        let slot = match current {
            Expression::ObjectExpression(object) => {
                let mut selected = None;
                let mut setter = false;
                for entry in object.properties.iter().rev() {
                    // A later spread or unknown key could override an earlier literal slot.
                    let ObjectPropertyKind::ObjectProperty(prop) = entry else {
                        return None;
                    };
                    if prop.key.static_name()?.as_ref() == key {
                        let expected = if keys.len() == 1 {
                            kind
                        } else {
                            PropertyKind::Init
                        };
                        // A later accessor preserves the other half of the descriptor.
                        if expected == PropertyKind::Set && prop.kind == PropertyKind::Get {
                            continue;
                        }
                        if prop.kind == PropertyKind::Set && expected != PropertyKind::Set {
                            setter = true;
                            continue;
                        }
                        if setter && prop.kind == PropertyKind::Init {
                            return None;
                        }
                        if !require_stable
                            && expected == PropertyKind::Init
                            && prop.kind == PropertyKind::Get
                        {
                            selected = returned(semantic, &prop.value);
                            break;
                        }
                        if prop.kind != expected
                            || (key == "__proto__"
                                && !prop.computed
                                && !prop.method
                                && !prop.shorthand)
                        {
                            return None;
                        }
                        selected = Some(&prop.value);
                        break;
                    }
                }
                selected?
            }
            Expression::ArrayExpression(array) => {
                if keys.len() == 1 && kind != PropertyKind::Init {
                    return None;
                }
                let index: usize = key.parse().ok()?;
                if index.to_string() != *key
                    || index >= array.elements.len()
                    || array.elements[..index]
                        .iter()
                        .any(|item| matches!(item, ArrayExpressionElement::SpreadElement(_)))
                {
                    return None;
                }
                array.elements[index].as_expression()?
            }
            _ => return None,
        };
        current = slot.get_inner_expression();
        let selected = keys.pop()?;
        if keys.is_empty() {
            if !require_stable {
                return Some(current);
            }
            let callable = local_function(semantic, current);
            let method = callable.is_some().then_some(selected.as_str());
            return bindings
                .into_iter()
                .all(|(binding, depth)| {
                    only_reads_slots(semantic, binding, depth, |name| {
                        callable.filter(|_| Some(name) == method)
                    })
                })
                .then_some(current);
        }
    }
}

pub(super) struct PatternInput<'r, 'a> {
    pub value: &'r Expression<'a>,
    pub getters: Vec<&'r Expression<'a>>,
    pub evaluated: Vec<&'a Expression<'a>>,
    pub skipped: Vec<Span>,
}

// Only a selected, definitely defined input eliminates a default. Computed
// keys and defaults on unknown sources remain potential dependencies.
pub(super) fn pattern_input<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    target: NodeId,
    root: NodeId,
    source: &'r Expression<'a>,
) -> PatternInput<'r, 'a> {
    fn index_of<T: GetSpan>(items: &[Option<T>], span: Span) -> Option<String> {
        items
            .iter()
            .position(|e| {
                e.as_ref()
                    .is_some_and(|e| e.span().contains_inclusive(span))
            })
            .map(|i| i.to_string())
    }
    let nodes = semantic.nodes();
    let span = nodes.get_node(target).kind().span();
    let parents: Vec<_> = nodes
        .ancestors(target)
        .take_while(|n| n.id() != root)
        .collect();
    let mut path = Vec::new();
    let mut static_path = true;
    let mut value = Some(source);
    let mut getters = Vec::new();
    let mut evaluated = Vec::new();
    let mut skipped = Vec::new();
    for parent in parents.into_iter().rev() {
        let (key, default) = match parent.kind() {
            AstKind::AssignmentTargetPropertyIdentifier(p) => {
                (Some(p.binding.name.to_string()), p.init.as_ref())
            }
            AstKind::AssignmentTargetPropertyProperty(p) => {
                (p.name.static_name().map(|k| k.into_owned()), None)
            }
            AstKind::BindingProperty(p) => (p.key.static_name().map(|k| k.into_owned()), None),
            AstKind::ArrayPattern(p) => (index_of(&p.elements, span), None),
            AstKind::ArrayAssignmentTarget(p) => (index_of(&p.elements, span), None),
            AstKind::BindingRestElement(_) | AstKind::AssignmentTargetRest(_)
                if matches!(
                    nodes.parent_kind(parent.id()),
                    AstKind::ObjectPattern(_) | AstKind::ObjectAssignmentTarget(_)
                ) =>
            {
                if let Some(obj) = value {
                    getters.extend(copied_getters(semantic, obj));
                }
                continue;
            }
            AstKind::AssignmentPattern(p) => (None, Some(&p.right)),
            AstKind::AssignmentTargetWithDefault(p) => (None, Some(&p.init)),
            _ => continue,
        };
        if let Some(key) = key {
            path.push(key);
            // A receiver that escapes cannot prove a data value, but a deeper
            // getter may still run. Keep looking while the path itself is known.
            if static_path {
                let keys = || path.iter().rev().cloned().collect();
                value = select(semantic, source, keys(), PropertyKind::Init);
                if value.is_none() {
                    getters.extend(lookup(semantic, source, keys(), PropertyKind::Get, false));
                }
            }
        } else if default.is_none() {
            let computed = match parent.kind() {
                AstKind::AssignmentTargetPropertyProperty(p) => p.name.as_expression(),
                AstKind::BindingProperty(p) => p.key.as_expression(),
                _ => None,
            };
            evaluated.extend(computed);
            static_path = false;
            value = None;
        }
        if let Some(default) = default {
            if value.is_some_and(|e| super::invocation::definitely_defined(semantic, e, None)) {
                skipped.push(default.span());
            } else {
                evaluated.push(default);
            }
        }
    }
    PatternInput {
        value: value.unwrap_or(source),
        getters,
        evaluated,
        skipped,
    }
}

/// The slot whose value a destructured binding always receives.
pub(super) fn binding_path(pattern: &BindingPattern<'_>, symbol: SymbolId) -> Option<Vec<String>> {
    static_bindings(pattern, false)?
        .into_iter()
        .find_map(|(id, path)| (id == symbol).then_some(path))
}

/// The slot a destructured binding reads, even if a default can replace a missing value.
pub(super) fn slot_path(pattern: &BindingPattern<'_>, symbol: SymbolId) -> Option<Vec<String>> {
    static_bindings(pattern, true)?
        .into_iter()
        .find_map(|(id, path)| (id == symbol).then_some(path))
}

/// Each path names the literal slots traversed to initialize that binding.
/// Rest and dynamic keys may leak a container through an untracked alias.
fn static_bindings(
    pattern: &BindingPattern<'_>,
    defaults: bool,
) -> Option<Vec<(SymbolId, Vec<String>)>> {
    let mut bindings = Vec::new();
    let mut pending = vec![(pattern, Vec::new())];
    while let Some((pattern, path)) = pending.pop() {
        match pattern {
            BindingPattern::BindingIdentifier(id) => bindings.push((id.symbol_id.get()?, path)),
            BindingPattern::AssignmentPattern(a) if defaults => pending.push((&a.left, path)),
            BindingPattern::ObjectPattern(obj) if obj.rest.is_none() => {
                for prop in &obj.properties {
                    let key = if prop.computed {
                        static_from_entries_key_name(prop.key.as_expression()?)?
                    } else {
                        prop.key.static_name()?.into_owned()
                    };
                    let mut child = path.clone();
                    child.push(key);
                    pending.push((&prop.value, child));
                }
            }
            BindingPattern::ArrayPattern(arr) if arr.rest.is_none() => {
                for (index, entry) in arr.elements.iter().enumerate() {
                    if let Some(entry) = entry {
                        let mut child = path.clone();
                        child.push(index.to_string());
                        pending.push((entry, child));
                    }
                }
            }
            _ => return None,
        }
    }
    Some(bindings)
}

// A const binding protects the container identity, but aliases, property writes and
// receiver-mutating calls can still replace its slots.
pub(super) fn only_reads_slots<'a>(
    semantic: &Semantic<'a>,
    symbol: SymbolId,
    depth: usize,
    method: impl Fn(&str) -> Option<AstKind<'a>>,
) -> bool {
    let mut pending = vec![(symbol, depth)];
    let mut seen = BTreeSet::new();
    while let Some((binding, depth)) = pending.pop() {
        if !seen.insert((binding, depth)) {
            continue;
        }
        if semantic.scoping().symbol_is_mutated(binding) {
            return false;
        }
        for reference in semantic.symbol_references(binding) {
            let nodes = semantic.nodes();
            let mut span = nodes.get_node(reference.node_id()).kind().span();
            let mut property = None;
            let mut remaining = depth;
            for parent in nodes.ancestors(reference.node_id()) {
                match parent.kind() {
                    kind if transparent(kind) => {}
                    AstKind::StaticMemberExpression(member) if member.object.span() == span => {
                        if remaining == 0 {
                            break;
                        }
                        remaining = remaining.saturating_sub(1);
                        property = Some(member.property.name.to_string());
                    }
                    AstKind::ComputedMemberExpression(member) if member.object.span() == span => {
                        if remaining == 0 {
                            break;
                        }
                        remaining = remaining.saturating_sub(1);
                        property =
                            static_from_entries_key_name(stored(semantic, &member.expression));
                    }
                    AstKind::VariableDeclarator(decl)
                        if let Some(init) = &decl.init
                            && init.span() == span =>
                    {
                        if remaining == 0 {
                            break;
                        }
                        // Array patterns invoke the record's iterator. It can mutate the
                        // receiver and need not yield the values of its numeric properties.
                        if matches!(decl.id, BindingPattern::ArrayPattern(_))
                            && matches!(stored(semantic, init), Expression::ObjectExpression(_))
                        {
                            return false;
                        }
                        let Some(aliases) = static_bindings(&decl.id, false) else {
                            return false;
                        };
                        for (alias, path) in aliases {
                            if remaining > path.len() {
                                pending.push((alias, remaining - path.len()));
                            }
                        }
                        break;
                    }
                    AstKind::CallExpression(call)
                        if call.callee.span() == span && remaining == 0 && property.is_some() =>
                    {
                        let mut receiver = UsesThis(false);
                        match property.as_deref().and_then(&method) {
                            Some(AstKind::Function(f)) => {
                                receiver.visit_function(f, oxc::syntax::scope::ScopeFlags::empty())
                            }
                            Some(AstKind::ArrowFunctionExpression(f)) => {
                                receiver.visit_arrow_function_expression(f)
                            }
                            _ => return false,
                        }
                        if receiver.0 {
                            return false;
                        }
                        break;
                    }
                    AstKind::ExportSpecifier(_) if remaining == depth => break,
                    AstKind::JSXExpressionContainer(_)
                    | AstKind::ReturnStatement(_)
                    | AstKind::BinaryExpression(_)
                    | AstKind::LogicalExpression(_)
                    | AstKind::ConditionalExpression(_)
                        if remaining == 0 =>
                    {
                        break;
                    }
                    _ => return false,
                }
                span = parent.kind().span();
            }
        }
    }
    true
}

/// Whether the function uses `this`, also through a nested arrow function.
pub(super) fn uses_this(function: AstKind<'_>) -> bool {
    let mut receiver = UsesThis(false);
    if let Some((_, body)) = super::invocation::synchronous(function) {
        receiver.visit_function_body(body);
    }
    receiver.0
}

struct UsesThis(bool);

impl<'a> Visit<'a> for UsesThis {
    fn visit_this_expression(&mut self, _: &ThisExpression) {
        self.0 = true;
    }
}
