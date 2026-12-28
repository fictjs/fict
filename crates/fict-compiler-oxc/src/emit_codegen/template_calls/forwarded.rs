//! Follow direct component returns only while every invocation is accounted
//! for. No child in the chain can also be called as a function, reconciled in
//! a list, or mounted under a different namespace.
use super::*;

type LocalRoots<'p, 'a> = BTreeMap<BindingId, (&'p JSXElement<'a>, Option<Location>)>;

fn target(
    element: &JSXElement<'_>,
    ids: &SemanticIdentities,
    components: &BTreeMap<Location, ComponentRewrite>,
) -> Option<BindingId> {
    let JSXElementName::IdentifierReference(id) = &element.opening_element.name else {
        return None;
    };
    let call = components.get(&(element.span.start, element.span.end))?;
    if element.closing_element.is_some()
        || !call.children.is_empty()
        || !call.props.iter().all(|p| {
            matches!(p, ComponentProp::Named {name, ..}
            if !matches!(name.as_str(), "key" | "ref" | "children" | "__proto__")
            && !name.starts_with("__fict"))
        })
    {
        return None;
    }
    ids.binding_for_reference(id)
}

pub(super) fn extend(
    plan: &mut Plan,
    renders: &Renders<'_>,
    uses: &BTreeMap<BindingId, usize>,
    local: &LocalRoots<'_, '_>,
    components: &BTreeMap<Location, ComponentRewrite>,
    emit: &EmitProgram,
    text: &BTreeSet<BindingId>,
) {
    let mut parents = BTreeMap::new();
    for (&root, calls) in &renders.calls {
        if uses.get(&root) != Some(&calls.len()) {
            continue;
        }
        let mut binding = root;
        let mut chain = Vec::<&JSXElement>::new();
        while let Some(&(el, template)) = local.get(&binding) {
            if let Some(leaf) = template {
                if let Some(&parent) = chain.last() {
                    parents.insert(leaf, parent);
                    plan.mount(calls, chain.len() as u32);
                    plan.render_views
                        .extend(chain.into_iter().map(|e| (e.span.start, e.span.end)));
                    plan.html_roots.insert(leaf);
                }
                break;
            }
            let Some(child) = target(el, renders.ids, components) else {
                break;
            };
            // A cycle also violates single use: either a repeated incoming
            // edge or a reference to the render root outside its mount.
            if uses.get(&child) != Some(&1) {
                break;
            }
            chain.push(el);
            binding = child;
        }
    }
    if parents.is_empty() || renders.ids.has_reserved_name("arguments") {
        return;
    }
    // Only the final pair crosses a component boundary. The parameter
    // cannot escape via rest, a whole-props reference or arguments[0].
    for function in &emit.functions {
        let Some(props) = &function.props else {
            continue;
        };
        if props.rest.is_some() || props.default.is_some() {
            continue;
        }
        let Some(parent) = function.operations.iter().find_map(|op| {
            let EmitOperation::CloneTemplate { origin, .. } = op else {
                return None;
            };
            let span = origin.primary_span?;
            parents.get(&(span.start(), span.end()))
        }) else {
            continue;
        };
        let Some(fields) = fields(parent, renders.ids, text) else {
            continue;
        };
        for prop in &props.bindings {
            let [key] = prop.path.as_slice() else {
                continue;
            };
            if prop.mode != EmitPropMode::Accessor || prop.default_value.is_some() {
                continue;
            }
            let Some(scalar) = fields.get(key.as_str()) else {
                continue;
            };
            for span in prop
                .references
                .iter()
                .filter_map(|reference| reference.primary_span)
            {
                let location = (span.start(), span.end());
                // Event specialization still requires a compiler-generated
                // reactive getter and option-free delegation at the call.
                plan.events.insert(location);
                if *scalar {
                    plan.text_children.insert(location);
                }
            }
        }
    }
}

fn fields<'p>(
    parent: &'p JSXElement<'_>,
    ids: &SemanticIdentities,
    text: &BTreeSet<BindingId>,
) -> Option<BTreeMap<&'p str, bool>> {
    let mut fields = BTreeMap::new();
    for attr in &parent.opening_element.attributes {
        let JSXAttributeItem::Attribute(attr) = attr else {
            return None;
        };
        let JSXAttributeName::Identifier(key) = &attr.name else {
            return None;
        };
        let scalar = match &attr.value {
            Some(JSXAttributeValue::StringLiteral(_)) => true,
            Some(JSXAttributeValue::ExpressionContainer(c)) => {
                match c.expression.as_expression()?.get_inner_expression() {
                    Expression::Identifier(id) => ids
                        .binding_for_reference(id)
                        .is_some_and(|binding| text.contains(&binding)),
                    Expression::StringLiteral(_)
                    | Expression::BigIntLiteral(_)
                    | Expression::NumericLiteral(_) => true,
                    _ => false,
                }
            }
            _ => false,
        };
        if fields.insert(key.name.as_str(), scalar).is_some() {
            return None;
        }
    }
    Some(fields)
}

impl<'a> AstRewriter<'a, '_> {
    pub(in super::super) fn specialize_render(
        &mut self,
        call: &mut CallExpression<'a>,
        location: Location,
    ) {
        let Some(&depth) = self.template_calls.render_calls.get(&location) else {
            return;
        };
        let fallback = call.callee.take_in(&self.allocator);
        call.callee = if depth == 0 {
            self.template_method("__fictRenderTemplate", fallback)
        } else {
            let levels = Expression::new_numeric_literal(
                call.span,
                f64::from(depth),
                None,
                NumberBase::Decimal,
                &AstBuilder::new(self.allocator),
            );
            self.template_call(
                "__fictRenderTemplateChain",
                ArenaVec::from_array_in([Argument::from(levels)], &self.allocator),
                fallback,
            )
        };
    }
}
