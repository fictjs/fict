use super::*;

pub(super) fn table_children<'a>(
    allocator: &'a Allocator,
    name: &JSXElementName<'a>,
    children: ArenaVec<'a, JSXChild<'a>>,
) -> ArenaVec<'a, JSXChild<'a>> {
    use oxc::ast::ast::JSXOpeningElement;
    if !matches!(name, JSXElementName::Identifier(tag) if tag.name == "table") {
        return children;
    }
    let builder = AstBuilder::new(allocator);
    let mut result = ArenaVec::new_in(&allocator);
    let mut pending: Vec<_> = children.into_iter().rev().collect();
    let mut section = None;
    let mut group = ArenaVec::new_in(&allocator);
    let flush = |result: &mut ArenaVec<'a, JSXChild<'a>>,
                 group: &mut ArenaVec<'a, JSXChild<'a>>,
                 section: Option<&'static str>| {
        if let (Some(name), Some(first)) = (section, group.first()) {
            let span = first.span();
            let opening = JSXOpeningElement::new(
                span,
                JSXElementName::new_identifier(span, name, &builder),
                NONE,
                ArenaVec::new_in(&allocator),
                &builder,
            );
            result.push(JSXChild::new_element(
                span,
                opening,
                group.take_in(&allocator),
                NONE,
                &builder,
            ));
        }
    };
    while let Some(child) = pending.pop() {
        if let JSXChild::Fragment(fragment) = child {
            pending.extend(fragment.unbox().children.into_iter().rev());
            continue;
        }
        if matches!(&child, JSXChild::Text(text) if crate::jsx_text::normalize_text(text.value.as_str()).is_none())
        {
            continue;
        }
        let next = match &child {
            JSXChild::Element(el) => match &el.opening_element.name {
                JSXElementName::Identifier(tag) if tag.name == "tr" => Some("tbody"),
                JSXElementName::Identifier(tag) if tag.name == "col" => Some("colgroup"),
                _ => None,
            },
            _ => None,
        };
        if next != section {
            flush(&mut result, &mut group, section);
            section = next;
        }
        if section.is_some() {
            group.push(child)
        } else {
            result.push(child)
        }
    }
    flush(&mut result, &mut group, section);
    result
}
