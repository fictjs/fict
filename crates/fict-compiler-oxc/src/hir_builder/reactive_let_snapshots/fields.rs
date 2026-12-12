//! Reads of a plain object or array do not subscribe to later setup writes.
//! Track the written slot, not the entire object, across immutable aliases.

use super::*;
use invocation::owner;

struct Update<'a> {
    key: String,
    value: &'a Expression<'a>,
    protected: bool,
}

type Slot = (NodeId, String);

#[derive(Default)]
pub(super) struct Index {
    reads: BTreeMap<Slot, Vec<(NodeId, Option<SymbolId>)>>,
    overwrites: BTreeMap<Slot, Vec<u32>>,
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
        let mut emitted = BTreeSet::new();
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
                    // Repeating a protected property definition can throw even
                    // when no later consumer observes that property.
                    if (protected
                        || self.follow_transfers(
                            home,
                            hook,
                            vec![(Storage::Field(root, key), site.end, None)],
                        ))
                        && emitted.insert(node.id())
                    {
                        diagnostics.push(snapshot_diagnostic(site, protected));
                    }
                }
            }
        }
    }

    // Index occurrences only once and only if a reactive value reaches a field.
    fn index(&self) -> Index {
        let nodes = self.semantic.nodes();
        let mut index = Index::default();
        for node in nodes.iter() {
            let mut read =
                |source: &Expression<'a>, key: String, destructured: Option<SymbolId>| {
                    let Some(root) = self.literal_id(source) else {
                        return;
                    };
                    let slot = (root, key);
                    if let AstKind::AssignmentExpression(a) = nodes.parent_kind(node.id())
                        && a.left.span() == node.kind().span()
                        && a.operator == OxcAssignmentOperator::Assign
                    {
                        if owner(self.semantic, root)
                            .is_some_and(|home| self.is_unconditional_setup(a.node_id.get(), home))
                        {
                            index.overwrites.entry(slot).or_default().push(a.span.end);
                        }
                        return;
                    }
                    index
                        .reads
                        .entry(slot)
                        .or_default()
                        .push((node.id(), destructured));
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

        index
    }

    pub(super) fn field_consumer(
        &self,
        slot: Slot,
        home: NodeId,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        let fields = self.fields.get_or_init(|| self.index());
        let end = fields
            .overwrites
            .get(&slot)
            .and_then(|v| v.iter().copied().filter(|&e| e > start).min())
            .unwrap_or(u32::MAX);
        for &(id, destructured) in fields.reads.get(&slot).into_iter().flatten() {
            let span = self.semantic.nodes().get_node(id).kind().span();
            if owner(self.semantic, id) == Some(home) && !(start..end).contains(&span.start) {
                continue;
            }
            if let Some(symbol) = destructured {
                pending.push((Storage::Local(symbol), span.end, reader));
            } else if self.is_consumer_read(id, home, hook, reader, (start, end), pending) {
                return true;
            }
        }
        false
    }

    pub(super) fn forward_field(
        &self,
        kind: AstKind<'a>,
        home: NodeId,
        read: Span,
        pending: &mut Transfers,
    ) -> bool {
        match kind {
            AstKind::ObjectProperty(p)
                if p.kind == PropertyKind::Init && p.value.span().contains_inclusive(read) =>
            {
                let nodes = self.semantic.nodes();
                let literal = nodes.parent_id(p.node_id.get());
                if let AstKind::VariableDeclarator(d) = nodes.parent_kind(literal)
                    && let Some(id) = d.id.get_binding_identifier()
                    && let Some(key) = p.key.static_name()
                    && self.semantic.symbol_references(id.symbol_id()).all(|r| {
                        matches!(
                            nodes.parent_kind(r.node_id()),
                            AstKind::StaticMemberExpression(_)
                                | AstKind::ComputedMemberExpression(_)
                        )
                    })
                {
                    pending.push((Storage::Field(literal, key.into_owned()), d.span.end, None));
                    return true;
                }
                return false;
            }
            AstKind::CallExpression(_) | AstKind::AssignmentExpression(_) => {}
            _ => return false,
        }
        if let Some((target, values)) = self.updates(kind)
            && let Some(root) = self.literal_id(target)
            && owner(self.semantic, root) == Some(home)
        {
            for update in values {
                if update.value.span().contains_inclusive(read) {
                    pending.push((Storage::Field(root, update.key), kind.span().end, None));
                }
            }
        }
        false
    }
}

fn snapshot_diagnostic(site: Span, protected: bool) -> Diagnostic {
    let message = if protected {
        "A reactive property definition can run again with a new value and throw when redefining a non-configurable, read-only property."
    } else {
        "A plain local property stores a reactive read. Consumers of the property cannot observe later writes."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help("compute the value in a derived `const` or in JSX, or use untrack(() => ...) for an intentional snapshot")
}
