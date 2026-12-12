//! Track the values selected by local JSX tags. A binding copies a value,
//! an object alias shares its slots, and a spread copies those slots once.

use super::*;
use oxc::ast_visit::walk;
use oxc::syntax::node::NodeId;

pub(super) struct ClassBindingCollector<'s> {
    semantic: &'s Semantic<'s>,
    // Reactive escapes need the original class body, even after a reassignment.
    pub(super) bindings: BTreeMap<SymbolId, SourceSpan>,
    values: BTreeMap<SymbolId, NodeId>,
    fields: BTreeMap<NodeId, BTreeMap<String, NodeId>>,
}

impl<'s> ClassBindingCollector<'s> {
    pub(super) fn new(semantic: &'s Semantic<'s>) -> Self {
        Self {
            semantic,
            bindings: BTreeMap::new(),
            values: BTreeMap::new(),
            fields: BTreeMap::new(),
        }
    }

    fn local(&self, id: SymbolId) -> NodeId {
        self.values
            .get(&id)
            .copied()
            .unwrap_or_else(|| self.semantic.scoping().symbol_declaration(id))
    }

    fn select(&self, mut value: NodeId, path: &[String]) -> Option<NodeId> {
        for key in path {
            value = *self.fields.get(&value)?.get(key)?;
        }
        Some(value)
    }

    fn value(&self, expr: &Expression<'_>) -> NodeId {
        let mut path = Vec::new();
        let mut current = expr;
        let value = loop {
            current = match current.get_inner_expression() {
                Expression::Identifier(id)
                    if let Some(s) = identifier_symbol(self.semantic.scoping(), id) =>
                {
                    break self.local(s);
                }
                Expression::AssignmentExpression(a)
                    if a.operator == OxcAssignmentOperator::Assign =>
                {
                    &a.right
                }
                Expression::ConditionalExpression(c)
                    if let Some(test) = literal_members::known_truthiness(&c.test) =>
                {
                    if test {
                        &c.consequent
                    } else {
                        &c.alternate
                    }
                }
                Expression::SequenceExpression(s) if let Some(last) = s.expressions.last() => last,
                inner
                    if let Some(m) = inner.get_member_expr()
                        && let Some(key) = literal_members::member_key(self.semantic, m) =>
                {
                    path.push(key);
                    m.object()
                }
                inner => break inner.node_id(),
            };
        };
        path.reverse();
        self.select(value, &path).unwrap_or_else(|| expr.node_id())
    }
}

impl<'a> Visit<'a> for ClassBindingCollector<'_> {
    fn visit_class(&mut self, class: &Class<'a>) {
        if let Some(symbol) = class.id.as_ref().and_then(|id| id.symbol_id.get()) {
            self.bindings.insert(symbol, source_span(class.span));
        }
        walk::walk_class(self, class);
    }

    fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'a>) {
        walk::walk_variable_declarator(self, d);
        let Some(init) = &d.init else { return };
        let value = self.value(init);
        for (symbol, path) in literal_members::static_bindings(&d.id)
            .into_iter()
            .flatten()
        {
            if path.is_empty()
                && let Expression::ClassExpression(c) = init.get_inner_expression()
            {
                self.bindings.insert(symbol, source_span(c.span));
            }
            if let Some(v) = self.select(value, &path) {
                self.values.insert(symbol, v);
            }
        }
    }

    fn visit_object_expression(&mut self, object: &ObjectExpression<'a>) {
        walk::walk_object_expression(self, object);
        let mut slots = BTreeMap::new();
        for entry in &object.properties {
            match entry {
                OxcObjectPropertyKind::ObjectProperty(p) => {
                    let key = if p.computed {
                        p.key.as_expression().and_then(static_from_entries_key_name)
                    } else {
                        p.key.static_name().map(|k| k.into_owned())
                    };
                    if let Some(key) = key {
                        slots.insert(key, self.value(&p.value));
                    }
                }
                OxcObjectPropertyKind::SpreadProperty(p) => {
                    if let Some(members) = self.fields.get(&self.value(&p.argument)) {
                        slots.extend(members.clone());
                    }
                }
            }
        }
        self.fields.insert(object.node_id.get(), slots);
    }

    fn visit_array_expression(&mut self, array: &ArrayExpression<'a>) {
        walk::walk_array_expression(self, array);
        let mut slots = BTreeMap::new();
        for (i, element) in array.elements.iter().enumerate() {
            if element.is_spread() {
                break;
            }
            if let Some(v) = element.as_expression() {
                slots.insert(i.to_string(), self.value(v));
            }
        }
        self.fields.insert(array.node_id.get(), slots);
    }

    fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'a>) {
        walk::walk_assignment_expression(self, a);
        if a.operator != OxcAssignmentOperator::Assign {
            return;
        }
        let value = self.value(&a.right);
        if let Some(id) = direct_assignment_target_identifier(&a.left)
            && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
        {
            self.values.insert(symbol, value);
            if matches!(
                a.right.get_inner_expression(),
                Expression::ClassExpression(_)
            ) {
                self.bindings.insert(symbol, source_span(a.span));
            }
        } else if let Some(m) = assignment_target_member(&a.left)
            && let Some(key) = literal_members::member_key(self.semantic, m)
        {
            let target = self.value(m.object());
            self.fields.entry(target).or_default().insert(key, value);
        }
    }
}

impl Builder<'_, '_> {
    pub(super) fn validate_class_components(
        &mut self,
        classes: &ClassBindingCollector<'_>,
        tags: &[(RawJsxName, SourceSpan)],
    ) {
        for (tag, span) in tags {
            let (root, properties) = match tag {
                RawJsxName::Component(symbol) => (*symbol, &[][..]),
                RawJsxName::Member { root, properties } => (*root, properties.as_slice()),
                _ => continue,
            };
            let Some(value) = classes.select(classes.local(root), properties) else {
                continue;
            };
            if !matches!(
                self.semantic.nodes().get_node(value).kind(),
                AstKind::Class(_)
            ) {
                continue;
            }
            let mut name = self.semantic.scoping().symbol_name(root).to_owned();
            for property in properties {
                name.push('.');
                name.push_str(property);
            }
            self.diagnostics.push(
                error(
                    "FICT-COMPONENT-CLASS",
                    "class components are not supported; Fict components must be functions",
                    *span,
                )
                .with_note(format!("class JSX component: {name}"))
                .with_help("replace the class with a function component"),
            );
        }
    }
}
