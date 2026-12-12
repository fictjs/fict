//! Reads of a plain object or array do not subscribe to later setup writes.
//! Track the written slot, not the entire object, across immutable aliases.

use super::*;
use invocation::owner;

struct Write {
    owner: NodeId,
    hook: bool,
    span: Span,
    end: u32,
    reported: bool,
}

impl<'a> LetSnapshots<'_, 'a> {
    fn literal_id(&self, source: &Expression<'a>) -> Option<NodeId> {
        let value = literal_members::stored(self.semantic, source);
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
            let AstKind::AssignmentExpression(a) = node.kind() else {
                continue;
            };
            let Some(member) = a.left.as_member_expression() else {
                continue;
            };
            let Some(key) = literal_members::member_key(self.semantic, member) else {
                continue;
            };
            let Some(root) = self.literal_id(member.object()) else {
                continue;
            };
            let Some(home) = owner(self.semantic, root) else {
                continue;
            };
            let span = nodes.get_node(home).kind().span();
            let Some(&hook) = owners.get(&(span.start, span.end)) else {
                continue;
            };
            if owner(self.semantic, node.id()) != Some(home)
                || self.in_region_control_flow(node.id(), hook)
                || literal_members::access(self.semantic, member, PropertyKind::Set).is_some()
            {
                continue;
            }
            let slot = (root, key);
            if a.operator == OxcAssignmentOperator::Assign
                && self.is_unconditional_setup(node.id(), home)
                && let Some(earlier) = writes.get_mut(&slot)
            {
                for w in earlier.iter_mut().rev().take_while(|w| w.end == u32::MAX) {
                    w.end = a.span.end;
                }
            }
            // Passing the component's props object preserves its identity. Reading
            // a prop or passing a destructured parameter still copies its value.
            let props = !hook && literal_members::stored(self.semantic,&a.right)
                .get_identifier_reference().and_then(|id|identifier_symbol(self.semantic.scoping(),id))
                .is_some_and(|symbol|matches!(self.semantic.symbol_declaration(symbol).kind(),
                    AstKind::FormalParameter(p) if matches!(p.pattern,BindingPattern::BindingIdentifier(_))));
            if !props
                && !self.is_container_reference(&a.right)
                && self.reads_source(&a.right, &mut BTreeSet::new())
            {
                writes.entry(slot).or_default().push(Write {
                    owner: home,
                    hook,
                    span: a.span,
                    end: u32::MAX,
                    reported: false,
                });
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
                    "A plain local property stores a reactive read. Consumers of the property cannot observe later writes.",
                )
                .with_primary_span(source_span(w.span)).with_guarantee_class(GuaranteeClass::Fallback)
                .with_help(
                    "compute the value in a derived `const` or in JSX, or use untrack(() => ...) for an intentional snapshot",
                )
            );
        }
    }
}
