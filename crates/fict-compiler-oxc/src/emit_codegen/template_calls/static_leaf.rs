//! Inert children in HTML template arms. Require every use of the
//! component binding to be an insertion with the same literal-only contract.
//! A single escape, getter, spread or dynamic call preserves normal tracking.
use super::*;

#[derive(Default)]
struct Leaf {
    root: Location,
    fields: BTreeMap<String, bool>,
    projections: BTreeSet<Location>,
    events: BTreeSet<Location>,
}

impl Leaf {
    fn field(&mut self, expr: &Expression<'_>, parameter: &str, event: bool) -> Option<()> {
        let Expression::StaticMemberExpression(member) = expr else {
            return None;
        };
        let Expression::Identifier(obj) = &member.object else {
            return None;
        };
        if member.optional || obj.name != parameter {
            return None;
        }
        let key = member.property.name.to_string();
        if self
            .fields
            .insert(key, event)
            .is_some_and(|old| old != event)
        {
            return None;
        }
        Some(())
    }

    fn collect(&mut self, node: &JSXElement<'_>, parameter: &str) -> Option<()> {
        let open = &node.opening_element;
        let JSXElementName::Identifier(tag) = &open.name else {
            return None;
        };
        if !matches!(
            tag.name.as_str(),
            "a" | "article"
                | "aside"
                | "b"
                | "button"
                | "code"
                | "div"
                | "em"
                | "footer"
                | "h1"
                | "h2"
                | "h3"
                | "h4"
                | "h5"
                | "h6"
                | "header"
                | "i"
                | "label"
                | "li"
                | "main"
                | "nav"
                | "ol"
                | "p"
                | "section"
                | "small"
                | "span"
                | "strong"
                | "ul"
        ) {
            return None;
        }
        for attr in &open.attributes {
            let JSXAttributeItem::Attribute(attr) = attr else {
                return None;
            };
            let JSXAttributeName::Identifier(name) = &attr.name else {
                return None;
            };
            let key = name.name.as_str();
            let event =
                key.starts_with("on") && key.as_bytes().get(2).is_some_and(u8::is_ascii_uppercase);
            if !event
                && !matches!(
                    key,
                    "id" | "class" | "title" | "type" | "role" | "name" | "href" | "for"
                )
                && !key.starts_with("aria-")
                && !key.starts_with("data-")
            {
                return None;
            }
            match attr.value.as_ref()? {
                JSXAttributeValue::StringLiteral(_) if !event => (),
                JSXAttributeValue::ExpressionContainer(c) => {
                    let expr = c.expression.as_expression()?;
                    self.field(expr, parameter, event)?;
                    if event {
                        self.events.insert((expr.span().start, expr.span().end));
                    } else if key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    {
                        self.projections
                            .insert((expr.span().start, expr.span().end));
                    }
                }
                _ => return None,
            }
        }
        for child in &node.children {
            match child {
                JSXChild::Text(_) => (),
                JSXChild::Element(el) => self.collect(el, parameter)?,
                JSXChild::ExpressionContainer(c) => {
                    let expr = c.expression.as_expression()?;
                    self.field(expr, parameter, false)?;
                    self.projections
                        .insert((expr.span().start, expr.span().end));
                }
                _ => return None,
            }
        }
        Some(())
    }

    fn analyze(function: &Function<'_>, clones: &BTreeMap<Location, CloneRewrite>) -> Option<Self> {
        if function.r#async || function.generator || function.params.rest.is_some() {
            return None;
        }
        let [param] = function.params.items.as_slice() else {
            return None;
        };
        if param.initializer.is_some() {
            return None;
        }
        let BindingPattern::BindingIdentifier(id) = &param.pattern else {
            return None;
        };
        let [Statement::ReturnStatement(ret)] = function.body.as_ref()?.statements.as_slice()
        else {
            return None;
        };
        let Expression::JSXElement(el) = ret.argument.as_ref()?.get_inner_expression() else {
            return None;
        };
        let root = template_root(function, clones)?;
        let mut leaf = Self {
            root,
            ..Self::default()
        };
        leaf.collect(el, id.name.as_str())?;
        Some(leaf)
    }

    fn accepts(
        &self,
        element: &JSXElement<'_>,
        handlers: &BTreeSet<BindingId>,
        ids: &SemanticIdentities,
    ) -> Option<()> {
        if !element.children.is_empty() {
            return None;
        }
        let mut remaining = self.fields.clone();
        for attr in &element.opening_element.attributes {
            let JSXAttributeItem::Attribute(attr) = attr else {
                return None;
            };
            let JSXAttributeName::Identifier(name) = &attr.name else {
                return None;
            };
            let key = name.name.as_str();
            if matches!(key, "key" | "ref" | "children" | "__proto__") || key.starts_with("__fict")
            {
                return None;
            }
            match (remaining.remove(key)?, attr.value.as_ref()?) {
                (false, JSXAttributeValue::StringLiteral(_)) => (),
                (true, JSXAttributeValue::ExpressionContainer(c)) => {
                    let Expression::Identifier(id) = c.expression.as_expression()? else {
                        return None;
                    };
                    if !handlers.contains(&ids.binding_for_reference(id)?) {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        remaining.is_empty().then_some(())
    }
}

struct Calls<'p> {
    ids: &'p SemanticIdentities,
    leaves: BTreeMap<BindingId, Leaf>,
    handlers: BTreeSet<BindingId>,
    components: &'p BTreeMap<Location, ComponentRewrite>,
    // The corresponding VNode arm can place this same child in foreign content.
    eligible: BTreeMap<Location, bool>,
    invocations: BTreeMap<BindingId, Vec<Location>>,
}

impl<'a> Visit<'a> for Calls<'_> {
    fn visit_variable_declaration(&mut self, d: &VariableDeclaration<'a>) {
        if d.kind == VariableDeclarationKind::Const {
            for item in &d.declarations {
                if let BindingPattern::BindingIdentifier(id) = &item.id
                    && matches!(item.init, Some(Expression::ArrowFunctionExpression(_)))
                    && let Some(binding) = id
                        .symbol_id
                        .get()
                        .and_then(|s| self.ids.binding_for_symbol(s))
                {
                    self.handlers.insert(binding);
                }
            }
        }
        walk::walk_variable_declaration(self, d);
    }
    fn visit_jsx_element(&mut self, el: &JSXElement<'a>) {
        let location = (el.span.start, el.span.end);
        if let JSXElementName::IdentifierReference(id) = &el.opening_element.name
            && self.eligible.contains_key(&location)
            && let Some(binding) = self.ids.binding_for_reference(id)
            && let Some(leaf) = self.leaves.get(&binding)
            && self.components.get(&location).is_some_and(|c| {
                c.props.iter().all(|p| {
                    matches!(
                        p,
                        ComponentProp::Named {
                            getter: false,
                            non_reactive: false,
                            reactive_function: false,
                            ..
                        }
                    )
                })
            })
            && leaf.accepts(el, &self.handlers, self.ids).is_some()
        {
            self.invocations.entry(binding).or_default().push(location);
        }
        walk::walk_jsx_element(self, el);
    }
}

pub(super) fn extend(
    plan: &mut Plan,
    uses: &BTreeMap<BindingId, usize>,
    program: &Program<'_>,
    ids: &SemanticIdentities,
    components: &BTreeMap<Location, ComponentRewrite>,
    clones: &BTreeMap<Location, CloneRewrite>,
) {
    if components.is_empty() || (plan.html_roots.is_empty() && plan.guarded_roots.is_empty()) {
        return;
    }
    let mut leaves = BTreeMap::new();
    for statement in &program.body {
        if let Statement::FunctionDeclaration(f) = statement
            && let Some(binding) =
                f.id.as_ref()
                    .and_then(|id| id.symbol_id.get())
                    .and_then(|s| ids.binding_for_symbol(s))
            && let Some(leaf) = Leaf::analyze(f, clones)
        {
            leaves.insert(binding, leaf);
        }
    }
    if leaves.is_empty() {
        return;
    }
    let mut eligible = BTreeMap::new();
    for root in plan.html_roots.union(&plan.guarded_roots) {
        for step in &clones[root].steps {
            if let FineJsxStep::Insert {
                before: Some(_),
                namespace: DomNamespace::Html,
                value_origin,
                ..
            } = step
            {
                eligible.insert(
                    (value_origin.start(), value_origin.end()),
                    plan.guarded_roots.contains(root),
                );
            }
        }
    }
    let mut calls = Calls {
        ids,
        leaves,
        handlers: BTreeSet::new(),
        components,
        eligible,
        invocations: BTreeMap::new(),
    };
    calls.visit_program(program);
    for (binding, locations) in calls.invocations {
        if uses.get(&binding) == Some(&locations.len()) {
            let leaf = &calls.leaves[&binding];
            if locations.iter().any(|location| calls.eligible[location]) {
                plan.guarded_roots.insert(leaf.root);
            } else {
                plan.html_roots.insert(leaf.root);
            }
            plan.leaf_calls.extend(locations);
            plan.strings.extend(&leaf.projections);
            plan.events.extend(&leaf.events);
        }
    }
}
