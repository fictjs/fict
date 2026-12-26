use super::*;

fn derived_initializer_is_explicit_snapshot(
    function: &HirFunction,
    result: ValueId,
    reassigned: &BTreeSet<LocalId>,
    tracked_locals: &BTreeSet<LocalId>,
) -> bool {
    function
        .instruction_for_result(result)
        .is_some_and(|instruction| match &instruction.kind {
            HirInstructionKind::Call(call) => {
                call.arguments.is_empty()
                    && call_callee_uses_any_local(function, call, tracked_locals)
            }
            HirInstructionKind::Read { place } if place.projections.is_empty() => {
                place_local(place.base).is_some_and(|local| reassigned.contains(&local))
            }
            _ => false,
        })
}
fn derived_read_crosses_dependency_write(
    function: &HirFunction,
    definition_block: BlockId,
    definition_instruction: u32,
    local: LocalId,
    dependencies: &[DependencyPath],
    tracked_locals: &BTreeSet<LocalId>,
) -> bool {
    let Ok(cfg) = analyze_cfg(function) else {
        // The normal lowering path reports the CFG diagnostic. Until then, fail closed by
        // retaining the authored eager initializer instead of attempting a lazy rewrite.
        return true;
    };
    let dependency_locals: BTreeSet<_> = dependencies
        .iter()
        .filter_map(DependencyPath::local)
        .filter(|local| tracked_locals.contains(local))
        .collect();
    if dependency_locals.is_empty() {
        return false;
    }
    let mut pending = VecDeque::from([(
        definition_block,
        definition_instruction.saturating_add(1) as usize,
        false,
    )]);
    let mut visited = BTreeSet::new();
    while let Some((block_id, start, mut crossed_write)) = pending.pop_front() {
        if !visited.insert((block_id, start, crossed_write)) {
            continue;
        }
        let Some(block) = function.blocks.get(block_id.as_usize()) else {
            return true;
        };
        let mut reached_read = false;
        for instruction in block.instructions.iter().skip(start) {
            if instruction_reads_local(instruction, local) {
                if crossed_write {
                    return true;
                }
                reached_read = true;
                break;
            }
            // A derived initializer may remain lazy across unrelated work, but not across a
            // write to one of its tracked inputs. Doing so would make the first read observe the
            // post-write value instead of the source-ordered snapshot.
            crossed_write |=
                instruction_writes_any_dependency(function, instruction, &dependency_locals);
        }
        if reached_read {
            continue;
        }
        for successor in cfg
            .successors
            .get(block_id.as_usize())
            .into_iter()
            .flatten()
        {
            pending.push_back((*successor, 0, crossed_write));
        }
    }
    false
}
/// Plan the implicit getters shared by metadata inference and final lowering.
pub fn derived_declarations(
    hir: &HirFile,
    function: &HirFunction,
    scopes: Option<&ReactiveScopeAnalysis>,
    captured_write_bindings: &BTreeSet<BindingId>,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> Vec<(ValueId, LocalId, Origin)> {
    use HirInstructionKind as K;
    use ReactiveBindingKind::{Alias, Derived};
    let Some(scopes) = scopes else {
        return Vec::new();
    };
    if !matches!(
        function.kind,
        FunctionKind::Component | FunctionKind::Hook | FunctionKind::ReactiveScope
    ) {
        return Vec::new();
    }
    let reassigned = reassigned_locals(function);
    let tracked_locals: BTreeSet<_> = scopes
        .bindings
        .iter()
        .map(|binding| binding.name.local)
        .collect();
    let mut sources = fict_hir::AsyncSources::new(hir, function.id, local_hook_returns);
    let mut declarations = BTreeMap::new();
    for (local, site) in scopes.bindings.iter().filter_map(|fact| {
        let local = &function.locals[fact.name.local.as_usize()];
        if !matches!(fact.kind, Alias | Derived)
            || reassigned.contains(&fact.name.local)
            || local
                .binding
                .is_some_and(|binding| captured_write_bindings.contains(&binding))
        {
            return None;
        }
        let SsaDefinitionLocation::Instruction { block, instruction } = fact.location else {
            return None;
        };
        let source = &function.blocks[block.as_usize()].instructions[instruction as usize];
        let (result, local) = declaration_initializer(function, source)?;
        if let Some(K::SyntaxFragment { fragment, inputs }) =
            function.instruction_for_result(result).map(|i| &i.kind)
            && hir.syntax_fragments[fragment.as_usize()]
                .summary
                .pattern
                .as_ref()
                .is_some_and(|pattern| pattern.has_defaults)
            && let [input] = inputs.as_slice()
            && function
                .instruction_for_result(*input)
                .is_some_and(|i| match &i.kind {
                    K::Read { place } if place.projections.is_empty() => place_local(place.base)
                        .is_some_and(|local| {
                            let source = &function.locals[local.as_usize()];
                            source.kind == LocalKind::User && !tracked_locals.contains(&local)
                        }),
                    K::Object { entries } => entries.is_empty(),
                    K::Array { elements } => elements.is_empty(),
                    _ => false,
                })
        {
            // An ordinary source evaluates its default once, even if the default reads a signal.
            return None;
        }
        if function
            .instruction_for_result(result)
            .is_some_and(|instruction| matches!(instruction.kind, K::Read { .. }))
            && sources.accessor_identity(result)
        {
            return None;
        }
        if derived_initializer_is_explicit_snapshot(function, result, &reassigned, &tracked_locals)
            && derived_read_crosses_dependency_write(
                function,
                block,
                instruction,
                fact.name.local,
                &fact.dependencies,
                &tracked_locals,
            )
        {
            return None;
        }
        if function
            .instruction_for_result(result)
            .is_some_and(|instruction| {
                matches!(
                    instruction.kind,
                    K::Write { .. }
                        | K::ReadWrite { .. }
                        | K::PatternAssignment { .. }
                        | K::Iteration { .. }
                        | K::Delete { .. }
                        | K::Await { .. }
                        | K::Yield { .. }
                )
            })
        {
            return None;
        }
        let origin = function.values[result.as_usize()].origin;
        (local == fact.name.local && origin.primary_span.is_some())
            .then_some((local, (result, local, origin)))
    }) {
        declarations
            .entry(local)
            .and_modify(|site| *site = None)
            .or_insert(Some(site));
    }
    declarations.into_values().flatten().collect()
}
