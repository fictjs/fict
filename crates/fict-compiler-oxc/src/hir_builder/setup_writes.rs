//! A reactive expression statement can be rerun without the statements
//! around it. Do not resurrect a discarded value by replaying a plain
//! setup assignment after an unconditional overwrite. Isolated array
//! edits must also run just once: replay can grow or reorder the array.

use super::*;
use literal_members::stored;

struct Setup<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    primitives: &'s BTreeSet<SymbolId>,
    imports: &'s runtime_callbacks::RuntimeImports,
    params: Option<&'a FormalParameters<'a>>,
}

pub(super) type Overwrites = BTreeMap<(oxc::syntax::node::NodeId, String), Vec<u32>>;

pub(super) fn retain_effects(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    primitives: &BTreeSet<SymbolId>,
    imports: &runtime_callbacks::RuntimeImports,
    functions: &mut [HirFunction],
) -> Overwrites {
    let mut candidates = BTreeSet::new();
    for f in functions
        .iter()
        .filter(|f| matches!(f.kind, FunctionKind::Component | FunctionKind::Hook))
    {
        candidates.extend(f.effect_statements.iter().filter_map(|o| o.primary_span));
    }
    if candidates.is_empty() || !invocation::intact_array_prototypes(aliases) {
        return Overwrites::new();
    }
    let setup = Setup {
        semantic,
        aliases,
        primitives,
        imports,
        params: None,
    };
    let nodes = semantic.nodes();
    let mut writes = Vec::new();
    let mut defined = BTreeSet::new();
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
        // Reflect may silently fail once a descriptor has changed.
        if let Expression::CallExpression(c) = s.expression.get_inner_expression()
            && let Some((global, method)) = setup.global(c)
            && let Some(target) = c.arguments.first().and_then(Argument::as_expression)
        {
            let root = stored(semantic, target).node_id();
            if global == "Reflect" && defined.contains(&root) {
                continue;
            }
            if method == "defineProperty" {
                defined.insert(root);
            }
        }
        let Some((target, key, pure)) = setup.write(&s.expression) else {
            if let Expression::CallExpression(c) = s.expression.get_inner_expression()
                && setup.local_helper(c)
            {
                once.insert(span);
            }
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
        if pure
            && matches!(root, Expression::ArrayExpression(_))
            && (literal_members::array_index(&key).is_some()
                || matches!(
                    key.as_str(),
                    "length" | "push" | "unshift" | "splice" | "fill"
                ))
        {
            once.insert(span);
        } else {
            writes.push((span, (id, key), pure));
        }
    }
    let mut later = Overwrites::new();
    for (span, slot, pure) in writes.into_iter().rev() {
        let ends = later.entry(slot).or_default();
        if !ends.is_empty() && pure {
            once.insert(span);
        }
        ends.push(span.end());
    }
    for f in functions {
        f.effect_statements
            .retain(|o| o.primary_span.is_none_or(|span| !once.contains(&span)));
    }
    later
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
                    if identifier_symbol(self.semantic.scoping(), i).is_some_and(|s| {
                        self.primitives.contains(&s)
                            || self.params.is_some_and(|params| {
                                params.items.iter().any(|p| {
                                    p.pattern
                                        .get_binding_identifier()
                                        .is_some_and(|id| id.symbol_id() == s)
                                })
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
        let args_pure = |c: &CallExpression<'a>| {
            c.arguments
                .iter()
                .all(|a| a.as_expression().is_some_and(|v| self.scalar(v)))
        };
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
                    && args_pure(invoke)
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
            None if args_pure(c) => Some(&c.callee),
            _ => None,
        };
        let Some(f) = target.and_then(|e| literal_members::local_function(self.semantic, e)) else {
            return false;
        };
        let Some((params, body)) = invocation::synchronous(f) else {
            return false;
        };
        let [Statement::ExpressionStatement(stmt)] = body.statements.as_slice() else {
            return false;
        };
        if params.rest.is_some()
            || params.items.len() > 2
            || params
                .items
                .iter()
                .any(|p| p.initializer.is_some() || p.pattern.get_binding_identifier().is_none())
        {
            return false;
        }
        let helper = Setup {
            params: Some(params),
            ..*self
        };
        let owner = invocation::owner(self.semantic, c.node_id());
        if let Some((object, key, true)) = helper.write(&stmt.expression) {
            let root = stored(self.semantic, object);
            return key != "__proto__"
                && invocation::owner(self.semantic, root.node_id()) == owner
                && helper.local(root);
        }
        let Expression::AssignmentExpression(a) = stmt.expression.get_inner_expression() else {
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
        if let Expression::CallExpression(call) = a.right.get_inner_expression()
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
                .is_some_and(|v| helper.scalar(v));
        }
        helper.scalar(&a.right)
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
                (intact
                    && c.arguments
                        .iter()
                        .all(|a| a.as_expression().is_some_and(|v| self.scalar(v))))
                .then(|| (m.object(), key.to_owned(), true))
            }
            Expression::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => {
                let m = u.argument.get_member_expr()?;
                Some((
                    m.object(),
                    literal_members::member_key(self.semantic, m)?,
                    false,
                ))
            }
            Expression::CallExpression(c) if (2..=3).contains(&c.arguments.len()) => {
                let (g, k) = self.global(c)?;
                let arg = |i: usize| c.arguments.get(i)?.as_expression();
                let key = static_from_entries_key_name(arg(1)?)?;
                let pure = match (g.as_str(), k.as_str()) {
                    ("Reflect", "set") => self.scalar(arg(2)?),
                    ("Reflect", "deleteProperty") => false,
                    ("Object" | "Reflect", "defineProperty")
                        if self.data(arg(2)?)
                            && literal_members::lookup(
                                self.semantic,
                                arg(2)?,
                                vec!["value".into()],
                                PropertyKind::Init,
                                false,
                            )
                            .is_some() =>
                    {
                        true
                    }
                    _ => return None,
                };
                Some((arg(0)?, key, pure))
            }
            _ => None,
        }
    }

    fn reads_length(&self, c: &CallExpression<'a>) -> bool {
        let Some(f) = literal_members::local_function(self.semantic, &c.callee) else {
            return false;
        };
        let Some((params, body)) = invocation::synchronous(f) else {
            return false;
        };
        let Some(binding) = params
            .items
            .first()
            .and_then(|p| p.pattern.get_binding_identifier())
        else {
            return false;
        };
        params.items.len() == 1
            && params.rest.is_none()
            && body.statements.len() == 1
            && matches!(literal_members::return_expression(f),Some(Expression::StaticMemberExpression(m))
                if m.property.name=="length" && m.object.get_identifier_reference()
                    .and_then(|id|identifier_symbol(self.semantic.scoping(),id))==Some(binding.symbol_id()))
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
        let array = matches!(root, Expression::ArrayExpression(_));
        let home = invocation::owner(self.semantic, root.node_id());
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
                let owner = invocation::owner(self.semantic, id);
                if (array || self.params.is_some())
                    && owner != home
                    && !self
                        .params
                        .is_some_and(|p| invocation::owner(self.semantic, p.node_id.get()) == owner)
                {
                    return false;
                }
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
                        if array
                            && c.arguments.first().is_some_and(|a| a.node_id() == id)
                            && self.reads_length(c) => {}
                    AstKind::CallExpression(c)
                        if c.arguments.first().is_some_and(|a| a.node_id() == id)
                            && let Some((g, k)) = self.global(c) =>
                    {
                        match (g.as_str(), k.as_str()) {
                            ("Reflect", "set")
                                if c.arguments
                                    .get(1)
                                    .and_then(Argument::as_expression)
                                    .and_then(static_from_entries_key_name)
                                    .is_some_and(|key| {
                                        key != "__proto__"
                                            && (!array
                                                || key == "length"
                                                || literal_members::array_index(&key).is_some())
                                    }) => {}
                            ("Reflect", "get" | "has" | "deleteProperty" | "ownKeys")
                            | ("Object", "keys" | "values" | "entries" | "hasOwn") => (),
                            ("Object" | "Reflect", "defineProperty")
                                if owner == home
                                    && matches!(
                                        nodes.parent_kind(c.node_id.get()),
                                        AstKind::ExpressionStatement(_)
                                    )
                                    && matches!(
                                        nodes.parent_kind(nodes.parent_id(c.node_id.get())),
                                        AstKind::FunctionBody(_)
                                    )
                                    && c.arguments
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
