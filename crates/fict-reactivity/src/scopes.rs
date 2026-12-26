use std::collections::{BTreeMap, BTreeSet};

use fict_diagnostics::{
    Diagnostic, DiagnosticBundle, DiagnosticCode, DiagnosticSeverity, GuaranteeClass,
};
use fict_hir::{
    BlockId, EvaluationMode, FictMacroKind, FunctionId, HirFile, HirInstructionKind,
    ImportedReactiveKind, MutationEffect, ReactiveCallKind, SsaName,
};

use crate::alias::place_local;
use crate::effects::imported_reactive_dependency;
use crate::{
    AliasAnalysis, DependencyAnalysis, DependencyBase, DependencyPath, ShapeAnalysis, ShapeKind,
    ShapeSource, SsaAnalysis, SsaDefinitionLocation, verify_aliases, verify_dependencies,
    verify_shapes, verify_ssa,
};

/// How a reactive SSA binding obtained tracked semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReactiveBindingKind {
    /// `$state` result.
    State,
    /// `$memo` result.
    Memo,
    /// `$store` deep proxy result.
    Store,
    /// `resource` factory result.
    Resource,
    /// `createSelector` keyed accessor result.
    Selector,
    /// Direct alias of another tracked binding.
    Alias,
    /// Pure value transitively derived from tracked inputs.
    Derived,
}

impl ReactiveBindingKind {
    /// Stateful roots own invalidation independently and therefore break derived SCCs.
    #[must_use]
    pub const fn breaks_derived_cycle(self) -> bool {
        matches!(self, Self::State | Self::Store | Self::Resource)
    }
}

/// One tracked SSA definition and its external inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactiveBindingFact {
    /// Versioned local definition.
    pub name: SsaName,
    /// Reactive classification.
    pub kind: ReactiveBindingKind,
    /// Sorted dependencies used to compute this definition.
    pub dependencies: Vec<DependencyPath>,
    /// Defining instruction/Phi, absent only for impossible entry seeds.
    pub location: SsaDefinitionLocation,
}

/// Reactive activity attached to one CFG block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactiveBlockFact {
    /// CFG block.
    pub block: BlockId,
    /// Tracked definitions created in the block.
    pub declarations: Vec<SsaName>,
    /// Tracked paths read by the block.
    pub reads: Vec<DependencyPath>,
    /// Tracked paths written by the block.
    pub writes: Vec<DependencyPath>,
    /// Tracked reads controlling a terminator.
    pub control_flow_reads: Vec<DependencyPath>,
    /// Effect macro or observable/unknown mutation occurs in the block.
    pub has_external_effect: bool,
    /// Reordering barrier occurs in the block.
    pub has_barrier: bool,
}

/// Reactive-scope pass statistics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReactiveScopeStats {
    /// Tracked SSA bindings.
    pub bindings: u32,
    /// CFG blocks with reactive activity.
    pub active_blocks: u32,
    /// Pure derived bindings.
    pub derived_bindings: u32,
    /// Blocks containing external effects.
    pub effect_blocks: u32,
    /// Fixed-point sweeps.
    pub fixed_point_iterations: u32,
}

/// Binding-aware tracked-value and per-block scope facts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactiveScopeAnalysis {
    /// Tracked definitions sorted by SSA name.
    pub bindings: Vec<ReactiveBindingFact>,
    /// Active blocks sorted by block ID.
    pub blocks: Vec<ReactiveBlockFact>,
    /// Deterministic pass statistics.
    pub stats: ReactiveScopeStats,
}

/// Propagate state/memo identity into pure derived definitions and reactive block facts.
pub fn analyze_reactive_scopes(
    file: &HirFile,
    function_id: FunctionId,
    ssa: &SsaAnalysis,
    dependencies: &DependencyAnalysis,
    aliases: &AliasAnalysis,
    shapes: &ShapeAnalysis,
) -> Result<ReactiveScopeAnalysis, DiagnosticBundle> {
    let Some(function) = file.functions.get(function_id.as_usize()) else {
        return Err(DiagnosticBundle::new(vec![scope_error(
            "FICT-SCOPE-FUNCTION",
            "reactive scope function is outside the HIR arena",
        )]));
    };
    verify_ssa(function, ssa)?;
    verify_dependencies(file, function_id, ssa, dependencies)?;
    verify_aliases(function, ssa, aliases)?;
    verify_shapes(function, ssa, aliases, shapes)?;

    let shape_by_name: BTreeMap<_, _> = shapes
        .shapes
        .iter()
        .map(|fact| (fact.name, &fact.shape))
        .collect();
    let candidates = binding_candidates(function, ssa, dependencies);
    let entry_names: BTreeSet<_> = ssa
        .definitions
        .iter()
        .filter(|definition| definition.location == SsaDefinitionLocation::Entry)
        .map(|definition| definition.name)
        .collect();
    let mut definition_names_by_local: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for definition in &ssa.definitions {
        if definition.location != SsaDefinitionLocation::Entry {
            definition_names_by_local
                .entry(definition.name.local)
                .or_default()
                .push(definition.name);
        }
    }
    let alias_sources: BTreeMap<_, _> = aliases
        .edges
        .iter()
        .map(|edge| (edge.alias, edge.source))
        .collect();
    let request_objects: BTreeSet<_> = file
        .resource_input_snapshots
        .values()
        .filter_map(|plan| plan.initializer)
        .collect();
    let mut kinds = BTreeMap::new();
    for definition in &ssa.definitions {
        let Some(shape) = shape_by_name.get(&definition.name) else {
            continue;
        };
        let kind = match shape.source {
            ShapeSource::ImportedReactive(kind)
                if copies_imported_value(file, function, definition.location, kind) =>
            {
                None
            }
            ShapeSource::ReactiveMacro(FictMacroKind::State) => Some(ReactiveBindingKind::State),
            ShapeSource::ReactiveMacro(FictMacroKind::Memo | FictMacroKind::Async) => {
                Some(ReactiveBindingKind::Memo)
            }
            ShapeSource::RuntimeReactive(ReactiveCallKind::Memo | ReactiveCallKind::AsyncMemo) => {
                Some(ReactiveBindingKind::Memo)
            }
            ShapeSource::RuntimeReactive(ReactiveCallKind::Store) => {
                Some(ReactiveBindingKind::Store)
            }
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookBinding(
                ImportedReactiveKind::Resource,
            ))
            | ShapeSource::ImportedReactive(ImportedReactiveKind::Resource)
            | ShapeSource::RuntimeReactive(
                ReactiveCallKind::ResourceHandle
                | ReactiveCallKind::Resource
                | ReactiveCallKind::ResourceRead,
            ) => Some(ReactiveBindingKind::Resource),
            ShapeSource::RuntimeReactive(ReactiveCallKind::Selector)
            | ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::Selector) => {
                Some(ReactiveBindingKind::Selector)
            }
            ShapeSource::RuntimeBinding(
                fict_hir::RuntimeBindingKind::Accessor | fict_hir::RuntimeBindingKind::LocalReader,
            ) => Some(ReactiveBindingKind::Memo),
            ShapeSource::RuntimeBinding(
                fict_hir::RuntimeBindingKind::Container
                | fict_hir::RuntimeBindingKind::ResourceHandle,
            ) => Some(ReactiveBindingKind::Resource),
            ShapeSource::RuntimeBinding(
                fict_hir::RuntimeBindingKind::Stable | fict_hir::RuntimeBindingKind::SetupValue,
            ) => None,
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookBinding(
                ImportedReactiveKind::Signal,
            ))
            | ShapeSource::ImportedReactive(ImportedReactiveKind::Signal) => {
                Some(ReactiveBindingKind::State)
            }
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookBinding(
                ImportedReactiveKind::Memo
                | ImportedReactiveKind::Async
                | ImportedReactiveKind::AsyncAccessor,
            ))
            | ShapeSource::ImportedReactive(
                ImportedReactiveKind::Memo
                | ImportedReactiveKind::Async
                | ImportedReactiveKind::AsyncAccessor,
            ) => Some(ReactiveBindingKind::Memo),
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookBinding(
                ImportedReactiveKind::Reader,
            ))
            | ShapeSource::ImportedReactive(ImportedReactiveKind::Reader) => None,
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookBinding(
                ImportedReactiveKind::Store,
            ))
            | ShapeSource::ImportedReactive(ImportedReactiveKind::Store) => {
                Some(ReactiveBindingKind::Store)
            }
            ShapeSource::Alias(_) if shape.kind == ShapeKind::Reactive => {
                Some(ReactiveBindingKind::Alias)
            }
            ShapeSource::RuntimeBinding(fict_hir::RuntimeBindingKind::HookValueProjection(_)) => {
                Some(ReactiveBindingKind::Derived)
            }
            ShapeSource::Parameter if function.kind == fict_hir::FunctionKind::Component => {
                Some(ReactiveBindingKind::Alias)
            }
            // A named resource input can read a store supplied by the hook caller.
            // Its field plan establishes a live initializer even without a local state seed.
            ShapeSource::ObjectLiteral(value)
                if function.values[value.as_usize()]
                    .origin
                    .primary_span
                    .is_some_and(|span| request_objects.contains(&span)) =>
            {
                Some(ReactiveBindingKind::Derived)
            }
            ShapeSource::Entry
            | ShapeSource::Parameter
            | ShapeSource::Literal(_)
            | ShapeSource::TemplateLiteral(_)
            | ShapeSource::UnresolvedTypeof(_)
            | ShapeSource::ContextValue(_, _)
            | ShapeSource::Delete(_)
            | ShapeSource::DynamicImport(_)
            | ShapeSource::ObjectLiteral(_)
            | ShapeSource::ArrayLiteral(_)
            | ShapeSource::Function(_)
            | ShapeSource::UnknownOperation
            | ShapeSource::ReactiveMacro(FictMacroKind::Effect)
            | ShapeSource::Alias(_)
            | ShapeSource::Phi => None,
        };
        if let Some(kind) = kind {
            kinds.insert(definition.name, kind);
        }
    }

    // Revisit only candidates whose input became tracked. Keep updates staged
    // until the end of each wave so Alias/Derived tie-breaking is unchanged.
    let mut watchers: BTreeMap<SsaName, BTreeSet<usize>> = BTreeMap::new();
    for (index, candidate) in candidates.iter().enumerate() {
        for source in alias_sources
            .get(&candidate.name)
            .copied()
            .into_iter()
            .chain(
                candidate
                    .dependencies
                    .iter()
                    .filter_map(|path| match path.base {
                        DependencyBase::Ssa(source) => Some(source),
                        _ => None,
                    }),
            )
        {
            watchers.entry(source).or_default().insert(index);
            if entry_names.contains(&source) {
                for definition in definition_names_by_local
                    .get(&source.local)
                    .into_iter()
                    .flatten()
                {
                    watchers.entry(*definition).or_default().insert(index);
                }
            }
        }
        for source in &candidate.phi_sources {
            watchers.entry(*source).or_default().insert(index);
        }
    }
    let mut pending: BTreeSet<_> = (0..candidates.len()).collect();
    let mut iterations = 0_usize;
    loop {
        iterations += 1;
        let mut updates = Vec::new();
        let resolves_to_tracked_definition = |source: SsaName| {
            kinds.contains_key(&source)
                || (entry_names.contains(&source)
                    && definition_names_by_local
                        .get(&source.local)
                        .is_some_and(|definitions| {
                            definitions
                                .iter()
                                .any(|definition| kinds.contains_key(definition))
                        }))
        };
        for index in std::mem::take(&mut pending) {
            let candidate = &candidates[index];
            if kinds.contains_key(&candidate.name)
                || !candidate.eligible_for_derivation
                || shape_by_name.get(&candidate.name).is_some_and(|shape| {
                    matches!(
                        shape.source,
                        ShapeSource::RuntimeBinding(
                            fict_hir::RuntimeBindingKind::Stable
                                | fict_hir::RuntimeBindingKind::SetupValue
                        )
                    )
                })
            {
                continue;
            }
            if alias_sources
                .get(&candidate.name)
                .is_some_and(|source| resolves_to_tracked_definition(*source))
            {
                updates.push((candidate.name, ReactiveBindingKind::Alias));
                continue;
            }
            if candidate.dependencies.iter().any(|path| {
                matches!(path.base, DependencyBase::Ssa(source) if resolves_to_tracked_definition(source))
                    || imported_reactive_dependency(file, function, path)
            }) || candidate
                .phi_sources
                .iter()
                .any(|source| kinds.contains_key(source))
            {
                updates.push((candidate.name, ReactiveBindingKind::Derived));
            }
        }
        if updates.is_empty() {
            break;
        }
        for (name, kind) in updates {
            kinds.insert(name, kind);
            pending.extend(watchers.get(&name).into_iter().flatten().copied());
        }
    }

    let candidate_by_name: BTreeMap<_, _> = candidates
        .iter()
        .map(|candidate| (candidate.name, candidate))
        .collect();
    let bindings: Vec<_> = ssa
        .definitions
        .iter()
        .filter_map(|definition| {
            let kind = kinds.get(&definition.name).copied()?;
            let dependencies = candidate_by_name
                .get(&definition.name)
                .map_or_else(Vec::new, |candidate| candidate.dependencies.clone());
            Some(ReactiveBindingFact {
                name: definition.name,
                kind,
                dependencies,
                location: definition.location,
            })
        })
        .collect();
    let tracked: BTreeSet<_> = bindings.iter().map(|binding| binding.name).collect();
    let definitions_by_block = definitions_by_block(&bindings);
    let effect_blocks = effect_blocks(function, dependencies);
    let barrier_blocks: BTreeSet<_> = dependencies
        .barriers
        .iter()
        .map(|barrier| barrier.location.block)
        .collect();
    let mut blocks = Vec::new();
    for block in &function.blocks {
        if !ssa.cfg.reachable[block.id.as_usize()] {
            continue;
        }
        let reads = paths_in_block(
            dependencies
                .reads
                .iter()
                .filter(|read| read.location.block == block.id)
                .map(|read| &read.path),
            &tracked,
            file,
            function,
        );
        let writes = paths_in_block(
            dependencies
                .writes
                .iter()
                .filter(|write| write.location.block == block.id)
                .map(|write| &write.path),
            &tracked,
            file,
            function,
        );
        let control_flow_reads = paths_in_block(
            dependencies
                .reads
                .iter()
                .filter(|read| read.location.block == block.id && read.controls_flow)
                .map(|read| &read.path),
            &tracked,
            file,
            function,
        );
        let declarations = definitions_by_block
            .get(&block.id)
            .cloned()
            .unwrap_or_default();
        let has_external_effect = effect_blocks.contains(&block.id);
        let has_barrier = barrier_blocks.contains(&block.id);
        if declarations.is_empty() && reads.is_empty() && writes.is_empty() && !has_external_effect
        {
            continue;
        }
        blocks.push(ReactiveBlockFact {
            block: block.id,
            declarations,
            reads,
            writes,
            control_flow_reads,
            has_external_effect,
            has_barrier,
        });
    }
    let stats = ReactiveScopeStats {
        bindings: count_u32(bindings.len()),
        active_blocks: count_u32(blocks.len()),
        derived_bindings: count_u32(
            bindings
                .iter()
                .filter(|binding| binding.kind == ReactiveBindingKind::Derived)
                .count(),
        ),
        effect_blocks: count_u32(
            blocks
                .iter()
                .filter(|block| block.has_external_effect)
                .count(),
        ),
        fixed_point_iterations: count_u32(iterations),
    };
    let analysis = ReactiveScopeAnalysis {
        bindings,
        blocks,
        stats,
    };
    verify_reactive_scopes(function, ssa, dependencies, &analysis)?;
    Ok(analysis)
}

/// Verify tracked binding identities, block facts, and deterministic statistics.
pub fn verify_reactive_scopes(
    function: &fict_hir::HirFunction,
    ssa: &SsaAnalysis,
    dependencies: &DependencyAnalysis,
    analysis: &ReactiveScopeAnalysis,
) -> Result<(), DiagnosticBundle> {
    let mut diagnostics = DiagnosticBundle::default();
    let definitions: BTreeSet<_> = ssa
        .definitions
        .iter()
        .map(|definition| definition.name)
        .collect();
    let binding_names: BTreeSet<_> = analysis
        .bindings
        .iter()
        .map(|binding| binding.name)
        .collect();
    if binding_names.len() != analysis.bindings.len()
        || binding_names.iter().any(|name| !definitions.contains(name))
    {
        diagnostics.push(scope_error(
            "FICT-SCOPE-BINDING",
            "reactive bindings must be unique known SSA definitions",
        ));
    }
    for binding in &analysis.bindings {
        if binding
            .dependencies
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
        {
            diagnostics.push(scope_error(
                "FICT-SCOPE-DEPS",
                "reactive binding dependencies must be sorted and unique",
            ));
        }
    }
    if analysis
        .blocks
        .windows(2)
        .any(|pair| pair[0].block >= pair[1].block)
    {
        diagnostics.push(scope_error(
            "FICT-SCOPE-BLOCK-ORDER",
            "reactive block facts must be strictly ordered",
        ));
    }
    let dependency_blocks: BTreeSet<_> = dependencies
        .reads
        .iter()
        .map(|read| read.location.block)
        .chain(dependencies.writes.iter().map(|write| write.location.block))
        .collect();
    for block in &analysis.blocks {
        if function.blocks.get(block.block.as_usize()).is_none()
            || (!dependency_blocks.contains(&block.block)
                && block.declarations.is_empty()
                && !block.has_external_effect)
        {
            diagnostics.push(scope_error(
                "FICT-SCOPE-BLOCK",
                "reactive block facts must reference active CFG blocks",
            ));
        }
        for paths in [&block.reads, &block.writes, &block.control_flow_reads] {
            if paths.windows(2).any(|pair| pair[0] >= pair[1]) {
                diagnostics.push(scope_error(
                    "FICT-SCOPE-PATH-ORDER",
                    "reactive block paths must be sorted and unique",
                ));
            }
        }
    }
    if analysis.stats.bindings != count_u32(analysis.bindings.len())
        || analysis.stats.active_blocks != count_u32(analysis.blocks.len())
        || analysis.stats.derived_bindings
            != count_u32(
                analysis
                    .bindings
                    .iter()
                    .filter(|binding| binding.kind == ReactiveBindingKind::Derived)
                    .count(),
            )
        || analysis.stats.effect_blocks
            != count_u32(
                analysis
                    .blocks
                    .iter()
                    .filter(|block| block.has_external_effect)
                    .count(),
            )
        || analysis.stats.fixed_point_iterations == 0
    {
        diagnostics.push(scope_error(
            "FICT-SCOPE-STATS",
            "reactive scope stats do not match result arenas",
        ));
    }
    if diagnostics.is_empty() {
        Ok(())
    } else {
        Err(diagnostics)
    }
}

#[derive(Debug)]
struct BindingCandidate {
    name: SsaName,
    dependencies: Vec<DependencyPath>,
    phi_sources: Vec<SsaName>,
    eligible_for_derivation: bool,
}

/// `const value = hook.member` and `const value = module.member` keep the value they read, so
/// the declaration is derived like any other expression over the accessor. A copied store or
/// manual async accessor is still that store or accessor.
fn copies_imported_value(
    file: &HirFile,
    function: &fict_hir::HirFunction,
    location: SsaDefinitionLocation,
    kind: ImportedReactiveKind,
) -> bool {
    let SsaDefinitionLocation::Instruction { block, instruction } = location else {
        return false;
    };
    let value = match function.blocks[block.as_usize()].instructions[instruction as usize].kind {
        HirInstructionKind::Declare {
            initializer: Some(value),
            ..
        }
        | HirInstructionKind::Write { value, .. } => value,
        _ => return false,
    };
    let Some(HirInstructionKind::Read { place }) = function
        .instruction_for_result(value)
        .map(|instruction| &instruction.kind)
    else {
        return false;
    };
    match kind {
        // A derived `useSession().user.name` would call the hook again.
        _ if matches!(place.base, fict_hir::PlaceBase::Value(_)) => false,
        ImportedReactiveKind::Signal | ImportedReactiveKind::Memo | ImportedReactiveKind::Async => {
            !place.projections.is_empty()
        }
        ImportedReactiveKind::Store => {
            let member = place_local(place.base)
                .and_then(|local| function.locals.get(local.as_usize())?.binding)
                .and_then(|binding| file.bindings.get(binding.as_usize())?.import.as_ref())
                .and_then(|import| import.resolve_reactive_member(&place.projections));
            place.projections.len() > member.map_or(1, |member| member.accessor_depth)
        }
        ImportedReactiveKind::Resource
        | ImportedReactiveKind::AsyncAccessor
        | ImportedReactiveKind::Reader => false,
    }
}

fn binding_candidates(
    function: &fict_hir::HirFunction,
    ssa: &SsaAnalysis,
    dependencies: &DependencyAnalysis,
) -> Vec<BindingCandidate> {
    let mut result_semantics = BTreeMap::new();
    for block in &function.blocks {
        for instruction in &block.instructions {
            if let Some(value) = instruction.result {
                result_semantics.insert(value, instruction.semantics);
            }
        }
    }
    ssa.definitions
        .iter()
        .map(|definition| {
            let mut paths = BTreeSet::new();
            let mut phi_sources = Vec::new();
            let mut eligible = false;
            match definition.location {
                SsaDefinitionLocation::Instruction { block, instruction } => {
                    if let Some(hir_instruction) = function
                        .blocks
                        .get(block.as_usize())
                        .and_then(|block| block.instructions.get(instruction as usize))
                    {
                        let value = match &hir_instruction.kind {
                            HirInstructionKind::Declare { initializer, .. } => *initializer,
                            HirInstructionKind::Write { place, value } if place.is_local() => {
                                Some(*value)
                            }
                            HirInstructionKind::Iteration {
                                source, targets, ..
                            } if targets.contains(&definition.name.local) => {
                                paths.extend(
                                    dependencies
                                        .value_dependencies
                                        .get(source.as_usize())
                                        .into_iter()
                                        .flatten()
                                        .cloned(),
                                );
                                None
                            }
                            HirInstructionKind::PatternAssignment { value, writes, .. }
                                if writes
                                    .iter()
                                    .any(|write| write.local == definition.name.local) =>
                            {
                                paths.extend(
                                    dependencies
                                        .value_dependencies
                                        .get(value.as_usize())
                                        .into_iter()
                                        .flatten()
                                        .cloned(),
                                );
                                paths.extend(
                                    dependencies
                                        .reads
                                        .iter()
                                        .filter(|read| {
                                            read.location.block == block
                                                && read.location.instruction == instruction
                                        })
                                        .map(|read| read.path.clone()),
                                );
                                eligible = true;
                                None
                            }
                            _ => None,
                        };
                        if let Some(value) = value {
                            paths.extend(
                                dependencies
                                    .value_dependencies
                                    .get(value.as_usize())
                                    .into_iter()
                                    .flatten()
                                    .cloned(),
                            );
                            // Reactive tracking and optimization safety are separate decisions.
                            // Coercive expressions may call user code or throw, but their result
                            // still depends on tracked inputs. Regions retain the accompanying
                            // mutation/throw barrier and therefore will not memoize or reorder it.
                            eligible = result_semantics.get(&value).is_some_and(|semantics| {
                                semantics.evaluation == EvaluationMode::Eager
                            });
                        }
                    }
                }
                SsaDefinitionLocation::Phi(_) => {
                    if let Some(phi) = ssa.phis.iter().find(|phi| phi.target == definition.name) {
                        phi_sources.extend(phi.sources.iter().map(|(_, source)| *source));
                        phi_sources.sort_unstable();
                        phi_sources.dedup();
                        eligible = true;
                    }
                }
                SsaDefinitionLocation::Entry => {}
            }
            BindingCandidate {
                name: definition.name,
                dependencies: paths.into_iter().collect(),
                phi_sources,
                eligible_for_derivation: eligible,
            }
        })
        .collect()
}

fn definitions_by_block(bindings: &[ReactiveBindingFact]) -> BTreeMap<BlockId, Vec<SsaName>> {
    let mut by_block: BTreeMap<BlockId, Vec<SsaName>> = BTreeMap::new();
    for binding in bindings {
        let block = match binding.location {
            SsaDefinitionLocation::Instruction { block, .. }
            | SsaDefinitionLocation::Phi(block) => block,
            SsaDefinitionLocation::Entry => continue,
        };
        by_block.entry(block).or_default().push(binding.name);
    }
    by_block
}

fn effect_blocks(
    function: &fict_hir::HirFunction,
    dependencies: &DependencyAnalysis,
) -> BTreeSet<BlockId> {
    let mut blocks: BTreeSet<_> = dependencies
        .writes
        .iter()
        .filter(|write| {
            matches!(
                write.mutation,
                MutationEffect::Observable | MutationEffect::Unknown
            )
        })
        .map(|write| write.location.block)
        .collect();
    for block in &function.blocks {
        if block.instructions.iter().any(|instruction| {
            matches!(
                &instruction.kind,
                HirInstructionKind::Call(call)
                    if call.macro_kind == Some(FictMacroKind::Effect)
            )
        }) {
            blocks.insert(block.id);
        }
    }
    blocks
}

fn paths_in_block<'a>(
    paths: impl Iterator<Item = &'a DependencyPath>,
    tracked: &BTreeSet<SsaName>,
    file: &HirFile,
    function: &fict_hir::HirFunction,
) -> Vec<DependencyPath> {
    paths
        .filter(|path| {
            matches!(path.base, DependencyBase::Ssa(name) if tracked.contains(&name))
                || imported_reactive_dependency(file, function, path)
        })
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn scope_error(code: &'static str, message: impl Into<String>) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new(code).expect("scope diagnostic literal"),
        DiagnosticSeverity::Error,
        message,
    )
    .with_guarantee_class(GuaranteeClass::Internal)
}

fn count_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}
