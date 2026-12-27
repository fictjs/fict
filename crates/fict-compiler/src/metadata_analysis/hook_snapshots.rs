//! Recognize hook results that setup computes once from reactive state.
//!
//! A hook body runs once. A bare accessor or a derived `const` that it returns stays live, because
//! the caller reads the accessor. Any other returned expression hands over the value it has during
//! setup, and a reactive test between two `return` statements selects one of them only once.

use fict_hir::{BindingKind, BlockId, CallInstruction, LocalId, Place, RuntimeBindingKind};
use fict_reactivity::{DependencySegment, imported_reactive_dependency, reassigned_locals};

use super::*;

/// Whether the hook runs again for each change of its inputs instead of once during setup, or
/// returns a promise, which settles only once.
pub(super) fn is_replayed(file: &HirFile, function: &HirFunction) -> bool {
    function.flags.is_async
        || function.flags.is_generator
        || function
            .binding
            .is_some_and(|binding| file.replayed_hooks.contains(&binding))
}

/// Whether `place` reads a member of a derived value, which is an accessor for the whole value.
pub(super) fn reads_derived_container(
    function: &HirFunction,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    place: &Place,
) -> bool {
    let local = match place.base {
        PlaceBase::Local(local) => local,
        PlaceBase::Ssa(name) => name.local,
        PlaceBase::Global(_) | PlaceBase::Value(_) => return false,
    };
    function.locals[local.as_usize()]
        .binding
        .is_some_and(|binding| known_bindings.contains_key(&binding))
}

/// Whether the returned expression `value` reads reactive state. A `const` with this initializer
/// would be derived, so returning the `const` would hand over a live accessor.
pub(super) fn is_setup_snapshot(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> bool {
    let computed = function
        .instruction_for_result(value)
        .is_some_and(|instruction| match &instruction.kind {
            // Closures and JSX read state when they run.
            HirInstructionKind::Function { .. }
            | HirInstructionKind::Jsx { .. }
            | HirInstructionKind::Literal(_)
            | HirInstructionKind::Await { .. }
            | HirInstructionKind::Yield { .. } => false,
            // Members, branches and operands are results of their own.
            HirInstructionKind::Object { .. }
            | HirInstructionKind::Array { .. }
            | HirInstructionKind::Conditional { .. }
            | HirInstructionKind::Sequence { .. }
            | HirInstructionKind::Binary {
                operator:
                    BinaryOperator::LogicalAnd
                    | BinaryOperator::LogicalOr
                    | BinaryOperator::NullishCoalescing,
                ..
            } => false,
            HirInstructionKind::Read { place } => !place.projections.is_empty(),
            HirInstructionKind::Call(call) => {
                call.macro_kind.is_none()
                    && call.reactive_kind.is_none()
                    && !call.setup_only
                    && !is_explicit_read(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        known_hooks,
                        call,
                    )
            }
            _ => true,
        });
    computed
        && (runs_reactive_function(file, function, value)
            || reads_reactive_state(file, function, analysis, known_bindings, known_hooks, value))
}

/// Whether setup runs a function or accessor for the returned `value` that reads reactive state.
pub(super) fn runs_reactive_function(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
) -> bool {
    function.values[value.as_usize()]
        .origin
        .primary_span
        .is_some_and(|span| file.returned_reads.contains(&span))
}

/// Whether every reactive input of `value` is state that nothing writes, so that `value` cannot
/// become stale.
pub(super) fn reads_settled_state(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> bool {
    // Reads inside functions were compared with this state when they were collected.
    let runs_function = function.values[value.as_usize()]
        .origin
        .primary_span
        .is_some_and(|span| {
            file.returned_reads
                .iter()
                .any(|read| span.start() <= read.start() && read.end() <= span.end())
        });
    !runs_function
        && reactive_inputs(file, function, analysis, known_bindings, known_hooks, value).all(
            |local| {
                function.locals[local.as_usize()]
                    .binding
                    .is_some_and(|binding| file.settled_state.contains(&binding))
            },
        )
}

/// Whether evaluating `value` reads reactive state. An inline hook result is not included: its
/// read is reported where it happens.
pub(super) fn reads_reactive_state(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> bool {
    reactive_inputs(file, function, analysis, known_bindings, known_hooks, value)
        .next()
        .is_some()
}

/// The locals through which `value` reads reactive state.
fn reactive_inputs<'a>(
    file: &'a HirFile,
    function: &'a HirFunction,
    analysis: &'a FunctionPassAnalysis,
    known_bindings: &'a BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &'a BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> impl Iterator<Item = LocalId> + 'a {
    analysis.dependencies.value_dependencies[value.as_usize()]
        .iter()
        .filter_map(move |path| {
            let local = path.local()?;
            let reactive = match runtime_kind(file, function, local) {
                Some(RuntimeBindingKind::Container) => {
                    path.segments.first().is_some_and(|segment| match segment {
                        DependencySegment::Static { name, optional } => is_reactive_member(
                            file,
                            function,
                            known_hooks,
                            local,
                            &Projection::StaticProperty {
                                name: name.clone(),
                                optional: *optional,
                            },
                        ),
                        DependencySegment::Index { index, optional } => is_reactive_member(
                            file,
                            function,
                            known_hooks,
                            local,
                            &Projection::Index {
                                index: *index,
                                optional: *optional,
                            },
                        ),
                        DependencySegment::Dynamic { .. } => true,
                    })
                }
                _ => {
                    is_reactive_local(file, function, analysis, known_bindings, local)
                        || imported_reactive_dependency(file, function, path)
                }
            };
            reactive.then_some(local)
        })
}

/// Whether an operator receives the value of the accessor in `slot` instead of the accessor.
/// Stores and manual accessors keep their identity.
pub(super) fn is_value_read(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
    slot: HookSlotShape,
) -> bool {
    let Some(HirInstructionKind::Read { place }) = function
        .instruction_for_result(value)
        .map(|instruction| &instruction.kind)
    else {
        return false;
    };
    let local = match place.base {
        PlaceBase::Local(local) => Some(local),
        PlaceBase::Ssa(name) => Some(name.local),
        PlaceBase::Global(_) | PlaceBase::Value(_) => None,
    };
    matches!(
        slot,
        HookSlotShape::Accessor(
            ReactiveExportKind::Signal | ReactiveExportKind::Memo | ReactiveExportKind::Async
        )
    ) && local.and_then(|local| runtime_kind(file, function, local))
        != Some(RuntimeBindingKind::Accessor)
}

fn runtime_kind(
    file: &HirFile,
    function: &HirFunction,
    local: LocalId,
) -> Option<RuntimeBindingKind> {
    let binding = function.locals[local.as_usize()].binding?;
    file.runtime_bindings
        .binary_search_by_key(&binding, |fact| fact.binding)
        .ok()
        .map(|index| file.runtime_bindings[index].kind)
}

/// A reassigned local is plain storage, even when the last assignment read reactive state. What an
/// instance of a class reads depends on the member; the frontend reports those reads.
fn is_reactive_local(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    local: LocalId,
) -> bool {
    let binding = function.locals[local.as_usize()].binding;
    if binding.is_some_and(|binding| file.bindings[binding.as_usize()].kind == BindingKind::Class) {
        return false;
    }
    // Local closures have a stable identity. The frontend records their calls
    // in returned_reads after excluding state that cannot change after setup.
    binding.is_some_and(|binding| {
        known_bindings.get(&binding).is_some_and(|kind| {
            *kind != ReactiveExportKind::Reader
                || function.locals[local.as_usize()].kind != fict_hir::LocalKind::User
        })
    }) || analysis.scopes.bindings.iter().any(|fact| {
        fact.name.local == local
            && (!matches!(
                fact.kind,
                ReactiveBindingKind::Alias | ReactiveBindingKind::Derived
            ) || !is_reassigned(file, function, local))
    })
}

/// Whether `projection` selects an accessor from the hook result stored in `local`.
fn is_reactive_member(
    file: &HirFile,
    function: &HirFunction,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    local: LocalId,
    projection: &Projection,
) -> bool {
    // A result declared by an outer function keeps the conservative answer.
    initializer(function, local).is_none_or(|call| {
        hook_result(file, function, known_hooks, call)
            .is_some_and(|shape| shape.resolve_property(projection).is_some())
    })
}

/// Whether the hook creates `local` with `createMemo` or `useContextAccessor`.
fn is_manual_accessor(function: &HirFunction, local: LocalId) -> bool {
    initializer(function, local)
        .and_then(|value| function.instruction_for_result(value))
        .is_some_and(|instruction| {
            matches!(&instruction.kind, HirInstructionKind::Call(call)
                if call.macro_kind.is_none() && call.reactive_kind == Some(ReactiveCallKind::Memo))
        })
}

fn initializer(function: &HirFunction, local: LocalId) -> Option<ValueId> {
    function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .find_map(|instruction| match instruction.kind {
            HirInstructionKind::Declare {
                local: declared,
                initializer,
                ..
            } if declared == local => initializer,
            _ => None,
        })
}

fn hook_result(
    file: &HirFile,
    function: &HirFunction,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
) -> Option<ImportedHookReturn> {
    let HirInstructionKind::Call(call) = &function.instruction_for_result(value)?.kind else {
        return None;
    };
    hook_info_for_call(file, function, call, known_hooks)
        .map(|info| ImportedHookReturn::from(&info))
}

/// `count()` and `counter.count()` ask for the current value, so the caller gets a plain value. A
/// call is the usual way to read a manual accessor such as `useContextAccessor(Theme)`, so it says
/// nothing about the intention.
fn is_explicit_read(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    call: &CallInstruction,
) -> bool {
    if !call.arguments.is_empty() {
        return false;
    }
    let callee = call.callee_reference.as_ref().or_else(|| {
        match &function.instruction_for_result(call.callee)?.kind {
            HirInstructionKind::Read { place } => Some(place),
            _ => None,
        }
    });
    let Some(Place { base, projections }) = callee else {
        return hook_result(file, function, known_hooks, call.callee)
            .and_then(|shape| shape.direct_accessor)
            .is_some_and(|kind| kind != ReactiveExportKind::Reader);
    };
    let local = match *base {
        PlaceBase::Local(local) => local,
        PlaceBase::Ssa(name) => name.local,
        PlaceBase::Value(value) => {
            return hook_result(file, function, known_hooks, value).is_some_and(|shape| {
                matches!(projections.as_slice(), [member] if shape.resolve_property(member)
                    .is_some_and(|property| property.kind != ReactiveExportKind::Reader))
            });
        }
        PlaceBase::Global(_) => return false,
    };
    let binding = function.locals[local.as_usize()].binding;
    let import = binding.and_then(|binding| file.bindings[binding.as_usize()].import.as_ref());
    match (runtime_kind(file, function, local), projections.as_slice()) {
        // The call runs a local function, which reads state on its own.
        (Some(RuntimeBindingKind::LocalReader), _) => false,
        (Some(RuntimeBindingKind::Container), [member]) => {
            initializer(function, local).is_none_or(|value| {
                hook_result(file, function, known_hooks, value)
                    .and_then(|shape| shape.resolve_property(member))
                    .is_some_and(|property| property.kind != ReactiveExportKind::Reader)
            })
        }
        (_, []) => {
            // A reader is a plain function. Calling it inside a return expression
            // computes a snapshot, even when the function is a known export.
            binding.and_then(|id| known_bindings.get(&id)) != Some(&ReactiveExportKind::Reader)
                && !is_manual_accessor(function, local)
                && (is_reactive_local(file, function, analysis, known_bindings, local)
                    || import.is_some_and(|import| import.reactive.is_some()))
        }
        (_, projections) => import.is_some_and(|import| {
            import
                .resolve_reactive_member(projections)
                .is_some_and(|member| {
                    member.kind != ReactiveExportKind::Reader
                        && member.accessor_depth == projections.len()
                })
        }),
    }
}

/// What a hook hands over at a `return`. Two statements that return the same local agree.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Outcome {
    Nothing,
    Local(LocalId),
    Value(BlockId),
}

/// The first reactive test that decides which value the hook returns.
pub(super) fn selecting_test(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
) -> Option<SourceSpan> {
    if is_replayed(file, function) {
        return None;
    }
    let cfg = &analysis.ssa.cfg;
    let reassigned = reassigned_locals(function);
    let outcomes: BTreeMap<_, _> = function
        .blocks
        .iter()
        .filter(|block| cfg.reachable[block.id.as_usize()])
        .filter_map(|block| {
            let TerminatorKind::Return { value } = block.terminator.kind else {
                return None;
            };
            let outcome = value.map_or(Outcome::Nothing, |value| {
                function
                    .instruction_for_result(value)
                    .and_then(|instruction| match &instruction.kind {
                        HirInstructionKind::Read { place } if place.projections.is_empty() => {
                            match place.base {
                                PlaceBase::Local(local) => Some(local),
                                PlaceBase::Ssa(name) => Some(name.local),
                                PlaceBase::Global(_) | PlaceBase::Value(_) => None,
                            }
                        }
                        _ => None,
                    })
                    .filter(|local| !reassigned.contains(local))
                    .map_or(Outcome::Value(block.id), Outcome::Local)
            });
            Some((block.id, outcome))
        })
        .collect();
    if outcomes.values().collect::<BTreeSet<_>>().len() < 2 {
        return None;
    }
    let reachable = |start: BlockId| {
        let mut pending = vec![start];
        let mut visited = BTreeSet::new();
        let mut found = BTreeSet::new();
        while let Some(block) = pending.pop() {
            if visited.insert(block) {
                found.extend(outcomes.get(&block).copied());
                pending.extend(cfg.successors[block.as_usize()].iter().copied());
            }
        }
        found
    };
    function
        .blocks
        .iter()
        .filter(|block| cfg.reachable[block.id.as_usize()])
        .filter_map(|block| {
            let test = match &block.terminator.kind {
                TerminatorKind::Branch { test, .. } => vec![*test],
                TerminatorKind::ForIn { object, .. } => vec![*object],
                TerminatorKind::ForOf { iterable, .. } => vec![*iterable],
                TerminatorKind::Switch {
                    discriminant,
                    cases,
                } => std::iter::once(*discriminant)
                    .chain(cases.iter().filter_map(|case| case.test))
                    .collect(),
                _ => return None,
            }
            .into_iter()
            .find(|test| {
                reads_reactive_state(file, function, analysis, known_bindings, known_hooks, *test)
                    && !reads_settled_state(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        known_hooks,
                        *test,
                    )
            })?;
            // A branch that throws or never ends returns nothing to compare.
            let mut selected = cfg.successors[block.id.as_usize()]
                .iter()
                .map(|successor| reachable(*successor))
                .filter(|outcomes| !outcomes.is_empty());
            let first = selected.next()?;
            selected
                .any(|other| other != first)
                .then(|| function.values[test.as_usize()].origin.primary_span)
                .flatten()
        })
        .min_by_key(|span| (span.start(), span.end()))
}
