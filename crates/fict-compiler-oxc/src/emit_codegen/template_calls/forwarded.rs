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
) {
    for (&root, calls) in &renders.calls {
        if uses.get(&root) != Some(&calls.len()) {
            continue;
        }
        let mut binding = root;
        let mut chain = Vec::new();
        while let Some(&(el, template)) = local.get(&binding) {
            if let Some(leaf) = template {
                if !chain.is_empty() {
                    plan.mount(calls, chain.len() as u32);
                    plan.render_views.extend(chain);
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
            chain.push((el.span.start, el.span.end));
            binding = child;
        }
    }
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
