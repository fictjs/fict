use std::collections::{BTreeMap, BTreeSet};

use fict_diagnostics::{
    Diagnostic, DiagnosticCode, DiagnosticSeverity, GuaranteeClass, SourceSpan,
};
use fict_emit::{EmitProgram, ReactiveExecutionCapability};
use fict_hir::{
    BindingId, BlockId, CallHost, DeleteTarget, FictMacroKind, FunctionId, FunctionKind, HirFile,
    HirFunction, HirInstruction, HirInstructionKind, ImportedHookReturn, ImportedReactiveKind,
    LiveRegion, LocalId, MutationEffect, PlaceBase, Projection, Purity, ReactiveCallKind,
    TerminatorKind, ValueId,
};
use fict_reactivity::{
    DependencyBase, DependencyPath, DependencySegment, StructuredConstruct,
    StructuredConstructKind, consumed_values,
};

use crate::{CorePassOutput, FunctionPassAnalysis};

pub(crate) fn reactive_control_flow_diagnostics(
    core: &CorePassOutput,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
    emit: Option<&EmitProgram>,
) -> Vec<Diagnostic> {
    let mut diagnostics = hook_owner_region_diagnostics(&core.hir, emit);
    let mut missing_regions = missing_region_diagnostics(&core.hir, emit);
    diagnostics.extend(component_root_diagnostics(emit));
    diagnostics.extend(inline_hook_read_diagnostics(&core.hir, emit));
    for analysis in &core.functions {
        let function = &core.hir.functions[analysis.function.as_usize()];
        if function.kind != FunctionKind::Component {
            continue;
        }

        let tracked_locals: BTreeSet<_> = analysis
            .scopes
            .bindings
            .iter()
            .map(|binding| binding.name.local)
            .collect();
        let core_reactive_control_paths: BTreeSet<_> = analysis
            .scopes
            .blocks
            .iter()
            .flat_map(|block| &block.control_flow_reads)
            .cloned()
            .collect();
        let reactive_paths = |control: ValueId| {
            reactive_control_paths(
                &analysis.dependencies.value_dependencies[control.as_usize()],
                &tracked_locals,
                &core_reactive_control_paths,
                function,
                local_hook_returns,
            )
        };
        let invokes_user_code = |control: ValueId| {
            let mut safe = accessor_reads(&core.hir, analysis, control, local_hook_returns);
            value_has_unsafe_control_work(&core.hir, function, control, &mut safe)
        };
        let is_live = |construct: &StructuredConstruct, join: Option<BlockId>| {
            let returns = ReactiveExecutionCapability::ConditionalReturn;
            construct_has_emit_capability(emit, function, construct, returns)
                || construct_body_is_proven_inert(function, construct, join)
        };
        let span_of = |control: ValueId, block: BlockId| {
            let block = &function.blocks[block.as_usize()];
            let control = &function.values[control.as_usize()];
            control
                .origin
                .primary_span
                .or(block.terminator.origin.primary_span)
        };
        let mut unsupported = BTreeSet::new();
        let mut primary_span: Option<SourceSpan> = None;
        for construct in &analysis.structurize.constructs {
            if runs_in_live_region(&core.hir, emit, function, construct) {
                continue;
            }
            match &construct.kind {
                StructuredConstructKind::Conditional { join, .. } => {
                    let Some(block) = function.blocks.get(construct.header.as_usize()) else {
                        continue;
                    };
                    let TerminatorKind::Branch { test, .. } = block.terminator.kind else {
                        continue;
                    };
                    let mut paths = reactive_paths(test);
                    include_synchronous_control(&core.hir, function, test, &mut paths);
                    if paths.is_empty() || !invokes_user_code(test) && is_live(construct, *join) {
                        continue;
                    }

                    unsupported.extend(paths);
                    record_primary_span(&mut primary_span, span_of(test, construct.header));
                }
                StructuredConstructKind::Loop { .. } => {
                    for (control, block_id) in loop_control_values(function, construct) {
                        let mut paths = reactive_paths(control);
                        include_synchronous_control(&core.hir, function, control, &mut paths);
                        if paths.is_empty() {
                            continue;
                        }
                        unsupported.extend(paths);
                        record_primary_span(&mut primary_span, span_of(control, block_id));
                    }
                }
                StructuredConstructKind::Switch { join, .. } => {
                    let mut switch_paths = BTreeSet::new();
                    let mut condition_invokes_user_code = false;
                    let mut switch_primary_span = None;
                    for (control, block_id) in switch_control_values(function, construct) {
                        let mut paths = reactive_paths(control);
                        include_synchronous_control(&core.hir, function, control, &mut paths);
                        if paths.is_empty() {
                            continue;
                        }
                        switch_paths.extend(paths);
                        condition_invokes_user_code |= invokes_user_code(control);
                        record_primary_span(&mut switch_primary_span, span_of(control, block_id));
                    }
                    if switch_paths.is_empty()
                        || !condition_invokes_user_code && is_live(construct, *join)
                    {
                        continue;
                    }

                    unsupported.extend(switch_paths);
                    record_primary_span(&mut primary_span, switch_primary_span);
                }
                StructuredConstructKind::Try { .. } => {}
            }
        }
        if unsupported.is_empty() {
            continue;
        }
        // One report covers all control flow of a component.
        missing_regions.retain(|(owner, _)| *owner != function.id);

        let names = display_names(function, &unsupported);
        let displayed = if names.is_empty() {
            "reactive values".to_owned()
        } else {
            names.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
        };
        let remainder = names
            .len()
            .checked_sub(5)
            .filter(|remaining| *remaining > 0)
            .map_or_else(String::new, |remaining| format!(" (+{remaining} more)"));
        let mut diagnostic = Diagnostic::new(
            DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
            DiagnosticSeverity::Warning,
            format!(
                "Reactive control-flow reads ({displayed}{remainder}) force region re-execution. Prefer expression-only branching or iteration in JSX (for example, ternary, logical, or map expressions) when you want finer-grained updates."
            ),
        )
        .with_guarantee_class(GuaranteeClass::Fallback)
        .with_help(
            "move the branch or loop into JSX, or compute the value as a derived `const`; a top-level statement runs again by itself only when it does nothing except assign locals that setup code does not read afterwards",
        );
        if let Some(span) = primary_span {
            diagnostic = diagnostic.with_primary_span(span);
        }
        diagnostics.push(diagnostic);
    }
    diagnostics.extend(
        missing_regions
            .into_iter()
            .map(|(_, diagnostic)| diagnostic),
    );
    diagnostics
}

fn component_root_diagnostics(emit: Option<&EmitProgram>) -> Vec<Diagnostic> {
    emit.into_iter().flat_map(|emit| &emit.functions)
        .flat_map(|function| &function.operations)
        .filter_map(|operation| {
            let fict_emit::EmitOperation::Return {
                component_root: Some(fict_emit::ComponentRoot::Snapshot(reason)), origin, ..
            } = operation else { return None; };
            let work = match reason {
                fict_emit::ComponentRootHazard::Setup => "hook or runtime setup",
                fict_emit::ComponentRootHazard::Suspension => "await or yield",
                fict_emit::ComponentRootHazard::Mutation => "an assignment, update or deletion",
            };
            let mut diagnostic = Diagnostic::new(
                DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                DiagnosticSeverity::Warning,
                format!("Component root expression contains {work} and cannot safely re-evaluate as a reactive child."),
            ).with_guarantee_class(GuaranteeClass::Fallback)
             .with_help("move setup, suspension and writes into statements before the return; return a value-only expression for reactive rendering");
            if let Some(span) = origin.primary_span { diagnostic = diagnostic.with_primary_span(span); }
            Some(diagnostic)
        }).collect()
}

/// Report expressions that call a hook and read the accessor it returns in one step. The call can
/// only run during setup, so nothing reads the accessor again. An accessor that the runtime creates,
/// as in `useContextAccessor(Theme)()`, is the same case. JSX reads both of them again.
fn inline_hook_read_diagnostics(file: &HirFile, emit: Option<&EmitProgram>) -> Vec<Diagnostic> {
    let mut diagnostics = Vec::new();
    for emitted in emit.into_iter().flat_map(|emit| &emit.functions) {
        if !matches!(emitted.kind, FunctionKind::Component | FunctionKind::Hook) {
            continue;
        }
        let function = &file.functions[emitted.source.as_usize()];
        let call = |value: ValueId| match &function.instruction_for_result(value)?.kind {
            HirInstructionKind::Call(call) => Some(call),
            _ => None,
        };
        let reads: Vec<_> = emitted
            .operations
            .iter()
            .filter_map(|operation| {
                let fict_emit::EmitOperation::ReadReactive {
                    source_result,
                    origin,
                    ..
                } = operation
                else {
                    return None;
                };
                let result = match &function.instruction_for_result(*source_result)?.kind {
                    HirInstructionKind::Read { place } => match place.base {
                        PlaceBase::Value(value) => value,
                        _ => return None,
                    },
                    _ => *source_result,
                };
                call(result)
                    .filter(|call| call.macro_kind.is_none() && call.reactive_kind.is_none())?;
                Some((*source_result, origin.primary_span?))
            })
            .collect();
        let instructions = || function.blocks.iter().flat_map(|block| &block.instructions);
        let created: Vec<_> = instructions()
            .filter_map(|instruction| {
                let HirInstructionKind::Call(read) = &instruction.kind else {
                    return None;
                };
                (call(read.callee)?.reactive_kind == Some(ReactiveCallKind::Memo)).then_some(())?;
                Some((instruction.result?, instruction.origin.primary_span?))
            })
            .collect();
        if reads.is_empty() && created.is_empty() {
            continue;
        }
        // `useCounter()()` asks for the current value, and a statement ignores it.
        let mut ignored = BTreeSet::new();
        // An initial value is read once by design. A component root has its own diagnostic.
        let mut excluded: Vec<_> = emitted
            .operations
            .iter()
            .filter_map(|operation| match operation {
                fict_emit::EmitOperation::Return {
                    component_root: Some(fict_emit::ComponentRoot::Snapshot(_)),
                    origin,
                    ..
                } => origin.primary_span,
                _ => None,
            })
            .collect();
        let mut rendered = Vec::new();
        for instruction in instructions() {
            let call = match &instruction.kind {
                HirInstructionKind::Call(call) => call,
                HirInstructionKind::Jsx { .. } => {
                    rendered.extend(instruction.origin.primary_span);
                    continue;
                }
                _ => continue,
            };
            if call.macro_kind == Some(FictMacroKind::State)
                || call.reactive_kind == Some(ReactiveCallKind::Store)
            {
                excluded.extend(instruction.origin.primary_span);
            } else if call.arguments.is_empty() {
                ignored.insert(call.callee);
            }
        }
        let within = |outer: &[SourceSpan], span: SourceSpan| {
            outer
                .iter()
                .any(|outer| outer.start() <= span.start() && span.end() <= outer.end())
        };
        let consumed = consumed_values(file, function);
        let hooks = reads
            .into_iter()
            .filter(|(value, _)| !ignored.contains(value))
            .map(|(value, span)| {
                (
                    value,
                    span,
                    "This expression calls a hook and reads the accessor it returns in one step; the hook runs only during setup, so the result keeps a one-time snapshot.",
                    "assign the hook result to a `const` first, then use that `const` in the expression",
                )
            });
        let created = created
            .into_iter()
            .map(|(value, span)| {
                (
                    value,
                    span,
                    "This expression creates an accessor and reads it in one step; it runs only during setup, so the result keeps a one-time snapshot.",
                    "assign the accessor to a `const` first, then read that `const` in the expression",
                )
            });
        for (value, span, message, help) in hooks.chain(created) {
            if !consumed.contains(&value) || within(&excluded, span) || within(&rendered, span) {
                continue;
            }
            diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                    DiagnosticSeverity::Warning,
                    message,
                )
                .with_primary_span(span)
                .with_guarantee_class(GuaranteeClass::Fallback)
                .with_help(help),
            );
        }
    }
    diagnostics
}

fn hook_owner_region_diagnostics(file: &HirFile, emit: Option<&EmitProgram>) -> Vec<Diagnostic> {
    let Some(emit) = emit else {
        return Vec::new();
    };
    let mut diagnostics = Vec::new();
    for function in &emit.functions {
        if function.kind != FunctionKind::Hook {
            continue;
        }
        for operation in &function.operations {
            let fict_emit::EmitOperation::ControlFlowRegion {
                outputs, origin, ..
            } = operation
            else {
                continue;
            };
            let eager_outputs: Vec<_> = outputs
                .iter()
                .filter(|output| !output.owner_references.is_empty())
                .collect();
            // JSX in the body of a hook reads the output again.
            let region = origin
                .primary_span
                .and_then(|span| file.live_regions.get(&span));
            if eager_outputs.is_empty() || region.is_some_and(|region| !region.read_by_setup) {
                continue;
            }
            let displayed = eager_outputs
                .iter()
                .take(5)
                .map(|output| output.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let remainder = eager_outputs
                .len()
                .checked_sub(5)
                .filter(|remaining| *remaining > 0)
                .map_or_else(String::new, |remaining| format!(" (+{remaining} more)"));
            let mut diagnostic = Diagnostic::new(
                DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                DiagnosticSeverity::Warning,
                format!(
                    "Reactive hook control-flow outputs ({displayed}{remainder}) are read directly by the hook body and materialize value snapshots."
                ),
            )
            .with_guarantee_class(GuaranteeClass::Fallback)
            .with_help(
                "read the output inside a returned closure/accessor, rewrite the branch as a derived expression, or memoize the returned value explicitly",
            );
            if let Some(span) = eager_outputs
                .iter()
                .flat_map(|output| &output.owner_references)
                .filter_map(|reference| reference.primary_span)
                .min_by_key(|span| (span.start(), span.end()))
                .or(origin.primary_span)
            {
                diagnostic = diagnostic.with_primary_span(span);
            }
            diagnostics.push(diagnostic);
        }
    }
    diagnostics
}

/// Report control flow of a component or hook that was expected to run again but got no memo.
fn missing_region_diagnostics(
    file: &HirFile,
    emit: Option<&EmitProgram>,
) -> Vec<(FunctionId, Diagnostic)> {
    let mut diagnostics = Vec::new();
    for emitted in emit.into_iter().flat_map(|emit| &emit.functions) {
        let owner = emitted.origin.primary_span;
        let Some(owner) =
            owner.filter(|_| matches!(emitted.kind, FunctionKind::Component | FunctionKind::Hook))
        else {
            continue;
        };
        for (region, live) in &file.live_regions {
            let inner = |function: &HirFunction| {
                function.id != emitted.source
                    && matches!(function.kind, FunctionKind::Component | FunctionKind::Hook)
                    && function
                        .origin
                        .primary_span
                        .is_some_and(|span| encloses(span, *region))
                    && function
                        .origin
                        .primary_span
                        .is_some_and(|span| encloses(owner, span))
            };
            // After an early `return`, the rest of a component runs again as one branch.
            let in_branch = emitted.operations.iter().any(|operation| {
                matches!(operation, fict_emit::EmitOperation::ConditionalReturn {
                    covered_control_flow, ..
                } if covered_control_flow.contains(region))
            });
            if !encloses(owner, *region)
                || in_branch
                || file.functions.iter().any(inner)
                || has_region(emitted, *region, live)
            {
                continue;
            }
            diagnostics.push((
                emitted.source,
                Diagnostic::new(
                    DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
                    DiagnosticSeverity::Warning,
                    "The compiler cannot run this control flow again when its reactive inputs change; the locals that it assigns keep one-time snapshots.",
                )
                .with_primary_span(*region)
                .with_guarantee_class(GuaranteeClass::Fallback)
                .with_help("compute each assigned local as a derived `const` instead"),
            ));
        }
    }
    diagnostics
}

fn encloses(outer: SourceSpan, inner: SourceSpan) -> bool {
    outer.start() <= inner.start() && inner.end() <= outer.end()
}

/// Whether a memo runs the control flow at `region` and owns every local that it assigns.
fn has_region(emitted: &fict_emit::EmitFunction, region: SourceSpan, live: &LiveRegion) -> bool {
    emitted.operations.iter().any(|operation| {
        matches!(operation, fict_emit::EmitOperation::ControlFlowRegion { outputs, origin, .. }
            if origin.primary_span == Some(region)
                && live
                    .outputs
                    .iter()
                    .all(|binding| outputs.iter().any(|output| output.binding == *binding)))
    })
}

fn include_synchronous_control(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
    paths: &mut Vec<DependencyPath>,
) {
    if paths.is_empty()
        && function.values[value.as_usize()]
            .origin
            .primary_span
            .is_some_and(|span| file.synchronous_reads.contains_key(&span))
    {
        paths.push(DependencyPath {
            base: DependencyBase::Value(value),
            segments: Vec::new(),
        });
    }
}

fn reactive_control_paths(
    paths: &[DependencyPath],
    tracked_locals: &BTreeSet<fict_hir::LocalId>,
    core_reactive_control_paths: &BTreeSet<DependencyPath>,
    function: &HirFunction,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> Vec<DependencyPath> {
    let is_reactive = |path: &&DependencyPath| {
        core_reactive_control_paths.contains(*path)
            || path
                .local()
                .is_some_and(|local| tracked_locals.contains(&local))
            || local_hook_reactive_dependency(function, path, local_hook_returns)
    };
    paths.iter().filter(is_reactive).cloned().collect()
}

fn local_hook_reactive_dependency(
    function: &HirFunction,
    path: &DependencyPath,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> bool {
    let call_result = match path.base {
        DependencyBase::Value(value) => value,
        DependencyBase::Ssa(name) => {
            if hook_root_reassigned(function, name.local) {
                return false;
            }
            let Some(initializer) = initializer(function, name.local) else {
                return false;
            };
            initializer
        }
        DependencyBase::Global(_) => return false,
    };
    let Some(instruction) = function.instruction_for_result(call_result) else {
        return false;
    };
    let HirInstructionKind::Call(call) = &instruction.kind else {
        return false;
    };
    let CallHost::Binding(binding) = call.host else {
        return false;
    };
    if call
        .callee_reference
        .as_ref()
        .is_some_and(|place| !place.projections.is_empty())
    {
        return false;
    }
    let Some(shape) = local_hook_returns.get(&binding) else {
        return false;
    };
    if path.segments.is_empty() {
        return shape
            .direct_accessor
            .is_some_and(|kind| kind != fict_hir::ImportedReactiveKind::Reader);
    }
    if shape.direct_accessor.is_some() {
        return false;
    }
    let projection = match &path.segments[0] {
        DependencySegment::Static { name, optional } => Projection::StaticProperty {
            name: name.clone(),
            optional: *optional,
        },
        DependencySegment::Index { index, optional } => Projection::Index {
            index: *index,
            optional: *optional,
        },
        DependencySegment::Dynamic { .. } => return false,
    };
    shape
        .resolve_property(&projection)
        .is_some_and(|property| property.kind != fict_hir::ImportedReactiveKind::Reader)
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

fn hook_root_reassigned(function: &HirFunction, local: fict_hir::LocalId) -> bool {
    function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .any(|instruction| match &instruction.kind {
            HirInstructionKind::Write { place, .. }
            | HirInstructionKind::ReadWrite { place, .. }
                if place.projections.is_empty() =>
            {
                match place.base {
                    PlaceBase::Local(candidate) => candidate == local,
                    PlaceBase::Ssa(name) => name.local == local,
                    PlaceBase::Global(_) | PlaceBase::Value(_) => false,
                }
            }
            HirInstructionKind::PatternAssignment { writes, .. } => {
                writes.iter().any(|write| write.local == local)
            }
            _ => false,
        })
}

fn loop_control_values(
    function: &HirFunction,
    construct: &StructuredConstruct,
) -> Vec<(ValueId, BlockId)> {
    let mut controls = Vec::new();
    // A component loop executes only during its owning render. Every CFG decision nested in that
    // loop can therefore make the loop result stale, including `continue`/`break` predicates; the
    // backedge/header predicate alone is not a sufficient fail-closed boundary.
    for block_id in &construct.blocks {
        let block = &function.blocks[block_id.as_usize()];
        let value = match &block.terminator.kind {
            TerminatorKind::Branch { test, .. } => Some(*test),
            TerminatorKind::ForIn { object, .. } => Some(*object),
            TerminatorKind::ForOf { iterable, .. } => Some(*iterable),
            TerminatorKind::Switch { discriminant, .. } => Some(*discriminant),
            TerminatorKind::Return { .. }
            | TerminatorKind::Throw { .. }
            | TerminatorKind::Goto { .. }
            | TerminatorKind::Try { .. }
            | TerminatorKind::Unreachable => None,
        };
        if let Some(value) = value {
            controls.push((value, *block_id));
        }
    }
    controls.sort_unstable();
    controls.dedup();
    controls
}

fn switch_control_values(
    function: &HirFunction,
    construct: &StructuredConstruct,
) -> Vec<(ValueId, BlockId)> {
    let mut controls = Vec::new();
    let header = &function.blocks[construct.header.as_usize()];
    if let Some(hint) = &header.source_hint
        && !hint.switch_cases.is_empty()
    {
        for test_block in hint.switch_cases.iter().filter_map(|case| case.test) {
            let block = &function.blocks[test_block.as_usize()];
            if let TerminatorKind::Branch { test, .. } = block.terminator.kind {
                controls.push((test, test_block));
            }
        }
    } else if let TerminatorKind::Switch {
        discriminant,
        cases,
    } = &header.terminator.kind
    {
        controls.push((*discriminant, construct.header));
        controls.extend(
            cases
                .iter()
                .filter_map(|case| case.test.map(|test| (test, construct.header))),
        );
    }
    controls.sort_unstable();
    controls.dedup();
    controls
}

fn record_primary_span(primary: &mut Option<SourceSpan>, candidate: Option<SourceSpan>) {
    if primary.is_none_or(|current| {
        candidate.is_some_and(|candidate| candidate.start() < current.start())
    }) {
        *primary = candidate;
    }
}

fn construct_has_emit_capability(
    emit: Option<&EmitProgram>,
    function: &HirFunction,
    construct: &StructuredConstruct,
    capability: ReactiveExecutionCapability,
) -> bool {
    let span = function
        .blocks
        .get(construct.header.as_usize())
        .and_then(|block| block.source_hint.as_ref())
        .and_then(|hint| hint.origin.primary_span);
    emit.zip(span).is_some_and(|(emit, span)| {
        emit.has_reactive_execution_capability(function.id, span, capability)
    })
}

/// Whether the construct runs again in a memo that owns every local it assigns, and nothing
/// reads these locals only once.
fn runs_in_live_region(
    file: &HirFile,
    emit: Option<&EmitProgram>,
    function: &HirFunction,
    construct: &StructuredConstruct,
) -> bool {
    let header = function.blocks.get(construct.header.as_usize());
    let hint = header.and_then(|block| block.source_hint.as_ref());
    let Some((emit, span)) = emit.zip(hint.and_then(|hint| hint.origin.primary_span)) else {
        return false;
    };
    let mut regions = file.live_regions.iter();
    let Some((region, live)) = regions.find(|(region, _)| encloses(**region, span)) else {
        return false;
    };
    emit.functions
        .iter()
        .any(|emitted| emitted.source == function.id && has_region(emitted, *region, live))
}

fn display_names(function: &HirFunction, paths: &BTreeSet<DependencyPath>) -> Vec<String> {
    let mut names: Vec<_> = paths
        .iter()
        .filter_map(DependencyPath::local)
        .filter_map(|local| function.locals.get(local.as_usize()))
        .filter_map(|local| local.debug_name.clone())
        .collect();
    names.sort();
    names.dedup();
    names
}

fn construct_body_is_proven_inert(
    function: &HirFunction,
    construct: &StructuredConstruct,
    join: Option<BlockId>,
) -> bool {
    let Some(join) = join else {
        return false;
    };
    let members: BTreeSet<_> = construct.blocks.iter().copied().collect();
    let stays_in_construct = |target: BlockId| target == join || members.contains(&target);

    construct
        .blocks
        .iter()
        .copied()
        .filter(|block| *block != construct.header)
        .all(|block| {
            let Some(block) = function.blocks.get(block.as_usize()) else {
                return false;
            };
            let instructions_are_inert = block.instructions.iter().all(|instruction| {
                instruction.semantics.purity == Purity::Pure
                    && instruction.semantics.mutation == MutationEffect::None
                    && !instruction.semantics.may_throw
            });
            if !instructions_are_inert {
                return false;
            }
            match &block.terminator.kind {
                TerminatorKind::Goto { target } => stays_in_construct(*target),
                TerminatorKind::Branch {
                    consequent,
                    alternate,
                    ..
                } => stays_in_construct(*consequent) && stays_in_construct(*alternate),
                TerminatorKind::Switch { cases, .. } => {
                    cases.iter().all(|case| stays_in_construct(case.target))
                }
                TerminatorKind::Return { .. }
                | TerminatorKind::Throw { .. }
                | TerminatorKind::ForIn { .. }
                | TerminatorKind::ForOf { .. }
                | TerminatorKind::Try { .. }
                | TerminatorKind::Unreachable => false,
            }
        })
}

/// The calls in `condition` that only read an accessor: `theme()` after
/// `const theme = useContextAccessor(Theme)`, or after a hook that returns an accessor. A condition
/// can run them again.
fn accessor_reads(
    file: &HirFile,
    analysis: &FunctionPassAnalysis,
    condition: ValueId,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> BTreeSet<ValueId> {
    let function = &file.functions[analysis.function.as_usize()];
    let Some(range) = function.values[condition.as_usize()].origin.primary_span else {
        return BTreeSet::new();
    };
    let is_accessor = |local: LocalId| {
        let member = function.locals[local.as_usize()]
            .binding
            .and_then(|binding| file.hook_binding_kind(binding));
        let created = || {
            let create = function.instruction_for_result(initializer(function, local)?)?;
            matches!(&create.kind, HirInstructionKind::Call(create)
                if create.reactive_kind == Some(ReactiveCallKind::Memo))
            .then_some(())
        };
        (matches!(
            member,
            Some(ImportedReactiveKind::Signal | ImportedReactiveKind::Memo)
        ) || created().is_some())
            && !hook_root_reassigned(function, local)
    };
    function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter(|instruction| {
            instruction
                .origin
                .primary_span
                .is_some_and(|span| range.start() <= span.start() && span.end() <= range.end())
        })
        .filter_map(|instruction| {
            let HirInstructionKind::Call(read) = &instruction.kind else {
                return None;
            };
            let paths = &analysis.dependencies.value_dependencies;
            let [path] = paths.get(read.callee.as_usize())?.as_slice() else {
                return None;
            };
            (read.arguments.is_empty()
                && (path.segments.is_empty() && path.local().is_some_and(is_accessor)
                    || local_hook_reactive_dependency(function, path, local_hook_returns)))
            .then_some(instruction.result?)
        })
        .collect()
}

/// Whether evaluating `value` can run code that must not run again. `visiting` starts with values
/// that are known to be safe.
fn value_has_unsafe_control_work(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
    visiting: &mut BTreeSet<ValueId>,
) -> bool {
    if !visiting.insert(value) {
        return false;
    }
    if let Some(reads) = function.values[value.as_usize()]
        .origin
        .primary_span
        .and_then(|span| file.synchronous_reads.get(&span))
    {
        return !reads.repeatable;
    }
    let Some(instruction) = function.instruction_for_result(value) else {
        return false;
    };
    if instruction_is_unsafe(file, instruction) {
        return true;
    }
    let operands = match &instruction.kind {
        HirInstructionKind::SyntaxFragment { inputs, .. } => inputs.clone(),
        HirInstructionKind::Sequence { values } => values.clone(),
        HirInstructionKind::Unary { argument, .. } => vec![*argument],
        HirInstructionKind::Binary { left, right, .. } => vec![*left, *right],
        HirInstructionKind::Conditional {
            test,
            consequent,
            alternate,
        } => vec![*test, *consequent, *alternate],
        HirInstructionKind::Delete { target } => match target {
            DeleteTarget::Value(value) => vec![*value],
            DeleteTarget::Place(place) => {
                let base = match place.base {
                    PlaceBase::Value(value) => Some(value),
                    PlaceBase::Local(_) | PlaceBase::Ssa(_) | PlaceBase::Global(_) => None,
                };
                let keys = place.projections.iter().filter_map(|key| match key {
                    Projection::ComputedProperty { key, .. } => Some(*key),
                    Projection::StaticProperty { .. } | Projection::Index { .. } => None,
                });
                base.into_iter().chain(keys).collect()
            }
            DeleteTarget::UnresolvedIdentifier(_) => Vec::new(),
        },
        _ => Vec::new(),
    };
    operands
        .into_iter()
        .any(|operand| value_has_unsafe_control_work(file, function, operand, visiting))
}

fn instruction_is_unsafe(file: &HirFile, instruction: &HirInstruction) -> bool {
    match &instruction.kind {
        HirInstructionKind::Call(_)
        | HirInstructionKind::New { .. }
        | HirInstructionKind::TemplateLiteral { .. }
        | HirInstructionKind::TaggedTemplate { .. }
        | HirInstructionKind::DynamicImport { .. }
        | HirInstructionKind::Await { .. }
        | HirInstructionKind::Yield { .. }
        | HirInstructionKind::Debugger => true,
        HirInstructionKind::Write { .. } | HirInstructionKind::ReadWrite { .. } => {
            instruction.semantics.mutation != MutationEffect::Local
        }
        HirInstructionKind::Delete { .. } => instruction.semantics.mutation != MutationEffect::None,
        HirInstructionKind::SyntaxFragment { fragment, .. } => file
            .syntax_fragments
            .get(fragment.as_usize())
            .is_some_and(|fragment| fragment.summary.has_side_effects),
        _ => false,
    }
}
