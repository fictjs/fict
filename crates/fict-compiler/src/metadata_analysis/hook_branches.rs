use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) fn collect_hook_branch_shapes(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
    visiting: &mut BTreeSet<ValueId>,
    branches: &mut Vec<HookBranchShape>,
) {
    if !visiting.insert(value) {
        branches.push(HookBranchShape::Direct(HookSlotShape::Plain));
        return;
    }
    if let Some(kind) = known_materialized_value_read(function, value, known_bindings) {
        branches.push(HookBranchShape::Direct(HookSlotShape::Accessor(kind)));
        visiting.remove(&value);
        return;
    }
    if let Some(initializer) = stable_read_initializer(function, value) {
        collect_hook_branch_shapes(
            file,
            function,
            analysis,
            known_bindings,
            known_hooks,
            initializer,
            visiting,
            branches,
        );
        visiting.remove(&value);
        return;
    }
    let Some(instruction) = function.instruction_for_result(value) else {
        branches.push(HookBranchShape::Direct(HookSlotShape::Plain));
        visiting.remove(&value);
        return;
    };
    // A computed result is a plain value, which stays correct while nothing writes its inputs.
    let whole_result = || {
        HookBranchShape::Direct(
            match hook_slot_for_value(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                value,
                &mut BTreeSet::new(),
            ) {
                HookSlotShape::Snapshot(_)
                    if reads_settled_state(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        known_hooks,
                        value,
                    ) =>
                {
                    HookSlotShape::Plain
                }
                slot => slot,
            },
        )
    };
    let spread = |value, visiting: &mut BTreeSet<ValueId>| {
        let layout = hook_layout::layout(file, function, value);
        let mut alternatives = Vec::new();
        collect_hook_branch_shapes(
            file,
            function,
            analysis,
            known_bindings,
            known_hooks,
            value,
            visiting,
            &mut alternatives,
        );
        let mut slots = BTreeMap::new();
        for branch in alternatives {
            match branch {
                HookBranchShape::Object(properties) | HookBranchShape::Array(properties) => {
                    for (key, slot) in properties {
                        slots
                            .entry(key)
                            .and_modify(|previous| *previous = merge_hook_slots(*previous, slot))
                            .or_insert(slot);
                    }
                }
                HookBranchShape::Direct(HookSlotShape::Plain) => {}
                HookBranchShape::Direct(_) => return None,
            }
        }
        if layout.is_none() && slots.is_empty() {
            return None;
        }
        Some((layout, slots))
    };
    match &instruction.kind {
        HirInstructionKind::Conditional { test, .. }
            if !is_replayed(file, function)
                && reads_reactive_state(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    *test,
                )
                && !reads_settled_state(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    *test,
                ) =>
        {
            branches.push(HookBranchShape::Direct(HookSlotShape::Snapshot(
                instruction.origin.primary_span,
            )));
        }
        HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        } => {
            collect_hook_branch_shapes(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *consequent,
                visiting,
                branches,
            );
            collect_hook_branch_shapes(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *alternate,
                visiting,
                branches,
            );
        }
        HirInstructionKind::Sequence { values } => {
            if let Some(value) = values.last() {
                collect_hook_branch_shapes(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    *value,
                    visiting,
                    branches,
                );
            } else {
                branches.push(HookBranchShape::Direct(HookSlotShape::Plain));
            }
        }
        HirInstructionKind::Call(call) => {
            if let Some(info) = hook_info_for_call(file, function, call, known_hooks) {
                branches.push(hook_branch_from_info(&info));
            } else {
                branches.push(whole_result());
            }
        }
        HirInstructionKind::Object { entries } => {
            let mut properties = BTreeMap::new();
            for entry in entries {
                if let ObjectEntry::Spread { value: input, .. } = entry {
                    if !is_replayed(file, function)
                        && runs_reactive_function(file, function, *input)
                    {
                        branches.push(HookBranchShape::Direct(HookSlotShape::Snapshot(
                            function.values[input.as_usize()].origin.primary_span,
                        )));
                        visiting.remove(&value);
                        return;
                    }
                    match spread(*input, visiting) {
                        Some((Some(hook_layout::Layout::Object(keys)), mut slots)) => {
                            for key in keys {
                                properties.insert(
                                    key.clone(),
                                    slots.remove(&key).unwrap_or(HookSlotShape::Plain),
                                );
                            }
                        }
                        Some((None, slots))
                            if stable_object_contract(file, function, *input, known_hooks)
                                && properties.iter().all(|(key, slot)| {
                                    *slot == HookSlotShape::Plain || slots.contains_key(key)
                                }) =>
                        {
                            properties.extend(slots);
                        }
                        _ => {
                            branches.push(HookBranchShape::Direct(HookSlotShape::Conflict));
                            visiting.remove(&value);
                            return;
                        }
                    }
                    continue;
                }
                let ObjectEntry::Property {
                    key,
                    value,
                    kind: ObjectPropertyKind::Init | ObjectPropertyKind::Method,
                    prototype_setter: false,
                    ..
                } = entry
                else {
                    continue;
                };
                let slot = hook_slot_for_value(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    *value,
                    &mut BTreeSet::new(),
                );
                let (key, slot) = match key {
                    PropertyKey::Static(key) => (key.clone(), slot),
                    PropertyKey::Index(index) => (index.to_string(), slot),
                    // Callers cannot learn which member holds the accessor.
                    PropertyKey::Computed(_) => match slot {
                        HookSlotShape::Plain
                        | HookSlotShape::Accessor(ReactiveExportKind::Reader) => continue,
                        HookSlotShape::Accessor(_) => {
                            ("[computed key]".to_owned(), HookSlotShape::Conflict)
                        }
                        slot => ("[computed key]".to_owned(), slot),
                    },
                };
                properties.insert(key, slot);
            }
            branches.push(HookBranchShape::Object(properties));
        }
        HirInstructionKind::Array { elements } => {
            let mut properties = BTreeMap::new();
            let mut index = 0u64;
            for element in elements {
                match element {
                    ArrayElement::Spread { value: input, .. } => {
                        let Some((Some(hook_layout::Layout::Tuple(length)), slots)) =
                            spread(*input, visiting)
                        else {
                            branches.push(HookBranchShape::Direct(HookSlotShape::Conflict));
                            visiting.remove(&value);
                            return;
                        };
                        for (key, slot) in slots {
                            if let Ok(offset) = key.parse::<u64>() {
                                properties.insert((index + offset).to_string(), slot);
                            }
                        }
                        index += length as u64;
                    }
                    ArrayElement::Value(item) => {
                        properties.insert(
                            index.to_string(),
                            hook_slot_for_value(
                                file,
                                function,
                                analysis,
                                known_bindings,
                                known_hooks,
                                *item,
                                visiting,
                            ),
                        );
                        index += 1;
                    }
                    ArrayElement::Hole(_) => index += 1,
                }
            }
            branches.push(HookBranchShape::Array(properties));
        }
        _ => branches.push(whole_result()),
    }
    visiting.remove(&value);
}

// The public metadata lists reactive fields only. It can be forwarded when a plain
// field of unknown presence cannot mask an earlier reactive field.
fn stable_object_contract(
    file: &HirFile,
    function: &HirFunction,
    mut value: ValueId,
    hooks: &BTreeMap<BindingId, HookReturnInfo>,
) -> bool {
    let mut seen = BTreeSet::new();
    while seen.insert(value) {
        if let Some(HirInstructionKind::Call(call)) =
            function.instruction_for_result(value).map(|i| &i.kind)
        {
            return hook_info_for_call(file, function, call, hooks)
                .is_some_and(|info| !info.object_props.is_empty());
        }
        let Some(next) = stable_read_initializer(function, value) else {
            break;
        };
        value = next;
    }
    false
}
