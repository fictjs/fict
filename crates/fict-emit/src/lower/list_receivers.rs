//! Select the JSX lists whose receivers support native array dispatch.
use super::*;

/// Map each specialized list to whether its receiver needs runtime `map` dispatch.
pub(super) fn trusted_jsx_list_values(
    root: &JsxNode,
    reactive: &BTreeMap<BindingId, ReactiveBindingSite>,
    items: &BTreeSet<BindingId>,
) -> BTreeMap<ValueId, bool> {
    let mut trusted = BTreeMap::new();
    root.visit_values(|value, list| {
        if let Some(dispatch) =
            list.and_then(|list| trusted_receiver(list.receiver, reactive, items))
        {
            trusted.insert(value, dispatch);
        }
    });
    trusted
}
fn trusted_receiver(
    receiver: JsxListReceiver,
    reactive: &BTreeMap<BindingId, ReactiveBindingSite>,
    items: &BTreeSet<BindingId>,
) -> Option<bool> {
    match receiver {
        JsxListReceiver::ArrayLiteral => Some(false),
        JsxListReceiver::SignalCall { .. } => Some(true),
        JsxListReceiver::Binding {
            known_array: true, ..
        } => Some(false),
        // A proven outer array carries no array contract for its elements or their fields.
        // The runtime keeps keyed rows for a plain Array and otherwise calls its own `map`.
        JsxListReceiver::Binding { root, .. } if items.contains(&root) => Some(true),
        JsxListReceiver::Binding {
            root,
            projected: false,
            known_array: false,
        } => reactive
            .get(&root)
            .is_some_and(|site| {
                matches!(
                    site.kind,
                    ReactiveSlotKind::Signal
                        | ReactiveSlotKind::Memo
                        | ReactiveSlotKind::Async
                        | ReactiveSlotKind::AsyncAccessor
                )
            })
            .then_some(true),
        JsxListReceiver::Binding {
            root,
            projected: true,
            known_array: false,
        } => reactive
            .get(&root)
            .is_some_and(|site| site.kind == ReactiveSlotKind::Store)
            .then_some(true),
    }
}
