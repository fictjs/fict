//! Select the JSX lists whose receivers support native array dispatch.
use super::*;

pub(super) fn trusted_jsx_list_values(
    root: &JsxNode,
    reactive: &BTreeMap<BindingId, ReactiveBindingSite>,
    items: &BTreeSet<BindingId>,
) -> BTreeSet<ValueId> {
    enum Item<'a> {
        Node(&'a JsxNode),
        Child(&'a JsxChild),
    }
    let mut trusted = BTreeSet::new();
    let mut stack = vec![Item::Node(root)];
    while let Some(item) = stack.pop() {
        match item {
            Item::Node(JsxNode::Element(element)) => {
                for attribute in &element.attributes {
                    if let JsxAttribute::Named {
                        value: JsxAttributeValue::Node(node),
                        ..
                    } = attribute
                    {
                        stack.push(Item::Node(node));
                    }
                }
                stack.extend(element.children.iter().map(Item::Child));
            }
            Item::Node(JsxNode::Fragment { children, .. }) => {
                stack.extend(children.iter().map(Item::Child));
            }
            Item::Child(JsxChild::Expression {
                value,
                list,
                embedded_nodes,
                ..
            }) => {
                if matches!(list, Some(list) if trusted_receiver(list.receiver, reactive, items)) {
                    trusted.insert(*value);
                }
                stack.extend(embedded_nodes.iter().map(Item::Node));
            }
            Item::Child(JsxChild::Node(node)) => stack.push(Item::Node(node)),
            Item::Child(JsxChild::Text { .. } | JsxChild::Spread { .. }) => {}
        }
    }
    trusted
}
fn trusted_receiver(
    receiver: JsxListReceiver,
    reactive: &BTreeMap<BindingId, ReactiveBindingSite>,
    items: &BTreeSet<BindingId>,
) -> bool {
    match receiver {
        JsxListReceiver::ArrayLiteral => true,
        JsxListReceiver::Binding {
            known_array: true, ..
        } => true,
        // A proven outer array carries no array contract for its elements or their fields.
        JsxListReceiver::Binding { root, .. } if items.contains(&root) => false,
        JsxListReceiver::Binding {
            root,
            projected: false,
            known_array: false,
        } => reactive.get(&root).is_some_and(|site| {
            matches!(
                site.kind,
                ReactiveSlotKind::Signal
                    | ReactiveSlotKind::Memo
                    | ReactiveSlotKind::Async
                    | ReactiveSlotKind::AsyncAccessor
            )
        }),
        JsxListReceiver::Binding {
            root,
            projected: true,
            known_array: false,
        } => reactive
            .get(&root)
            .is_some_and(|site| site.kind == ReactiveSlotKind::Store),
    }
}
