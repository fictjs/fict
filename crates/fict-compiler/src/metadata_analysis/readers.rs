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
    readers: &'a BTreeSet<BindingId>,
    reader_functions: &'a BTreeSet<FunctionId>,
    extra_reactive: &'a BTreeSet<BindingId>,
}

fn binding_kind(lookup: &ReaderLookup<'_>, binding: BindingId) -> Option<ReactiveExportKind> {
    lookup
        .known_bindings
        .get(&binding)
        .copied()
        .or_else(|| {
            lookup
                .readers
                .contains(&binding)
                .then_some(ReactiveExportKind::Reader)
        })
        .or_else(|| {
            lookup
                .file
                .bindings
                .get(binding.as_usize())?
                .import
                .as_ref()?
                .reactive
        })
}

fn call_reads_reactive(
    lookup: &ReaderLookup<'_>,
    function: &HirFunction,
    call: &fict_hir::CallInstruction,
) -> bool {
    if call.reactive_kind == Some(ReactiveCallKind::Resource) {
        return true;
    }
    if let CallHost::Function(target) = call.host
        && lookup.reader_functions.contains(&target)
    {
        return true;
    }
    let callee_binding = match call.host {
        CallHost::Binding(binding) => Some(binding),
        CallHost::Function(target) => lookup
            .file
            .functions
            .get(target.as_usize())
            .and_then(|f| f.binding),
        CallHost::ReactiveScope(host) => host.callee,
        CallHost::Unknown | CallHost::ReflectApply => None,
    }
    .or_else(|| binding_for_value(function, call.callee));
    if let Some(binding) = callee_binding {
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

/// Top-level non-hook, non-component functions that synchronously read reactive state.
pub(super) fn collect_reactive_readers(
    file: &HirFile,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    reassigned: &BTreeSet<BindingId>,
    aliases: &BTreeMap<BindingId, Vec<BindingId>>,
) -> BTreeSet<BindingId> {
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

    let mut readers = BTreeSet::new();
    let mut reader_functions = BTreeSet::new();
    let empty = BTreeSet::new();
    for _ in 0..=binding_to_fn.len() {
        let mut changed = false;
        for (&binding, &fn_id) in &binding_to_fn {
            if readers.contains(&binding) {
                continue;
            }
            let lookup = ReaderLookup {
                file,
                known_bindings,
                known_hooks,
                readers: &readers,
                reader_functions: &reader_functions,
                extra_reactive: &empty,
            };
            if function_reads_reactive(&lookup, &file.functions[fn_id.as_usize()]) {
                readers.insert(binding);
                reader_functions.insert(fn_id);
                changed = true;
            }
        }
        for (&source, targets) in aliases {
            if !readers.contains(&source) {
                continue;
            }
            for &alias in targets {
                if !known_bindings.contains_key(&alias)
                    && !known_hooks.contains_key(&alias)
                    && readers.insert(alias)
                {
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    readers
}

/// Anonymous default exports have no binding. Only the function that is itself
/// the export qualifies, not a closure inside an exported array or object.
pub(super) fn is_default_reader(
    file: &HirFile,
    origin: fict_hir::Origin,
    facts: &LocalMetadataFacts,
) -> bool {
    file.functions.iter().any(|function| {
        function.parent == file.root_function
            && function.kind == FunctionKind::Plain
            && function.origin.primary_span == origin.primary_span
            && function_reads_reactive(
                &ReaderLookup {
                    file,
                    known_bindings: &facts.exports,
                    known_hooks: &facts.hooks,
                    readers: &BTreeSet::new(),
                    reader_functions: &BTreeSet::new(),
                    extra_reactive: &BTreeSet::new(),
                },
                function,
            )
    })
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
    let empty_readers = BTreeSet::new();
    let empty_fns = BTreeSet::new();
    let lookup = ReaderLookup {
        file,
        known_bindings,
        known_hooks,
        readers: &empty_readers,
        reader_functions: &empty_fns,
        extra_reactive: &extra_reactive,
    };
    function_reads_reactive(&lookup, &file.functions[inner_id.as_usize()])
}
