//! A reactive expression statement can be rerun without the statements
//! around it. Do not resurrect a discarded value by replaying a plain
//! setup assignment after an unconditional overwrite. Isolated array
//! edits must also run just once: replay can grow or reorder the array.

use super::*;
use literal_members::{global_method, outer, possible_member, stored, unconditional};
use oxc::syntax::node::NodeId;

#[derive(Clone, Copy)]
enum PlainValue {
    Scalar,
    Snapshot,
}

enum Descriptor {
    Metadata,
    Data { dynamic: bool },
    Setter(String, PlainValue),
    Removed,
}

type Slot = (NodeId, String);

fn argument<'a>(c: &'a CallExpression<'a>, i: usize) -> Option<&'a Expression<'a>> {
    c.arguments.get(i)?.as_expression()
}

struct Setup<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    primitives: &'s BTreeSet<SymbolId>,
    imports: &'s runtime_callbacks::RuntimeImports,
    params: Option<&'a FormalParameters<'a>>,
}

#[derive(Default)]
pub(super) struct Overwrites {
    pub(super) ends: BTreeMap<Slot, Vec<u32>>,
    pub(super) replayed: BTreeMap<u32, BTreeSet<String>>,
    /// Statements that read reactive values but do not run again when these change.
    pub(super) once: BTreeSet<SourceSpan>,
}

pub(super) fn retain_effects(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    primitives: &BTreeSet<SymbolId>,
    imports: &runtime_callbacks::RuntimeImports,
    functions: &mut [HirFunction],
    captured: impl Fn(&Slot) -> bool,
) -> Overwrites {
    let mut candidates = BTreeSet::new();
    for f in functions
        .iter()
        .filter(|f| matches!(f.kind, FunctionKind::Component | FunctionKind::Hook))
    {
        candidates.extend(f.effect_statements.iter().filter_map(|o| o.primary_span));
    }
    if candidates.is_empty() || !invocation::intact_array_prototypes(aliases) {
        return Overwrites::default();
    }
    let setup = Setup {
        semantic,
        aliases,
        primitives,
        imports,
        params: None,
    };
    let nodes = semantic.nodes();
    let mut later = Overwrites::default();
    let mut required = Vec::new();
    let mut defined = BTreeMap::new();
    let mut once = BTreeSet::new();
    let mut local = BTreeMap::new();
    for node in nodes.iter() {
        let AstKind::ExpressionStatement(s) = node.kind() else {
            continue;
        };
        let span = source_span(s.expression.span());
        if !candidates.contains(&span)
            || !matches!(nodes.parent_kind(node.id()), AstKind::FunctionBody(_))
        {
            continue;
        }
        let expr = s.expression.get_inner_expression();
        // Schedule the whole statement, but compare writes at the actual operation.
        let end = expr.span().end;
        let mut assignment = matches!(expr, Expression::AssignmentExpression(_));
        let mut deleted = matches!(expr, Expression::UnaryExpression(_));
        let mut isolated = |root: &Expression<'_>| {
            let id = root.node_id();
            invocation::owner(semantic, id)
                .is_some_and(|home| invocation::owner(semantic, node.id()) == Some(home))
                && *local.entry(id).or_insert_with(|| setup.local(root))
        };
        if let Expression::CallExpression(c) = expr
            && let Some((global, method)) = global_method(semantic, aliases, c)
            && let Some(target) = argument(c, 0)
        {
            let root = stored(semantic, target);
            let id = root.node_id();
            assignment = global == "Reflect" && method == "set";
            deleted = global == "Reflect" && method == "deleteProperty";
            if global == "Reflect"
                && let Some(key) = argument(c, 1).and_then(static_from_entries_key_name)
                && let Some(existing) = defined.get_mut(&(id, key))
                && !matches!(existing, Descriptor::Removed)
                && !(assignment && matches!(existing, Descriptor::Setter(..)))
            {
                // Reflect may silently fail on a restricted property.
                if deleted || method == "defineProperty" {
                    *existing = Descriptor::Metadata
                }
                continue;
            }
            if let Some(properties) = setup.definitions(c, &global, &method) {
                if isolated(root) {
                    let mut slots = Vec::new();
                    for (key, desc) in properties {
                        let slot = (id, key);
                        if let Descriptor::Data { dynamic } = desc {
                            later.ends.entry(slot.clone()).or_default().push(end);
                            slots.push((slot.clone(), dynamic));
                        }
                        defined.insert(slot, desc);
                    }
                    required.push((span, end, slots));
                    if matches!(root, Expression::ArrayExpression(_)) {
                        once.insert(span);
                    }
                }
                continue;
            }
        }
        let mut input = PlainValue::Scalar;
        let (target, mut key, pure) = if let Some(write) = setup.write(expr) {
            write
        } else if let Expression::CallExpression(c) = expr
            && let Some((target, key, value)) = setup.method(c)
        {
            input = value;
            (target, key, true)
        } else {
            if let Expression::CallExpression(c) = expr
                && setup.local_helper(c)
            {
                once.insert(span);
            }
            continue;
        };
        let root = stored(semantic, target);
        if !isolated(root) {
            continue;
        }
        let id = root.node_id();
        if deleted {
            defined.insert((id, key.clone()), Descriptor::Removed);
        } else if assignment && matches!(root, Expression::ObjectExpression(_)) {
            let setter = match defined.get(&(id, key.clone())) {
                Some(Descriptor::Setter(dest, value)) => Some((dest.clone(), *value)),
                Some(_) => None,
                None => possible_member(semantic, root, &key, PropertyKind::Set)
                    .and_then(|v| setup.forwarded(v)),
            };
            if let Some((dest, value)) = setter {
                key = dest;
                input = value;
            }
        }
        if key == "__proto__" {
            continue;
        }
        let array = matches!(root, Expression::ArrayExpression(_))
            && (literal_members::array_index(&key).is_some()
                || matches!(
                    key.as_str(),
                    "length" | "push" | "unshift" | "splice" | "fill"
                ));
        let slot = (id, key);
        if !array {
            later.ends.entry(slot.clone()).or_default().push(end);
        }
        if pure {
            if array || matches!(input, PlainValue::Snapshot) {
                once.insert(span);
            } else {
                required.push((span, end, vec![(slot, true)]));
            }
        }
    }
    // A batch replays together. A surviving field only requires an effect
    // if a closure can observe it. Replaying also restores overwritten keys.
    for (span, end, slots) in required {
        let replaced = |slot: &Slot| later.ends[slot].last().is_some_and(|&next| next > end);
        let keys: BTreeSet<_> = slots
            .iter()
            .filter(|(slot, _)| replaced(slot))
            .map(|(slot, _)| slot.1.clone())
            .collect();
        if keys.is_empty() {
            continue;
        }
        if slots
            .iter()
            .any(|(slot, dynamic)| *dynamic && !keys.contains(&slot.1) && captured(slot))
        {
            later.replayed.insert(end, keys);
        } else {
            once.insert(span);
        }
    }
    for f in functions {
        f.effect_statements
            .retain(|o| o.primary_span.is_none_or(|span| !once.contains(&span)));
    }
    later.once = once;
    later
}

impl<'a> Setup<'_, 'a> {
    // A primitive result does not suffice: producing it must not run a
    // getter, conversion, call or mutation that belongs in the effect.
    fn scalar(&self, value: &Expression<'a>) -> bool {
        let mut pending = vec![value];
        while let Some(e) = pending.pop() {
            match e.get_inner_expression() {
                v if v.is_literal() && !matches!(v, Expression::RegExpLiteral(_)) => {}
                Expression::Identifier(i)
                    if identifier_symbol(self.semantic.scoping(), i).is_some_and(|s| {
                        self.primitives.contains(&s)
                            || self.params.is_some_and(|p| {
                                (0..p.items.len()).any(|i| simple_parameter_symbol(p, i) == Some(s))
                            })
                    }) => {}
                Expression::BinaryExpression(b)
                    if !matches!(
                        b.operator,
                        OxcBinaryOperator::In | OxcBinaryOperator::Instanceof
                    ) =>
                {
                    pending.push(&b.left);
                    pending.push(&b.right);
                }
                Expression::UnaryExpression(u) if u.operator != OxcUnaryOperator::Delete => {
                    pending.push(&u.argument)
                }
                _ => return false,
            }
        }
        true
    }

    // The same isolation rule applies to one-statement local helpers.
    // Retain the effect if any work escapes or an argument can run user code.
    fn local_helper(&self, c: &'a CallExpression<'a>) -> bool {
        let invoke = if c.arguments.is_empty()
            && let Expression::CallExpression(b) = c.callee.get_inner_expression()
            && b.callee
                .get_member_expr()
                .is_some_and(|m| m.static_property_name() == Some("bind"))
        {
            b.as_ref()
        } else {
            c
        };
        let member = invoke.callee.get_member_expr();
        let target = match member.and_then(MemberExpression::static_property_name) {
            Some("map" | "forEach")
                if c.arguments.len() == 1
                    && let Some(m) = member
                    && let Expression::ArrayExpression(a) = stored(self.semantic, m.object())
                    && literal_members::single_use(self.semantic, m.object())
                    && a.elements
                        .iter()
                        .all(|item| item.as_expression().is_some_and(|e| self.scalar(e))) =>
            {
                c.arguments[0].as_expression()
            }
            Some(k @ ("call" | "bind"))
                if (k != "bind" || invoke.node_id() != c.node_id())
                    && self.args_pure(invoke)
                    && let Some(m) = member
                    && self.aliases.path_is_intact(
                        &StaticAliasPath::unresolved_global("Function".into())
                            .with_property("prototype".into())
                            .with_property(k.into()),
                    )
                    && static_alias_source_path(self.semantic.scoping(), &invoke.callee)
                        .is_none_or(|path| self.aliases.path_is_intact(&path)) =>
            {
                Some(m.object())
            }
            None if self.args_pure(c) => Some(&c.callee),
            _ => None,
        };
        let Some(f) = target.and_then(|e| literal_members::local_function(self.semantic, e)) else {
            return false;
        };
        let Some((helper, body)) = self.simple(f) else {
            return false;
        };
        let owner = invocation::owner(self.semantic, c.node_id());
        if let Some((object, key, true)) = helper.write(body) {
            let root = stored(self.semantic, object);
            return key != "__proto__"
                && invocation::owner(self.semantic, root.node_id()) == owner
                && helper.local(root);
        }
        let Expression::AssignmentExpression(a) = body else {
            return false;
        };
        let Some(symbol) = direct_assignment_target_identifier(&a.left)
            .and_then(|id| identifier_symbol(self.semantic.scoping(), id))
        else {
            return false;
        };
        let decl = self.semantic.symbol_declaration(symbol);
        if invocation::owner(self.semantic, decl.id()) != owner
            || !matches!(decl.kind(),AstKind::VariableDeclarator(d) if d.init.as_ref().is_none_or(|v|v.is_literal()))
            || !self.semantic.symbol_references(symbol).all(|r| {
                let used = invocation::owner(self.semantic, r.node_id());
                used == owner || used == Some(f.node_id())
            })
        {
            return false;
        }
        helper.plain_value(&a.right).is_some()
    }

    fn args_pure(&self, c: &CallExpression<'a>) -> bool {
        c.arguments
            .iter()
            .all(|a| a.as_expression().is_some_and(|v| self.scalar(v)))
    }

    fn simple(&self, f: AstKind<'a>) -> Option<(Self, &'a Expression<'a>)> {
        let (params, body) = invocation::synchronous(f)?;
        let [Statement::ExpressionStatement(stmt)] = body.statements.as_slice() else {
            return None;
        };
        if params.rest.is_some()
            || params.items.len() > 2
            || (0..params.items.len()).any(|i| simple_parameter_symbol(params, i).is_none())
        {
            return None;
        }
        let helper = Setup {
            params: Some(params),
            ..*self
        };
        Some((helper, stmt.expression.get_inner_expression()))
    }

    fn plain_value(&self, value: &Expression<'a>) -> Option<PlainValue> {
        if let Expression::CallExpression(call) = value.get_inner_expression()
            && call.arguments.len() == 1
            && self
                .imports
                .host(self.semantic.scoping(), self.aliases, &call.callee)
                == Some(runtime_callbacks::RuntimeCallbackHost::Snapshot)
            && let Some(Expression::ArrowFunctionExpression(cb)) = call.arguments[0].as_expression()
            && cb.expression
            && cb.params.items.is_empty()
            && cb.params.rest.is_none()
        {
            return literal_members::return_expression(AstKind::ArrowFunctionExpression(cb))
                .is_some_and(|v| self.scalar(v))
                .then_some(PlainValue::Snapshot);
        }
        self.scalar(value).then_some(PlainValue::Scalar)
    }

    // An ordinary one-statement method or setter can forward a primitive
    // to the receiver. Keep the destination and any explicit snapshot.
    fn forwarded(&self, value: &'a Expression<'a>) -> Option<(String, PlainValue)> {
        let Expression::FunctionExpression(f) = value.get_inner_expression() else {
            return None;
        };
        let (helper, Expression::AssignmentExpression(a)) = self.simple(AstKind::Function(f))?
        else {
            return None;
        };
        let m = assignment_target_member(&a.left)?;
        let receiver = m.object().get_inner_expression();
        if a.operator != OxcAssignmentOperator::Assign
            || !matches!(receiver, Expression::ThisExpression(_))
        {
            return None;
        }
        Some((
            literal_members::member_key(self.semantic, m)?,
            helper.plain_value(&a.right)?,
        ))
    }

    fn method(
        &self,
        c: &'a CallExpression<'a>,
    ) -> Option<(&'a Expression<'a>, String, PlainValue)> {
        let m = c.callee.get_member_expr()?;
        let obj = m.object();
        if !matches!(stored(self.semantic, obj), Expression::ObjectExpression(_))
            || !self.args_pure(c)
        {
            return None;
        }
        let key = literal_members::member_key(self.semantic, m)?;
        let (replacements, replaced) = literal_members::replacements(self.semantic, obj, &key);
        let method = match (replacements.as_slice(), replaced) {
            ([], false) => possible_member(self.semantic, obj, &key, PropertyKind::Init)?,
            ([f], true) => *f,
            _ => return None,
        };
        let (name, value) = self.forwarded(method)?;
        Some((obj, name, value))
    }

    fn definitions(
        &self,
        c: &'a CallExpression<'a>,
        global: &str,
        method: &str,
    ) -> Option<Vec<(String, Descriptor)>> {
        let entries = if global == "Object" && method == "defineProperties" {
            let entries = self.entries(argument(c, 1)?)?;
            let mut keys = BTreeSet::new();
            if !entries.iter().all(|(k, _)| keys.insert(k)) {
                return None;
            }
            entries
        } else {
            literal_members::descriptors(self.semantic, c, global, method)?
        };
        entries
            .into_iter()
            .map(|(key, v)| Some((key, self.descriptor(v)?)))
            .collect()
    }

    // The descriptor and its containing map both need stable, plain entries.
    fn entries(&self, source: &'a Expression<'a>) -> Option<Vec<(String, &'a Expression<'a>)>> {
        let Expression::ObjectExpression(o) = stored(self.semantic, source) else {
            return None;
        };
        if !literal_members::single_use(self.semantic, source) {
            return None;
        }
        o.properties
            .iter()
            .map(|entry| {
                let OxcObjectPropertyKind::ObjectProperty(p) = entry else {
                    return None;
                };
                let key = p.key.static_name()?;
                (p.kind == PropertyKind::Init && !p.computed).then(|| (key.into_owned(), &p.value))
            })
            .collect()
    }

    fn descriptor(&self, value: &'a Expression<'a>) -> Option<Descriptor> {
        let mut desc = Descriptor::Metadata;
        for (key, value) in self.entries(value)? {
            match key.as_str() {
                "value" if self.scalar(value) => {
                    desc = Descriptor::Data {
                        dynamic: !value.is_literal(),
                    }
                }
                "set" if self.params.is_none() => {
                    let (key, value) = self.forwarded(value)?;
                    desc = Descriptor::Setter(key, value);
                }
                "configurable" | "enumerable" | "writable" if self.scalar(value) => {}
                _ => return None,
            }
        }
        Some(desc)
    }

    fn write(&self, e: &'a Expression<'a>) -> Option<(&'a Expression<'a>, String, bool)> {
        let (member, pure) = match e.get_inner_expression() {
            Expression::AssignmentExpression(a) if a.operator == OxcAssignmentOperator::Assign => {
                (assignment_target_member(&a.left)?, self.scalar(&a.right))
            }
            Expression::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => {
                (u.argument.get_member_expr()?, false)
            }
            Expression::CallExpression(c)
                if let Some(m) = c.callee.get_member_expr()
                    && let Some(key @ ("push" | "unshift" | "splice" | "fill")) =
                        m.static_property_name()
                    && matches!(
                        stored(self.semantic, m.object()),
                        Expression::ArrayExpression(_)
                    ) =>
            {
                // A later read via Reflect.get is not a replacement.
                // The prototype and all receiver uses are checked separately.
                let intact = literal_members::replacements(self.semantic, m.object(), key)
                    .0
                    .is_empty();
                return (intact && self.args_pure(c)).then(|| (m.object(), key.to_owned(), true));
            }
            Expression::CallExpression(c) if (2..=3).contains(&c.arguments.len()) => {
                let (g, k) = global_method(self.semantic, self.aliases, c)?;
                let key = static_from_entries_key_name(argument(c, 1)?)?;
                let pure = match (g.as_str(), k.as_str()) {
                    ("Reflect", "set") => self.scalar(argument(c, 2)?),
                    ("Reflect", "deleteProperty") => false,
                    _ => return None,
                };
                return Some((argument(c, 0)?, key, pure));
            }
            _ => return None,
        };
        let key = literal_members::member_key(self.semantic, member)?;
        Some((member.object(), key, pure))
    }

    fn reads_length(&self, c: &CallExpression<'a>) -> bool {
        let Some(f) = literal_members::local_function(self.semantic, &c.callee) else {
            return false;
        };
        let Some((params, body)) = invocation::synchronous(f) else {
            return false;
        };
        let [param] = params.items.as_slice() else {
            return false;
        };
        params.rest.is_none()
            && body.statements.len() == 1
            && matches!((param.pattern.get_binding_identifier(), literal_members::return_expression(f)),
                (Some(binding), Some(Expression::StaticMemberExpression(m)))
                if m.property.name == "length" && m.object.get_identifier_reference()
                    .and_then(|id| identifier_symbol(self.semantic.scoping(), id)) == Some(binding.symbol_id()))
    }

    fn local(&self, root: &'a Expression<'a>) -> bool {
        match root {
            Expression::ObjectExpression(o)
                if o.properties.iter().all(|entry| {
                    let OxcObjectPropertyKind::ObjectProperty(p) = entry else {
                        return false;
                    };
                    (p.kind != PropertyKind::Set
                        || self.params.is_none() && self.forwarded(&p.value).is_some())
                        && p.key.static_name().is_some_and(|k| k != "__proto__")
                }) => {}
            Expression::ArrayExpression(_) => (),
            _ => return false,
        }
        let nodes = self.semantic.nodes();
        let (_, AstKind::VariableDeclarator(d)) = outer(self.semantic, root.node_id()) else {
            return false;
        };
        let Some(binding) = d.id.get_binding_identifier() else {
            return false;
        };
        let array = matches!(root, Expression::ArrayExpression(_));
        let home = invocation::owner(self.semantic, root.node_id());
        let helper = self
            .params
            .and_then(|p| invocation::owner(self.semantic, p.node_id.get()));
        let mut pending = vec![binding.symbol_id()];
        let mut seen = BTreeSet::new();
        while let Some(symbol) = pending.pop() {
            if !seen.insert(symbol) {
                continue;
            }
            if self.semantic.scoping().symbol_is_mutated(symbol) {
                return false;
            }
            for r in self.semantic.symbol_references(symbol) {
                let (id, parent) = outer(self.semantic, r.node_id());
                let owner = invocation::owner(self.semantic, id);
                if (array || self.params.is_some()) && owner != home && owner != helper {
                    return false;
                }
                if let (_, AstKind::UnaryExpression(u)) = outer(self.semantic, parent.node_id())
                    && u.operator == OxcUnaryOperator::Delete
                    && (owner != home || !unconditional(self.semantic, u.node_id.get()))
                {
                    return false;
                }
                match parent {
                    AstKind::VariableDeclarator(d)
                        if d.init.as_ref().is_some_and(|e| e.node_id() == id) =>
                    {
                        // A pattern reads the slots without aliasing the receiver.
                        if let Some(alias) = d.id.get_binding_identifier() {
                            pending.push(alias.symbol_id())
                        }
                    }
                    AstKind::StaticMemberExpression(m)
                        if m.object.node_id() == id && m.property.name != "__proto__" => {}
                    AstKind::ComputedMemberExpression(m)
                        if m.object.node_id() == id
                            && static_from_entries_key_name(&m.expression)
                                .is_some_and(|k| k != "__proto__") => {}
                    AstKind::SpreadElement(s)
                        if matches!(
                            nodes.parent_kind(s.node_id.get()),
                            AstKind::ObjectExpression(_) | AstKind::ArrayExpression(_)
                        ) => {}
                    AstKind::CallExpression(c)
                        if array
                            && c.arguments.first().is_some_and(|a| a.node_id() == id)
                            && self.reads_length(c) => {}
                    AstKind::CallExpression(c)
                        if c.arguments.first().is_some_and(|a| a.node_id() == id)
                            && let Some((g, k)) = global_method(self.semantic, self.aliases, c) =>
                    {
                        let key = argument(c, 1).and_then(static_from_entries_key_name);
                        match (g.as_str(), k.as_str()) {
                            ("Reflect", "set")
                                if argument(c, 2).is_some_and(|value| self.scalar(value))
                                    && key.as_deref().is_some_and(|key| {
                                        key != "__proto__"
                                            && (!array
                                                || key == "length"
                                                || literal_members::array_index(key).is_some())
                                    }) => {}
                            ("Reflect", "deleteProperty")
                                if owner == home
                                    && key.is_some()
                                    && unconditional(self.semantic, c.node_id.get()) => {}
                            ("Reflect", "get" | "has" | "ownKeys")
                            | ("Object", "keys" | "values" | "entries" | "hasOwn") => (),
                            _ if owner == home
                                && unconditional(self.semantic, c.node_id.get())
                                && self.definitions(c, &g, &k).is_some_and(|entries| {
                                    entries.iter().all(|(key, d)| {
                                        key != "__proto__"
                                            && (!matches!(d, Descriptor::Setter(..))
                                                || g == "Object" && !array)
                                    })
                                }) => {}
                            _ => return false,
                        }
                    }
                    _ => return false,
                }
            }
        }
        true
    }
}
