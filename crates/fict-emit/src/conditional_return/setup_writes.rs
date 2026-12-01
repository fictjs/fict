use std::collections::{BTreeMap, BTreeSet};

use fict_hir::{
    ArrayElement, BindingId, BlockId, CallHost, CallInstruction, DeclarationKind, DeleteTarget,
    FunctionId, HirFile, HirFunction, HirInstructionKind as Instruction, LocalId, Place, PlaceBase,
    StateReceiverKind, TerminatorKind, ValueId, ValueKind, is_mutating_array_method,
    state_method_name,
};

/// Source binding identities survive closure capture and are distinct across shadowing scopes.
#[derive(Debug)]
pub(crate) struct ReplayBindings {
    aliases: BTreeMap<BindingId, Vec<BindingId>>,
    functions: BTreeMap<BindingId, FunctionId>,
    reads: Vec<BTreeMap<ValueId, BindingId>>,
}

impl ReplayBindings {
    pub(super) fn new(hir: &HirFile) -> Self {
        let mut aliases = BTreeMap::<_, Vec<_>>::new();
        let functions = fict_reactivity::immutable_local_functions(
            hir,
            &fict_reactivity::reassigned_bindings(hir),
        );
        let mut reads = Vec::with_capacity(hir.functions.len());
        for function in &hir.functions {
            let instructions = || function.blocks.iter().flat_map(|block| &block.instructions);
            let read_bindings = instructions()
                .filter_map(|instruction| {
                    let Instruction::Read { place } = &instruction.kind else {
                        return None;
                    };
                    Some((instruction.result?, place_binding(function, place)?))
                })
                .collect::<BTreeMap<_, _>>();
            for instruction in instructions() {
                let (local, value) = match &instruction.kind {
                    Instruction::Declare {
                        local,
                        initializer: Some(value),
                        ..
                    } => (*local, *value),
                    Instruction::Write { place, value } if place.is_local() => {
                        let PlaceBase::Local(local) = place.base else {
                            continue;
                        };
                        (local, *value)
                    }
                    _ => continue,
                };
                let Some(target) = function.locals[local.as_usize()].binding else {
                    continue;
                };
                if let Some(source) = read_bindings.get(&value) {
                    aliases.entry(*source).or_default().push(target);
                }
            }
            reads.push(read_bindings);
        }
        Self {
            aliases,
            functions,
            reads,
        }
    }

    fn add_aliases(
        &self,
        roots: &mut BTreeSet<BindingId>,
        bindings: impl IntoIterator<Item = BindingId>,
    ) {
        let mut pending: Vec<_> = bindings.into_iter().collect();
        while let Some(binding) = pending.pop() {
            if roots.insert(binding)
                && let Some(aliases) = self.aliases.get(&binding)
            {
                pending.extend(aliases);
            }
        }
    }

    pub(super) fn writes_outer(
        &self,
        hir: &HirFile,
        owner: &HirFunction,
        blocks: impl IntoIterator<Item = BlockId>,
        start: u32,
    ) -> bool {
        let mut direct = BTreeSet::new();
        let mut receivers = BTreeSet::new();
        let outer = owner.locals.iter().filter_map(|local| {
            if local.origin.primary_span?.start() >= start {
                return None;
            }
            let binding = local.binding?;
            match local.declaration_kind {
                DeclarationKind::Var | DeclarationKind::Let => {
                    direct.insert(binding);
                }
                DeclarationKind::Const => {}
                _ => return None,
            }
            Some(binding)
        });
        self.add_aliases(&mut receivers, outer);
        let mut pending = Vec::new();
        let mut seen = BTreeMap::<FunctionId, BTreeSet<BindingId>>::new();
        let inspect = |function: &HirFunction,
                       kind: &Instruction,
                       receivers: &BTreeSet<BindingId>,
                       pending: &mut Vec<_>| {
            let writes_local = |local: LocalId| {
                function.locals[local.as_usize()]
                    .binding
                    .is_some_and(|id| direct.contains(&id))
            };
            let writes_place = |place: &Place| {
                let roots = if place.projections.is_empty() {
                    &direct
                } else {
                    receivers
                };
                place_binding(function, place).is_some_and(|id| roots.contains(&id))
            };
            match kind {
                Instruction::Write { place, .. }
                | Instruction::ReadWrite { place, .. }
                | Instruction::Delete {
                    target: DeleteTarget::Place(place),
                } => writes_place(place),
                Instruction::Iteration {
                    targets,
                    projected_writes,
                    ..
                } => {
                    targets.iter().copied().any(writes_local)
                        || projected_writes
                            .iter()
                            .any(|(place, _)| writes_place(place))
                }
                Instruction::PatternAssignment {
                    writes,
                    projected_writes,
                    ..
                } => {
                    writes.iter().any(|write| writes_local(write.local))
                        || projected_writes
                            .iter()
                            .any(|(place, _)| writes_place(place))
                }
                Instruction::Call(call) => {
                    self.inspect_call(hir, function, call, receivers, pending)
                }
                _ => false,
            }
        };
        if blocks
            .into_iter()
            .flat_map(|block| &owner.blocks[block.as_usize()].instructions)
            .filter(|instruction| {
                instruction
                    .origin
                    .primary_span
                    .is_some_and(|span| span.start() >= start)
            })
            .any(|instruction| inspect(owner, &instruction.kind, &receivers, &mut pending))
        {
            return true;
        }
        // Follow calls made by the dispatcher. Merely creating an event handler does not run it.
        while let Some((id, inputs)) = pending.pop() {
            if seen.get(&id).is_some_and(|known| inputs.is_subset(known)) {
                continue;
            }
            let roots = seen.entry(id).or_default();
            roots.extend(inputs);
            let callee = &hir.functions[id.as_usize()];
            if callee
                .blocks
                .iter()
                .flat_map(|block| &block.instructions)
                .any(|instruction| inspect(callee, &instruction.kind, roots, &mut pending))
            {
                return true;
            }
        }
        false
    }

    fn inspect_call(
        &self,
        hir: &HirFile,
        caller: &HirFunction,
        call: &CallInstruction,
        roots: &BTreeSet<BindingId>,
        pending: &mut Vec<(FunctionId, BTreeSet<BindingId>)>,
    ) -> bool {
        let reads = &self.reads[caller.id.as_usize()];
        let is_outer = |value: ValueId| reads.get(&value).is_some_and(|id| roots.contains(id));
        let has_outer_items = |value| array_has_outer_items(caller, value, &is_outer);
        let arg = |index| {
            call.arguments
                .get(..=index)
                .filter(|prefix| prefix.iter().all(|arg| !arg.spread))
                .and_then(|prefix| prefix.last())
                .map(|arg| arg.value)
        };
        let function_value = |value: ValueId| match caller.values[value.as_usize()].kind {
            ValueKind::Function(id) => Some(id),
            _ => reads
                .get(&value)
                .and_then(|id| self.functions.get(id))
                .copied(),
        };
        let mut enqueue = |id: FunctionId, indices: &[usize]| {
            let callee = &hir.functions[id.as_usize()];
            if !callee.flags.is_generator {
                let mut inputs = roots.clone();
                self.add_aliases(
                    &mut inputs,
                    indices.iter().filter_map(|&i| parameter_binding(callee, i)),
                );
                pending.push((id, inputs));
            }
        };
        let outer_arguments = |offset| {
            call.arguments
                .iter()
                .skip(offset)
                .take_while(|arg| !arg.spread)
                .enumerate()
                .filter_map(|(i, arg)| is_outer(arg.value).then_some(i))
                .collect::<Vec<_>>()
        };
        let Some(place) = &call.callee_reference else {
            let callee = match call.host {
                CallHost::Binding(binding) => self.functions.get(&binding).copied(),
                CallHost::Function(id) => Some(id),
                _ => function_value(call.callee),
            };
            if let Some(id) = callee {
                enqueue(id, &outer_arguments(0));
            }
            return false;
        };
        let Some(method) = state_method_name(caller, place) else {
            return false;
        };
        let method = method.as_str();
        let global = match place.base {
            PlaceBase::Global(id) if place.projections.len() == 1 => {
                Some(hir.globals[id.as_usize()].name.as_str())
            }
            _ => None,
        };
        if matches!(
            (global, method),
            (
                Some("Object"),
                "assign" | "defineProperty" | "defineProperties" | "setPrototypeOf"
            ) | (
                Some("Reflect"),
                "set" | "defineProperty" | "deleteProperty" | "setPrototypeOf"
            )
        ) {
            return arg(0).is_some_and(is_outer);
        }
        if (global, method, call.state_receiver_kind)
            == (Some("Array"), "from", StateReceiverKind::Array)
        {
            if let Some(id) = arg(1).and_then(function_value) {
                let outer_items = arg(0).is_some_and(has_outer_items);
                enqueue(id, if outer_items { &[0] } else { &[] });
            }
            return false;
        }
        if let CallHost::Function(id) = call.host {
            enqueue(id, &outer_arguments(0));
            return false;
        }
        let binding = place_binding(caller, place);
        if method == "apply"
            && matches!(call.host, CallHost::ReflectApply)
            && let Some(id) = arg(0).and_then(function_value)
        {
            enqueue(
                id,
                &apply_parameters(caller, &hir.functions[id.as_usize()], arg(2), &is_outer),
            );
            return false;
        }
        if matches!(method, "call" | "apply")
            && call.state_receiver_kind == StateReceiverKind::Function
            && place.projections.len() == 1
            && let Some(id) = binding.and_then(|id| self.functions.get(&id)).copied()
            && !call.arguments.first().is_some_and(|arg| arg.spread)
        {
            let indices = if method == "apply" {
                apply_parameters(caller, &hir.functions[id.as_usize()], arg(1), &is_outer)
            } else {
                outer_arguments(1)
            };
            enqueue(id, &indices);
            return false;
        }
        let outer_receiver = binding.is_some_and(|id| roots.contains(&id));
        let receiver = match place.base {
            PlaceBase::Value(value) if place.projections.len() == 1 => {
                caller.instruction_for_result(value).map(|i| &i.kind)
            }
            _ => None,
        };
        let family = match (call.state_receiver_kind, receiver) {
            (
                StateReceiverKind::Unknown,
                Some(Instruction::New {
                    collection_kind, ..
                }),
            ) => *collection_kind,
            (family, _) => family,
        };
        if outer_receiver
            && (is_mutating_array_method(method)
                || matches!(
                    (family, method),
                    (
                        StateReceiverKind::Map | StateReceiverKind::WeakMap,
                        "set" | "delete"
                    ) | (
                        StateReceiverKind::Set | StateReceiverKind::WeakSet,
                        "add" | "delete"
                    ) | (StateReceiverKind::Map | StateReceiverKind::Set, "clear")
                ))
        {
            return true;
        }
        let Some(parameters) = synchronous_callback_parameters(family, method) else {
            return false;
        };
        let Some(callback) = arg(0).and_then(function_value) else {
            return false;
        };
        let mut inputs = if outer_receiver {
            parameters.to_vec()
        } else if let PlaceBase::Value(value) = place.base
            && place.projections.len() == 1
            && has_outer_items(value)
        {
            // The fresh array can be mutated. Only its elements may be shared with setup.
            match method {
                "reduce" | "reduceRight" => vec![1],
                "sort" | "toSorted" => vec![0, 1],
                _ => vec![0],
            }
        } else {
            Vec::new()
        };
        if matches!(method, "reduce" | "reduceRight") {
            let initial_is_outer = if call.arguments.len() == 1 {
                outer_receiver
                    || matches!(receiver, Some(Instruction::Array { elements }) if
                    (if method == "reduce" { elements.first() } else { elements.last() })
                        .is_some_and(|element| matches!(element, ArrayElement::Value(value) if is_outer(*value))))
            } else {
                arg(1).is_some_and(is_outer)
            };
            // A later iteration also receives the previous callback result as its accumulator.
            let callee = &hir.functions[callback.as_usize()];
            let returns_outer = callee.blocks.iter().any(|block| {
                let TerminatorKind::Return { value: Some(value) } = block.terminator.kind else {
                    return false;
                };
                self.reads[callback.as_usize()]
                    .get(&value)
                    .is_some_and(|binding| {
                        roots.contains(binding)
                            || inputs
                                .iter()
                                .any(|&i| parameter_binding(callee, i) == Some(*binding))
                    })
            });
            if initial_is_outer || returns_outer {
                inputs.push(0);
            }
        }
        enqueue(callback, &inputs);
        false
    }
}

fn array_has_outer_items(
    function: &HirFunction,
    value: ValueId,
    is_outer: &impl Fn(ValueId) -> bool,
) -> bool {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        if is_outer(value) {
            return true;
        }
        for element in array_elements(function, value) {
            match element {
                ArrayElement::Value(item) if is_outer(*item) => return true,
                ArrayElement::Spread { value, .. } => pending.push(*value),
                _ => {}
            }
        }
    }
    false
}

fn apply_parameters(
    caller: &HirFunction,
    callee: &HirFunction,
    list: Option<ValueId>,
    is_outer: &impl Fn(ValueId) -> bool,
) -> Vec<usize> {
    let Some(list) = list else { return Vec::new() };
    let count = callee.parameters.len();
    if is_outer(list) {
        return (0..count).collect();
    }
    let mut indices = BTreeSet::new();
    let mut position = 0;
    let mut unknown_width = false;
    let mut pending: Vec<_> = array_elements(caller, list).iter().rev().collect();
    while let Some(element) = pending.pop() {
        match element {
            ArrayElement::Spread { value, .. } => {
                if let Some(Instruction::Array { elements }) =
                    caller.instruction_for_result(*value).map(|i| &i.kind)
                {
                    pending.extend(elements.iter().rev());
                } else {
                    if is_outer(*value) {
                        indices.extend(position..count);
                    }
                    unknown_width = true;
                }
            }
            _ => {
                if matches!(element, ArrayElement::Value(v) if is_outer(*v)) {
                    if unknown_width {
                        indices.extend(position..count);
                    } else {
                        indices.insert(position);
                    }
                }
                position += 1;
            }
        }
    }
    indices.into_iter().collect()
}

fn array_elements(function: &HirFunction, value: ValueId) -> &[ArrayElement] {
    match function.instruction_for_result(value).map(|i| &i.kind) {
        Some(Instruction::Array { elements }) => elements,
        _ => &[],
    }
}

fn parameter_binding(function: &HirFunction, index: usize) -> Option<BindingId> {
    function.locals[function.parameters.get(index)?.local.as_usize()].binding
}

fn place_binding(function: &HirFunction, place: &Place) -> Option<BindingId> {
    let local = match place.base {
        PlaceBase::Local(id) => id,
        PlaceBase::Ssa(name) => name.local,
        _ => return None,
    };
    function.locals[local.as_usize()].binding
}

/// Callback arguments that can expose an object from the receiver of a synchronous method.
fn synchronous_callback_parameters(
    family: StateReceiverKind,
    method: &str,
) -> Option<&'static [usize]> {
    use StateReceiverKind::{Array, Map, Set, TypedArray};
    match (family, method) {
        (
            Array | TypedArray,
            "forEach" | "every" | "some" | "map" | "flatMap" | "filter" | "find" | "findIndex"
            | "findLast" | "findLastIndex",
        ) => Some(&[0, 2]),
        (Array | TypedArray, "reduce" | "reduceRight") => Some(&[1, 3]),
        (Array | TypedArray, "sort" | "toSorted") => Some(&[0, 1]),
        (Map | Set, "forEach") => Some(&[0, 1, 2]),
        _ => None,
    }
}
