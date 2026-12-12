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

    fn defaulted(
        &self,
        value: Option<&NodeId>,
        default: Option<&Expression<'_>>,
    ) -> Option<NodeId> {
        value
            .copied()
            .filter(|&v| match self.semantic.nodes().get_node(v).kind() {
                AstKind::UnaryExpression(e) => e.operator != OxcUnaryOperator::Void,
                AstKind::IdentifierReference(i) if i.name == "undefined" => {
                    identifier_symbol(self.semantic.scoping(), i).is_some()
                }
                _ => true,
            })
            .or_else(|| default.map(|v| self.value(v)))
    }

    fn project<'a, 't>(
        &self,
        t: &'t AssignmentTargetMaybeDefault<'a>,
        value: Option<&NodeId>,
    ) -> Option<(&'t AssignmentTarget<'a>, NodeId)> {
        let default = match t {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => Some(&d.init),
            _ => None,
        };
        Some((assignment_binding(t)?, self.defaulted(value, default)?))
    }

    fn array_rest(&mut self, id: NodeId, value: NodeId, start: usize) {
        let slots = self.fields[&value]
            .iter()
            .filter_map(|(key, &v)| {
                let index = literal_members::array_index(key)?.checked_sub(start)?;
                Some((index.to_string(), v))
            })
            .collect();
        self.fields.insert(id, slots);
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
        if let Some(id) = d.id.get_binding_identifier()
            && let Expression::ClassExpression(c) = init.get_inner_expression()
        {
            self.bindings.insert(id.symbol_id(), source_span(c.span));
        }
        let mut pending = vec![(&d.id, Some(self.value(init)))];
        while let Some((pattern, selected)) = pending.pop() {
            if let BindingPattern::AssignmentPattern(p) = pattern {
                pending.push((&p.left, self.defaulted(selected.as_ref(), Some(&p.right))));
                continue;
            }
            let Some(value) = selected else { continue };
            if let BindingPattern::BindingIdentifier(id) = pattern {
                self.values.insert(id.symbol_id(), value);
                continue;
            }
            let Some(fields) = self.fields.get(&value) else {
                continue;
            };
            if let BindingPattern::ArrayPattern(a) = pattern {
                for (i, item) in a.elements.iter().enumerate() {
                    if let Some(next) = item {
                        pending.push((next, fields.get(&i.to_string()).copied()));
                    }
                }
                if let Some(r) = &a.rest {
                    self.array_rest(r.node_id.get(), value, a.elements.len());
                    pending.push((&r.argument, Some(r.node_id.get())));
                }
            } else if let BindingPattern::ObjectPattern(o) = pattern {
                let mut rest = o.rest.as_ref().map(|_| fields.clone());
                for p in &o.properties {
                    if let Some(k) = p.key.static_name() {
                        if let Some(tail) = &mut rest {
                            tail.remove(k.as_ref());
                        }
                        pending.push((&p.value, fields.get(k.as_ref()).copied()));
                    }
                }
                if let (Some(r), Some(rest)) = (&o.rest, rest) {
                    self.fields.insert(r.node_id.get(), rest);
                    pending.push((&r.argument, Some(r.node_id.get())));
                }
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
        let mut pending = vec![(&a.left, self.value(&a.right))];
        while let Some((target, value)) = pending.pop() {
            if let Some(id) = direct_assignment_target_identifier(target)
                && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            {
                self.values.insert(symbol, value);
                if let AstKind::Class(c) = self.semantic.nodes().get_node(value).kind() {
                    self.bindings.insert(symbol, source_span(c.span));
                }
            } else if let Some(m) = assignment_target_member(target)
                && let Some(key) = literal_members::member_key(self.semantic, m)
            {
                let dest = self.value(m.object());
                self.fields.entry(dest).or_default().insert(key, value);
            } else if let Some(fields) = self.fields.get(&value) {
                if let AssignmentTarget::ArrayAssignmentTarget(p) = target {
                    for (i, item) in p.elements.iter().enumerate() {
                        pending.extend(
                            item.as_ref()
                                .and_then(|t| self.project(t, fields.get(&i.to_string()))),
                        );
                    }
                    if let Some(r) = &p.rest {
                        self.array_rest(r.node_id.get(), value, p.elements.len());
                        pending.push((&r.target, r.node_id.get()));
                    }
                } else if let AssignmentTarget::ObjectAssignmentTarget(p) = target {
                    let mut rest = p.rest.as_ref().map(|_| fields.clone());
                    for prop in &p.properties {
                        let key = match prop {
                            AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(t) => {
                                let k = t.binding.name.as_str();
                                if let Some(id) =
                                    identifier_symbol(self.semantic.scoping(), &t.binding)
                                    && let Some(v) = self.defaulted(fields.get(k), t.init.as_ref())
                                {
                                    self.values.insert(id, v);
                                }
                                k.to_owned()
                            }
                            AssignmentTargetProperty::AssignmentTargetPropertyProperty(t) => {
                                let Some(k) = t.name.static_name() else {
                                    continue;
                                };
                                pending.extend(self.project(&t.binding, fields.get(k.as_ref())));
                                k.into_owned()
                            }
                        };
                        if let Some(tail) = &mut rest {
                            tail.remove(&key);
                        }
                    }
                    if let (Some(r), Some(rest)) = (&p.rest, rest) {
                        self.fields.insert(r.node_id.get(), rest);
                        pending.push((&r.target, r.node_id.get()));
                    }
                }
            }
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
