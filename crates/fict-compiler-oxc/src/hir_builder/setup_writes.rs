//! A reactive expression statement can be rerun without the statements
//! around it. Do not resurrect a discarded value by replaying a plain
//! setup assignment after an unconditional overwrite.

use super::*;
use literal_members::stored;

struct Setup<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    primitives: &'s BTreeSet<SymbolId>,
}

pub(super) fn retain_effects(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    primitives: &BTreeSet<SymbolId>,
    functions: &mut [HirFunction],
) {
    let mut candidates = BTreeSet::new();
    for f in functions
        .iter()
        .filter(|f| matches!(f.kind, FunctionKind::Component | FunctionKind::Hook))
    {
        candidates.extend(f.effect_statements.iter().filter_map(|o| o.primary_span));
    }
    if candidates.is_empty() || !invocation::intact_array_prototypes(aliases) {
        return;
    }
    let setup = Setup {
        semantic,
        aliases,
        primitives,
    };
    let nodes = semantic.nodes();
    let mut writes = Vec::new();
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
        let Some((target, key, pure)) = setup.write(&s.expression) else {
            continue;
        };
        let root = stored(semantic, target);
        let id = root.node_id();
        let Some(home) = invocation::owner(semantic, id) else {
            continue;
        };
        if key == "__proto__"
            || invocation::owner(semantic, node.id()) != Some(home)
            || !*local.entry(id).or_insert_with(|| setup.local(root))
        {
            continue;
        }
        writes.push((span, (id, key), pure));
    }
    let mut later = BTreeSet::new();
    let mut once = BTreeSet::new();
    for (span, slot, pure) in writes.into_iter().rev() {
        if !later.insert(slot) && pure {
            once.insert(span);
        }
    }
    for f in functions {
        f.effect_statements
            .retain(|o| o.primary_span.is_none_or(|span| !once.contains(&span)));
    }
}

impl<'a> Setup<'_, 'a> {
    // A primitive result does not suffice: producing it must not run a
    // getter, conversion, call or mutation that belongs in the effect.
    fn scalar(&self, value: &Expression<'a>) -> bool {
        let mut pending = vec![value];
        while let Some(e) = pending.pop() {
            match e.get_inner_expression() {
                Expression::NullLiteral(_)
                | Expression::NumericLiteral(_)
                | Expression::BooleanLiteral(_)
                | Expression::BigIntLiteral(_)
                | Expression::StringLiteral(_) => (),
                Expression::Identifier(i)
                    if identifier_symbol(self.semantic.scoping(), i)
                        .is_some_and(|s| self.primitives.contains(&s)) => {}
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

    fn global(&self, c: &CallExpression<'_>) -> Option<(String, String)> {
        let path = static_alias_source_path(self.semantic.scoping(), &c.callee)?;
        let resolved = self.aliases.resolve(&path);
        if !self.aliases.path_is_intact(&path) || !self.aliases.path_is_intact(&resolved) {
            return None;
        }
        let (StaticAliasRoot::UnresolvedGlobal(g), [k]) =
            (resolved.root, resolved.properties.as_slice())
        else {
            return None;
        };
        Some((g, k.clone()))
    }

    fn data(&self, d: &Expression<'a>) -> bool {
        let Expression::ObjectExpression(o) = d.get_inner_expression() else {
            return false;
        };
        o.properties.iter().all(|entry| {
            let OxcObjectPropertyKind::ObjectProperty(p) = entry else {
                return false;
            };
            p.kind == PropertyKind::Init
                && !p.computed
                && self.scalar(&p.value)
                && matches!(
                    p.key.static_name().as_deref(),
                    Some("writable" | "enumerable" | "configurable" | "value")
                )
        })
    }

    fn write(&self, e: &'a Expression<'a>) -> Option<(&'a Expression<'a>, String, bool)> {
        match e.get_inner_expression() {
            Expression::AssignmentExpression(a) if a.operator == OxcAssignmentOperator::Assign => {
                let member = a.left.as_member_expression()?;
                Some((
                    member.object(),
                    literal_members::member_key(self.semantic, member)?,
                    self.scalar(&a.right),
                ))
            }
            Expression::CallExpression(c) if c.arguments.len() == 3 => {
                let (g, k) = self.global(c)?;
                let arg = |i: usize| c.arguments.get(i)?.as_expression();
                let key = static_from_entries_key_name(arg(1)?)?;
                let pure = match (g.as_str(), k.as_str()) {
                    ("Reflect", "set") => self.scalar(arg(2)?),
                    ("Object" | "Reflect", "defineProperty") if self.data(arg(2)?) => true,
                    _ => return None,
                };
                Some((arg(0)?, key, pure))
            }
            _ => None,
        }
    }

    fn local(&self, root: &Expression<'a>) -> bool {
        match root {
            Expression::ObjectExpression(o)
                if o.properties.iter().all(|entry| {
                    let OxcObjectPropertyKind::ObjectProperty(p) = entry else {
                        return false;
                    };
                    p.kind != PropertyKind::Set
                        && p.key.static_name().is_some_and(|k| k != "__proto__")
                }) => {}
            Expression::ArrayExpression(_) => (),
            _ => return false,
        }
        let nodes = self.semantic.nodes();
        let AstKind::VariableDeclarator(d) = nodes.parent_kind(root.node_id()) else {
            return false;
        };
        let Some(binding) = d.id.get_binding_identifier() else {
            return false;
        };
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
                let id = r.node_id();
                match nodes.parent_kind(id) {
                    AstKind::VariableDeclarator(d)
                        if d.init.as_ref().is_some_and(|e| e.node_id() == id)
                            && let Some(alias) = d.id.get_binding_identifier() =>
                    {
                        pending.push(alias.symbol_id())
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
                        if c.arguments.first().is_some_and(|a| a.node_id() == id)
                            && let Some((g, k)) = self.global(c) =>
                    {
                        match (g.as_str(), k.as_str()) {
                            ("Reflect", "get" | "set" | "has" | "deleteProperty" | "ownKeys")
                            | ("Object", "keys" | "values" | "entries" | "hasOwn") => (),
                            ("Object" | "Reflect", "defineProperty")
                                if c.arguments
                                    .get(2)
                                    .and_then(Argument::as_expression)
                                    .is_some_and(|d| self.data(d)) => {}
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
