//! Detect exported functions and hook-returned functions that synchronously read reactive state.
//!
//! Publishing these functions in module metadata lets importing modules fail closed with
//! `FICT-R006` when component or hook setup stores a one-time snapshot instead of reading them
//! inside JSX, `$memo`, `$effect`, or `untrack`.

use super::*;

fn has_value_return(function: &HirFunction) -> bool {
    function.blocks.iter().any(|block| {
        matches!(
            block.terminator.kind,
            TerminatorKind::Return { value: Some(_) }
        )
    })
}

fn place_root_binding(function: &HirFunction, place: &fict_hir::Place) -> Option<BindingId> {
    let local = match place.base {
        PlaceBase::Local(local) => local,
        PlaceBase::Ssa(name) => name.local,
        PlaceBase::Global(_) | PlaceBase::Value(_) => return None,
    };
    function.locals.get(local.as_usize())?.binding
}

fn binding_for_value(function: &HirFunction, value: ValueId) -> Option<BindingId> {
    let instruction = function.instruction_for_result(value)?;
    let HirInstructionKind::Read { place } = &instruction.kind else {
        return None;
    };
    place
        .projections
        .is_empty()
        .then(|| place_root_binding(function, place))
        .flatten()
}

struct ReaderLookup<'a> {
    file: &'a HirFile,
    known_bindings: &'a BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &'a BTreeMap<BindingId, HookReturnInfo>,
    extra_reactive: &'a BTreeSet<BindingId>,
}

fn binding_kind(lookup: &ReaderLookup<'_>, binding: BindingId) -> Option<ReactiveExportKind> {
    lookup.known_bindings.get(&binding).copied().or_else(|| {
        lookup
            .file
            .bindings
            .get(binding.as_usize())?
            .import
            .as_ref()?
            .reactive
    })
}

fn callee_binding(
    file: &HirFile,
    function: &HirFunction,
    call: &fict_hir::CallInstruction,
) -> Option<BindingId> {
    match call.host {
        CallHost::Binding(binding) => Some(binding),
        CallHost::Function(target) => file
            .functions
            .get(target.as_usize())
            .and_then(|f| f.binding),
        CallHost::ReactiveScope(host) => host.callee,
        CallHost::Unknown | CallHost::ReflectApply => None,
    }
    .or_else(|| binding_for_value(function, call.callee))
}

fn call_reads_reactive(
    lookup: &ReaderLookup<'_>,
    function: &HirFunction,
    call: &fict_hir::CallInstruction,
) -> bool {
    if call.reactive_kind == Some(ReactiveCallKind::Resource) {
        return true;
    }
    if let Some(binding) = callee_binding(lookup.file, function, call) {
        if let Some(reference) = call.callee_reference.as_ref() {
            if let Some(import) = lookup
                .file
                .bindings
                .get(binding.as_usize())
                .and_then(|item| item.import.as_ref())
            {
                if let Some(member) = import.resolve_reactive_member(&reference.projections) {
                    let is_read = match member.kind {
                        ReactiveExportKind::Signal => call.arguments.is_empty(),
                        ReactiveExportKind::Memo
                        | ReactiveExportKind::Async
                        | ReactiveExportKind::AsyncAccessor
                        | ReactiveExportKind::Reader => true,
                        ReactiveExportKind::Store => {
                            reference.projections.len() > member.accessor_depth
                        }
                        ReactiveExportKind::Resource => matches!(
                            reference.projections.get(member.accessor_depth),
                            Some(Projection::StaticProperty { name, .. }) if name == "read"
                        ),
                    };
                    if is_read {
                        return true;
                    }
                }
                if import.resolve_hook_member(&reference.projections).is_some() {
                    return true;
                }
            }
            if matches!(
                binding_kind(lookup, binding),
                Some(ReactiveExportKind::Store)
            ) {
                return true;
            }
            if matches!(
                binding_kind(lookup, binding),
                Some(ReactiveExportKind::Resource)
            ) && matches!(
                reference.projections.first(),
                Some(Projection::StaticProperty { name, .. }) if name == "read"
            ) {
                return true;
            }
        } else {
            if lookup.known_hooks.contains_key(&binding) {
                return true;
            }
            if lookup.extra_reactive.contains(&binding) {
                return true;
            }
            if let Some(kind) = binding_kind(lookup, binding) {
                let is_read = match kind {
                    ReactiveExportKind::Signal => call.arguments.is_empty(),
                    ReactiveExportKind::Memo
                    | ReactiveExportKind::Async
                    | ReactiveExportKind::AsyncAccessor
                    | ReactiveExportKind::Reader => true,
                    ReactiveExportKind::Store | ReactiveExportKind::Resource => false,
                };
                if is_read {
                    return true;
                }
            }
        }
    }
    false
}

fn destructures_store(lookup: &ReaderLookup<'_>, function: &HirFunction, value: ValueId) -> bool {
    let Some(HirInstructionKind::Read { place }) =
        function.instruction_for_result(value).map(|i| &i.kind)
    else {
        return false;
    };
    let Some(binding) = place_root_binding(function, place) else {
        return false;
    };
    if place.projections.is_empty() {
        return binding_kind(lookup, binding) == Some(ReactiveExportKind::Store);
    }
    lookup.file.bindings[binding.as_usize()]
        .import
        .as_ref()
        .and_then(|import| import.resolve_reactive_member(&place.projections))
        .is_some_and(|member| member.kind == ReactiveExportKind::Store)
}

fn function_reads_reactive(lookup: &ReaderLookup<'_>, function: &HirFunction) -> bool {
    if function.flags.is_async || function.flags.is_generator || !has_value_return(function) {
        return false;
    }
    for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
        match &instruction.kind {
            HirInstructionKind::Call(call) => {
                if call_reads_reactive(lookup, function, call) {
                    return true;
                }
            }
            // A pattern reads properties even though its input is a bare store
            // reference, which by itself would preserve the store's identity.
            HirInstructionKind::SyntaxFragment { fragment, inputs }
                if let [input] = inputs.as_slice()
                    && lookup.file.syntax_fragments[fragment.as_usize()]
                        .summary
                        .pattern
                        .as_ref()
                        .is_some_and(|pattern| !pattern.declared_bindings.is_empty())
                    && destructures_store(lookup, function, *input) =>
            {
                return true;
            }
            HirInstructionKind::PatternAssignment {
                value,
                writes,
                projected_writes,
                ..
            } if (!writes.is_empty() || !projected_writes.is_empty())
                && destructures_store(lookup, function, *value) =>
            {
                return true;
            }
            HirInstructionKind::Read { place } => {
                let Some(binding) = place_root_binding(function, place) else {
                    continue;
                };
                if lookup.extra_reactive.contains(&binding) {
                    return true;
                }
                if let Some(import) = lookup
                    .file
                    .bindings
                    .get(binding.as_usize())
                    .and_then(|item| item.import.as_ref())
                    && !place.projections.is_empty()
                    && let Some(member) = import.resolve_reactive_member(&place.projections)
                {
                    let is_read = match member.kind {
                        ReactiveExportKind::Async => true,
                        ReactiveExportKind::Store => {
                            place.projections.len() > member.accessor_depth
                        }
                        _ => false,
                    };
                    if is_read {
                        return true;
                    }
                }
                if let Some(kind) = binding_kind(lookup, binding) {
                    let is_read = match kind {
                        ReactiveExportKind::Async => true,
                        ReactiveExportKind::Store => !place.projections.is_empty(),
                        _ => false,
                    };
                    if is_read {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Follow stable accessor aliases only for analyzing function bodies. Publishing
/// these as new exports would misrepresent eager module-level snapshots.
pub(super) fn collect_reactive_readers(
    file: &HirFile,
    facts: &mut LocalMetadataFacts,
    reassigned: &BTreeSet<BindingId>,
    aliases: &BTreeMap<BindingId, Vec<BindingId>>,
) {
    let known_bindings = &facts.exports;
    let known_hooks = &facts.hooks;
    let mut candidates = BTreeSet::new();
    let root = &file.functions[file.root_function.as_usize()];
    let mut binding_to_fn: BTreeMap<BindingId, FunctionId> = BTreeMap::new();
    for function in &file.functions {
        if function.id == file.root_function
            || !matches!(function.kind, FunctionKind::Plain)
            || function.flags.is_async
            || function.flags.is_generator
        {
            continue;
        }
        if function.binding.is_none() && function.parent == file.root_function {
            candidates.insert(function.id);
        }
        if let Some(binding) = function.binding
            && !reassigned.contains(&binding)
            && !known_bindings.contains_key(&binding)
            && !known_hooks.contains_key(&binding)
        {
            binding_to_fn.insert(binding, function.id);
        }
    }
    for instruction in root.blocks.iter().flat_map(|block| &block.instructions) {
        let HirInstructionKind::Declare {
            local,
            initializer: Some(value),
            ..
        } = instruction.kind
        else {
            continue;
        };
        let Some(binding) = root.locals.get(local.as_usize()).and_then(|l| l.binding) else {
            continue;
        };
        if reassigned.contains(&binding)
            || known_bindings.contains_key(&binding)
            || known_hooks.contains_key(&binding)
        {
            continue;
        }
        if let Some(HirInstructionKind::Function { function, .. }) =
            root.instruction_for_result(value).map(|inst| &inst.kind)
            && matches!(
                file.functions[function.as_usize()].kind,
                FunctionKind::Plain
            )
        {
            binding_to_fn.insert(binding, *function);
        }
    }

    // Point aliases at the same function before following calls. Record reverse
    // edges once so a deep chain of forward references needs no repeated scans.
    propagate_binding_aliases(aliases, &mut binding_to_fn);
    candidates.extend(binding_to_fn.values().copied());
    let mut inputs = known_bindings.clone();
    propagate_binding_aliases(aliases, &mut inputs);
    let lookup = ReaderLookup {
        file,
        known_bindings: &inputs,
        known_hooks,
        extra_reactive: &BTreeSet::new(),
    };
    let mut callers = BTreeMap::<FunctionId, Vec<FunctionId>>::new();
    let mut readers = BTreeSet::new();
    let mut pending = Vec::new();
    for id in candidates {
        let function = &file.functions[id.as_usize()];
        if function.flags.is_async || function.flags.is_generator || !has_value_return(function) {
            continue;
        }
        if function_reads_reactive(&lookup, function) {
            readers.insert(id);
            pending.push(id);
            continue;
        }
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Call(call) = &instruction.kind else {
                continue;
            };
            let target = match call.host {
                CallHost::Function(target) => Some(target),
                _ if call.callee_reference.is_none() => callee_binding(file, function, call)
                    .and_then(|binding| binding_to_fn.get(&binding).copied()),
                _ => None,
            };
            if let Some(target) = target {
                callers.entry(target).or_default().push(id);
            }
        }
    }
    while let Some(id) = pending.pop() {
        for &caller in callers.get(&id).into_iter().flatten() {
            if readers.insert(caller) {
                pending.push(caller);
            }
        }
    }
    for (binding, id) in binding_to_fn {
        if readers.contains(&id) && !known_hooks.contains_key(&binding) {
            facts
                .exports
                .entry(binding)
                .or_insert(ReactiveExportKind::Reader);
        }
    }
    facts.reader_functions = readers;
}

/// Whether a nested function returned by a hook synchronously reads reactive state.
pub(super) fn is_hook_reader_function(
    file: &HirFile,
    hook: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> bool {
    let inner_id = match hook.instruction_for_result(value).map(|inst| &inst.kind) {
        Some(HirInstructionKind::Function { function, .. }) => Some(*function),
        Some(HirInstructionKind::Read { place }) if place.projections.is_empty() => {
            place_root_binding(hook, place).and_then(|binding| {
                file.functions
                    .iter()
                    .find(|f| f.binding == Some(binding))
                    .map(|f| f.id)
            })
        }
        _ => None,
    };
    let Some(inner_id) = inner_id else {
        return false;
    };
    let extra_reactive: BTreeSet<BindingId> = analysis
        .scopes
        .bindings
        .iter()
        .filter_map(|fact| hook.locals.get(fact.name.local.as_usize())?.binding)
        .collect();
    let lookup = ReaderLookup {
        file,
        known_bindings,
        known_hooks,
        extra_reactive: &extra_reactive,
    };
    function_reads_reactive(&lookup, &file.functions[inner_id.as_usize()])
}
