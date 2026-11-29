mod hook_constants;
mod reexports;
use hook_constants::*;

use std::collections::{BTreeMap, BTreeSet};

use fict_compiler_oxc::{FictReturnShape, FrontendSummary, ReactiveValueKind};
use fict_diagnostics::{
    Diagnostic, DiagnosticBundle, DiagnosticCode, DiagnosticSeverity, GuaranteeClass, SourceSpan,
};
use fict_hir::{
    ArrayElement, BinaryOperator, BindingId, CallHost, DeclarationKind, FictMacroKind, FunctionId,
    FunctionKind, HirFile, HirFunction, HirInstructionKind, ImportedHookReturn, ImportedName,
    ImportedReactiveKind, ImportedReactiveProperty, LiteralValue, ModuleExport, ModuleLocalExport,
    ModulePlan, ObjectEntry, ObjectPropertyKind, PlaceBase, Projection, PropertyKey,
    ReactiveCallKind, TerminatorKind, ValueId,
};
use fict_metadata::{
    HookReturnInfo, MetadataResolutionStatus, ModuleReactiveMetadata, ReactiveExportKind,
    ResolvedMetadataInput,
};
use fict_reactivity::{DependencyBase, ReactiveBindingKind};

use crate::{CorePassOptions, CorePassOutput, FunctionPassAnalysis, run_core_passes};

/// Materialized hook returns can reveal dependencies in their callers. Grow the
/// binding facts monotonically and reanalyze without repeating optimizer rewrites.
/// Every additional round must establish at least one previously unknown binding.
pub(crate) fn run_core_with_hook_contracts(
    hir: &HirFile,
    options: CorePassOptions,
    frontend: Option<&FrontendSummary>,
) -> Result<CorePassOutput, DiagnosticBundle> {
    // Pattern members may be accessors even though their binding has no call
    // initializer. Establish those facts before CSE/DCE can erase authored reads.
    let has_hooks = hir
        .functions
        .iter()
        .any(|function| function.kind == FunctionKind::Hook)
        || hir.bindings.iter().any(|binding| {
            binding.import.as_ref().is_some_and(|import| {
                import.hook_return.is_some() || !import.hook_members.is_empty()
            })
        });
    let optimize_after_contracts = options.optimize
        && frontend.is_some()
        && has_hooks
        && hir.syntax_fragments.iter().any(|fragment| {
            fragment
                .summary
                .pattern
                .as_ref()
                .is_some_and(|pattern| !pattern.declared_bindings.is_empty())
        });
    let mut core = run_core_passes(
        hir,
        CorePassOptions {
            optimize: options.optimize && !optimize_after_contracts,
            ..options
        },
    )?;
    let Some(frontend) = frontend else {
        return Ok(core);
    };
    if !has_hooks {
        return Ok(core);
    }
    let mut rounds = 0;
    loop {
        let facts = collect_local_facts(&core, frontend);
        let reassigned = reassigned_bindings(&core.hir);
        let known: BTreeSet<_> = core
            .hir
            .runtime_bindings
            .iter()
            .filter(|fact| fact.kind != fict_hir::RuntimeBindingKind::SetupValue)
            .map(|fact| fact.binding)
            .collect();
        let mut added = Vec::new();
        for function in &core.hir.functions {
            for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
                let HirInstructionKind::Declare {
                    local,
                    initializer: Some(value),
                    ..
                } = instruction.kind
                else {
                    continue;
                };
                let Some(binding) = function.locals[local.as_usize()].binding else {
                    continue;
                };
                if known.contains(&binding) || reassigned.contains(&binding) {
                    continue;
                }
                let Some(HirInstructionKind::Call(call)) = function
                    .instruction_for_result(value)
                    .map(|instruction| &instruction.kind)
                else {
                    continue;
                };
                let Some(shape) = hook_info_for_call(&core.hir, function, call, &facts.hooks)
                else {
                    continue;
                };
                if hook_info_is_empty(&shape) {
                    continue;
                }
                added.push(fict_hir::RuntimeBindingFact {
                    binding,
                    kind: if shape.direct_accessor.is_some() {
                        fict_hir::RuntimeBindingKind::Accessor
                    } else {
                        fict_hir::RuntimeBindingKind::Container
                    },
                });
            }
        }
        let (pattern_bindings, pattern_diagnostics) =
            hook_pattern_bindings(&core.hir, &facts.hooks, &reassigned);
        added.extend(pattern_bindings);
        added.retain(|fact| {
            core.hir
                .runtime_bindings
                .binary_search_by_key(&fact.binding, |known| known.binding)
                .ok()
                .is_none_or(|index| core.hir.runtime_bindings[index].kind != fact.kind)
        });
        if added.is_empty() {
            core.diagnostics.extend(pattern_diagnostics);
            break;
        }
        let replaced: BTreeSet<_> = added.iter().map(|fact| fact.binding).collect();
        core.hir
            .runtime_bindings
            .retain(|fact| !replaced.contains(&fact.binding));
        core.hir.runtime_bindings.extend(added);
        core.hir.runtime_bindings.sort_unstable();
        core.hir.runtime_bindings.dedup();
        let pattern_accessors: BTreeSet<_> = core
            .hir
            .runtime_bindings
            .iter()
            .filter_map(|fact| {
                matches!(fact.kind, fict_hir::RuntimeBindingKind::HookBinding(_))
                    .then_some(fact.binding)
            })
            .collect();
        for function in &mut core.hir.functions {
            for instruction in function
                .blocks
                .iter_mut()
                .flat_map(|block| &mut block.instructions)
            {
                if let HirInstructionKind::Read { place } = &instruction.kind {
                    let binding = match place.base {
                        PlaceBase::Local(local) => function.locals[local.as_usize()].binding,
                        PlaceBase::Ssa(name) => function.locals[name.local.as_usize()].binding,
                        _ => None,
                    };
                    if binding.is_some_and(|binding| pattern_accessors.contains(&binding)) {
                        instruction.semantics.purity = fict_hir::Purity::Unknown;
                        instruction.semantics.may_throw = true;
                    }
                }
            }
        }
        let mut next = run_core_passes(
            &core.hir,
            CorePassOptions {
                optimize: false,
                ..options
            },
        )?;
        accumulate_core_stats(&core, &mut next);
        core = next;
        rounds += 1;
    }
    if optimize_after_contracts {
        let mut optimized = run_core_passes(&core.hir, options)?;
        accumulate_core_stats(&core, &mut optimized);
        for diagnostic in &core.diagnostics {
            if !optimized.diagnostics.contains(diagnostic) {
                optimized.diagnostics.push(diagnostic.clone());
            }
        }
        core = optimized;
    }
    core.stats
        .counters
        .insert("hookContractRefinements".to_owned(), rounds);
    Ok(core)
}

fn accumulate_core_stats(previous: &CorePassOutput, next: &mut CorePassOutput) {
    for (stage, duration) in &previous.stats.stage_durations_ns {
        let total = next
            .stats
            .stage_durations_ns
            .entry(stage.clone())
            .or_default();
        *total = total.saturating_add(*duration);
    }
    for key in [
        "constantsFolded",
        "cseReplacements",
        "deadValues",
        "fixedPointIterations",
    ] {
        let total = next.stats.counters.entry(key.to_owned()).or_default();
        *total = total.saturating_add(previous.stats.counters.get(key).copied().unwrap_or(0));
    }
}

fn hook_pattern_bindings(
    file: &HirFile,
    hooks: &BTreeMap<BindingId, HookReturnInfo>,
    reassigned: &BTreeSet<BindingId>,
) -> (Vec<fict_hir::RuntimeBindingFact>, Vec<Diagnostic>) {
    let initializers: BTreeMap<_, _> = file
        .functions
        .iter()
        .flat_map(|function| {
            function
                .blocks
                .iter()
                .flat_map(|block| &block.instructions)
                .filter_map(|instruction| {
                    let HirInstructionKind::Declare {
                        local,
                        initializer: Some(value),
                        ..
                    } = instruction.kind
                    else {
                        return None;
                    };
                    Some((
                        function.locals[local.as_usize()].binding?,
                        (function.id, value),
                    ))
                })
        })
        .collect();
    let mut bindings = Vec::new();
    let mut diagnostics = Vec::new();
    for function in &file.functions {
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::SyntaxFragment { fragment, inputs } = &instruction.kind else {
                continue;
            };
            let fragment = &file.syntax_fragments[fragment.as_usize()];
            let Some(pattern) = &fragment.summary.pattern else {
                continue;
            };
            let [input] = inputs.as_slice() else {
                continue;
            };
            if pattern.declared_bindings.is_empty() {
                continue;
            }
            let Some((shape, stable)) =
                hook_info_for_value(file, function, *input, hooks, &initializers, reassigned)
            else {
                continue;
            };
            if hook_info_is_empty(&shape) {
                continue;
            }
            if !stable
                || pattern.has_defaults
                || pattern.has_rest
                || pattern.property_bindings.len() != pattern.declared_bindings.len()
            {
                let mut diagnostic = Diagnostic::new(
                    DiagnosticCode::new("FICT-H002").expect("hook pattern diagnostic"),
                    DiagnosticSeverity::Warning,
                    "hook return destructuring requires a stable source and a flat static pattern without defaults or rest",
                ).with_help("keep the hook result in an immutable binding and destructure named members or tuple indices directly; use explicit member access for other patterns")
                    .with_guarantee_class(GuaranteeClass::Fallback);
                if let Some(span) = fragment.origin.primary_span {
                    diagnostic = diagnostic.with_primary_span(span);
                }
                diagnostics.push(diagnostic);
                continue;
            }
            for property in &pattern.property_bindings {
                let properties = if property.array {
                    &shape.array_props
                } else {
                    &shape.object_props
                };
                bindings.push(fict_hir::RuntimeBindingFact {
                    binding: property.binding,
                    kind: properties.get(&property.key).map_or(
                        fict_hir::RuntimeBindingKind::SetupValue,
                        |kind| {
                            fict_hir::RuntimeBindingKind::HookBinding(imported_reactive_kind(kind))
                        },
                    ),
                });
            }
        }
    }
    (bindings, diagnostics)
}

fn hook_info_for_value<'hir>(
    file: &'hir HirFile,
    mut function: &'hir HirFunction,
    mut value: ValueId,
    hooks: &BTreeMap<BindingId, HookReturnInfo>,
    initializers: &BTreeMap<BindingId, (FunctionId, ValueId)>,
    reassigned: &BTreeSet<BindingId>,
) -> Option<(HookReturnInfo, bool)> {
    let mut visited = BTreeSet::new();
    let mut stable = true;
    while visited.insert((function.id, value)) {
        match &function.instruction_for_result(value)?.kind {
            HirInstructionKind::Call(call) => {
                return Some((hook_info_for_call(file, function, call, hooks)?, stable));
            }
            HirInstructionKind::Read { place } if place.projections.is_empty() => {
                let local = match place.base {
                    PlaceBase::Local(local) => local,
                    PlaceBase::Ssa(name) => name.local,
                    PlaceBase::Value(input) => {
                        value = input;
                        continue;
                    }
                    PlaceBase::Global(_) => return None,
                };
                let binding = function.locals[local.as_usize()].binding?;
                stable &= !reassigned.contains(&binding);
                let &(owner, input) = initializers.get(&binding)?;
                function = &file.functions[owner.as_usize()];
                value = input;
            }
            HirInstructionKind::Sequence { values } => value = *values.last()?,
            _ => return None,
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MetadataGeneration {
    pub metadata: ModuleReactiveMetadata,
    pub local_hook_returns: BTreeMap<BindingId, ImportedHookReturn>,
    pub dependencies: Vec<String>,
    pub unresolved_requests: Vec<String>,
    pub incomplete: bool,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Default)]
struct LocalMetadataFacts {
    exports: BTreeMap<BindingId, ReactiveExportKind>,
    hooks: BTreeMap<BindingId, HookReturnInfo>,
    namespaces: BTreeMap<BindingId, ModuleReactiveMetadata>,
    diagnostics: Vec<Diagnostic>,
}

struct MetadataBuilder<'snapshot> {
    metadata: ModuleReactiveMetadata,
    explicit_names: BTreeSet<String>,
    dependencies: BTreeSet<String>,
    unresolved_requests: BTreeSet<String>,
    incomplete: bool,
    snapshot: BTreeMap<&'snapshot str, &'snapshot ResolvedMetadataInput>,
}

impl<'snapshot> MetadataBuilder<'snapshot> {
    fn new(snapshot: &'snapshot [ResolvedMetadataInput]) -> Self {
        Self {
            metadata: ModuleReactiveMetadata::new(),
            explicit_names: BTreeSet::new(),
            dependencies: BTreeSet::new(),
            unresolved_requests: BTreeSet::new(),
            incomplete: false,
            snapshot: snapshot
                .iter()
                .map(|entry| (entry.request.as_str(), entry))
                .collect(),
        }
    }

    fn finish(mut self) -> MetadataGeneration {
        self.metadata.select_output_version();
        MetadataGeneration {
            metadata: self.metadata,
            local_hook_returns: BTreeMap::new(),
            dependencies: self.dependencies.into_iter().collect(),
            unresolved_requests: self.unresolved_requests.into_iter().collect(),
            incomplete: self.incomplete,
            diagnostics: Vec::new(),
        }
    }

    fn mark_explicit(&mut self, exported: &str) {
        self.explicit_names.insert(exported.to_owned());
        self.metadata.origins.remove(exported);
        self.metadata.exports.remove(exported);
        self.metadata.hooks.remove(exported);
        self.metadata.namespaces.remove(exported);
    }

    fn add_local(
        &mut self,
        exported: &str,
        kind: Option<ReactiveExportKind>,
        hook: Option<&HookReturnInfo>,
        namespace: Option<&ModuleReactiveMetadata>,
    ) {
        self.mark_explicit(exported);
        if let Some(kind) = kind {
            self.metadata.exports.insert(exported.to_owned(), kind);
        }
        if let Some(hook) = hook {
            self.metadata
                .hooks
                .insert(exported.to_owned(), hook.clone());
        }
        if let Some(namespace) = namespace {
            self.metadata
                .namespaces
                .insert(exported.to_owned(), namespace.clone());
        }
    }

    fn resolve(&mut self, request: &str) -> Option<ModuleReactiveMetadata> {
        let Some(entry) = self.snapshot.get(request).copied() else {
            self.incomplete = true;
            self.unresolved_requests.insert(request.to_owned());
            return None;
        };
        if let Some(resolved_id) = &entry.resolved_id {
            self.dependencies.insert(resolved_id.clone());
        }
        match entry.status {
            MetadataResolutionStatus::Resolved => entry.metadata.clone(),
            MetadataResolutionStatus::IncompleteCycle => {
                self.incomplete = true;
                self.unresolved_requests.insert(request.to_owned());
                entry.metadata.clone()
            }
            MetadataResolutionStatus::Opaque => Some(ModuleReactiveMetadata::new()),
            MetadataResolutionStatus::Missing => {
                self.incomplete = true;
                self.unresolved_requests.insert(request.to_owned());
                None
            }
        }
    }

    fn resolve_export(&mut self, request: &str) -> Option<ModuleReactiveMetadata> {
        self.resolve(request)
    }
}

pub(crate) fn generate_module_metadata(
    core: &CorePassOutput,
    module_plan: &ModulePlan,
    frontend: &FrontendSummary,
    snapshot: &[ResolvedMetadataInput],
) -> MetadataGeneration {
    let local = collect_local_facts(core, frontend);
    let root = &core.hir.functions[core.hir.root_function.as_usize()];
    let mut builder = MetadataBuilder::new(snapshot);

    for import in core
        .hir
        .bindings
        .iter()
        .filter_map(|binding| binding.import.as_ref())
        .filter(|import| {
            !is_fict_runtime_source(&import.source)
                && (import.reactive.is_some()
                    || !import.reactive_members.is_empty()
                    || import.hook_return.is_some()
                    || !import.hook_members.is_empty())
        })
    {
        let _ = builder.resolve(&import.source);
    }

    for export in &module_plan.exports {
        match export {
            ModuleExport::Local {
                exported,
                target,
                origin,
            } => match target {
                ModuleLocalExport::Binding(binding)
                | ModuleLocalExport::DefaultReference(binding) => {
                    let imported_namespace = core
                        .hir
                        .bindings
                        .get(binding.as_usize())
                        .and_then(|binding| binding.import.as_ref())
                        .filter(|import| {
                            import.imported == ImportedName::Namespace
                                || !import.reactive_members.is_empty()
                                || !import.hook_members.is_empty()
                        })
                        .and_then(|import| {
                            builder
                                .resolve(&import.source)?
                                .import_namespace(import)
                                .cloned()
                        });
                    let namespace = local
                        .namespaces
                        .get(binding)
                        .cloned()
                        .or(imported_namespace);
                    builder.add_local(
                        exported,
                        local.exports.get(binding).copied(),
                        local.hooks.get(binding),
                        namespace.as_ref(),
                    );
                    let symbol = &core.hir.bindings[binding.as_usize()];
                    if builder.metadata.exports.contains_key(exported)
                        || builder.metadata.hooks.contains_key(exported)
                        || builder.metadata.namespaces.contains_key(exported)
                    {
                        if let Some(import) = symbol
                            .import
                            .as_ref()
                            .filter(|i| !is_fict_runtime_source(&i.source))
                            && let Some(upstream) = builder.resolve(&import.source)
                        {
                            // Destructuring declares a new local export binding, even when
                            // the selected member holds the same accessor object.
                            let origin = if !import.namespace_path.is_empty() {
                                Some((String::new(), symbol.display_name.clone()))
                            } else if import.imported == ImportedName::Namespace {
                                builder.origin(
                                    &import.source,
                                    &ModuleReactiveMetadata::new(),
                                    "*namespace*",
                                )
                            } else {
                                builder.origin(
                                    &import.source,
                                    &upstream,
                                    imported_key(&import.imported),
                                )
                            };
                            builder.metadata.origins.insert(exported.clone(), origin);
                        } else if &symbol.display_name != exported {
                            builder.metadata.origins.insert(
                                exported.clone(),
                                Some((String::new(), symbol.display_name.clone())),
                            );
                        }
                    }
                }
                ModuleLocalExport::DefaultExpression => builder.add_local(
                    exported,
                    classify_default_expression(&core.hir, root, *origin),
                    None,
                    None,
                ),
            },
            ModuleExport::ReExport {
                exported,
                source,
                imported,
                ..
            } => builder.add_re_export(exported, source, imported),
            ModuleExport::Star { source, .. } => builder.add_star(source),
        }
    }

    let mut generation = builder.finish();
    generation.local_hook_returns = local
        .hooks
        .iter()
        .map(|(binding, hook)| (*binding, imported_hook_return(hook)))
        .collect();
    generation.diagnostics = local.diagnostics;
    generation
}

/// A default expression exports the evaluated value. Only an actual implicit read
/// consumes its accessor: manual factory references and explicit export aliases
/// keep their callable representation.
pub(crate) fn finalize_default_reference(
    metadata: &mut ModuleReactiveMetadata,
    plan: &ModulePlan,
    emit: &fict_emit::EmitProgram,
) {
    if !matches!(
        metadata.exports.get("default"),
        Some(ReactiveExportKind::Signal | ReactiveExportKind::Memo | ReactiveExportKind::Async)
    ) {
        return;
    }
    let Some(span) = plan.exports.iter().find_map(|export| match export {
        ModuleExport::Local {
            target: ModuleLocalExport::DefaultReference(_),
            origin,
            ..
        } => origin.primary_span,
        _ => None,
    }) else {
        return;
    };
    if emit.functions.iter().flat_map(|f| &f.operations).any(|op|
        matches!(op, fict_emit::EmitOperation::ReadReactive {origin, ..} if origin.primary_span == Some(span))) {
        metadata.exports.remove("default");
        metadata.origins.remove("default");
        metadata.select_output_version();
    }
}

pub(crate) fn infer_local_hook_returns(
    core: &CorePassOutput,
    frontend: &FrontendSummary,
) -> BTreeMap<BindingId, ImportedHookReturn> {
    collect_local_facts(core, frontend)
        .hooks
        .iter()
        .map(|(binding, hook)| (*binding, imported_hook_return(hook)))
        .collect()
}

fn imported_hook_return(info: &HookReturnInfo) -> ImportedHookReturn {
    ImportedHookReturn {
        direct_accessor: info.direct_accessor.as_ref().map(imported_reactive_kind),
        object_properties: info
            .object_props
            .iter()
            .map(|(key, kind)| ImportedReactiveProperty {
                key: key.clone(),
                kind: imported_reactive_kind(kind),
            })
            .collect(),
        array_properties: info
            .array_props
            .iter()
            .map(|(key, kind)| ImportedReactiveProperty {
                key: key.clone(),
                kind: imported_reactive_kind(kind),
            })
            .collect(),
    }
}

const fn imported_reactive_kind(kind: &ReactiveExportKind) -> ImportedReactiveKind {
    match kind {
        ReactiveExportKind::Signal => ImportedReactiveKind::Signal,
        ReactiveExportKind::Memo => ImportedReactiveKind::Memo,
        ReactiveExportKind::Async => ImportedReactiveKind::Async,
        ReactiveExportKind::AsyncAccessor => ImportedReactiveKind::AsyncAccessor,
        ReactiveExportKind::Resource => ImportedReactiveKind::Resource,
        ReactiveExportKind::Store => ImportedReactiveKind::Store,
    }
}

fn collect_local_facts(core: &CorePassOutput, frontend: &FrontendSummary) -> LocalMetadataFacts {
    let mut facts = LocalMetadataFacts::default();
    let root = &core.hir.functions[core.hir.root_function.as_usize()];
    let Some(analysis) = function_analysis(core, core.hir.root_function) else {
        return facts;
    };
    let mut local_kinds = BTreeMap::new();
    let async_locals = fict_reactivity::async_dependent_locals(
        &core.hir,
        root,
        &analysis.scopes,
        &BTreeMap::new(),
    );
    for local in &root.locals {
        if let Some(kind @ (ImportedReactiveKind::Async | ImportedReactiveKind::AsyncAccessor)) =
            local
                .binding
                .and_then(|binding| core.hir.bindings[binding.as_usize()].import.as_ref())
                .and_then(|import| import.reactive)
        {
            local_kinds.insert(local.id, imported_reactive_export_kind(kind));
            continue;
        }
        let async_alias = root
            .blocks
            .iter()
            .flat_map(|block| &block.instructions)
            .find_map(|instruction| {
                let HirInstructionKind::Declare {
                    local: target,
                    initializer: Some(value),
                    ..
                } = instruction.kind
                else {
                    return None;
                };
                if target != local.id
                    || !matches!(
                        root.instruction_for_result(value)?.kind,
                        HirInstructionKind::Read { .. }
                            | HirInstructionKind::Sequence { .. }
                            | HirInstructionKind::Conditional { .. }
                            | HirInstructionKind::Binary { .. }
                    )
                {
                    return None;
                }
                fict_hir::async_value_kind(&core.hir, root.id, value, None)
            });
        match async_alias {
            // Module-level ordinary values are eager snapshots, not generated memos.
            Some(ImportedReactiveKind::Async) => continue,
            Some(ImportedReactiveKind::AsyncAccessor) => {
                local_kinds.insert(local.id, ReactiveExportKind::AsyncAccessor);
                continue;
            }
            _ => {}
        }
        if local.binding.is_some_and(|binding| {
            core.hir
                .runtime_bindings
                .binary_search_by_key(&binding, |fact| fact.binding)
                .is_ok_and(|index| {
                    core.hir.runtime_bindings[index].kind
                        == fict_hir::RuntimeBindingKind::ResourceHandle
                })
        }) {
            local_kinds.insert(local.id, ReactiveExportKind::Resource);
            continue;
        }
        let creator = classify_local_initializer(&core.hir, root, local.id, &mut BTreeSet::new());
        if creator.is_none() && async_locals.contains(&local.id) {
            continue;
        }
        if let Some(kind) = creator.or_else(|| {
            local
                .binding
                .and_then(|binding| {
                    core.hir.bindings[binding.as_usize()]
                        .import
                        .as_ref()?
                        .reactive
                })
                .map(imported_reactive_export_kind)
        }) {
            local_kinds.insert(local.id, kind);
        }
    }
    for _ in 0..=analysis.aliases.edges.len() {
        let previous = local_kinds.clone();
        for edge in &analysis.aliases.edges {
            if edge.alias.local == edge.source.local
                || local_kinds.contains_key(&edge.alias.local)
                || async_locals.contains(&edge.alias.local)
            {
                continue;
            }
            // A local alias of a manual factory retains its actual accessor. A read
            // of an imported reactive binding is emitted as an ordinary snapshot.
            let imported = root.locals[edge.source.local.as_usize()]
                .binding
                .is_some_and(|binding| core.hir.bindings[binding.as_usize()].import.is_some());
            if !imported
                && let Some(&kind) = previous.get(&edge.source.local)
                && kind != ReactiveExportKind::Async
            {
                local_kinds.insert(edge.alias.local, kind);
            }
        }
        if local_kinds == previous {
            break;
        }
    }
    for local in &root.locals {
        if let (Some(binding), Some(kind)) = (local.binding, local_kinds.get(&local.id).copied()) {
            facts.exports.insert(binding, kind);
        }
    }

    let reassigned = reassigned_bindings(&core.hir);
    let annotated_hooks: BTreeMap<_, _> = core
        .hir
        .functions
        .iter()
        .filter_map(|function| {
            let binding = function.binding?;
            if reassigned.contains(&binding) {
                return None;
            }
            Some((binding, hook_annotation(frontend, function)?))
        })
        .collect();
    let aliases = immutable_hook_aliases(&core.hir, &reassigned);
    let mut seeds = annotated_hooks.clone();
    for binding in &core.hir.bindings {
        if let Some(shape) = binding
            .import
            .as_ref()
            .and_then(|import| import.hook_return.as_ref())
        {
            seeds.insert(binding.id, hook_info_from_imported(shape));
        }
    }
    let mut hooks = seeds.clone();
    for _ in 0..=core.hir.functions.len() {
        let mut next = seeds.clone();
        for function in &core.hir.functions {
            let Some(binding) = function.binding else {
                continue;
            };
            if annotated_hooks.contains_key(&binding) || reassigned.contains(&binding) {
                continue;
            }
            let Some(analysis) = function_analysis(core, function.id) else {
                continue;
            };
            let inference =
                infer_hook_return(&core.hir, function, analysis, &facts.exports, &hooks);
            if let Some(info) = inference.safe_info()
                && !hook_info_is_empty(info)
            {
                next.insert(binding, info.clone());
            }
        }
        let mut queue: Vec<_> = next.keys().copied().collect();
        while let Some(source) = queue.pop() {
            for &alias in aliases.get(&source).into_iter().flatten() {
                if !next.contains_key(&alias) {
                    next.insert(alias, next[&source].clone());
                    queue.push(alias);
                }
            }
        }
        if next == hooks {
            break;
        }
        hooks = next;
    }
    facts.hooks = hooks;
    for function in &core.hir.functions {
        let Some(binding) = function.binding else {
            continue;
        };
        if annotated_hooks.contains_key(&binding) || reassigned.contains(&binding) {
            continue;
        }
        let Some(analysis) = function_analysis(core, function.id) else {
            continue;
        };
        if let HookReturnInference::Conflict { slots, span, .. } =
            infer_hook_return(&core.hir, function, analysis, &facts.exports, &facts.hooks)
        {
            facts.diagnostics.push(hook_conflict_diagnostic(
                &core.hir, function, binding, &slots, span,
            ));
        }
    }
    facts.namespaces = collect_local_namespaces(frontend, &facts.exports, &facts.hooks);
    facts
}

/// A const initialized from a stable callable has the same return contract,
/// including aliases captured from enclosing functions or supplied by an import.
fn immutable_hook_aliases(
    file: &HirFile,
    reassigned: &BTreeSet<BindingId>,
) -> BTreeMap<BindingId, Vec<BindingId>> {
    let mut aliases = BTreeMap::<_, Vec<_>>::new();
    for function in &file.functions {
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Declare {
                local,
                declaration_kind: DeclarationKind::Const,
                initializer: Some(value),
            } = instruction.kind
            else {
                continue;
            };
            let Some(HirInstructionKind::Read { place }) = function
                .instruction_for_result(value)
                .map(|instruction| &instruction.kind)
            else {
                continue;
            };
            if !place.projections.is_empty() {
                continue;
            }
            let source = match place.base {
                PlaceBase::Local(local) => local,
                PlaceBase::Ssa(name) => name.local,
                _ => continue,
            };
            if let (Some(source), Some(alias)) = (
                function.locals[source.as_usize()].binding,
                function.locals[local.as_usize()].binding,
            ) && !reassigned.contains(&source)
                && !reassigned.contains(&alias)
            {
                aliases.entry(source).or_default().push(alias);
            }
        }
    }
    aliases
}

fn reassigned_bindings(file: &HirFile) -> BTreeSet<BindingId> {
    file.functions
        .iter()
        .flat_map(|function| {
            function
                .blocks
                .iter()
                .flat_map(|block| &block.instructions)
                .flat_map(|instruction| match &instruction.kind {
                    HirInstructionKind::Write { place, .. }
                    | HirInstructionKind::ReadWrite { place, .. }
                        if place.projections.is_empty() =>
                    {
                        match place.base {
                            PlaceBase::Local(local) => vec![local],
                            PlaceBase::Ssa(name) => vec![name.local],
                            PlaceBase::Global(_) | PlaceBase::Value(_) => Vec::new(),
                        }
                    }
                    HirInstructionKind::Iteration { targets, .. } => targets.clone(),
                    HirInstructionKind::PatternAssignment { writes, .. } => {
                        writes.iter().map(|write| write.local).collect()
                    }
                    _ => Vec::new(),
                })
                .filter_map(|local| function.locals.get(local.as_usize())?.binding)
        })
        .collect()
}

fn collect_local_namespaces(
    frontend: &FrontendSummary,
    exports: &BTreeMap<BindingId, ReactiveExportKind>,
    hooks: &BTreeMap<BindingId, HookReturnInfo>,
) -> BTreeMap<BindingId, ModuleReactiveMetadata> {
    let mut members: BTreeMap<BindingId, Vec<_>> = BTreeMap::new();
    for member in &frontend.namespace_exports {
        members.entry(member.namespace).or_default().push(member);
    }
    let mut namespaces = BTreeMap::new();
    for namespace in members.keys().copied() {
        let metadata =
            build_local_namespace(namespace, &members, exports, hooks, &mut BTreeSet::new());
        if metadata_has_content(&metadata) {
            namespaces.insert(namespace, metadata);
        }
    }
    namespaces
}

fn build_local_namespace(
    namespace: BindingId,
    members: &BTreeMap<BindingId, Vec<&fict_compiler_oxc::FrontendNamespaceExport>>,
    exports: &BTreeMap<BindingId, ReactiveExportKind>,
    hooks: &BTreeMap<BindingId, HookReturnInfo>,
    visiting: &mut BTreeSet<BindingId>,
) -> ModuleReactiveMetadata {
    if !visiting.insert(namespace) {
        return ModuleReactiveMetadata::new();
    }
    let mut metadata = ModuleReactiveMetadata::new();
    for member in members.get(&namespace).into_iter().flatten() {
        if members.contains_key(&member.target) {
            let nested = build_local_namespace(member.target, members, exports, hooks, visiting);
            if metadata_has_content(&nested) {
                metadata.namespaces.insert(member.exported.clone(), nested);
            }
            continue;
        }
        if let Some(kind) = exports.get(&member.target).copied() {
            metadata.exports.insert(member.exported.clone(), kind);
        }
        if let Some(hook) = hooks.get(&member.target).cloned() {
            metadata.hooks.insert(member.exported.clone(), hook);
        }
    }
    visiting.remove(&namespace);
    metadata
}

fn metadata_has_content(metadata: &ModuleReactiveMetadata) -> bool {
    !metadata.exports.is_empty() || !metadata.hooks.is_empty() || !metadata.namespaces.is_empty()
}

fn classify_default_expression(
    file: &HirFile,
    function: &HirFunction,
    origin: fict_hir::Origin,
) -> Option<ReactiveExportKind> {
    function.blocks.iter().find_map(|block| {
        block.instructions.iter().find_map(|instruction| {
            (instruction.origin.primary_span == origin.primary_span)
                .then(|| match &instruction.kind {
                    HirInstructionKind::Call(call) => {
                        classify_call_with_import(file, function, call)
                    }
                    _ => None,
                })
                .flatten()
        })
    })
}

fn classify_call(call: &fict_hir::CallInstruction) -> Option<ReactiveExportKind> {
    match (call.macro_kind, call.reactive_kind) {
        (Some(FictMacroKind::State), _) => Some(ReactiveExportKind::Signal),
        (Some(FictMacroKind::Memo), _) => Some(ReactiveExportKind::Memo),
        (Some(FictMacroKind::Async), _) => Some(ReactiveExportKind::Async),
        (_, Some(ReactiveCallKind::Memo)) => Some(ReactiveExportKind::Memo),
        (_, Some(ReactiveCallKind::AsyncMemo)) => Some(ReactiveExportKind::AsyncAccessor),
        (_, Some(ReactiveCallKind::Store)) => Some(ReactiveExportKind::Store),
        _ => None,
    }
}

fn classify_local_initializer(
    file: &HirFile,
    function: &HirFunction,
    local: fict_hir::LocalId,
    visited: &mut BTreeSet<ValueId>,
) -> Option<ReactiveExportKind> {
    let initializer = function.blocks.iter().find_map(|block| {
        block
            .instructions
            .iter()
            .find_map(|instruction| match instruction.kind {
                HirInstructionKind::Declare {
                    local: candidate,
                    initializer,
                    ..
                } if candidate == local => initializer,
                _ => None,
            })
    })?;
    classify_creator_value(file, function, initializer, visited)
}

fn classify_creator_value(
    file: &HirFile,
    function: &HirFunction,
    value: ValueId,
    visited: &mut BTreeSet<ValueId>,
) -> Option<ReactiveExportKind> {
    if !visited.insert(value) {
        return None;
    }
    let instruction = defining_instruction(function, value)?;
    match &instruction.kind {
        HirInstructionKind::Call(call) => classify_call_with_import(file, function, call),
        HirInstructionKind::Sequence { values } => values
            .last()
            .and_then(|value| classify_creator_value(file, function, *value, visited)),
        HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        } => {
            let consequent = classify_creator_value(file, function, *consequent, visited)?;
            let alternate = classify_creator_value(file, function, *alternate, visited)?;
            (consequent == alternate).then_some(consequent)
        }
        _ => None,
    }
}

fn classify_call_with_import(
    file: &HirFile,
    function: &HirFunction,
    call: &fict_hir::CallInstruction,
) -> Option<ReactiveExportKind> {
    if let Some(kind) = classify_call(call) {
        return Some(kind);
    }
    let binding = match call.host {
        CallHost::Binding(binding) => binding,
        CallHost::ReactiveScope(host) => host.callee?,
        CallHost::Function(_) | CallHost::Unknown => return None,
    };
    let import = file.bindings.get(binding.as_usize())?.import.as_ref()?;
    let hook = match call.callee_reference.as_ref() {
        Some(reference) if !reference.projections.is_empty() => {
            import.resolve_hook_member(&reference.projections)
        }
        Some(_) | None => import.hook_return.as_ref(),
    };
    if let Some(kind) = hook.and_then(|hook| hook.direct_accessor) {
        return Some(imported_reactive_export_kind(kind));
    }
    let imported = match &import.imported {
        ImportedName::Named(imported) => imported.as_str(),
        ImportedName::Namespace | ImportedName::ImportEquals => {
            namespace_call_member(function, call, binding)?
        }
        ImportedName::Default => return None,
    };
    runtime_creator_kind(&import.source, imported)
}

const fn imported_reactive_export_kind(kind: ImportedReactiveKind) -> ReactiveExportKind {
    match kind {
        ImportedReactiveKind::Signal => ReactiveExportKind::Signal,
        ImportedReactiveKind::Memo => ReactiveExportKind::Memo,
        ImportedReactiveKind::Async => ReactiveExportKind::Async,
        ImportedReactiveKind::AsyncAccessor => ReactiveExportKind::AsyncAccessor,
        ImportedReactiveKind::Resource => ReactiveExportKind::Resource,
        ImportedReactiveKind::Store => ReactiveExportKind::Store,
    }
}

fn namespace_call_member<'function>(
    function: &'function HirFunction,
    call: &'function fict_hir::CallInstruction,
    expected_binding: BindingId,
) -> Option<&'function str> {
    let reference = call.callee_reference.as_ref()?;
    let local = match reference.base {
        PlaceBase::Local(local) => local,
        PlaceBase::Ssa(name) => name.local,
        PlaceBase::Global(_) | PlaceBase::Value(_) => return None,
    };
    if function.locals.get(local.as_usize())?.binding? != expected_binding {
        return None;
    }
    match reference.projections.last()? {
        Projection::StaticProperty { name, .. } => Some(name),
        Projection::ComputedProperty { .. } | Projection::Index { .. } => None,
    }
}

fn runtime_creator_kind(source: &str, imported: &str) -> Option<ReactiveExportKind> {
    if !is_fict_runtime_source(source) {
        return None;
    }
    match imported {
        "createSignal" => Some(ReactiveExportKind::Signal),
        "$async" => Some(ReactiveExportKind::Async),
        "createAsyncMemo" => Some(ReactiveExportKind::AsyncAccessor),
        "createMemo" | "$memo" | "prop" => Some(ReactiveExportKind::Memo),
        "$store" | "mergeProps" => Some(ReactiveExportKind::Store),
        "createStore" if !matches!(source, "fict/internal" | "@fictjs/runtime/internal") => {
            Some(ReactiveExportKind::Store)
        }
        _ => None,
    }
}

fn is_fict_runtime_source(source: &str) -> bool {
    matches!(
        source,
        "fict"
            | "fict/advanced"
            | "fict/internal"
            | "fict/internal/list"
            | "fict/plus"
            | "fict/slim"
            | "fict/jsx-runtime"
            | "fict/jsx-dev-runtime"
            | "@fictjs/runtime"
            | "@fictjs/runtime/advanced"
            | "@fictjs/runtime/internal"
            | "@fictjs/runtime/internal/list"
            | "@fictjs/runtime/jsx-runtime"
            | "@fictjs/runtime/jsx-dev-runtime"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HookSlotShape {
    Plain,
    Accessor(ReactiveExportKind),
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HookBranchShape {
    Direct(HookSlotShape),
    Object(BTreeMap<String, HookSlotShape>),
    Array(BTreeMap<String, HookSlotShape>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HookReturnInference {
    None,
    Consistent(HookReturnInfo),
    Conflict {
        safe: HookReturnInfo,
        slots: Vec<String>,
        span: Option<SourceSpan>,
    },
}

impl HookReturnInference {
    fn safe_info(&self) -> Option<&HookReturnInfo> {
        let info = match self {
            Self::None => return None,
            Self::Consistent(info) | Self::Conflict { safe: info, .. } => info,
        };
        (!hook_info_is_empty(info)).then_some(info)
    }
}

fn infer_hook_return(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
) -> HookReturnInference {
    if function.kind != FunctionKind::Hook {
        return HookReturnInference::None;
    }
    let imported_hooks: BTreeMap<_, _> = known_hooks
        .iter()
        .map(|(binding, info)| (*binding, imported_hook_return(info)))
        .collect();
    let async_locals =
        fict_reactivity::async_dependent_locals(file, function, &analysis.scopes, &imported_hooks);
    let mut materialized_bindings = known_bindings.clone();
    for fact in &file.runtime_bindings {
        if let fict_hir::RuntimeBindingKind::HookBinding(kind) = fact.kind {
            materialized_bindings.insert(fact.binding, imported_reactive_export_kind(kind));
        }
    }
    let writes = fict_emit::collect_captured_write_bindings(file);
    for (_, local, _) in fict_emit::derived_declarations(
        file,
        function,
        Some(&analysis.scopes),
        &writes,
        &imported_hooks,
    ) {
        if let Some(binding) = function.locals[local.as_usize()].binding {
            materialized_bindings.insert(
                binding,
                if async_locals.contains(&local) {
                    ReactiveExportKind::Async
                } else {
                    ReactiveExportKind::Memo
                },
            );
        }
    }
    let known_bindings = &materialized_bindings;
    let mut branches = Vec::new();
    let mut first_return_span = None;
    for block in &function.blocks {
        if !analysis
            .ssa
            .cfg
            .reachable
            .get(block.id.as_usize())
            .copied()
            .unwrap_or(false)
        {
            continue;
        }
        let TerminatorKind::Return { value } = block.terminator.kind else {
            continue;
        };
        first_return_span = first_return_span.or(block.terminator.origin.primary_span);
        match value {
            Some(value) => collect_hook_branch_shapes(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                value,
                &mut BTreeSet::new(),
                &mut branches,
            ),
            None => branches.push(HookBranchShape::Direct(HookSlotShape::Plain)),
        }
    }
    summarize_hook_branches(&branches, first_return_span)
}

#[allow(clippy::too_many_arguments)]
fn collect_hook_branch_shapes(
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
    let Some(instruction) = defining_instruction(function, value) else {
        branches.push(HookBranchShape::Direct(HookSlotShape::Plain));
        visiting.remove(&value);
        return;
    };
    match &instruction.kind {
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
                branches.push(HookBranchShape::Direct(hook_slot_for_value(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    value,
                    &mut BTreeSet::new(),
                )));
            }
        }
        HirInstructionKind::Object { entries } => {
            let mut properties = BTreeMap::new();
            for entry in entries {
                let ObjectEntry::Property {
                    key,
                    value,
                    kind: ObjectPropertyKind::Init,
                    prototype_setter: false,
                    ..
                } = entry
                else {
                    continue;
                };
                let key = match key {
                    PropertyKey::Static(key) => key.clone(),
                    PropertyKey::Index(index) => index.to_string(),
                    PropertyKey::Computed(_) => continue,
                };
                properties.insert(
                    key,
                    hook_slot_for_value(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        known_hooks,
                        *value,
                        &mut BTreeSet::new(),
                    ),
                );
            }
            branches.push(HookBranchShape::Object(properties));
        }
        HirInstructionKind::Array { elements } => {
            let mut properties = BTreeMap::new();
            for (index, element) in elements.iter().enumerate() {
                let ArrayElement::Value(value) = element else {
                    continue;
                };
                properties.insert(
                    index.to_string(),
                    hook_slot_for_value(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        known_hooks,
                        *value,
                        &mut BTreeSet::new(),
                    ),
                );
            }
            branches.push(HookBranchShape::Array(properties));
        }
        _ => branches.push(HookBranchShape::Direct(hook_slot_for_value(
            file,
            function,
            analysis,
            known_bindings,
            known_hooks,
            value,
            &mut BTreeSet::new(),
        ))),
    }
    visiting.remove(&value);
}

#[allow(clippy::too_many_arguments)]
fn hook_slot_for_value(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
    value: ValueId,
    visiting: &mut BTreeSet<ValueId>,
) -> HookSlotShape {
    if !visiting.insert(value) {
        return HookSlotShape::Plain;
    }
    if let Some(kind) = known_materialized_value_read(function, value, known_bindings) {
        visiting.remove(&value);
        return HookSlotShape::Accessor(kind);
    }
    if let Some(HirInstructionKind::Read { place }) =
        defining_instruction(function, value).map(|instruction| &instruction.kind)
        && let [projection] = place.projections.as_slice()
    {
        let initializer = match place.base {
            PlaceBase::Value(value) => Some(value),
            PlaceBase::Local(local) => stable_local_initializer(function, local),
            PlaceBase::Ssa(name) => stable_local_initializer(function, name.local),
            PlaceBase::Global(_) => None,
        };
        if let Some(initializer) = initializer {
            let mut branches = Vec::new();
            collect_hook_branch_shapes(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                initializer,
                visiting,
                &mut branches,
            );
            let key = match projection {
                Projection::StaticProperty { name, .. } => Some(name.clone()),
                Projection::Index { index, .. } => Some(index.to_string()),
                Projection::ComputedProperty { .. } => None,
            };
            if let Some(key) = key {
                let slot = consistent_hook_slot(branches.iter().map(|branch| {
                    match branch {
                        HookBranchShape::Object(properties)
                        | HookBranchShape::Array(properties) => properties
                            .get(&key)
                            .copied()
                            .unwrap_or(HookSlotShape::Plain),
                        HookBranchShape::Direct(_) => HookSlotShape::Plain,
                    }
                }));
                visiting.remove(&value);
                return match slot {
                    Ok(Some(kind)) => HookSlotShape::Accessor(kind),
                    Ok(None) => HookSlotShape::Plain,
                    Err(()) => HookSlotShape::Conflict,
                };
            }
        }
    }
    if let Some(initializer) = stable_read_initializer(function, value) {
        let shape = hook_slot_for_value(
            file,
            function,
            analysis,
            known_bindings,
            known_hooks,
            initializer,
            visiting,
        );
        visiting.remove(&value);
        return shape;
    }
    let shape = match defining_instruction(function, value).map(|instruction| &instruction.kind) {
        Some(HirInstructionKind::Object { .. } | HirInstructionKind::Array { .. }) => {
            // The public hook contract describes a direct accessor or one flat
            // object/tuple level. A nested accessor cannot be silently erased.
            visiting.remove(&value);
            let mut branches = Vec::new();
            collect_hook_branch_shapes(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                value,
                visiting,
                &mut branches,
            );
            let nested = branches.iter().any(|branch| match branch {
                HookBranchShape::Direct(slot) => *slot != HookSlotShape::Plain,
                HookBranchShape::Object(properties) | HookBranchShape::Array(properties) => {
                    properties
                        .values()
                        .any(|slot| *slot != HookSlotShape::Plain)
                }
            });
            if nested {
                HookSlotShape::Conflict
            } else {
                HookSlotShape::Plain
            }
        }
        Some(HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        }) => merge_hook_slots(
            hook_slot_for_value(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *consequent,
                visiting,
            ),
            hook_slot_for_value(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *alternate,
                visiting,
            ),
        ),
        Some(HirInstructionKind::Sequence { values }) => {
            values.last().map_or(HookSlotShape::Plain, |value| {
                hook_slot_for_value(
                    file,
                    function,
                    analysis,
                    known_bindings,
                    known_hooks,
                    *value,
                    visiting,
                )
            })
        }
        Some(HirInstructionKind::Binary {
            operator:
                operator @ (BinaryOperator::LogicalAnd
                | BinaryOperator::LogicalOr
                | BinaryOperator::NullishCoalescing),
            left,
            right,
        }) => {
            let left_slot = hook_slot_for_value(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *left,
                visiting,
            );
            let right_slot = hook_slot_for_value(
                file,
                function,
                analysis,
                known_bindings,
                known_hooks,
                *right,
                visiting,
            );
            match operator {
                BinaryOperator::LogicalAnd => match known_truthiness(function, *left, left_slot) {
                    Some(true) => right_slot,
                    Some(false) => left_slot,
                    None => merge_hook_slots(left_slot, right_slot),
                },
                BinaryOperator::LogicalOr => match known_truthiness(function, *left, left_slot) {
                    Some(true) => left_slot,
                    Some(false) => right_slot,
                    None => merge_hook_slots(left_slot, right_slot),
                },
                BinaryOperator::NullishCoalescing => {
                    match known_nullish(function, *left, left_slot) {
                        Some(true) => right_slot,
                        Some(false) => left_slot,
                        None => merge_hook_slots(left_slot, right_slot),
                    }
                }
                _ => unreachable!("matched logical operator"),
            }
        }
        Some(HirInstructionKind::Call(call)) => {
            hook_info_for_call(file, function, call, known_hooks)
                .and_then(|info| info.direct_accessor)
                .or_else(|| {
                    classify_value(
                        file,
                        function,
                        analysis,
                        known_bindings,
                        value,
                        &mut BTreeSet::new(),
                    )
                })
                .map_or(HookSlotShape::Plain, HookSlotShape::Accessor)
        }
        _ => classify_value(
            file,
            function,
            analysis,
            known_bindings,
            value,
            &mut BTreeSet::new(),
        )
        .map_or(HookSlotShape::Plain, HookSlotShape::Accessor),
    };
    visiting.remove(&value);
    shape
}

fn merge_hook_slots(left: HookSlotShape, right: HookSlotShape) -> HookSlotShape {
    if left == right {
        left
    } else {
        HookSlotShape::Conflict
    }
}

fn hook_branch_from_info(info: &HookReturnInfo) -> HookBranchShape {
    if let Some(kind) = info.direct_accessor {
        return HookBranchShape::Direct(HookSlotShape::Accessor(kind));
    }
    if !info.object_props.is_empty() {
        return HookBranchShape::Object(
            info.object_props
                .iter()
                .map(|(key, kind)| (key.clone(), HookSlotShape::Accessor(*kind)))
                .collect(),
        );
    }
    if !info.array_props.is_empty() {
        return HookBranchShape::Array(
            info.array_props
                .iter()
                .map(|(key, kind)| (key.clone(), HookSlotShape::Accessor(*kind)))
                .collect(),
        );
    }
    HookBranchShape::Direct(HookSlotShape::Plain)
}

fn summarize_hook_branches(
    branches: &[HookBranchShape],
    span: Option<SourceSpan>,
) -> HookReturnInference {
    if branches.is_empty() {
        return HookReturnInference::None;
    }
    let mut info = HookReturnInfo::default();
    let mut conflicts = Vec::new();

    let direct_relevant = branches.iter().any(|branch| {
        matches!(
            branch,
            HookBranchShape::Direct(HookSlotShape::Accessor(_) | HookSlotShape::Conflict)
        )
    });
    if direct_relevant {
        match consistent_hook_slot(branches.iter().map(|branch| match branch {
            HookBranchShape::Direct(slot) => *slot,
            HookBranchShape::Object(_) | HookBranchShape::Array(_) => HookSlotShape::Plain,
        })) {
            Ok(Some(kind)) => info.direct_accessor = Some(kind),
            Ok(None) => {}
            Err(()) => conflicts.push("the return value".to_owned()),
        }
    }

    let object_keys: BTreeSet<_> = branches
        .iter()
        .filter_map(|branch| match branch {
            HookBranchShape::Object(properties) => Some(properties),
            HookBranchShape::Direct(_) | HookBranchShape::Array(_) => None,
        })
        .flat_map(|properties| properties.iter())
        .filter_map(|(key, slot)| {
            matches!(slot, HookSlotShape::Accessor(_) | HookSlotShape::Conflict)
                .then_some(key.clone())
        })
        .collect();
    for key in object_keys {
        match consistent_hook_slot(branches.iter().map(|branch| {
            match branch {
                HookBranchShape::Object(properties) => properties
                    .get(&key)
                    .copied()
                    .unwrap_or(HookSlotShape::Plain),
                HookBranchShape::Direct(_) | HookBranchShape::Array(_) => HookSlotShape::Plain,
            }
        })) {
            Ok(Some(kind)) => {
                info.object_props.insert(key, kind);
            }
            Ok(None) => {}
            Err(()) => conflicts.push(format!("{key:?}")),
        }
    }

    let array_keys: BTreeSet<_> = branches
        .iter()
        .filter_map(|branch| match branch {
            HookBranchShape::Array(properties) => Some(properties),
            HookBranchShape::Direct(_) | HookBranchShape::Object(_) => None,
        })
        .flat_map(|properties| properties.iter())
        .filter_map(|(key, slot)| {
            matches!(slot, HookSlotShape::Accessor(_) | HookSlotShape::Conflict)
                .then_some(key.clone())
        })
        .collect();
    for key in array_keys {
        match consistent_hook_slot(branches.iter().map(|branch| {
            match branch {
                HookBranchShape::Array(properties) => properties
                    .get(&key)
                    .copied()
                    .unwrap_or(HookSlotShape::Plain),
                HookBranchShape::Direct(_) | HookBranchShape::Object(_) => HookSlotShape::Plain,
            }
        })) {
            Ok(Some(kind)) => {
                info.array_props.insert(key, kind);
            }
            Ok(None) => {}
            Err(()) => conflicts.push(format!("[{key}]")),
        }
    }

    if conflicts.is_empty() {
        if hook_info_is_empty(&info) {
            HookReturnInference::None
        } else {
            HookReturnInference::Consistent(info)
        }
    } else {
        HookReturnInference::Conflict {
            safe: info,
            slots: conflicts,
            span,
        }
    }
}

fn consistent_hook_slot(
    slots: impl IntoIterator<Item = HookSlotShape>,
) -> Result<Option<ReactiveExportKind>, ()> {
    let mut accessor = None;
    let mut saw_plain = false;
    for slot in slots {
        match slot {
            HookSlotShape::Plain => saw_plain = true,
            HookSlotShape::Accessor(kind) => {
                if accessor.is_some_and(|current| current != kind) {
                    return Err(());
                }
                accessor = Some(kind);
            }
            HookSlotShape::Conflict => return Err(()),
        }
    }
    if accessor.is_some() && saw_plain {
        Err(())
    } else {
        Ok(accessor)
    }
}

fn hook_info_for_call(
    file: &HirFile,
    _function: &HirFunction,
    call: &fict_hir::CallInstruction,
    known_hooks: &BTreeMap<BindingId, HookReturnInfo>,
) -> Option<HookReturnInfo> {
    let binding = match call.host {
        CallHost::Function(function) => file.functions.get(function.as_usize())?.binding?,
        CallHost::Binding(binding) => binding,
        CallHost::ReactiveScope(host) => host.callee?,
        CallHost::Unknown => return None,
    };
    if let Some(info) = known_hooks.get(&binding) {
        return Some(info.clone());
    }
    let import = file.bindings.get(binding.as_usize())?.import.as_ref()?;
    let hook = match call.callee_reference.as_ref() {
        Some(reference) if !reference.projections.is_empty() => {
            import.resolve_hook_member(&reference.projections)
        }
        Some(_) | None => import.hook_return.as_ref(),
    }?;
    Some(hook_info_from_imported(hook))
}

fn hook_info_from_imported(hook: &ImportedHookReturn) -> HookReturnInfo {
    HookReturnInfo {
        direct_accessor: hook.direct_accessor.map(imported_reactive_export_kind),
        object_props: hook
            .object_properties
            .iter()
            .map(|property| {
                (
                    property.key.clone(),
                    imported_reactive_export_kind(property.kind),
                )
            })
            .collect(),
        array_props: hook
            .array_properties
            .iter()
            .map(|property| {
                (
                    property.key.clone(),
                    imported_reactive_export_kind(property.kind),
                )
            })
            .collect(),
    }
}

fn classify_value(
    file: &HirFile,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    known_bindings: &BTreeMap<BindingId, ReactiveExportKind>,
    value: ValueId,
    visited: &mut BTreeSet<ValueId>,
) -> Option<ReactiveExportKind> {
    if !visited.insert(value) {
        return None;
    }
    let instruction = defining_instruction(function, value)?;
    if let HirInstructionKind::Read { place } = &instruction.kind
        && place.projections.is_empty()
        && let Some(local) = match place.base {
            PlaceBase::Local(local) => Some(local),
            PlaceBase::Ssa(name) => Some(name.local),
            PlaceBase::Global(_) | PlaceBase::Value(_) => None,
        }
        && let Some(kind) = function
            .locals
            .get(local.as_usize())
            .and_then(|local| local.binding)
            .and_then(|binding| known_bindings.get(&binding).copied())
    {
        return Some(kind);
    }
    if let Some([path]) = analysis
        .dependencies
        .value_dependencies
        .get(value.as_usize())
        .map(Vec::as_slice)
        && path.segments.is_empty()
        && let DependencyBase::Ssa(name) = path.base
        && matches!(&instruction.kind, HirInstructionKind::Read { .. })
        && let Some(kind) = analysis
            .scopes
            .bindings
            .iter()
            .find(|fact| fact.name == name)
            .and_then(|fact| reactive_binding_kind(fact.kind))
    {
        return Some(kind);
    }
    match &instruction.kind {
        HirInstructionKind::Call(call) => classify_call_with_import(file, function, call),
        HirInstructionKind::Sequence { values } => values.last().and_then(|value| {
            classify_value(file, function, analysis, known_bindings, *value, visited)
        }),
        HirInstructionKind::Conditional {
            consequent,
            alternate,
            ..
        } => {
            let consequent = classify_value(
                file,
                function,
                analysis,
                known_bindings,
                *consequent,
                visited,
            )?;
            let alternate = classify_value(
                file,
                function,
                analysis,
                known_bindings,
                *alternate,
                visited,
            )?;
            (consequent == alternate).then_some(consequent)
        }
        _ => None,
    }
}

fn defining_instruction(
    function: &HirFunction,
    value: ValueId,
) -> Option<&fict_hir::HirInstruction> {
    function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .find(|instruction| instruction.result == Some(value))
}

fn reactive_binding_kind(kind: ReactiveBindingKind) -> Option<ReactiveExportKind> {
    match kind {
        ReactiveBindingKind::State => Some(ReactiveExportKind::Signal),
        ReactiveBindingKind::Store => Some(ReactiveExportKind::Store),
        ReactiveBindingKind::Memo | ReactiveBindingKind::Alias | ReactiveBindingKind::Derived => {
            Some(ReactiveExportKind::Memo)
        }
        ReactiveBindingKind::Resource | ReactiveBindingKind::Selector => None,
    }
}

fn function_analysis(core: &CorePassOutput, function: FunctionId) -> Option<&FunctionPassAnalysis> {
    core.functions
        .iter()
        .find(|analysis| analysis.function == function)
}

fn hook_annotation(frontend: &FrontendSummary, function: &HirFunction) -> Option<HookReturnInfo> {
    function
        .origin
        .primary_span
        .and_then(|span| {
            frontend
                .source_facts
                .fict_returns
                .iter()
                .find(|annotation| annotation.attached_to == span.start())
        })
        .and_then(|annotation| annotation.shape.as_ref())
        .map(hook_info_from_annotation)
}

fn hook_conflict_diagnostic(
    file: &HirFile,
    function: &HirFunction,
    binding: BindingId,
    slots: &[String],
    span: Option<SourceSpan>,
) -> Diagnostic {
    let hook_name = file
        .bindings
        .get(binding.as_usize())
        .map_or("<anonymous hook>", |binding| binding.display_name.as_str());
    let mut diagnostic = Diagnostic::new(
        DiagnosticCode::new("FICT-H002").expect("hook conflict diagnostic literal"),
        DiagnosticSeverity::Warning,
        format!(
            "Hook {hook_name:?} returns {} with an unsupported or inconsistent accessor shape; slots must be flat and consistently be plain values or the same reactive accessor kind across branches",
            slots.join(", ")
        ),
    )
    .with_help(
        "return a direct accessor or a flat object/tuple with the same signal, memo, or store shape from every branch; move nested accessors to top-level return members",
    )
    .with_guarantee_class(GuaranteeClass::Fallback);
    if let Some(primary) = span.or(function.origin.primary_span) {
        diagnostic = diagnostic.with_primary_span(primary);
    }
    if let Some(declaration) = function.origin.primary_span
        && Some(declaration) != span
    {
        diagnostic = diagnostic.with_secondary_label(declaration, "hook declared here");
    }
    diagnostic
}

fn hook_info_from_annotation(shape: &FictReturnShape) -> HookReturnInfo {
    match shape {
        FictReturnShape::Direct(kind) => HookReturnInfo {
            direct_accessor: Some(reactive_value_kind(*kind)),
            ..HookReturnInfo::default()
        },
        FictReturnShape::Object(properties) => HookReturnInfo {
            object_props: properties
                .iter()
                .map(|(name, kind)| (name.clone(), reactive_value_kind(*kind)))
                .collect(),
            ..HookReturnInfo::default()
        },
        FictReturnShape::Array(properties) => HookReturnInfo {
            array_props: properties
                .iter()
                .map(|(index, kind)| (index.to_string(), reactive_value_kind(*kind)))
                .collect(),
            ..HookReturnInfo::default()
        },
    }
}

fn reactive_value_kind(kind: ReactiveValueKind) -> ReactiveExportKind {
    match kind {
        ReactiveValueKind::Signal => ReactiveExportKind::Signal,
        ReactiveValueKind::Memo => ReactiveExportKind::Memo,
        ReactiveValueKind::Async => ReactiveExportKind::Async,
        ReactiveValueKind::AsyncAccessor => ReactiveExportKind::AsyncAccessor,
        ReactiveValueKind::Store => ReactiveExportKind::Store,
    }
}

fn hook_info_is_empty(info: &HookReturnInfo) -> bool {
    info.object_props.is_empty() && info.array_props.is_empty() && info.direct_accessor.is_none()
}

fn imported_key(imported: &ImportedName) -> &str {
    match imported {
        ImportedName::Default | ImportedName::ImportEquals => "default",
        ImportedName::Named(name) => name,
        ImportedName::Namespace => "*",
    }
}
