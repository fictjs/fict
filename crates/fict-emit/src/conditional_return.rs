mod setup_writes;
use crate::{
    EmitOperation, EmitTemporary, EmitTemporaryId, ReactiveSlot, ReactiveSlotKind, RuntimeHelper,
    name_allocator::NameAllocator,
};
use fict_hir::{
    BlockId, FunctionKind, HirFile, HirFunction, HirInstructionKind, LiteralValue, Origin,
    OriginKind, PlaceBase, RuntimeBindingKind, SourceSpan, TerminatorKind, UnaryOperator, ValueId,
    ValueKind,
};
use fict_reactivity::{StructuredConstruct, StructuredConstructKind, StructurizeAnalysis};
pub(crate) use setup_writes::ReplayBindings;
use std::collections::BTreeSet;
#[allow(clippy::too_many_arguments)]
pub(crate) fn lower_conditional_returns(
    hir: &HirFile,
    function: &HirFunction,
    control_flow: &StructurizeAnalysis,
    replay: &std::cell::OnceCell<ReplayBindings>,
    temporaries: &mut Vec<EmitTemporary>,
    names: &mut NameAllocator,
    slots: &[ReactiveSlot],
    operations: &mut Vec<EmitOperation>,
) {
    if function.kind != FunctionKind::Component {
        return;
    }
    let mut expressions = Vec::new();
    let mut plans = Vec::new();
    for block in &function.blocks {
        let TerminatorKind::Return { value: Some(value) } = block.terminator.kind else {
            continue;
        };
        let Some(instruction) = function.instruction_for_result(value) else {
            continue;
        };
        let HirInstructionKind::Conditional {
            test,
            consequent,
            alternate,
        } = &instruction.kind
        else {
            continue;
        };
        let Some(test_span) = function.values[test.as_usize()].origin.primary_span else {
            continue;
        };
        if reactive_test(hir, function, slots, operations, test_span)
            && let Some(consequent) =
                renderable_return_value(hir, function, Some(*consequent), instruction.origin)
            && let Some(alternate) =
                renderable_return_value(hir, function, Some(*alternate), instruction.origin)
            && consequent != alternate
        {
            expressions.push((block.id, instruction.origin));
        }
    }
    let mut dynamic_blocks = BTreeSet::new();
    for construct in control_flow
        .top_level_constructs
        .iter()
        .filter_map(|id| control_flow.constructs.get(*id as usize))
    {
        if !matches!(
            construct.kind,
            StructuredConstructKind::Conditional { .. } | StructuredConstructKind::Switch { .. }
        ) {
            continue;
        }
        let block = &function.blocks[construct.header.as_usize()];
        let Some(hint) = &block.source_hint else {
            continue;
        };
        // Replaying writes to setup locals would carry the previous branch into the next run.
        if hint.origin.primary_span.is_some_and(|span| {
            replay
                .get_or_init(|| ReplayBindings::new(hir))
                .writes_outer(
                    hir,
                    function,
                    construct.blocks.iter().copied(),
                    span.start(),
                )
        }) {
            continue;
        }
        // A loop with a returning body can have the CFG shape of an if, but its
        // source cannot be lowered by the conditional-return emitter.
        if !matches!(
            hint.kind,
            fict_hir::StructuredSourceKind::Conditional | fict_hir::StructuredSourceKind::Switch
        ) {
            continue;
        }
        if let StructuredConstructKind::Conditional { .. } = construct.kind
            && let TerminatorKind::Branch {
                test,
                consequent,
                alternate,
            } = block.terminator.kind
            && function.values[test.as_usize()]
                .origin
                .primary_span
                .is_some_and(|span| reactive_test(hir, function, slots, operations, span))
            && let Some((consequent, consequent_blocks)) =
                returned_renderable(hir, function, consequent)
            && let Some((alternate, alternate_blocks)) =
                returned_renderable(hir, function, alternate)
            && consequent != alternate
        {
            plans.push((hint.origin, false, exact_control_flow_coverage(hint.origin)));
            dynamic_blocks.extend(consequent_blocks);
            dynamic_blocks.extend(alternate_blocks);
            continue;
        }
        // A return story starts at a construct that returns. When every branch rejoins, later
        // returns are reached only through the continuation and belong to their own construct.
        if !construct_returns(function, construct) {
            continue;
        }
        let mut story = ReturnStory {
            hir,
            function,
            active: BTreeSet::new(),
            blocks: BTreeSet::new(),
            returned: BTreeSet::new(),
        };
        if !story.visit(construct.header) {
            continue;
        }
        let story_blocks = story.blocks;
        if hint.origin.primary_span.is_some_and(|span| {
            replay
                .get_or_init(|| ReplayBindings::new(hir))
                .writes_outer(hir, function, story_blocks.iter().copied(), span.start())
        }) {
            continue;
        }
        if story.returned.len() > 1
            && story_has_reactive_control(hir, function, slots, operations, &story_blocks)
        {
            plans.push((
                hint.origin,
                true,
                story_control_flow_coverage(function, control_flow, &story_blocks),
            ));
            dynamic_blocks.extend(story_blocks);
        }
    }
    // Inside another statement, `return a ? <X /> : <Y />` is reactive as the root of the component.
    let expressions = expressions
        .into_iter()
        .filter(|(block, origin)| {
            !dynamic_blocks.contains(block) && !inside_statement(function, *origin)
        })
        .map(|(_, origin)| (origin, false, exact_control_flow_coverage(origin)));
    for (origin, track_branch_reads, covered_control_flow) in expressions.chain(plans) {
        let id = EmitTemporaryId::new(u32::try_from(temporaries.len()).unwrap_or(u32::MAX));
        temporaries.push(EmitTemporary {
            id,
            name: names.allocate("__fict_cond_return"),
            origin,
        });
        operations.push(EmitOperation::ConditionalReturn {
            target: id,
            helper: RuntimeHelper::Conditional,
            create_helper: RuntimeHelper::CreateElement,
            cleanup_helper: RuntimeHelper::OnDestroy,
            track_branch_reads,
            covered_control_flow,
            origin,
        });
    }
    use_dynamic_branch_helpers(function, &dynamic_blocks, operations);
}

fn construct_returns(function: &HirFunction, construct: &StructuredConstruct) -> bool {
    construct.blocks.iter().any(|block| {
        matches!(
            function.blocks[block.as_usize()].terminator.kind,
            TerminatorKind::Return { .. }
        )
    })
}

fn inside_statement(function: &HirFunction, origin: Origin) -> bool {
    let statements = function
        .blocks
        .iter()
        .filter_map(|block| block.source_hint.as_ref()?.origin.primary_span);
    origin.primary_span.is_some_and(|span| {
        statements
            .into_iter()
            .any(|outer| outer.start() <= span.start() && span.end() <= outer.end())
    })
}

fn exact_control_flow_coverage(origin: Origin) -> Vec<SourceSpan> {
    origin.primary_span.into_iter().collect()
}

fn story_control_flow_coverage(
    function: &HirFunction,
    control_flow: &StructurizeAnalysis,
    story_blocks: &BTreeSet<BlockId>,
) -> Vec<SourceSpan> {
    let mut spans: Vec<_> = control_flow
        .constructs
        .iter()
        .filter(|construct| {
            story_blocks.contains(&construct.header)
                && matches!(
                    construct.kind,
                    StructuredConstructKind::Conditional { .. }
                        | StructuredConstructKind::Switch { .. }
                )
        })
        .filter_map(|construct| function.blocks.get(construct.header.as_usize()))
        .filter_map(|block| block.source_hint.as_ref())
        .filter_map(|hint| hint.origin.primary_span)
        .collect();
    spans.sort_unstable();
    spans.dedup();
    spans
}

/// Derived values declared in code that runs again on its own, outside of component and hook
/// execution.
pub(crate) fn use_dynamic_branch_helpers(
    function: &HirFunction,
    dynamic_blocks: &BTreeSet<fict_hir::BlockId>,
    operations: &mut [EmitOperation],
) {
    let dynamic_results: BTreeSet<_> = dynamic_blocks
        .iter()
        .flat_map(|block| &function.blocks[block.as_usize()].instructions)
        .filter_map(|instruction| instruction.result)
        .collect();
    for operation in operations {
        match operation {
            EmitOperation::CreateDerived {
                source_result,
                helper: Some(helper),
                ..
            } if dynamic_results.contains(source_result) && *helper == RuntimeHelper::UseMemo => {
                // Conditional factories rerun outside component hook execution. A root-owned memo
                // follows the branch lifecycle without consuming the component hook cursor.
                *helper = RuntimeHelper::Memo;
            }
            _ => {}
        }
    }
}

fn reactive_test(
    hir: &HirFile,
    function: &HirFunction,
    slots: &[ReactiveSlot],
    operations: &[EmitOperation],
    test_span: SourceSpan,
) -> bool {
    if let Some(reads) = hir.synchronous_reads.get(&test_span) {
        return reads.repeatable;
    }
    let contains =
        |span: SourceSpan| test_span.start() <= span.start() && span.end() <= test_span.end();
    operations.iter().any(|operation| {
        matches!(operation, EmitOperation::ReadReactive { origin, .. }
            if origin.primary_span.is_some_and(contains))
    }) || function.parameters.iter().any(|parameter| {
        parameter
            .object_properties
            .iter()
            .flatten()
            .flat_map(|property| &property.references)
            .any(|origin| origin.primary_span.is_some_and(contains))
    }) || function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .any(|instruction| {
            let HirInstructionKind::Read { place } = &instruction.kind else {
                return false;
            };
            let local = match place.base {
                PlaceBase::Local(local) => local,
                PlaceBase::Ssa(name) => name.local,
                PlaceBase::Global(_) | PlaceBase::Value(_) => return false,
            };
            if !instruction.origin.primary_span.is_some_and(contains) {
                return false;
            }
            function
                .parameters
                .iter()
                .any(|parameter| parameter.local == local)
                || (!place.projections.is_empty()
                    && function.locals[local.as_usize()]
                        .binding
                        .is_some_and(|binding| {
                            slots.iter().any(|slot| {
                                slot.binding == Some(binding)
                                    && matches!(
                                        slot.kind,
                                        ReactiveSlotKind::Store | ReactiveSlotKind::Resource
                                    )
                            }) || hir
                                .runtime_bindings
                                .binary_search_by_key(&binding, |fact| fact.binding)
                                .is_ok_and(|index| {
                                    matches!(
                                        hir.runtime_bindings[index].kind,
                                        RuntimeBindingKind::Accessor
                                            | RuntimeBindingKind::Container
                                    )
                                })
                        }))
        })
}

fn jsx_value(function: &HirFunction, value: ValueId) -> bool {
    function
        .instruction_for_result(value)
        .is_some_and(|instruction| matches!(instruction.kind, HirInstructionKind::Jsx { .. }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum RenderableReturnValue {
    Empty,
    Jsx(ValueId),
}

fn renderable_return_value(
    hir: &HirFile,
    function: &HirFunction,
    value: Option<ValueId>,
    return_origin: Origin,
) -> Option<RenderableReturnValue> {
    let Some(value) = value else {
        return matches!(return_origin.kind, OriginKind::Source)
            .then_some(RenderableReturnValue::Empty);
    };
    if jsx_value(function, value) {
        return Some(RenderableReturnValue::Jsx(value));
    }
    let value_data = function.values.get(value.as_usize())?;
    let is_nullish = matches!(
        &value_data.kind,
        ValueKind::Literal(LiteralValue::Null | LiteralValue::Undefined)
    ) || function
        .instruction_for_result(value)
        .is_some_and(|instruction| match &instruction.kind {
            HirInstructionKind::Literal(LiteralValue::Null | LiteralValue::Undefined)
            | HirInstructionKind::Unary {
                operator: UnaryOperator::Void,
                ..
            } => true,
            HirInstructionKind::Read { place } if place.projections.is_empty() => {
                let PlaceBase::Global(global) = place.base else {
                    return false;
                };
                hir.globals
                    .get(global.as_usize())
                    .is_some_and(|global| global.name == "undefined")
            }
            _ => false,
        });
    is_nullish.then_some(RenderableReturnValue::Empty)
}

fn returned_renderable(
    hir: &HirFile,
    function: &HirFunction,
    start: fict_hir::BlockId,
) -> Option<(RenderableReturnValue, BTreeSet<fict_hir::BlockId>)> {
    let mut current = start;
    let mut visited = BTreeSet::new();
    loop {
        if !visited.insert(current) {
            return None;
        }
        let block = function.blocks.get(current.as_usize())?;
        match block.terminator.kind {
            TerminatorKind::Return { value } => {
                return renderable_return_value(hir, function, value, block.terminator.origin)
                    .map(|value| (value, visited));
            }
            TerminatorKind::Goto { target } if block.instructions.is_empty() => current = target,
            _ => return None,
        }
    }
}

/// The blocks that a statement with a `return` leads to, and everything that they can return.
struct ReturnStory<'h> {
    hir: &'h HirFile,
    function: &'h HirFunction,
    active: BTreeSet<BlockId>,
    blocks: BTreeSet<BlockId>,
    returned: BTreeSet<RenderableReturnValue>,
}

impl ReturnStory<'_> {
    /// Whether every path from `block` ends with something that can be rendered.
    fn visit(&mut self, block: BlockId) -> bool {
        if !self.blocks.insert(block) {
            return !self.active.contains(&block);
        }
        self.active.insert(block);
        let terminator = &self.function.blocks[block.as_usize()].terminator;
        let valid = match &terminator.kind {
            TerminatorKind::Return { value } => self.returns(*value, terminator.origin),
            TerminatorKind::Goto { target } => self.visit(*target),
            TerminatorKind::Branch {
                consequent,
                alternate,
                ..
            } => self.visit(*consequent) && self.visit(*alternate),
            TerminatorKind::Switch { cases, .. } => {
                cases.iter().any(|case| case.test.is_none())
                    && cases.iter().all(|case| self.visit(case.target))
            }
            TerminatorKind::Throw { .. }
            | TerminatorKind::ForIn { .. }
            | TerminatorKind::ForOf { .. }
            | TerminatorKind::Try { .. }
            | TerminatorKind::Unreachable => false,
        };
        self.active.remove(&block);
        valid
    }

    fn returns(&mut self, value: Option<ValueId>, origin: Origin) -> bool {
        let instruction = value.and_then(|value| self.function.instruction_for_result(value));
        if let Some(HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        }) = instruction.map(|instruction| &instruction.kind)
        {
            return self.returns(Some(*consequent), origin)
                && self.returns(Some(*alternate), origin);
        }
        let value = renderable_return_value(self.hir, self.function, value, origin);
        self.returned.extend(value);
        value.is_some()
    }
}

pub(crate) fn story_has_reactive_control(
    hir: &HirFile,
    function: &HirFunction,
    slots: &[ReactiveSlot],
    operations: &[EmitOperation],
    blocks: &BTreeSet<BlockId>,
) -> bool {
    blocks.iter().any(|block| {
        let controls: Vec<_> = match &function.blocks[block.as_usize()].terminator.kind {
            TerminatorKind::Branch { test, .. } => vec![*test],
            TerminatorKind::Switch {
                discriminant,
                cases,
            } => std::iter::once(*discriminant)
                .chain(cases.iter().filter_map(|case| case.test))
                .collect(),
            TerminatorKind::ForIn { object, .. } => vec![*object],
            TerminatorKind::ForOf { iterable, .. } => vec![*iterable],
            TerminatorKind::Return { .. }
            | TerminatorKind::Throw { .. }
            | TerminatorKind::Goto { .. }
            | TerminatorKind::Try { .. }
            | TerminatorKind::Unreachable => Vec::new(),
        };
        controls.into_iter().any(|control| {
            reactive_control_value(
                hir,
                function,
                slots,
                operations,
                control,
                &mut BTreeSet::new(),
            )
        })
    })
}

fn reactive_control_value(
    hir: &HirFile,
    function: &HirFunction,
    slots: &[ReactiveSlot],
    operations: &[EmitOperation],
    value: ValueId,
    visited: &mut BTreeSet<ValueId>,
) -> bool {
    if !visited.insert(value) {
        return false;
    }
    if function.values[value.as_usize()]
        .origin
        .primary_span
        .is_some_and(|span| reactive_test(hir, function, slots, operations, span))
    {
        return true;
    }
    function
        .instruction_for_result(value)
        .is_some_and(|instruction| match instruction.kind {
            HirInstructionKind::Binary { left, right, .. } => {
                reactive_control_value(hir, function, slots, operations, left, visited)
                    || reactive_control_value(hir, function, slots, operations, right, visited)
            }
            _ => false,
        })
}
