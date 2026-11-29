//! Exact literal layout includes plain fields and trailing tuple holes omitted by public metadata.
use super::*;

#[derive(Clone, PartialEq, Eq)]
pub(super) enum Layout {
    Tuple(usize),
    Object(BTreeSet<String>),
}

pub(super) fn layout(file: &HirFile, function: &HirFunction, value: ValueId) -> Option<Layout> {
    resolve(file, function, value, &mut BTreeSet::new(), &mut 1024)
}

fn resolve(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
    active: &mut BTreeSet<(FunctionId, ValueId)>,
    remaining: &mut usize,
) -> Option<Layout> {
    if *remaining == 0 || active.len() >= 128 || !active.insert((function.id, value)) {
        return None;
    }
    *remaining -= 1;
    let mut nested = |owner: &HirFunction, input| resolve(file, owner, input, active, remaining);
    let result = match &function.instruction_for_result(value)?.kind {
        HirInstructionKind::Array { elements } => {
            let mut length = 0usize;
            for element in elements {
                let width = if let ArrayElement::Spread { value, .. } = element {
                    let Layout::Tuple(width) = nested(function, *value)? else {
                        return None;
                    };
                    width
                } else {
                    1
                };
                length = length
                    .checked_add(width)
                    .filter(|n| *n <= u32::MAX as usize)?;
            }
            Layout::Tuple(length)
        }
        HirInstructionKind::Object { entries } => {
            let mut keys = BTreeSet::new();
            for entry in entries {
                match entry {
                    ObjectEntry::Spread { value, .. } => {
                        let Layout::Object(more) = nested(function, *value)? else {
                            return None;
                        };
                        keys.extend(more);
                    }
                    ObjectEntry::Property {
                        prototype_setter: true,
                        ..
                    } => {}
                    ObjectEntry::Property { key, .. } => {
                        keys.insert(match key {
                            PropertyKey::Static(key) => key.clone(),
                            PropertyKey::Index(index) => index.to_string(),
                            PropertyKey::Computed(_) => return None,
                        });
                    }
                }
            }
            Layout::Object(keys)
        }
        HirInstructionKind::Call(call) => {
            let callee = match call.host {
                CallHost::Function(id) => file.functions.get(id.as_usize())?,
                CallHost::Binding(id) => file
                    .functions
                    .iter()
                    .find(|func| func.binding == Some(id))?,
                _ => return None,
            };
            if callee.kind != FunctionKind::Hook {
                return None;
            }
            let mut layouts =
                callee
                    .blocks
                    .iter()
                    .filter_map(|block| match block.terminator.kind {
                        TerminatorKind::Return { value } => {
                            Some(value.and_then(|value| nested(callee, value)))
                        }
                        _ => None,
                    });
            let first = layouts.next()??;
            if !layouts.all(|other| other.as_ref() == Some(&first)) {
                return None;
            }
            first
        }
        HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        } => {
            let first = nested(function, *consequent)?;
            (nested(function, *alternate)? == first).then_some(first)?
        }
        _ => nested(function, stable_read_initializer(function, value)?)?,
    };
    active.remove(&(function.id, value));
    Some(result)
}
