//! Reads of a plain object or array do not subscribe to later setup writes.
//! Track the written slot, not the entire object, across immutable aliases.

use super::*;
use invocation::owner;

struct Update<'a> {
    key: String,
    value: &'a Expression<'a>,
    protected: bool,
}

struct Write {
    protected: bool,
    owner: NodeId,
    hook: bool,
    span: Span,
    end: u32,
    reported: bool,
}

impl<'a> LetSnapshots<'_, 'a> {
    fn reflection(&self, call: &CallExpression<'_>) -> Option<StaticAliasPath> {
        let path = static_alias_source_path(self.semantic.scoping(), &call.callee)?;
        let resolved = self.aliases.resolve(&path);
        (matches!(&resolved.root, StaticAliasRoot::UnresolvedGlobal(n) if n == "Object" || n == "Reflect")
            && self.aliases.path_is_intact(&path) && self.aliases.path_is_intact(&resolved)).then_some(resolved)
    }

    fn literal_id(&self, source: &Expression<'a>) -> Option<NodeId> {
        let mut value = literal_members::stored(self.semantic, source);
        let mut seen = BTreeSet::new();
        while let Expression::CallExpression(c) = value
            && let Some(path) = self.reflection(c)
            && matches!(path.root, StaticAliasRoot::UnresolvedGlobal(n) if n == "Object")
            && matches!(path.properties.as_slice(), [k] if k == "defineProperty" || k == "defineProperties")
            && seen.insert(c.node_id.get())
        {
            value = literal_members::stored(self.semantic, c.arguments.first()?.as_expression()?);
        }
        let value = if value.get_member_expr().is_some() {
            literal_members::stored(
                self.semantic,
                literal_members::lookup(
                    self.semantic,
                    value,
                    Vec::new(),
                    PropertyKind::Init,
                    false,
                )?,
            )
        } else {
            value
        };
        matches!(
            value,
            Expression::ObjectExpression(_) | Expression::ArrayExpression(_)
        )
        .then(|| value.node_id())
    }

    // New properties default to read-only and non-configurable. Redefining
    // an existing data property instead preserves its omitted attributes.
    fn protected(&self, target: &Expression<'a>, key: &str, d: &Expression<'a>) -> bool {
        use literal_members::{known_truthiness, lookup, replacements, stored};
        let existing = (key == "length"
            && matches!(
                stored(self.semantic, target),
                Expression::ArrayExpression(_)
            ))
            || lookup(
                self.semantic,
                target,
                vec![key.to_owned()],
                PropertyKind::Init,
                false,
            )
            .is_some()
            || replacements(self.semantic, target, key).1;
        !["writable", "configurable"].iter().any(|&name| {
            let (mut values, replaced) = replacements(self.semantic, d, name);
            if !replaced {
                if let Some(initial) = lookup(
                    self.semantic,
                    d,
                    vec![name.to_owned()],
                    PropertyKind::Init,
                    false,
                ) {
                    values.push(initial);
                } else if !existing {
                    return false;
                }
            }
            values
                .iter()
                .all(|expr| known_truthiness(stored(self.semantic, expr)) == Some(true))
        })
    }

    fn updates(&self, kind: AstKind<'a>) -> Option<(&'a Expression<'a>, Vec<Update<'a>>)> {
        let mut values = Vec::new();
        let target = match kind {
            AstKind::AssignmentExpression(a) => {
                let m = a.left.as_member_expression()?;
                let key = literal_members::member_key(self.semantic, m)?;
                if literal_members::access(self.semantic, m, PropertyKind::Set).is_some() {
                    return None;
                }
                values.push(Update {
                    key,
                    value: &a.right,
                    protected: false,
                });
                m.object()
            }
            AstKind::CallExpression(c) => {
                let arg = |i: usize| c.arguments.get(i)?.as_expression();
                let target = arg(0)?;
                let path = self.reflection(c)?;
                let (StaticAliasRoot::UnresolvedGlobal(global), [method]) =
                    (&path.root, path.properties.as_slice())
                else {
                    return None;
                };
                let key = || {
                    static_from_entries_key_name(literal_members::stored(self.semantic, arg(1)?))
                };
                let mut descriptor = |name: String, d: &'a Expression<'a>| {
                    let (mut data, replaced) =
                        literal_members::replacements(self.semantic, d, "value");
                    if !replaced {
                        data.extend(literal_members::lookup(
                            self.semantic,
                            d,
                            vec!["value".into()],
                            PropertyKind::Init,
                            false,
                        ));
                    }
                    let protected =
                        global == "Object" && !data.is_empty() && self.protected(target, &name, d);
                    values.extend(data.into_iter().map(|value| Update {
                        key: name.clone(),
                        value,
                        protected,
                    }));
                };
                match (global.as_str(), method.as_str()) {
                    ("Reflect", "set") => {
                        // A distinct fourth argument receives the new property.
                        return Some((
                            arg(3).unwrap_or(target),
                            vec![Update {
                                key: key()?,
                                value: arg(2)?,
                                protected: false,
                            }],
                        ));
                    }
                    ("Object" | "Reflect", "defineProperty") => descriptor(key()?, arg(2)?),
                    ("Object", "defineProperties") => {
                        let Expression::ObjectExpression(o) =
                            literal_members::stored(self.semantic, arg(1)?)
                        else {
                            return None;
                        };
                        for entry in &o.properties {
                            if let OxcObjectPropertyKind::ObjectProperty(p) = entry
                                && let Some(key) = p.key.static_name()
                            {
                                descriptor(key.into_owned(), &p.value);
                            }
                        }
                    }
                    _ => return None,
                }
                target
            }
            _ => return None,
        };
        Some((target, values))
    }

    pub(super) fn validate_fields(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let nodes = self.semantic.nodes();
        let mut writes = BTreeMap::<(NodeId, String), Vec<Write>>::new();
        for node in nodes.iter() {
            let Some((target, values)) = self.updates(node.kind()) else {
                continue;
            };
            let Some(root) = self.literal_id(target) else {
                continue;
            };
            // Inline literals are rebuilt when the enclosing expression reruns.
            if node
                .kind()
                .span()
                .contains_inclusive(nodes.get_node(root).kind().span())
            {
                continue;
            }
            let Some(home) = owner(self.semantic, root) else {
                continue;
            };
            let span = nodes.get_node(home).kind().span();
            let Some(&hook) = owners.get(&(span.start, span.end)) else {
                continue;
            };
            if owner(self.semantic, node.id()) != Some(home)
                || self.in_region_control_flow(node.id(), hook)
            {
                continue;
            }
            let site = node.kind().span();
            for Update {
                key,
                value,
                protected,
            } in values
            {
                let slot = (root, key);
                if matches!(node.kind(), AstKind::AssignmentExpression(a) if a.operator == OxcAssignmentOperator::Assign)
                    && self.is_unconditional_setup(node.id(), home)
                    && let Some(earlier) = writes.get_mut(&slot)
                {
                    for w in earlier.iter_mut().rev().take_while(|w| w.end == u32::MAX) {
                        w.end = site.end;
                    }
                }
                // Passing the component's props object preserves its identity. Reading
                // a prop or passing a destructured parameter still copies its value.
                let symbol = literal_members::stored(self.semantic, value)
                    .get_identifier_reference()
                    .and_then(|id| identifier_symbol(self.semantic.scoping(), id));
                let props = !hook && symbol.is_some_and(|symbol| {
                    let decl = self.semantic.symbol_declaration(symbol);
                    matches!(decl.kind(), AstKind::FormalParameter(p) if matches!(p.pattern, BindingPattern::BindingIdentifier(_)))
                });
                if !props
                    && !self.is_container_reference(value)
                    && self.reads_source(value, &mut BTreeSet::new())
                {
                    writes.entry(slot).or_default().push(Write {
                        owner: home,
                        hook,
                        span: site,
                        end: u32::MAX,
                        // Repeating this effect can throw even with no subsequent reader.
                        protected,
                        reported: protected,
                    });
                }
            }
        }
        if writes.is_empty() {
            return;
        }
        for node in nodes.iter() {
            let mut read =
                |source: &Expression<'a>, key: String, destructured: Option<SymbolId>| {
                    let Some(root) = self.literal_id(source) else {
                        return;
                    };
                    let Some(entries) = writes.get_mut(&(root, key)) else {
                        return;
                    };
                    let pos = node.kind().span().start;
                    for write in entries.iter_mut().filter(|w| !w.reported) {
                        let Write {
                            span,
                            owner: home,
                            hook,
                            end,
                            ..
                        } = *write;
                        if owner(self.semantic, node.id()) == Some(home)
                            && !(span.end..end).contains(&pos)
                        {
                            continue;
                        }
                        let mut transfers = Vec::new();
                        write.reported = if let Some(symbol) = destructured {
                            self.has_consumer(symbol, home, hook, node.kind().span().end)
                        } else {
                            self.is_consumer_read(
                                node.id(),
                                home,
                                hook,
                                None,
                                (span.end, end),
                                &mut transfers,
                            ) || self.follow_transfers(home, hook, transfers)
                        };
                    }
                };
            match node.kind() {
                AstKind::StaticMemberExpression(m) => {
                    read(&m.object, m.property.name.to_string(), None)
                }
                AstKind::ComputedMemberExpression(m) => {
                    if let Some(key) = static_from_entries_key_name(literal_members::stored(
                        self.semantic,
                        &m.expression,
                    )) {
                        read(&m.object, key, None);
                    }
                }
                AstKind::CallExpression(c) => {
                    if let Some((source, key)) = literal_members::reflected(self.semantic, c) {
                        read(source, key, None);
                    }
                }
                AstKind::VariableDeclarator(d)
                    if !matches!(d.id, BindingPattern::BindingIdentifier(_))
                        && let Some(source) = &d.init =>
                {
                    for id in d.id.get_binding_identifiers() {
                        if let Some(path) = literal_members::binding_path(&d.id, id.symbol_id())
                            && let Some(key) = path.first()
                        {
                            read(source, key.clone(), Some(id.symbol_id()));
                        }
                    }
                }
                _ => {}
            }
        }
        for w in writes.into_values().flatten().filter(|w| w.reported) {
            diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                    DiagnosticSeverity::Warning,
                    if w.protected {
                        "A reactive property definition can run again with a new value and throw when redefining a non-configurable, read-only property."
                    } else {
                        "A plain local property stores a reactive read. Consumers of the property cannot observe later writes."
                    },
                )
                .with_primary_span(source_span(w.span)).with_guarantee_class(GuaranteeClass::Fallback)
                .with_help(
                    "compute the value in a derived `const` or in JSX, or use untrack(() => ...) for an intentional snapshot",
                )
            );
        }
    }
}
