use fict_reactivity::{
    immutable_binding_aliases, propagate_binding_aliases, reassigned_bindings, reassigned_locals,
};
mod hook_accessor_reads;
use hook_accessor_reads::hook_return_accessor_reads;

mod async_aliases;
mod component_root;
mod derived;
pub use derived::derived_declarations;
mod jsx_consumers;
mod list_receivers;
use list_receivers::trusted_jsx_list_values;

use crate::{
    CleanupOwner, ComponentChild, ComponentProp, ComponentTarget, ConditionalKind,
    DELEGATED_EVENTS, DomBindingKind, DomNamespace, DomTextSegment, EmitContext, EmitFunction,
    EmitModulePlan, EmitOperation, EmitProgram, EmitPropBinding, EmitPropCheck, EmitPropMode,
    EmitPropsDefault, EmitPropsPlan, EmitPropsRest, EmitSlotId, EmitTemporary, EmitTemporaryId,
    EmitValueRef, EventOptions, PropsOperation, ReactivePatternTarget, ReactiveSlot,
    ReactiveSlotKind, ReactiveSlotStorage, RuntimeFamily, RuntimeHelper, RuntimeImportIntent,
    name_allocator::NameAllocator, verify_emit_program,
};
use fict_diagnostics::{
    Diagnostic, DiagnosticBundle, DiagnosticCode, DiagnosticSeverity, GuaranteeClass,
};
use fict_hir::{
    ArrayElement, BindingId, BlockId, CallHost, DeleteTarget, FictMacroKind, FunctionId,
    FunctionKind, HirFile, HirFunction, HirInstruction, HirInstructionKind,
    ImportedHookPropertyMatch, ImportedHookReturn, ImportedName, ImportedReactiveKind,
    JavaScriptString, JsxAttribute, JsxAttributeValue, JsxChild, JsxElementName, JsxExpressionKind,
    JsxListExpression, JsxListReceiver, JsxNode, LocalId, LocalKind, ObjectEntry,
    ObjectPropertyKind, Origin, PlaceBase, ReactiveCallKind, TemplateId, TerminatorKind, ValueId,
    ValueKind,
};
use fict_reactivity::{
    DependencyPath, ReactiveBindingKind, ReactiveCycleAnalysis, ReactiveScopeAnalysis,
    RegionAnalysis, SsaDefinitionLocation, analyze_cfg, structurize_cfg,
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
/// Phase-1 Core lowering configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoJsxLoweringOptions {
    /// Runtime package/import family.
    pub runtime_family: RuntimeFamily,
    /// Include authored source labels in reactive runtime creation options.
    pub dev: bool,
    /// Lower supported reactive control-flow returns through lazy runtime branches.
    pub lazy_conditional: bool,
    /// Cache repeated accessor reads inside safe synchronous callback blocks.
    pub getter_cache: bool,
    /// Apply the opt-in authored algebraic folding profile during code generation.
    pub full_optimization: bool,
    /// Run optimizer-owned derived-memo inlining.
    pub optimize: bool,
    /// Permit eligible user-authored derived names to be inlined.
    pub inline_derived_memos: bool,
    /// Reject non-guaranteed control-flow fallback; derived SCCs are always rejected.
    pub strict_guarantee: bool,
    /// Allow Preview ABI helpers (none are emitted by this phase).
    pub preview: bool,
    /// Emit fine-grained DOM operations instead of the complete VNode fallback.
    pub fine_grained_dom: bool,
}
impl Default for NoJsxLoweringOptions {
    fn default() -> Self {
        Self {
            runtime_family: RuntimeFamily::Fict,
            dev: false,
            lazy_conditional: true,
            getter_cache: true,
            full_optimization: false,
            optimize: true,
            inline_derived_memos: true,
            strict_guarantee: true,
            preview: false,
            fine_grained_dom: true,
        }
    }
}
#[derive(Debug, Clone, Copy)]
struct ReactiveSite {
    result: ValueId,
    local: Option<LocalId>,
    kind: ReactiveSiteKind,
    slot: EmitSlotId,
}
#[derive(Debug, Clone, Copy)]
struct HookReturnSite {
    result: ValueId,
    local: Option<LocalId>,
    hook: BindingId,
    kind: ReactiveSlotKind,
    origin: Origin,
    slot: EmitSlotId,
}
#[derive(Debug, Clone, Copy)]
struct HookMemberSite {
    call: ValueId,
    local: Option<LocalId>,
    hook: BindingId,
    property: ImportedHookPropertyMatch,
    kind: ReactiveSlotKind,
    origin: Origin,
    slot: EmitSlotId,
}
#[derive(Debug, Clone)]
struct StructuredHookRootSite {
    owner: FunctionId,
    local: LocalId,
    binding: BindingId,
    call: ValueId,
    hook: BindingId,
    shape: ImportedHookReturn,
    origin: Origin,
}
#[derive(Debug, Clone, Copy)]
struct CapturedHookMemberSite {
    local: LocalId,
    binding: BindingId,
    owner: FunctionId,
    call: ValueId,
    hook: BindingId,
    property: ImportedHookPropertyMatch,
    kind: ReactiveSlotKind,
    origin: Origin,
    slot: EmitSlotId,
}
#[derive(Debug, Clone, Copy)]
struct ReactiveBindingSite {
    owner: FunctionId,
    binding: BindingId,
    kind: ReactiveSlotKind,
    call_mode: crate::ReactiveCallMode,
    alias_initializer: Option<ValueId>,
    origin: Origin,
}
#[derive(Debug, Clone, Copy)]
struct CrossFunctionFacts<'a> {
    replay: &'a std::cell::OnceCell<crate::conditional_return::ReplayBindings>,
    authored_names: &'a NameAllocator,
    captured_write_bindings: &'a BTreeSet<BindingId>,
    reactive_bindings: &'a BTreeMap<BindingId, ReactiveBindingSite>,
    local_hook_returns: &'a BTreeMap<BindingId, ImportedHookReturn>,
    structured_hook_roots: &'a BTreeMap<BindingId, StructuredHookRootSite>,
    structured_hook_members: &'a BTreeMap<(BindingId, ImportedHookPropertyMatch), Origin>,
    list_live_bindings: &'a BTreeSet<BindingId>,
    list_keys: &'a BTreeSet<fict_hir::SourceSpan>,
    jsx_getters: &'a jsx_consumers::JsxGetterFacts,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReactiveSiteKind {
    Macro(FictMacroKind),
    Runtime(ReactiveCallKind),
}
/// Lower state/memo/effect and reactive reads/writes while preserving ordinary HIR.
pub fn lower_no_jsx(
    hir: &HirFile,
    regions: &[RegionAnalysis],
    cycles: &[ReactiveCycleAnalysis],
    scopes: Option<&[ReactiveScopeAnalysis]>,
    options: NoJsxLoweringOptions,
) -> Result<EmitProgram, DiagnosticBundle> {
    lower_program(
        hir,
        regions,
        cycles,
        scopes,
        &BTreeMap::new(),
        options,
        false,
    )
}
/// Lower Core intrinsic JSX in addition to no-JSX reactivity.
pub fn lower_core(
    hir: &HirFile,
    regions: &[RegionAnalysis],
    cycles: &[ReactiveCycleAnalysis],
    scopes: Option<&[ReactiveScopeAnalysis]>,
    options: NoJsxLoweringOptions,
) -> Result<EmitProgram, DiagnosticBundle> {
    lower_core_with_hook_returns(hir, regions, cycles, scopes, &BTreeMap::new(), options)
}
/// Lower Core intrinsic JSX with same-module hook return metadata.
pub fn lower_core_with_hook_returns(
    hir: &HirFile,
    regions: &[RegionAnalysis],
    cycles: &[ReactiveCycleAnalysis],
    scopes: Option<&[ReactiveScopeAnalysis]>,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
    options: NoJsxLoweringOptions,
) -> Result<EmitProgram, DiagnosticBundle> {
    lower_program(
        hir,
        regions,
        cycles,
        scopes,
        local_hook_returns,
        options,
        true,
    )
}
fn lower_program(
    hir: &HirFile,
    regions: &[RegionAnalysis],
    cycles: &[ReactiveCycleAnalysis],
    scopes: Option<&[ReactiveScopeAnalysis]>,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
    options: NoJsxLoweringOptions,
    allow_jsx: bool,
) -> Result<EmitProgram, DiagnosticBundle> {
    if regions.len() != hir.functions.len()
        || cycles.len() != hir.functions.len()
        || scopes.is_some_and(|scopes| scopes.len() != hir.functions.len())
    {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-EMIT-ANALYSIS",
            "lowering requires final region, cycle, and supplied scope analysis for every function",
            GuaranteeClass::Internal,
        )]));
    }
    if let Some((function_index, cycle)) = cycles
        .iter()
        .enumerate()
        .find_map(|(index, analysis)| analysis.cycles.first().map(|cycle| (index, cycle)))
    {
        let mut diagnostic = lower_error(
            "FICT-R-CYCLE",
            format!(
                "detected cyclic derived dependency across {} binding(s)",
                cycle.nodes.len()
            ),
            GuaranteeClass::Unsupported,
        )
        .with_note(format!("cycle SCC nodes: {:?}", cycle.nodes))
        .with_note(format!("cycle dependency edges: {:?}", cycle.edges))
        .with_help("break at least one derived dependency edge with explicit state or restructure the declarations");
        if let Some(function) = hir.functions.get(function_index) {
            for (index, node) in cycle.nodes.iter().enumerate() {
                let Some(local) = function.locals.get(node.local.as_usize()) else {
                    continue;
                };
                let Some(span) = local.origin.primary_span else {
                    continue;
                };
                if index == 0 {
                    diagnostic = diagnostic.with_primary_span(span);
                } else {
                    diagnostic = diagnostic.with_secondary_label(
                        span,
                        format!(
                            "cycle member `{}`",
                            local.debug_name.as_deref().unwrap_or("derived binding")
                        ),
                    );
                }
            }
        }
        return Err(DiagnosticBundle::new(vec![diagnostic]));
    }
    let captured_write_bindings = collect_captured_write_bindings(hir);
    let reactive_bindings =
        collect_reactive_binding_sites(hir, scopes, &captured_write_bindings, local_hook_returns)?;
    let structured_hook_roots = collect_structured_hook_root_sites(hir, local_hook_returns)?;
    let structured_hook_members = collect_structured_hook_member_uses(hir, &structured_hook_roots);
    let list_live_bindings = hir.jsx_list_live_bindings();
    let mut list_keys = BTreeSet::new();
    for template in &hir.templates {
        let trusted =
            trusted_jsx_list_values(&template.root, &reactive_bindings, &list_live_bindings);
        template.root.visit_values(|value, list| {
            if trusted.contains_key(&value)
                && let Some(span) = list.and_then(|list| list.key?.primary_span)
            {
                list_keys.insert(span);
            }
        });
    }
    let mut jsx_getters = list_live_bindings.clone();
    jsx_getters.extend(reactive_bindings.keys().copied());
    // The memo of a control statement owns these locals, even if it assigns only constants.
    jsx_getters.extend(hir.live_regions.values().flat_map(|live| &live.outputs));
    jsx_getters.extend(
        hir.functions
            .iter()
            .filter(|function| function.kind == FunctionKind::Component)
            .filter_map(|function| function.parameters.first())
            // A props rest object reads through the same live props source as the parameter.
            .flat_map(|parameter| {
                parameter
                    .binding
                    .into_iter()
                    .chain(parameter.object_rest.as_ref().map(|rest| rest.binding))
            }),
    );
    for (function, analysis) in hir.functions.iter().zip(scopes.into_iter().flatten()) {
        jsx_getters.extend(
            analysis
                .bindings
                .iter()
                .filter_map(|fact| function.locals[fact.name.local.as_usize()].binding),
        );
    }
    let jsx_getters = jsx_consumers::collect_jsx_getters(hir, jsx_getters);
    let authored_names = NameAllocator::new(authored_names(hir));
    let facts = CrossFunctionFacts {
        replay: &std::cell::OnceCell::new(),
        authored_names: &authored_names,
        captured_write_bindings: &captured_write_bindings,
        reactive_bindings: &reactive_bindings,
        local_hook_returns,
        structured_hook_roots: &structured_hook_roots,
        structured_hook_members: &structured_hook_members,
        list_live_bindings: &list_live_bindings,
        list_keys: &list_keys,
        jsx_getters: &jsx_getters,
    };
    let mut functions = Vec::with_capacity(hir.functions.len());
    for (function_index, function) in hir.functions.iter().enumerate() {
        if !allow_jsx
            && let Some(instruction) = function
                .blocks
                .iter()
                .flat_map(|block| &block.instructions)
                .find(|instruction| matches!(instruction.kind, HirInstructionKind::Jsx { .. }))
        {
            let mut diagnostic = lower_error(
                "FICT-EMIT-JSX-STAGE",
                "JSX reached the no-JSX lowering phase",
                GuaranteeClass::Internal,
            );
            diagnostic.primary_span = instruction.origin.primary_span;
            return Err(DiagnosticBundle::new(vec![diagnostic]));
        }
        functions.push(lower_function(
            hir,
            FunctionId::new(count_u32(function_index)),
            &regions[function_index],
            scopes.map(|scopes| &scopes[function_index]),
            &facts,
            allow_jsx,
            &options,
        )?);
    }
    let helpers: BTreeSet<_> = functions
        .iter()
        .flat_map(|function| {
            function
                .operations
                .iter()
                .flat_map(|operation| operation.helper_slots().into_iter().flatten())
                .chain(function.context.iter().map(|context| context.helper))
                .chain(function.props.iter().filter_map(|props| props.helper))
                .chain(
                    function
                        .props
                        .iter()
                        .filter_map(|props| props.rest.as_ref().map(|rest| rest.helper)),
                )
        })
        .collect();
    if options.strict_guarantee
        && functions
            .iter()
            .any(|function| function.control_flow.fallback.is_some())
    {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-R-CONTROL-FALLBACK",
            "irreducible control flow requires state-machine fallback",
            GuaranteeClass::Fallback,
        )]));
    }
    let source_names = authored_names
        .names()
        .into_iter()
        .chain(hir.functions.iter().flat_map(|function| {
            function
                .locals
                .iter()
                .filter_map(|local| local.debug_name.clone())
        }))
        .chain(
            functions
                .iter()
                .flat_map(|function| function.temporaries.iter().map(|temp| temp.name.clone())),
        )
        .chain(functions.iter().flat_map(|function| {
            function
                .operations
                .iter()
                .filter_map(|operation| match operation {
                    EmitOperation::DeclareTemplate { local, .. } => Some(local.clone()),
                    EmitOperation::KeyedChild { render_key, .. } => Some(render_key.clone()),
                    _ => None,
                })
        }))
        .chain(functions.iter().filter_map(|function| {
            function
                .context
                .as_ref()
                .map(|context| context.local.clone())
        }))
        .chain(
            functions
                .iter()
                .filter_map(|function| function.props.as_ref().map(|props| props.source.clone())),
        )
        .chain(functions.iter().flat_map(|function| {
            function.props.iter().flat_map(|props| {
                props
                    .bindings
                    .iter()
                    .filter_map(|binding| binding.default_local.clone())
            })
        }))
        .chain(functions.iter().filter_map(|function| {
            function
                .props
                .as_ref()
                .and_then(|props| props.default.as_ref())
                .map(|default| default.input.clone())
        }))
        .chain(functions.iter().flat_map(|function| {
            function.props.iter().flat_map(|props| {
                props
                    .bindings
                    .iter()
                    .flat_map(|binding| binding.checks.iter().map(|check| check.local.clone()))
            })
        }));
    let mut module_names = NameAllocator::new(source_names);
    let imports = helpers
        .into_iter()
        .map(|helper| {
            let spec = helper.spec();
            RuntimeImportIntent {
                helper,
                module_request: spec.module_request(options.runtime_family).to_owned(),
                imported: spec.export.to_owned(),
                local: module_names.allocate(spec.preferred_local),
            }
        })
        .collect();
    let program = EmitProgram {
        runtime_family: options.runtime_family,
        dev: options.dev,
        getter_cache: options.getter_cache,
        full_optimization: options.full_optimization,
        optimize: options.optimize,
        inline_derived_memos: options.inline_derived_memos,
        preview: options.preview,
        preview_plan: None,
        strict_rejected: false,
        local_hook_returns: local_hook_returns.clone(),
        hook_calls: hir.hook_calls.clone(),
        jsx_getter_bindings: jsx_getters.bindings.into_iter().collect(),
        jsx_getter_calls: jsx_getters.calls.into_iter().collect(),
        jsx_getter_members: jsx_getters.members.into_iter().collect(),
        module: EmitModulePlan {
            source_fragment: module_source_fragment(hir),
            reserved_names: module_names.names(),
        },
        imports,
        functions,
    };
    verify_emit_program(hir, regions, &program)?;
    Ok(program)
}
fn module_source_fragment(hir: &HirFile) -> Option<fict_hir::SyntaxFragmentId> {
    hir.functions
        .get(hir.root_function.as_usize())?
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .rev()
        .find_map(|instruction| match instruction.kind {
            HirInstructionKind::SyntaxFragment { fragment, .. } if instruction.result.is_none() => {
                Some(fragment)
            }
            _ => None,
        })
}
fn declaration_initializer(
    function: &HirFunction,
    instruction: &HirInstruction,
) -> Option<(ValueId, LocalId)> {
    match &instruction.kind {
        HirInstructionKind::Declare {
            local,
            initializer: Some(value),
            ..
        } => Some((*value, *local)),
        HirInstructionKind::Write { place, value } if place.projections.is_empty() => {
            let PlaceBase::Local(local) = &place.base else {
                return None;
            };
            let storage = function.locals.get(local.as_usize())?;
            if storage.declaration_kind != fict_hir::DeclarationKind::Var {
                return None;
            }
            let write = instruction.origin.primary_span?;
            let declaration = storage.origin.primary_span?;
            (write.start() <= declaration.start() && declaration.end() <= write.end())
                .then_some((*value, *local))
        }
        _ => None,
    }
}
fn instruction_reads_local(instruction: &HirInstruction, local: LocalId) -> bool {
    match &instruction.kind {
        HirInstructionKind::Read { place } | HirInstructionKind::ReadWrite { place, .. } => {
            place_local(place.base) == Some(local)
        }
        HirInstructionKind::Call(call) => {
            call.callee_reference
                .as_ref()
                .and_then(|place| place_local(place.base))
                == Some(local)
        }
        _ => false,
    }
}
fn call_callee_uses_any_local(
    function: &HirFunction,
    call: &fict_hir::CallInstruction,
    locals: &BTreeSet<LocalId>,
) -> bool {
    call.callee_reference.as_ref().is_some_and(|place| {
        place.projections.is_empty()
            && place_local(place.base).is_some_and(|local| locals.contains(&local))
    }) || function
        .instruction_for_result(call.callee)
        .is_some_and(|instruction| {
            matches!(&instruction.kind, HirInstructionKind::Read { place }
                    if place.projections.is_empty()
                        && place_local(place.base).is_some_and(|local| locals.contains(&local)))
        })
}
fn instruction_writes_any_dependency(
    function: &HirFunction,
    instruction: &HirInstruction,
    dependency_locals: &BTreeSet<LocalId>,
) -> bool {
    match &instruction.kind {
        HirInstructionKind::Write { place, .. } | HirInstructionKind::ReadWrite { place, .. } => {
            place_local(place.base).is_some_and(|local| dependency_locals.contains(&local))
        }
        HirInstructionKind::Delete {
            target: DeleteTarget::Place(place),
        } => place_local(place.base).is_some_and(|local| dependency_locals.contains(&local)),
        HirInstructionKind::PatternAssignment { writes, .. } => writes
            .iter()
            .any(|write| dependency_locals.contains(&write.local)),
        HirInstructionKind::Iteration { targets, .. } => targets
            .iter()
            .any(|target| dependency_locals.contains(target)),
        HirInstructionKind::Call(call) => {
            !call.arguments.is_empty()
                && call_callee_uses_any_local(function, call, dependency_locals)
        }
        _ => false,
    }
}
fn insert_reactive_binding_site(
    sites: &mut BTreeMap<BindingId, ReactiveBindingSite>,
    site: ReactiveBindingSite,
) -> Result<(), DiagnosticBundle> {
    if sites.insert(site.binding, site).is_some() {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-EMIT-REACTIVE-BINDING",
            "one semantic binding cannot own multiple reactive creation sites",
            GuaranteeClass::Internal,
        )]));
    }
    Ok(())
}
fn collect_reactive_binding_sites(
    hir: &HirFile,
    scopes: Option<&[ReactiveScopeAnalysis]>,
    captured_write_bindings: &BTreeSet<BindingId>,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> Result<BTreeMap<BindingId, ReactiveBindingSite>, DiagnosticBundle> {
    let mut sites = BTreeMap::new();
    let mut state_bindings = BTreeSet::new();
    for (function_index, function) in hir.functions.iter().enumerate() {
        let owner = FunctionId::new(count_u32(function_index));
        let declarations: BTreeMap<_, _> = function
            .blocks
            .iter()
            .flat_map(|block| &block.instructions)
            .filter_map(|instruction| {
                let (initializer, local) = declaration_initializer(function, instruction)?;
                function.locals[local.as_usize()]
                    .binding
                    .map(|binding| (initializer, binding))
            })
            .collect();
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Call(call) = &instruction.kind else {
                continue;
            };
            let slot_kind = match (call.macro_kind, call.reactive_kind) {
                (Some(FictMacroKind::State), _) => ReactiveSlotKind::Signal,
                (Some(FictMacroKind::Memo), _) => ReactiveSlotKind::Memo,
                (Some(FictMacroKind::Async), _) => ReactiveSlotKind::Async,
                (Some(FictMacroKind::Effect), _) => continue,
                (None, Some(ReactiveCallKind::Memo)) => ReactiveSlotKind::Memo,
                (None, Some(ReactiveCallKind::AsyncMemo)) => ReactiveSlotKind::AsyncAccessor,
                (None, Some(ReactiveCallKind::Store)) => ReactiveSlotKind::Store,
                (
                    None,
                    Some(
                        ReactiveCallKind::ResourceHandle
                        | ReactiveCallKind::Resource
                        | ReactiveCallKind::ResourceRead,
                    ),
                ) => ReactiveSlotKind::Resource,
                (None, Some(ReactiveCallKind::Selector)) => ReactiveSlotKind::Selector,
                (None, None) => {
                    match hook_direct(hir, local_hook_returns, call).map(|(_, kind)| kind) {
                        Some(ImportedReactiveKind::Signal) => ReactiveSlotKind::Signal,
                        Some(ImportedReactiveKind::Memo) => ReactiveSlotKind::Memo,
                        Some(ImportedReactiveKind::Async) => ReactiveSlotKind::Async,
                        Some(ImportedReactiveKind::AsyncAccessor) => {
                            ReactiveSlotKind::AsyncAccessor
                        }
                        Some(
                            ImportedReactiveKind::Store
                            | ImportedReactiveKind::Resource
                            | ImportedReactiveKind::Reader,
                        )
                        | None => continue,
                    }
                }
            };
            let Some(binding) = instruction
                .result
                .and_then(|result| declarations.get(&result).copied())
            else {
                continue;
            };
            let is_state = call.macro_kind == Some(FictMacroKind::State);
            let call_mode = match call.macro_kind {
                Some(FictMacroKind::Async) => crate::ReactiveCallMode::Value,
                Some(FictMacroKind::Memo) => crate::ReactiveCallMode::Dynamic,
                Some(FictMacroKind::State) => {
                    call.arguments
                        .first()
                        .map_or(crate::ReactiveCallMode::Scalar, |arg| {
                            match &function.values[arg.value.as_usize()].kind {
                                ValueKind::Function(_) => crate::ReactiveCallMode::Value,
                                ValueKind::Literal(_) => crate::ReactiveCallMode::Scalar,
                                _ => crate::ReactiveCallMode::Dynamic,
                            }
                        })
                }
                _ => crate::ReactiveCallMode::Accessor,
            };
            insert_reactive_binding_site(
                &mut sites,
                ReactiveBindingSite {
                    owner,
                    binding,
                    kind: slot_kind,
                    call_mode,
                    alias_initializer: None,
                    origin: instruction.origin,
                },
            )?;
            if is_state {
                state_bindings.insert(binding);
            }
        }
        if let Some(scopes) = scopes {
            let async_locals = fict_reactivity::async_dependent_locals(
                hir,
                function,
                &scopes[function_index],
                local_hook_returns,
            );
            for (_, local, origin) in derived_declarations(
                hir,
                function,
                Some(&scopes[function_index]),
                captured_write_bindings,
                local_hook_returns,
            ) {
                let Some(binding) = function.locals[local.as_usize()].binding else {
                    continue;
                };
                insert_reactive_binding_site(
                    &mut sites,
                    ReactiveBindingSite {
                        owner,
                        binding,
                        kind: ReactiveSlotKind::Memo,
                        call_mode: if async_locals.contains(&local) {
                            crate::ReactiveCallMode::Value
                        } else {
                            crate::ReactiveCallMode::Dynamic
                        },
                        alias_initializer: None,
                        origin,
                    },
                )?;
            }
        }
    }
    async_aliases::collect_async_alias_sites(hir, local_hook_returns, &mut sites);
    for function in &hir.functions {
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Write { place, value } = &instruction.kind else {
                continue;
            };
            let Some(binding) =
                place_local(place.base).and_then(|local| function.locals[local.as_usize()].binding)
            else {
                continue;
            };
            if state_bindings.contains(&binding)
                && place.projections.is_empty()
                && let Some(site) = sites.get_mut(&binding)
            {
                use crate::ReactiveCallMode::{Dynamic, Scalar, Value};
                let assigned = match &function.values[value.as_usize()].kind {
                    ValueKind::Function(_) => Value,
                    ValueKind::Literal(_) => Scalar,
                    _ if function
                        .instruction_for_result(*value)
                        .is_some_and(|instruction| match instruction.kind {
                            HirInstructionKind::Unary { .. } => true,
                            HirInstructionKind::Binary { operator, .. } => !matches!(
                                operator,
                                fict_hir::BinaryOperator::LogicalAnd
                                    | fict_hir::BinaryOperator::LogicalOr
                                    | fict_hir::BinaryOperator::NullishCoalescing
                            ),
                            _ => false,
                        }) =>
                    {
                        Scalar
                    }
                    _ => Dynamic,
                };
                if assigned != site.call_mode {
                    site.call_mode = Dynamic;
                }
            }
        }
    }
    Ok(sites)
}
fn collect_structured_hook_root_sites(
    hir: &HirFile,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
) -> Result<BTreeMap<BindingId, StructuredHookRootSite>, DiagnosticBundle> {
    let mut sites = BTreeMap::new();
    for (function_index, function) in hir.functions.iter().enumerate() {
        let owner = FunctionId::new(count_u32(function_index));
        let declarations: BTreeMap<_, _> = function
            .blocks
            .iter()
            .flat_map(|block| &block.instructions)
            .filter_map(|instruction| declaration_initializer(function, instruction))
            .collect();
        let reassigned = reassigned_locals(function);
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Call(call) = &instruction.kind else {
                continue;
            };
            let Some(result) = instruction.result else {
                continue;
            };
            let Some((hook, shape)) = hook_return(hir, local_hook_returns, call) else {
                continue;
            };
            if shape.direct_accessor.is_some()
                || (shape.object_properties.is_empty() && shape.array_properties.is_empty())
            {
                continue;
            }
            let Some(local) = declarations.get(&result).copied() else {
                continue;
            };
            if reassigned.contains(&local) {
                continue;
            }
            let Some(binding) = function
                .locals
                .get(local.as_usize())
                .and_then(|local| local.binding)
            else {
                continue;
            };
            if sites
                .insert(
                    binding,
                    StructuredHookRootSite {
                        owner,
                        local,
                        binding,
                        call: result,
                        hook,
                        shape: shape.clone(),
                        origin: instruction.origin,
                    },
                )
                .is_some()
            {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-HOOK-ROOT",
                    "one semantic binding cannot own multiple structured hook return sites",
                    GuaranteeClass::Internal,
                )]));
            }
        }
    }
    // `const alias = hook` names the same accessors, so its members read the same slots.
    if !sites.is_empty() {
        propagate_binding_aliases(
            &immutable_binding_aliases(hir, &reassigned_bindings(hir)),
            &mut sites,
        );
    }
    Ok(sites)
}
fn collect_structured_hook_member_uses(
    hir: &HirFile,
    roots: &BTreeMap<BindingId, StructuredHookRootSite>,
) -> BTreeMap<(BindingId, ImportedHookPropertyMatch), Origin> {
    let mut uses = BTreeMap::new();
    for function in &hir.functions {
        for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
            let HirInstructionKind::Read { place } = &instruction.kind else {
                continue;
            };
            let Some((_, root, property)) =
                structured_hook_member_by_binding(function, roots, place)
            else {
                continue;
            };
            if matches!(
                property.kind,
                ImportedReactiveKind::Signal
                    | ImportedReactiveKind::Memo
                    | ImportedReactiveKind::Async
                    | ImportedReactiveKind::AsyncAccessor
            ) {
                uses.entry((root.binding, property))
                    .or_insert(instruction.origin);
            }
        }
    }
    uses
}
fn lower_function(
    hir: &HirFile,
    function_id: FunctionId,
    regions: &RegionAnalysis,
    scopes: Option<&ReactiveScopeAnalysis>,
    facts: &CrossFunctionFacts<'_>,
    allow_jsx: bool,
    options: &NoJsxLoweringOptions,
) -> Result<EmitFunction, DiagnosticBundle> {
    let CrossFunctionFacts {
        replay,
        authored_names,
        captured_write_bindings,
        reactive_bindings,
        local_hook_returns,
        structured_hook_roots,
        structured_hook_members,
        list_live_bindings,
        list_keys,
        jsx_getters,
    } = *facts;
    let function = &hir.functions[function_id.as_usize()];
    let function_contains_jsx = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .any(|instruction| matches!(instruction.kind, HirInstructionKind::Jsx { .. }));
    let declarations_by_value: BTreeMap<_, _> = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter_map(|instruction| declaration_initializer(function, instruction))
        .collect();
    let mut sites = Vec::new();
    let mut await_offsets = BTreeSet::new();
    for block in &function.blocks {
        for instruction in &block.instructions {
            if matches!(instruction.kind, HirInstructionKind::Await { .. })
                && let Some(span) = instruction.origin.primary_span
            {
                await_offsets.insert(span.start());
            }
            let HirInstructionKind::Call(call) = &instruction.kind else {
                continue;
            };
            let Some(kind) = call
                .macro_kind
                .map(ReactiveSiteKind::Macro)
                .or_else(|| call.reactive_kind.map(ReactiveSiteKind::Runtime))
            else {
                continue;
            };
            let Some(result) = instruction.result else {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-REACTIVE-RESULT",
                    "reactive creation call has no HIR result",
                    GuaranteeClass::Internal,
                )]));
            };
            sites.push(ReactiveSite {
                result,
                local: declarations_by_value.get(&result).copied(),
                kind,
                slot: EmitSlotId::new(count_u32(sites.len())),
            });
        }
    }
    let mut next_slot = sites.len();
    let mut allocate_slot = || {
        let slot = EmitSlotId::new(count_u32(next_slot));
        next_slot = next_slot.saturating_add(1);
        slot
    };
    let site_by_result: BTreeMap<_, _> = sites.iter().map(|site| (site.result, *site)).collect();
    let macro_results: BTreeSet<_> = sites
        .iter()
        .filter_map(|site| matches!(site.kind, ReactiveSiteKind::Macro(_)).then_some(site.result))
        .collect();
    let keyed_results: BTreeSet<_> = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter_map(|instruction| {
            let HirInstructionKind::Call(call) = &instruction.kind else {
                return None;
            };
            is_runtime_helper_call(hir, call, RuntimeHelper::KeyedList)
                .then_some(instruction.result)
                .flatten()
        })
        .collect();
    let hook_calls: BTreeMap<_, _> = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter_map(|instruction| {
            let result = instruction.result?;
            let HirInstructionKind::Call(call) = &instruction.kind else {
                return None;
            };
            hook_return(hir, local_hook_returns, call)
                .map(|(hook, shape)| (result, (hook, shape.clone(), instruction.origin)))
        })
        .collect();
    let reassigned_hook_roots = reassigned_locals(function);
    let structured_hook_locals: BTreeMap<_, _> = declarations_by_value
        .iter()
        .filter_map(|(value, local)| {
            let (_, shape, _) = hook_calls.get(value)?;
            (shape.direct_accessor.is_none() && !reassigned_hook_roots.contains(local))
                .then_some((*local, *value))
        })
        .chain(function.locals.iter().filter_map(|local| {
            let root = structured_hook_roots.get(&local.binding?)?;
            (root.owner == function_id).then_some((local.id, root.call))
        }))
        .collect();
    let hook_return_sites: Vec<_> = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter_map(|instruction| {
            let HirInstructionKind::Call(call) = &instruction.kind else {
                return None;
            };
            let result = instruction.result?;
            let (binding, kind) = hook_direct(hir, local_hook_returns, call)?;
            let kind = match kind {
                ImportedReactiveKind::Signal => ReactiveSlotKind::Signal,
                ImportedReactiveKind::Memo => ReactiveSlotKind::Memo,
                ImportedReactiveKind::Async => ReactiveSlotKind::Async,
                ImportedReactiveKind::AsyncAccessor => ReactiveSlotKind::AsyncAccessor,
                ImportedReactiveKind::Store
                | ImportedReactiveKind::Resource
                | ImportedReactiveKind::Reader => return None,
            };
            Some((
                result,
                declarations_by_value.get(&result).copied(),
                binding,
                kind,
                instruction.origin,
            ))
        })
        .map(|(result, local, hook, kind, origin)| HookReturnSite {
            result,
            local,
            hook,
            kind,
            origin,
            slot: allocate_slot(),
        })
        .collect();
    let hook_return_by_result: BTreeMap<_, _> = hook_return_sites
        .iter()
        .map(|site| (site.result, *site))
        .collect();
    let mut hook_member_uses = BTreeMap::new();
    for (binding, property) in structured_hook_members.keys() {
        let Some(root) = structured_hook_roots
            .get(binding)
            .filter(|root| root.owner == function_id)
        else {
            continue;
        };
        hook_member_uses.entry((root.call, *property)).or_insert((
            Some(root.local),
            root.hook,
            root.origin,
        ));
    }
    for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
        let HirInstructionKind::Read { place } = &instruction.kind else {
            continue;
        };
        let Some((call, local, hook, property)) =
            hook_member(&hook_calls, &structured_hook_locals, place)
        else {
            continue;
        };
        if !matches!(
            property.kind,
            ImportedReactiveKind::Signal
                | ImportedReactiveKind::Memo
                | ImportedReactiveKind::Async
                | ImportedReactiveKind::AsyncAccessor
        ) {
            continue;
        }
        hook_member_uses
            .entry((call, property))
            .or_insert((local, hook, instruction.origin));
    }
    let hook_member_sites: Vec<_> = hook_member_uses
        .into_iter()
        .map(|((call, property), (local, hook, origin))| HookMemberSite {
            call,
            local,
            hook,
            property,
            kind: match property.kind {
                ImportedReactiveKind::Signal => ReactiveSlotKind::Signal,
                ImportedReactiveKind::Memo => ReactiveSlotKind::Memo,
                ImportedReactiveKind::Async => ReactiveSlotKind::Async,
                ImportedReactiveKind::AsyncAccessor => ReactiveSlotKind::AsyncAccessor,
                ImportedReactiveKind::Resource
                | ImportedReactiveKind::Store
                | ImportedReactiveKind::Reader => {
                    unreachable!("stores and readers are not accessor slots")
                }
            },
            origin,
            slot: allocate_slot(),
        })
        .collect();
    let hook_member_slots: BTreeMap<_, _> = hook_member_sites
        .iter()
        .map(|site| ((site.call, site.property), site.slot))
        .collect();
    let mut captured_hook_member_uses = BTreeMap::new();
    for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
        let HirInstructionKind::Read { place } = &instruction.kind else {
            continue;
        };
        let Some((local, root, property)) =
            structured_hook_member_by_binding(function, structured_hook_roots, place)
        else {
            continue;
        };
        if root.owner == function_id
            || !matches!(
                property.kind,
                ImportedReactiveKind::Signal
                    | ImportedReactiveKind::Memo
                    | ImportedReactiveKind::Async
                    | ImportedReactiveKind::AsyncAccessor
            )
        {
            continue;
        }
        captured_hook_member_uses
            .entry((local, property))
            .or_insert((
                root.binding,
                root.owner,
                root.call,
                root.hook,
                instruction.origin,
            ));
    }
    let captured_hook_member_sites: Vec<_> = captured_hook_member_uses
        .into_iter()
        .map(
            |((local, property), (binding, owner, call, hook, origin))| CapturedHookMemberSite {
                local,
                binding,
                owner,
                call,
                hook,
                property,
                kind: match property.kind {
                    ImportedReactiveKind::Signal => ReactiveSlotKind::Signal,
                    ImportedReactiveKind::Memo => ReactiveSlotKind::Memo,
                    ImportedReactiveKind::Async => ReactiveSlotKind::Async,
                    ImportedReactiveKind::AsyncAccessor => ReactiveSlotKind::AsyncAccessor,
                    ImportedReactiveKind::Resource
                    | ImportedReactiveKind::Store
                    | ImportedReactiveKind::Reader => {
                        unreachable!("stores and readers are not captured accessor slots")
                    }
                },
                origin,
                slot: allocate_slot(),
            },
        )
        .collect();
    let captured_hook_member_slots: BTreeMap<_, _> = captured_hook_member_sites
        .iter()
        .map(|site| ((site.local, site.property), site.slot))
        .collect();
    let captured_sites: Vec<_> = function
        .locals
        .iter()
        .filter(|local| local.kind == fict_hir::LocalKind::Capture)
        .filter_map(|local| {
            let binding = local.binding?;
            let site = reactive_bindings.get(&binding).copied()?;
            (site.owner != function_id).then_some((local.id, site))
        })
        .map(|(local, site)| (local, site, allocate_slot()))
        .collect();
    let imported_sites: Vec<_> = function
        .locals
        .iter()
        .filter_map(|local| {
            let binding = local.binding?;
            let kind = hir.hook_binding_kind(binding).or_else(|| {
                hir.bindings
                    .get(binding.as_usize())?
                    .import
                    .as_ref()?
                    .reactive
            })?;
            Some((
                local.id,
                binding,
                match kind {
                    ImportedReactiveKind::Signal => ReactiveSlotKind::Signal,
                    ImportedReactiveKind::Memo => ReactiveSlotKind::Memo,
                    ImportedReactiveKind::Async => ReactiveSlotKind::Async,
                    ImportedReactiveKind::AsyncAccessor => ReactiveSlotKind::AsyncAccessor,
                    ImportedReactiveKind::Resource => ReactiveSlotKind::Resource,
                    ImportedReactiveKind::Store => ReactiveSlotKind::Store,
                    ImportedReactiveKind::Reader => return None,
                },
                local.origin,
            ))
        })
        .map(|(local, binding, kind, origin)| (local, binding, kind, origin, allocate_slot()))
        .collect();
    let mut imported_member_uses = BTreeMap::new();
    for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
        let HirInstructionKind::Read { place } = &instruction.kind else {
            continue;
        };
        let Some((local, binding, resolved)) = imported_reactive_member(hir, function, place)
        else {
            continue;
        };
        if resolved.kind == ImportedReactiveKind::Reader {
            continue;
        }
        imported_member_uses
            .entry((local, resolved.member_index))
            .or_insert((
                binding,
                match resolved.kind {
                    ImportedReactiveKind::Signal => ReactiveSlotKind::Signal,
                    ImportedReactiveKind::Memo => ReactiveSlotKind::Memo,
                    ImportedReactiveKind::Async => ReactiveSlotKind::Async,
                    ImportedReactiveKind::AsyncAccessor => ReactiveSlotKind::AsyncAccessor,
                    ImportedReactiveKind::Resource => ReactiveSlotKind::Resource,
                    ImportedReactiveKind::Store => ReactiveSlotKind::Store,
                    ImportedReactiveKind::Reader => unreachable!("skipped above"),
                },
                resolved.accessor_depth,
                instruction.origin,
            ));
    }
    let imported_member_sites: Vec<_> = imported_member_uses
        .into_iter()
        .map(
            |((local, member_index), (binding, kind, accessor_depth, origin))| {
                (
                    local,
                    member_index,
                    binding,
                    kind,
                    accessor_depth,
                    origin,
                    allocate_slot(),
                )
            },
        )
        .collect();
    let alias_sites: Vec<_> = function
        .locals
        .iter()
        .filter_map(|local| {
            let site = reactive_bindings.get(&local.binding?)?;
            (site.owner == function_id && site.alias_initializer.is_some())
                .then_some((local.id, *site))
        })
        .map(|(local, site)| (local, site, allocate_slot()))
        .collect();
    let derived_start = sites.len();
    let owned_reactive_locals: BTreeSet<_> = sites.iter().filter_map(|site| site.local).collect();
    sites.extend(
        derived_declarations(
            hir,
            function,
            scopes,
            captured_write_bindings,
            local_hook_returns,
        )
        .into_iter()
        .filter(|(_, local, _)| !owned_reactive_locals.contains(local))
        .map(|(result, local, _)| ReactiveSite {
            result,
            local: Some(local),
            kind: ReactiveSiteKind::Macro(FictMacroKind::Memo),
            slot: allocate_slot(),
        }),
    );
    let imported_member_slots: BTreeMap<_, _> = imported_member_sites
        .iter()
        .map(|(local, member_index, _, kind, accessor_depth, _, slot)| {
            ((*local, *member_index), (*slot, *kind, *accessor_depth))
        })
        .collect();
    let mut slot_by_local: BTreeMap<_, _> = sites
        .iter()
        .filter_map(|site| {
            matches!(
                site.kind,
                ReactiveSiteKind::Macro(
                    FictMacroKind::State | FictMacroKind::Memo | FictMacroKind::Async
                ) | ReactiveSiteKind::Runtime(
                    ReactiveCallKind::Memo
                        | ReactiveCallKind::AsyncMemo
                        | ReactiveCallKind::Selector
                )
            )
            .then_some(site.local)
            .flatten()
            .map(|local| (local, site.slot))
        })
        .collect();
    slot_by_local.extend(alias_sites.iter().map(|(local, _, slot)| (*local, *slot)));
    slot_by_local.extend(
        hook_return_sites
            .iter()
            .filter_map(|site| site.local.map(|local| (local, site.slot))),
    );
    slot_by_local.extend(
        captured_sites
            .iter()
            .filter(|(_, site, _)| {
                matches!(
                    site.kind,
                    ReactiveSlotKind::Signal
                        | ReactiveSlotKind::Memo
                        | ReactiveSlotKind::Async
                        | ReactiveSlotKind::AsyncAccessor
                )
            })
            .map(|(local, _, slot)| (*local, *slot)),
    );
    slot_by_local.extend(
        imported_sites
            .iter()
            .filter(|(_, _, kind, _, _)| {
                matches!(
                    kind,
                    ReactiveSlotKind::Signal
                        | ReactiveSlotKind::Memo
                        | ReactiveSlotKind::Async
                        | ReactiveSlotKind::AsyncAccessor
                )
            })
            .map(|(local, _, _, _, slot)| (*local, *slot)),
    );
    let call_modes: BTreeMap<_, _> = sites
        .iter()
        .filter_map(|site| {
            let binding = function.locals[site.local?.as_usize()].binding?;
            Some((site.slot, reactive_bindings.get(&binding)?.call_mode))
        })
        .chain(
            captured_sites
                .iter()
                .map(|(_, site, slot)| (*slot, site.call_mode)),
        )
        .collect();
    let mut slots: Vec<_> = sites
        .iter()
        .map(|site| ReactiveSlot {
            id: site.slot,
            kind: match site.kind {
                ReactiveSiteKind::Macro(FictMacroKind::State) => ReactiveSlotKind::Signal,
                ReactiveSiteKind::Macro(FictMacroKind::Memo) => ReactiveSlotKind::Memo,
                ReactiveSiteKind::Macro(FictMacroKind::Async) => ReactiveSlotKind::Async,
                ReactiveSiteKind::Macro(FictMacroKind::Effect) => ReactiveSlotKind::Effect,
                ReactiveSiteKind::Runtime(ReactiveCallKind::Memo) => ReactiveSlotKind::Memo,
                ReactiveSiteKind::Runtime(ReactiveCallKind::AsyncMemo) => {
                    ReactiveSlotKind::AsyncAccessor
                }
                ReactiveSiteKind::Runtime(ReactiveCallKind::Store) => ReactiveSlotKind::Store,
                ReactiveSiteKind::Runtime(
                    ReactiveCallKind::ResourceHandle
                    | ReactiveCallKind::Resource
                    | ReactiveCallKind::ResourceRead,
                ) => ReactiveSlotKind::Resource,
                ReactiveSiteKind::Runtime(ReactiveCallKind::Selector) => ReactiveSlotKind::Selector,
            },
            storage: ReactiveSlotStorage::Owned,
            binding: site
                .local
                .and_then(|local| function.locals.get(local.as_usize()))
                .and_then(|local| local.binding),
            control_path: Vec::new(),
            origin: reactive_site_origin(function, site.result),
        })
        .collect();
    slots.extend(alias_sites.iter().map(|(_, site, slot)| ReactiveSlot {
        id: *slot,
        kind: site.kind,
        storage: ReactiveSlotStorage::Alias {
            initializer: site.alias_initializer.expect("alias initializer"),
        },
        binding: Some(site.binding),
        control_path: Vec::new(),
        origin: site.origin,
    }));
    slots.extend(hook_return_sites.iter().map(|site| {
        ReactiveSlot {
            id: site.slot,
            kind: site.kind,
            storage: ReactiveSlotStorage::HookReturn {
                call: site.result,
                hook: site.hook,
                property: None,
            },
            binding: site
                .local
                .and_then(|local| function.locals.get(local.as_usize()))
                .and_then(|local| local.binding),
            control_path: Vec::new(),
            origin: site.origin,
        }
    }));
    slots.extend(hook_member_sites.iter().map(|site| {
        ReactiveSlot {
            id: site.slot,
            kind: site.kind,
            storage: ReactiveSlotStorage::HookReturn {
                call: site.call,
                hook: site.hook,
                property: Some(site.property),
            },
            binding: site
                .local
                .and_then(|local| function.locals.get(local.as_usize()))
                .and_then(|local| local.binding),
            control_path: Vec::new(),
            origin: site.origin,
        }
    }));
    slots.extend(captured_hook_member_sites.iter().map(|site| ReactiveSlot {
        id: site.slot,
        kind: site.kind,
        storage: ReactiveSlotStorage::CapturedHookReturn {
            owner: site.owner,
            call: site.call,
            hook: site.hook,
            property: site.property,
        },
        binding: Some(site.binding),
        control_path: Vec::new(),
        origin: site.origin,
    }));
    slots.extend(captured_sites.iter().map(|(_, site, slot)| ReactiveSlot {
        id: *slot,
        kind: site.kind,
        storage: ReactiveSlotStorage::Captured { owner: site.owner },
        binding: Some(site.binding),
        control_path: Vec::new(),
        origin: site.origin,
    }));
    slots.extend(
        imported_sites
            .iter()
            .map(|(_, binding, kind, origin, slot)| ReactiveSlot {
                id: *slot,
                kind: *kind,
                storage: if hir.hook_binding_kind(*binding).is_some() {
                    ReactiveSlotStorage::HookBinding
                } else {
                    ReactiveSlotStorage::Imported { member: None }
                },
                binding: Some(*binding),
                control_path: Vec::new(),
                origin: *origin,
            }),
    );
    slots.extend(imported_member_sites.iter().map(
        |(_, member_index, binding, kind, _, origin, slot)| ReactiveSlot {
            id: *slot,
            kind: *kind,
            storage: ReactiveSlotStorage::Imported {
                member: Some(count_u32(*member_index)),
            },
            binding: Some(*binding),
            control_path: Vec::new(),
            origin: *origin,
        },
    ));
    slots.sort_unstable_by_key(|slot| slot.id);
    let mut temporary_names = authored_names.clone();
    temporary_names.reserve(
        function
            .locals
            .iter()
            .filter_map(|local| local.debug_name.clone()),
    );
    let props = lower_component_props_plan(hir, function, &mut temporary_names)?;
    let mut temporaries = Vec::new();
    let mut value_temporaries = BTreeMap::new();
    let reactive_statement_sources = collect_reactive_statement_sources(
        hir,
        function,
        props.as_ref(),
        &slot_by_local,
        &hook_calls,
        &structured_hook_locals,
        structured_hook_roots,
    );
    let mut iteration_receiver_targets = Vec::new();
    let derivation = |local: Option<LocalId>| {
        let binding = function.locals[local?.as_usize()].binding?;
        hir.derivations.get(&binding)
    };
    let mut operations: Vec<_> = sites[derived_start..]
        .iter()
        .map(|site| EmitOperation::CreateDerived {
            slot: site.slot,
            hook_source: site.local.and_then(|local| {
                let binding = function.locals[local.as_usize()].binding?;
                let index = hir
                    .runtime_bindings
                    .binary_search_by_key(&binding, |fact| fact.binding)
                    .ok()?;
                match hir.runtime_bindings[index].kind {
                    fict_hir::RuntimeBindingKind::HookValueProjection(kind) => Some(kind),
                    _ => None,
                }
            }),
            source_result: site.result,
            helper: (!function.flags.no_memo)
                .then(|| creation_helper(function.kind, FictMacroKind::Memo)),
            kept_locals: derivation(site.local)
                .into_iter()
                .flat_map(|plan| &plan.kept_locals)
                .map(|binding| hir.bindings[binding.as_usize()].display_name.clone())
                .collect(),
            edits: derivation(site.local)
                .map(|plan| plan.edits.clone())
                .unwrap_or_default(),
            origin: reactive_site_origin(function, site.result),
        })
        .collect();
    if function_contains_jsx && function.kind != FunctionKind::Plain {
        // An edit that runs with its container needs no effect of its own.
        let derived_edits: BTreeSet<_> = sites[derived_start..]
            .iter()
            .filter_map(|site| derivation(site.local))
            .flat_map(|plan| &plan.edits)
            .collect();
        operations.extend(
            reactive_statement_sources
                .into_iter()
                .filter(|(origin, _)| {
                    origin
                        .primary_span
                        .is_none_or(|span| !derived_edits.contains(&span))
                })
                .map(
                    |(origin, source_result)| EmitOperation::RegisterReactiveStatementEffect {
                        source_result,
                        helper: statement_effect_helper(function.kind),
                        origin,
                    },
                ),
        );
    }
    let mut hook_return_accessor_reads = hook_return_accessor_reads(function);
    // `const count = useCounter().count` keeps the accessor instead of its value.
    hook_return_accessor_reads.extend(declarations_by_value.iter().filter_map(|(value, local)| {
        let binding = function.locals[local.as_usize()].binding?;
        (hir.hook_binding_kind(binding).is_some()
            && matches!(
                function.instruction_for_result(*value)?.kind,
                HirInstructionKind::Read { .. }
            ))
        .then_some(*value)
    }));
    for site in &sites[derived_start..] {
        if let Some(HirInstructionKind::SyntaxFragment { fragment, inputs }) = function
            .instruction_for_result(site.result)
            .map(|i| &i.kind)
            && hir.syntax_fragments[fragment.as_usize()]
                .summary
                .pattern
                .is_some()
            && let [source] = inputs.as_slice()
            && hook_return_by_result.contains_key(source)
        {
            // Destructured hook callers preserve the handle during setup and read it in the getter.
            hook_return_accessor_reads.insert(*source);
        }
    }
    let mut declared_templates = BTreeSet::new();
    let cleanup = regions
        .top_level_regions
        .first()
        .copied()
        .map_or(CleanupOwner::Function, CleanupOwner::Region);
    for block in &function.blocks {
        for (instruction_index, instruction) in block.instructions.iter().enumerate() {
            if !matches!(function.kind, FunctionKind::Plain | FunctionKind::Module)
                && matches!(&instruction.kind, HirInstructionKind::Call(call) if call.reactive_kind == Some(ReactiveCallKind::ResourceRead))
            {
                let input = instruction
                    .origin
                    .primary_span
                    .and_then(|span| hir.resource_input_snapshots.get(&span));
                operations.push(EmitOperation::ReadResource {
                    initializer: input.and_then(|plan| plan.initializer),
                    snapshot_fields: input
                        .map(|plan| plan.snapshot_fields.clone())
                        .unwrap_or_default(),
                    origin: instruction.origin,
                });
            }
            if let Some(site) = instruction
                .result
                .and_then(|result| hook_return_by_result.get(&result).copied())
            {
                preserve(&mut operations, block.id, instruction_index, instruction);
                if site.local.is_none() && !hook_return_accessor_reads.contains(&site.result) {
                    let target = allocate_temporary(
                        &mut temporaries,
                        &mut temporary_names,
                        format!("__fict_v{}", site.result.index()),
                        instruction.origin,
                    );
                    value_temporaries.insert(site.result, target);
                    operations.push(EmitOperation::ReadReactive {
                        slot: site.slot,
                        source_result: site.result,
                        projections: Vec::new(),
                        accessor_depth: 0,
                        call_mode: if site.kind == ReactiveSlotKind::Async {
                            crate::ReactiveCallMode::Value
                        } else {
                            crate::ReactiveCallMode::Accessor
                        },
                        target,
                        helper: None,
                        origin: instruction.origin,
                    });
                }
                continue;
            }
            if let HirInstructionKind::Call(call) = &instruction.kind
                && let Some(site) = instruction
                    .result
                    .and_then(|result| site_by_result.get(&result).copied())
            {
                let result = instruction.result.expect("reactive result validated");
                match site.kind {
                    ReactiveSiteKind::Macro(
                        FictMacroKind::State | FictMacroKind::Memo | FictMacroKind::Async,
                    ) => {
                        operations.push(EmitOperation::CreateReactive {
                            slot: site.slot,
                            source_result: result,
                            local: site.local,
                            name: site.local.and_then(|local| {
                                function.locals[local.as_usize()].debug_name.clone()
                            }),
                            initializer: call
                                .arguments
                                .first()
                                .map(|argument| lower_value(argument.value, &value_temporaries)),
                            helper: creation_helper(
                                function.kind,
                                call.macro_kind.expect("macro site"),
                            ),
                            origin: instruction.origin,
                        });
                    }
                    ReactiveSiteKind::Macro(FictMacroKind::Effect) => {
                        let Some(callback) = call.arguments.first() else {
                            return Err(DiagnosticBundle::new(vec![lower_error(
                                "FICT-EMIT-EFFECT-CALLBACK",
                                "effect macro has no callback input",
                                GuaranteeClass::Internal,
                            )]));
                        };
                        operations.push(EmitOperation::RegisterEffect {
                            slot: site.slot,
                            source_result: Some(result),
                            callback: lower_value(callback.value, &value_temporaries),
                            helper: post_effect_helper(function.kind),
                            cleanup: CleanupOwner::Slot(site.slot),
                            origin: instruction.origin,
                        });
                    }
                    ReactiveSiteKind::Runtime(_) => {
                        operations.push(EmitOperation::TrackRuntimeReactive {
                            slot: site.slot,
                            source_result: result,
                            local: site.local,
                            cleanup: CleanupOwner::Slot(site.slot),
                            origin: instruction.origin,
                        });
                        preserve(&mut operations, block.id, instruction_index, instruction);
                    }
                }
                continue;
            }
            if let HirInstructionKind::Call(call) = &instruction.kind
                && instruction
                    .result
                    .is_some_and(|result| keyed_results.contains(&result))
            {
                let result = instruction.result.expect("keyed result selected");
                if call.arguments.len() < 3 {
                    return Err(DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-KEYED-ARGS",
                        "createKeyedList requires items, key, and render inputs",
                        GuaranteeClass::Unsupported,
                    )]));
                }
                let key = function_value(function, call.arguments[1].value).ok_or_else(|| {
                    DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-KEYED-KEY",
                        "keyed list key input must be a statically known function",
                        GuaranteeClass::Unsupported,
                    )])
                })?;
                let render =
                    function_value(function, call.arguments[2].value).ok_or_else(|| {
                        DiagnosticBundle::new(vec![lower_error(
                            "FICT-EMIT-KEYED-RENDER",
                            "keyed list render input must be a statically known function",
                            GuaranteeClass::Unsupported,
                        )])
                    })?;
                let target = allocate_temporary(
                    &mut temporaries,
                    &mut temporary_names,
                    format!("__fict_list{}", result.index()),
                    instruction.origin,
                );
                value_temporaries.insert(result, target);
                operations.push(EmitOperation::KeyedList {
                    target,
                    source_result: result,
                    items: lower_value(call.arguments[0].value, &value_temporaries),
                    key: Some(key),
                    render,
                    helper: RuntimeHelper::KeyedList,
                    cleanup,
                    origin: instruction.origin,
                });
                continue;
            }
            if let HirInstructionKind::Declare {
                initializer: Some(initializer),
                ..
            } = instruction.kind
                && (macro_results.contains(&initializer) || keyed_results.contains(&initializer))
            {
                continue;
            }
            if matches!(instruction.kind, HirInstructionKind::Write { .. })
                && declaration_initializer(function, instruction).is_some_and(|(initializer, _)| {
                    site_by_result.contains_key(&initializer)
                        || keyed_results.contains(&initializer)
                })
            {
                continue;
            }
            match &instruction.kind {
                HirInstructionKind::Write { place, value }
                    if instruction.result.is_none()
                        && place_local(place.base).and_then(|local| function.locals[local.as_usize()].binding).is_some_and(|binding| {
                            matches!(function.instruction_for_result(*value).map(|source| &source.kind),
                                Some(HirInstructionKind::SyntaxFragment { fragment, .. })
                                if hir.syntax_fragments[fragment.as_usize()].summary.pattern.as_ref().is_some_and(|pattern| pattern.declared_bindings.contains(&binding)))
                        }) => {
                    // Hoisted var pattern initialization is authored declaration syntax,
                    // not an assignment through the accessor it is about to bind.
                    preserve(&mut operations, block.id, instruction_index, instruction);
                }
                HirInstructionKind::Read { place } => {
                    let direct_slot = place_local(place.base)
                        .and_then(|local| slot_by_local.get(&local).copied())
                        .map(|slot| (slot, 0_usize));
                    let member_slot = imported_reactive_member(hir, function, place).and_then(
                        |(local, _, resolved)| {
                            imported_member_slots
                                .get(&(local, resolved.member_index))
                                .filter(|(_, kind, _)| {
                                    matches!(
                                        kind,
                                        ReactiveSlotKind::Signal
                                            | ReactiveSlotKind::Memo
                                            | ReactiveSlotKind::Async
                                            | ReactiveSlotKind::AsyncAccessor
                                    )
                                })
                                .map(|(slot, _, accessor_depth)| (*slot, *accessor_depth))
                        },
                    );
                    let hook_member_slot = hook_member(&hook_calls, &structured_hook_locals, place)
                        .and_then(|(call, _, _, property)| {
                            hook_member_slots
                                .get(&(call, property))
                                .copied()
                                .map(|slot| (slot, 1_usize))
                        });
                    let captured_hook_member_slot =
                        structured_hook_member_by_binding(function, structured_hook_roots, place)
                            .filter(|(_, root, _)| root.owner != function_id)
                            .and_then(|(local, _, property)| {
                                captured_hook_member_slots
                                    .get(&(local, property))
                                    .copied()
                                    .map(|slot| (slot, 1_usize))
                            });
                    let returned_accessor = instruction
                        .result
                        .is_some_and(|result| hook_return_accessor_reads.contains(&result));
                    let exact_accessor_projection = [
                        direct_slot,
                        member_slot,
                        hook_member_slot,
                        captured_hook_member_slot,
                    ]
                    .into_iter()
                    .flatten()
                    .any(|(_, accessor_depth)| place.projections.len() == accessor_depth);
                    if returned_accessor && exact_accessor_projection {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    }
                    let Some((slot, accessor_depth)) = direct_slot
                        .or(member_slot)
                        .or(hook_member_slot)
                        .or(captured_hook_member_slot)
                    else {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    };
                    let Ok(accessor_depth) = u16::try_from(accessor_depth) else {
                        return Err(DiagnosticBundle::new(vec![lower_error(
                            "FICT-EMIT-IMPORTED-DEPTH",
                            "imported reactive member depth exceeds the EmitIR limit",
                            GuaranteeClass::Internal,
                        )]));
                    };
                    let Some(result) = instruction.result else {
                        return Err(DiagnosticBundle::new(vec![lower_error(
                            "FICT-EMIT-READ-RESULT",
                            "reactive read has no HIR result",
                            GuaranteeClass::Internal,
                        )]));
                    };
                    let target = allocate_temporary(
                        &mut temporaries,
                        &mut temporary_names,
                        format!("__fict_v{}", result.index()),
                        instruction.origin,
                    );
                    value_temporaries.insert(result, target);
                    operations.push(EmitOperation::ReadReactive {
                        slot,
                        source_result: result,
                        projections: place.projections.clone(),
                        accessor_depth,
                        call_mode: if slots[slot.as_usize()].kind == ReactiveSlotKind::Async { crate::ReactiveCallMode::Value } else { call_modes.get(&slot).copied().unwrap_or_default() },
                        target,
                        helper: None,
                        origin: instruction.origin,
                    });
                }
                HirInstructionKind::Write { place, value } => {
                    reject_hook_member_mutation(&hook_calls, &structured_hook_locals, place)?;
                    reject_captured_hook_member_mutation(function, structured_hook_roots, place)?;
                    let Some(slot) = place_local(place.base)
                        .and_then(|local| slot_by_local.get(&local).copied())
                    else {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    };
                    ensure_writable_hook_return(&slots, slot)?;
                    let value = lower_value(*value, &value_temporaries);
                    let target = instruction.result.map(|result| {
                        let target = allocate_temporary(
                            &mut temporaries,
                            &mut temporary_names,
                            format!("__fict_v{}", result.index()),
                            instruction.origin,
                        );
                        value_temporaries.insert(result, target);
                        target
                    });
                    operations.push(EmitOperation::WriteReactive {
                        slot,
                        source_result: instruction.result,
                        projections: place.projections.clone(),
                        value,
                        target,
                        origin: instruction.origin,
                    });
                }
                HirInstructionKind::ReadWrite {
                    place,
                    compound,
                    value,
                    update,
                    prefix,
                } => {
                    reject_hook_member_mutation(&hook_calls, &structured_hook_locals, place)?;
                    reject_captured_hook_member_mutation(function, structured_hook_roots, place)?;
                    let Some(slot) = place_local(place.base)
                        .and_then(|local| slot_by_local.get(&local).copied())
                    else {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    };
                    ensure_writable_hook_return(&slots, slot)?;
                    let target = instruction.result.map(|result| {
                        let target = allocate_temporary(
                            &mut temporaries,
                            &mut temporary_names,
                            format!("__fict_v{}", result.index()),
                            instruction.origin,
                        );
                        value_temporaries.insert(result, target);
                        target
                    });
                    operations.push(EmitOperation::UpdateReactive {
                        slot,
                        source_result: instruction.result,
                        projections: place.projections.clone(),
                        compound: *compound,
                        value: value.map(|value| lower_value(value, &value_temporaries)),
                        update: *update,
                        prefix: *prefix,
                        target,
                        origin: instruction.origin,
                    });
                }
                HirInstructionKind::Delete {
                    target: DeleteTarget::Place(place),
                } if !place.projections.is_empty() => {
                    reject_hook_member_mutation(&hook_calls, &structured_hook_locals, place)?;
                    reject_captured_hook_member_mutation(function, structured_hook_roots, place)?;
                    let Some(slot) = place_local(place.base)
                        .and_then(|local| slot_by_local.get(&local).copied())
                    else {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    };
                    ensure_writable_hook_return(&slots, slot)?;
                    let Some(source_result) = instruction.result else {
                        return Err(DiagnosticBundle::new(vec![lower_error(
                            "FICT-EMIT-DELETE-RESULT",
                            "reactive property deletion has no HIR result",
                            GuaranteeClass::Internal,
                        )]));
                    };
                    let target = allocate_temporary(
                        &mut temporaries,
                        &mut temporary_names,
                        format!("__fict_v{}", source_result.index()),
                        instruction.origin,
                    );
                    value_temporaries.insert(source_result, target);
                    operations.push(EmitOperation::DeleteReactive {
                        slot,
                        source_result,
                        projections: place.projections.clone(),
                        target,
                        origin: instruction.origin,
                    });
                }
                HirInstructionKind::Iteration { projected_writes, .. } => {
                    for (place, origin) in projected_writes {
                        if let Some(slot) = place_local(place.base).and_then(|local| slot_by_local.get(&local))
                            && let Some(span) = origin.primary_span
                        {
                            ensure_writable_hook_return(&slots, *slot)?;
                            iteration_receiver_targets.push(span);
                        }
                    }
                    preserve(&mut operations, block.id, instruction_index, instruction);
                }
                HirInstructionKind::PatternAssignment {
                    value,
                    writes,
                    projected_writes: p,
                    ..
                } => {
                    let targets: Vec<_> = writes
                        .iter()
                        .map(|w| (w.local, w.origin))
                        .chain(p.iter().filter_map(|(place, origin)| {
                            place_local(place.base).map(|local| (local, *origin))
                        }))
                        .filter_map(|(local, origin)| {
                            slot_by_local.get(&local).map(|slot| ReactivePatternTarget {
                                slot: *slot,
                                local,
                                origin,
                            })
                        })
                        .collect();
                    if targets.is_empty() {
                        preserve(&mut operations, block.id, instruction_index, instruction);
                        continue;
                    }
                    for target in &targets {
                        ensure_writable_hook_return(&slots, target.slot)?;
                    }
                    let source_result = instruction.result.expect("verified pattern result");
                    operations.push(EmitOperation::WriteReactivePattern {
                        source_result,
                        value: lower_value(*value, &value_temporaries),
                        targets,
                        origin: instruction.origin,
                    });
                }
                HirInstructionKind::Jsx { template } if allow_jsx => {
                    let live_attribute = |value: ValueId| {
                        let operand = &function.values[value.as_usize()];
                        let ValueKind::SyntaxFragment(fragment) = operand.kind else { return false };
                        let summary = &hir.syntax_fragments[fragment.as_usize()].summary;
                        !summary.referenced_bindings.is_empty()
                            && !operand.origin.primary_span.is_some_and(|span| {
                                list_keys.contains(&span)
                                    || await_offsets.range(span.start()..span.end()).next().is_some()
                            })
                            && jsx_getters.value_needs_getter(hir, function, value)
                    };
                    if options.fine_grained_dom && !jsx_contains_direct_yield(function, instruction)
                        && !requires_vnode(&hir.templates[template.as_usize()].root, &live_attribute)
                    {
                        lower_jsx_instruction(
                            hir,
                            function_id,
                            *template,
                            instruction,
                            &mut declared_templates,
                            &mut temporaries,
                            &mut temporary_names,
                            &mut value_temporaries,
                            &mut operations,
                            cleanup,
                            reactive_bindings,
                            list_live_bindings,
                            jsx_getters,
                        )?;
                    } else {
                        let Some(source_result) = instruction.result else {
                            return Err(DiagnosticBundle::new(vec![lower_error(
                                "FICT-EMIT-VNODE-RESULT",
                                "VNode JSX lowering requires a source result",
                                GuaranteeClass::Internal,
                            )]));
                        };
                        let jsx_template = &hir.templates[template.as_usize()];
                        let root_is_component = matches!(
                            &jsx_template.root,
                            JsxNode::Element(element)
                                if !matches!(element.name, JsxElementName::Intrinsic(_))
                        );
                        let mut component_targets = BTreeMap::new();
                        register_component_nodes(
                            hir,
                            function_id,
                            &jsx_template.root,
                            root_is_component.then_some(source_result),
                            &mut temporaries,
                            &mut temporary_names,
                            &mut value_temporaries,
                            &mut operations,
                            &mut component_targets,
                            jsx_getters,
                        )?;
                        if !root_is_component {
                            operations.push(EmitOperation::CreateVNode {
                                template: *template,
                                source_result,
                                reactive_helper: RuntimeHelper::ReactiveGetter,
                                fragment_helper: jsx_template
                                    .contains_fragment
                                    .then_some(RuntimeHelper::Fragment),
                                origin: instruction.origin,
                            });
                        }
                    }
                }
                _ => preserve(&mut operations, block.id, instruction_index, instruction),
            }
        }
        match &block.terminator.kind {
            TerminatorKind::Return { value } => operations.push(EmitOperation::Return {
                component_root: None,
                value: value.map(|value| lower_value(value, &value_temporaries)),
                origin: block.terminator.origin,
            }),
            TerminatorKind::Throw { .. }
            | TerminatorKind::Goto { .. }
            | TerminatorKind::Branch { .. }
            | TerminatorKind::ForIn { .. }
            | TerminatorKind::ForOf { .. }
            | TerminatorKind::Switch { .. }
            | TerminatorKind::Try { .. }
            | TerminatorKind::Unreachable => {}
        }
    }
    let control_flow = structurize_cfg(function, &analyze_cfg(function)?)?;
    if options.lazy_conditional {
        crate::conditional_return::lower_conditional_returns(
            hir,
            function,
            &control_flow,
            replay,
            &mut temporaries,
            &mut temporary_names,
            &slots,
            &mut operations,
        );
    }
    if allow_jsx {
        component_root::lower_component_roots(hir, function, &mut operations, &slots);
    }
    crate::control_flow_region::lower_control_flow_regions(
        hir,
        function,
        &control_flow,
        &mut temporaries,
        &mut temporary_names,
        &slots,
        &mut operations,
    );
    let context = operations
        .iter()
        .filter_map(EmitOperation::helper)
        .any(is_scoped_helper)
        .then(|| EmitContext {
            local: temporary_names.allocate("__fictCtx"),
            helper: RuntimeHelper::UseContext,
            origin: function.origin,
        });
    Ok(EmitFunction {
        source: function_id,
        kind: function.kind,
        pure: function.flags.pure,
        origin: function.origin,
        context,
        props,
        slots,
        iteration_receiver_targets,
        temporaries,
        regions: regions.top_level_regions.clone(),
        control_flow,
        operations,
    })
}

fn authored_names(hir: &HirFile) -> impl Iterator<Item = String> + '_ {
    hir.bindings
        .iter()
        .map(|binding| binding.display_name.clone())
        .chain(hir.globals.iter().map(|global| global.name.clone()))
        .chain(hir.authored_free_names.iter().cloned())
}
fn jsx_contains_direct_yield(function: &HirFunction, jsx: &HirInstruction) -> bool {
    if !function.flags.is_generator {
        return false;
    }
    let Some(jsx_span) = jsx.origin.primary_span else {
        return true;
    };
    function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .any(|instruction| {
            matches!(instruction.kind, HirInstructionKind::Yield { .. })
                && instruction.origin.primary_span.is_some_and(|yield_span| {
                    jsx_span.start() <= yield_span.start() && yield_span.end() <= jsx_span.end()
                })
        })
}
fn collect_reactive_statement_sources(
    hir: &HirFile,
    function: &HirFunction,
    props: Option<&EmitPropsPlan>,
    slot_by_local: &BTreeMap<LocalId, EmitSlotId>,
    hook_calls: &BTreeMap<ValueId, (BindingId, ImportedHookReturn, Origin)>,
    structured_hook_locals: &BTreeMap<LocalId, ValueId>,
    structured_hook_roots: &BTreeMap<BindingId, StructuredHookRootSite>,
) -> BTreeMap<Origin, ValueId> {
    let component_props_local = (function.kind == FunctionKind::Component
        && function.parameters.len() == 1)
        .then(|| function.parameters[0].local);
    let component_prop_references: BTreeSet<_> = props
        .iter()
        .flat_map(|plan| &plan.bindings)
        .filter(|binding| binding.mode == crate::EmitPropMode::Accessor)
        .flat_map(|binding| &binding.references)
        .filter_map(|origin| origin.primary_span)
        .collect();
    let tracked_reads: Vec<_> = function
        .blocks
        .iter()
        .flat_map(|block| &block.instructions)
        .filter_map(|instruction| {
            let result = instruction.result?;
            let HirInstructionKind::Read { place } = &instruction.kind else {
                return None;
            };
            let direct = place_local(place.base).is_some_and(|local| {
                slot_by_local.contains_key(&local) || component_props_local == Some(local)
            });
            let component_prop = instruction
                .origin
                .primary_span
                .is_some_and(|span| component_prop_references.contains(&span));
            let imported_member = imported_reactive_member(hir, function, place).is_some();
            let hook_member = hook_member(hook_calls, structured_hook_locals, place).is_some();
            let captured_hook_member =
                structured_hook_member_by_binding(function, structured_hook_roots, place).is_some();
            (direct || component_prop || imported_member || hook_member || captured_hook_member)
                .then_some(instruction.origin.primary_span.map(|span| (span, result)))
                .flatten()
        })
        .collect();
    function
        .effect_statements
        .iter()
        .filter_map(|origin| {
            let span = origin.primary_span?;
            let mut has_direct_local_or_reactive_write = false;
            let mut has_observable_expression = false;
            for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
                let Some(instruction_span) = instruction.origin.primary_span else {
                    continue;
                };
                if instruction_span.start() < span.start() || span.end() < instruction_span.end() {
                    continue;
                }
                match &instruction.kind {
                    HirInstructionKind::Write { place, .. }
                    | HirInstructionKind::ReadWrite { place, .. } => {
                        let compiler_owned = place_local(place.base)
                            .is_some_and(|local| slot_by_local.contains_key(&local));
                        has_direct_local_or_reactive_write |= place.is_local() || compiler_owned;
                    }
                    HirInstructionKind::PatternAssignment { writes, .. } => {
                        has_direct_local_or_reactive_write |= !writes.is_empty();
                    }
                    _ => {}
                }
                has_observable_expression |= instruction.semantics.has_observable_mutation()
                    || matches!(
                        &instruction.kind,
                        HirInstructionKind::Call(_)
                            | HirInstructionKind::New { .. }
                            | HirInstructionKind::TaggedTemplate { .. }
                            | HirInstructionKind::DynamicImport { .. }
                            | HirInstructionKind::Delete { .. }
                            | HirInstructionKind::Await { .. }
                            | HirInstructionKind::Yield { .. }
                            | HirInstructionKind::SyntaxFragment { .. }
                    );
            }
            if has_direct_local_or_reactive_write || !has_observable_expression {
                return None;
            }
            tracked_reads
                .iter()
                .find(|(read, _)| span.start() <= read.start() && read.end() <= span.end())
                .map(|(_, result)| (*origin, *result))
        })
        .collect()
}
fn lower_component_props_plan(
    hir: &HirFile,
    function: &HirFunction,
    names: &mut NameAllocator,
) -> Result<Option<EmitPropsPlan>, DiagnosticBundle> {
    if function.kind != FunctionKind::Component {
        return Ok(None);
    }
    let Some(parameter) = function.parameters.first() else {
        return Ok(None);
    };
    let Some(properties) = &parameter.object_properties else {
        return Ok(None);
    };
    let mut bindings = Vec::with_capacity(properties.len());
    for property in properties {
        let Some(binding) = hir.bindings.get(property.binding.as_usize()) else {
            return Err(DiagnosticBundle::new(vec![lower_error(
                "FICT-EMIT-PROPS-BINDING",
                "component props plan references an unknown binding",
                GuaranteeClass::Internal,
            )]));
        };
        let mode = match property.mode {
            fict_hir::HirObjectParameterMode::Accessor => EmitPropMode::Accessor,
            fict_hir::HirObjectParameterMode::Value => EmitPropMode::Value,
            fict_hir::HirObjectParameterMode::Mutable => EmitPropMode::Mutable,
        };
        bindings.push(EmitPropBinding {
            binding: property.binding,
            path: property.path.clone(),
            local: binding.display_name.clone(),
            mode,
            checks: property
                .checks
                .iter()
                .map(|check| EmitPropCheck {
                    path: check.path.clone(),
                    local: names.allocate("__fictPropObject"),
                    origin: check.origin,
                })
                .collect(),
            references: property.references.clone(),
            default_value: property.default_value,
            default_dependencies: property.default_dependencies.clone(),
            default_local: property
                .default_value
                .filter(|_| mode == EmitPropMode::Mutable)
                .map(|_| names.allocate("__fictPropDefault")),
            origin: property.origin,
        });
    }
    let source = names.allocate("__fictProps");
    let default = parameter.default_value.map(|value| EmitPropsDefault {
        input: names.allocate("__fictPropsParam"),
        value,
    });
    let rest = if let Some(rest) = &parameter.object_rest {
        let Some(binding) = hir.bindings.get(rest.binding.as_usize()) else {
            return Err(DiagnosticBundle::new(vec![lower_error(
                "FICT-EMIT-PROPS-REST-BINDING",
                "component props rest plan references an unknown binding",
                GuaranteeClass::Internal,
            )]));
        };
        Some(EmitPropsRest {
            binding: rest.binding,
            local: binding.display_name.clone(),
            excluded: rest.excluded.clone(),
            helper: RuntimeHelper::PropsRest,
            origin: rest.origin,
        })
    } else {
        None
    };
    let helper = bindings
        .iter()
        .any(|binding| binding.mode == EmitPropMode::Accessor)
        .then_some(RuntimeHelper::Prop);
    Ok(Some(EmitPropsPlan {
        parameter: parameter.origin,
        source,
        default,
        bindings,
        rest,
        helper,
    }))
}
fn is_scoped_helper(helper: RuntimeHelper) -> bool {
    matches!(
        helper,
        RuntimeHelper::UseSignal
            | RuntimeHelper::UseMemo
            | RuntimeHelper::UseAsyncMemo
            | RuntimeHelper::UseEffect
            | RuntimeHelper::UsePostEffect
    )
}
#[derive(Debug)]
enum TemplateBinding {
    Attribute {
        path: Vec<u32>,
        kind: DomBindingKind,
        value: ValueId,
    },
    StaticAttribute {
        path: Vec<u32>,
        kind: DomBindingKind,
        value: fict_hir::LiteralValue,
        origin: Origin,
    },
    Evaluate {
        value: ValueId,
    },
    Spread {
        path: Vec<u32>,
        value: ValueId,
        namespace: DomNamespace,
        skip_children: bool,
        excluded: Vec<String>,
    },
    Child {
        parent_path: Vec<u32>,
        marker_path: Vec<u32>,
        value: ValueId,
        contains_fragment: bool,
        namespace: DomNamespace,
    },
    NodeChild {
        parent_path: Vec<u32>,
        marker_path: Vec<u32>,
        origin: Origin,
        component: bool,
        contains_fragment: bool,
        namespace: DomNamespace,
    },
    TextContent {
        path: Vec<u32>,
        segments: Vec<TemplateTextSegment>,
    },
    Conditional {
        parent_path: Vec<u32>,
        start_path: Vec<u32>,
        end_path: Vec<u32>,
        value: ValueId,
        kind: ConditionalKind,
        contains_fragment: bool,
        namespace: DomNamespace,
    },
    KeyedList {
        parent_path: Vec<u32>,
        start_path: Vec<u32>,
        end_path: Vec<u32>,
        value: ValueId,
        list: JsxListExpression,
        map_dispatch: bool,
        namespace: DomNamespace,
    },
    Event {
        path: Vec<u32>,
        event: String,
        handler: ValueId,
        options: EventOptions,
        resumable_explicit: bool,
    },
    Ref {
        path: Vec<u32>,
        reference: ValueId,
    },
}
#[derive(Debug)]
enum TemplateTextSegment {
    Literal(JavaScriptString),
    Value(ValueId),
    Node(Origin),
}
#[derive(Debug)]
struct SerializedTemplate {
    html: JavaScriptString,
    namespace: DomNamespace,
    force_fragment: bool,
    bindings: Vec<TemplateBinding>,
}
#[allow(clippy::too_many_arguments)]
fn lower_jsx_instruction(
    hir: &HirFile,
    function_id: FunctionId,
    template_id: TemplateId,
    instruction: &HirInstruction,
    declared_templates: &mut BTreeSet<TemplateId>,
    temporaries: &mut Vec<EmitTemporary>,
    temporary_names: &mut NameAllocator,
    value_temporaries: &mut BTreeMap<ValueId, EmitTemporaryId>,
    operations: &mut Vec<EmitOperation>,
    cleanup: CleanupOwner,
    reactive_bindings: &BTreeMap<BindingId, ReactiveBindingSite>,
    list_live_bindings: &BTreeSet<BindingId>,
    jsx_getters: &jsx_consumers::JsxGetterFacts,
) -> Result<(), DiagnosticBundle> {
    let Some(template) = hir.templates.get(template_id.as_usize()) else {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-EMIT-TEMPLATE",
            "JSX instruction references a missing template",
            GuaranteeClass::Internal,
        )]));
    };
    if template.owner != function_id {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-EMIT-TEMPLATE-OWNER",
            "JSX template belongs to another function value arena",
            GuaranteeClass::Internal,
        )]));
    }
    let Some(result) = instruction.result else {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-EMIT-JSX-RESULT",
            "JSX instruction has no HIR result",
            GuaranteeClass::Internal,
        )]));
    };
    let root_is_component = matches!(
        &template.root,
        JsxNode::Element(element) if !matches!(element.name, JsxElementName::Intrinsic(_))
    );
    let mut component_targets = BTreeMap::new();
    register_component_nodes(
        hir,
        function_id,
        &template.root,
        root_is_component.then_some(result),
        temporaries,
        temporary_names,
        value_temporaries,
        operations,
        &mut component_targets,
        jsx_getters,
    )?;
    if root_is_component {
        return Ok(());
    }
    let trusted_lists =
        trusted_jsx_list_values(&template.root, reactive_bindings, list_live_bindings);
    let serialized = serialize_template_with_lists(&template.root, &trusted_lists)?;
    if declared_templates.insert(template_id) {
        let preferred = format!("__fict_tmpl{}", template_id.index());
        let local = temporary_names.allocate(&preferred);
        operations.push(EmitOperation::DeclareTemplate {
            template: template_id,
            local: local.clone(),
            html: serialized.html,
            namespace: serialized.namespace,
            force_fragment: serialized.force_fragment,
            helper: RuntimeHelper::Template,
            origin: template.origin,
        });
    }
    let root = allocate_temporary(
        temporaries,
        temporary_names,
        format!("__fict_jsx{}", result.index()),
        instruction.origin,
    );
    value_temporaries.insert(result, root);
    operations.push(EmitOperation::CloneTemplate {
        template: template_id,
        source_result: result,
        target: root,
        insertion: template.insertion,
        namespace_helper: Some(RuntimeHelper::ElementNamespaceMatches),
        reactive_helper: Some(RuntimeHelper::ReactiveGetter),
        fragment_helper: template
            .contains_fragment
            .then_some(RuntimeHelper::Fragment),
        origin: instruction.origin,
    });
    let mut resolved = BTreeMap::new();
    for binding in serialized.bindings {
        match binding {
            TemplateBinding::Attribute { path, kind, value } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let reactive = !matches!(
                    hir.functions[function_id.as_usize()].values[value.as_usize()].kind,
                    ValueKind::Literal(_)
                );
                let helper = dom_binding_helper(&kind, reactive);
                operations.push(EmitOperation::BindDom {
                    element,
                    kind,
                    value: lower_value(value, value_temporaries),
                    reactive,
                    helper,
                    origin,
                });
            }
            TemplateBinding::StaticAttribute {
                path,
                kind,
                value,
                origin,
            } => {
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let helper = dom_binding_helper(&kind, false);
                operations.push(EmitOperation::BindDom {
                    element,
                    kind,
                    value: EmitValueRef::Literal(value),
                    reactive: false,
                    helper,
                    origin,
                });
            }
            TemplateBinding::Evaluate { value } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                operations.push(EmitOperation::Evaluate {
                    value: lower_value(value, value_temporaries),
                    origin,
                });
            }
            TemplateBinding::TextContent { path, segments } => {
                let reactive = segments
                    .iter()
                    .any(|segment| !matches!(segment, TemplateTextSegment::Literal(_)));
                let origin = segments
                    .iter()
                    .find_map(|segment| match segment {
                        TemplateTextSegment::Literal(_) => None,
                        TemplateTextSegment::Value(value) => Some(
                            hir.functions[function_id.as_usize()].values[value.as_usize()].origin,
                        ),
                        TemplateTextSegment::Node(origin) => Some(*origin),
                    })
                    .unwrap_or(template.origin);
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let segments = segments
                    .into_iter()
                    .map(|segment| match segment {
                        TemplateTextSegment::Literal(value) => DomTextSegment::Literal(value),
                        TemplateTextSegment::Value(value) => DomTextSegment::Source {
                            value: Some(value),
                            origin: hir.functions[function_id.as_usize()].values[value.as_usize()]
                                .origin,
                        },
                        TemplateTextSegment::Node(origin) => DomTextSegment::Source {
                            value: None,
                            origin,
                        },
                    })
                    .collect();
                let kind = DomBindingKind::TextContent;
                operations.push(EmitOperation::BindDom {
                    element,
                    helper: dom_binding_helper(&kind, reactive),
                    kind,
                    value: EmitValueRef::Text(segments),
                    reactive,
                    origin,
                });
            }
            TemplateBinding::Spread {
                path,
                value,
                namespace,
                skip_children,
                excluded,
            } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                operations.push(EmitOperation::ApplyProps {
                    target: element,
                    operation: PropsOperation::Spread {
                        source: lower_value(value, value_temporaries),
                        namespace,
                        skip_children,
                        excluded,
                    },
                    helper: RuntimeHelper::Spread,
                    origin,
                });
            }
            TemplateBinding::Child {
                parent_path,
                marker_path,
                value,
                contains_fragment,
                namespace,
            } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                let parent = resolved_element(
                    root,
                    parent_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let marker = resolved_element(
                    root,
                    marker_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                operations.push(EmitOperation::Insert {
                    parent,
                    value: Some(lower_value(value, value_temporaries)),
                    before: Some(marker),
                    namespace,
                    helper: RuntimeHelper::Insert,
                    create_helper: create_element_helper(namespace),
                    fragment_helper: contains_fragment.then_some(RuntimeHelper::Fragment),
                    origin,
                });
            }
            TemplateBinding::NodeChild {
                parent_path,
                marker_path,
                origin,
                component,
                contains_fragment,
                namespace,
            } => {
                let Some(span) = origin.primary_span else {
                    return Err(DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-COMPONENT-ORIGIN",
                        "nested component JSX requires a source origin",
                        GuaranteeClass::Internal,
                    )]));
                };
                let target = if component {
                    Some(
                        component_targets
                            .get(&(span.start(), span.end()))
                            .copied()
                            .ok_or_else(|| {
                                DiagnosticBundle::new(vec![lower_error(
                                    "FICT-EMIT-COMPONENT-PLAN",
                                    "nested component JSX has no recursive component plan",
                                    GuaranteeClass::Internal,
                                )])
                            })?,
                    )
                } else {
                    None
                };
                let parent = resolved_element(
                    root,
                    parent_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let marker = resolved_element(
                    root,
                    marker_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                operations.push(EmitOperation::Insert {
                    parent,
                    value: target.map(EmitValueRef::Temporary),
                    before: Some(marker),
                    namespace,
                    helper: RuntimeHelper::Insert,
                    create_helper: create_element_helper(namespace),
                    fragment_helper: (target.is_none() && contains_fragment)
                        .then_some(RuntimeHelper::Fragment),
                    origin,
                });
            }
            TemplateBinding::Conditional {
                parent_path,
                start_path,
                end_path,
                value,
                kind,
                contains_fragment,
                namespace,
            } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                let parent = resolved_element(
                    root,
                    parent_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let start = resolved_element(
                    root,
                    start_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let end = resolved_element(
                    root,
                    end_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let target = allocate_temporary(
                    temporaries,
                    temporary_names,
                    format!("__fict_cond{}", value.index()),
                    origin,
                );
                operations.push(EmitOperation::Conditional {
                    target,
                    source: lower_value(value, value_temporaries),
                    kind,
                    parent,
                    start,
                    end,
                    namespace,
                    helper: RuntimeHelper::Conditional,
                    create_helper: create_element_helper(namespace),
                    cleanup_helper: RuntimeHelper::OnDestroy,
                    fragment_helper: contains_fragment.then_some(RuntimeHelper::Fragment),
                    cleanup,
                    origin,
                });
            }
            TemplateBinding::KeyedList {
                parent_path,
                start_path,
                end_path,
                value,
                list,
                map_dispatch,
                namespace,
            } => {
                let origin = hir.functions[function_id.as_usize()].values[value.as_usize()].origin;
                let parent = resolved_element(
                    root,
                    parent_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let start = resolved_element(
                    root,
                    start_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let end = resolved_element(
                    root,
                    end_path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let target = allocate_temporary(
                    temporaries,
                    temporary_names,
                    format!("__fict_list{}", value.index()),
                    origin,
                );
                let render_key = temporary_names.allocate("__fict_key");
                operations.push(EmitOperation::KeyedChild {
                    target,
                    source_result: value,
                    items: list.items,
                    optional: list.optional,
                    key: list.key,
                    key_source: list.key_source,
                    key_alias_initializer: list.key_alias_initializer,
                    row_memo: (list.reactive_row_local.is_some() && !list.row_local_is_accessor)
                        .then_some(RuntimeHelper::Memo),
                    render: list.callback,
                    render_key,
                    item_references: list.item_references,
                    index_references: list.index_references,
                    needs_index: list.needs_index,
                    map_dispatch,
                    parent,
                    start,
                    end,
                    namespace,
                    helper: RuntimeHelper::KeyedList,
                    cleanup_helper: RuntimeHelper::OnDestroy,
                    cleanup,
                    origin,
                });
            }
            TemplateBinding::Event {
                path,
                event,
                handler,
                options,
                resumable_explicit,
            } => {
                let origin =
                    hir.functions[function_id.as_usize()].values[handler.as_usize()].origin;
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                let delegated = options.is_empty() && DELEGATED_EVENTS.contains(&event.as_str());
                operations.push(EmitOperation::BindEvent {
                    element,
                    event,
                    handler: lower_value(handler, value_temporaries),
                    options,
                    resumable_explicit,
                    delegated,
                    helper: if delegated {
                        RuntimeHelper::AddEventListener
                    } else {
                        RuntimeHelper::BindEvent
                    },
                    cleanup_helper: (!delegated).then_some(RuntimeHelper::OnDestroy),
                    cleanup,
                    origin,
                });
            }
            TemplateBinding::Ref { path, reference } => {
                let origin =
                    hir.functions[function_id.as_usize()].values[reference.as_usize()].origin;
                let element = resolved_element(
                    root,
                    path,
                    &mut resolved,
                    temporaries,
                    temporary_names,
                    operations,
                    origin,
                );
                operations.push(EmitOperation::BindRef {
                    element,
                    reference: lower_value(reference, value_temporaries),
                    helper: RuntimeHelper::BindRef,
                    cleanup,
                    origin,
                });
            }
        }
    }
    Ok(())
}
#[allow(clippy::too_many_arguments)]
fn register_component_nodes(
    hir: &HirFile,
    function_id: FunctionId,
    node: &JsxNode,
    root_result: Option<ValueId>,
    temporaries: &mut Vec<EmitTemporary>,
    temporary_names: &mut NameAllocator,
    value_temporaries: &mut BTreeMap<ValueId, EmitTemporaryId>,
    operations: &mut Vec<EmitOperation>,
    component_targets: &mut BTreeMap<(u32, u32), EmitTemporaryId>,
    jsx_getters: &jsx_consumers::JsxGetterFacts,
) -> Result<(), DiagnosticBundle> {
    match node {
        JsxNode::Element(element) => {
            if !matches!(element.name, JsxElementName::Intrinsic(_)) {
                let target = lower_component_operation(
                    hir,
                    function_id,
                    element,
                    root_result,
                    temporaries,
                    temporary_names,
                    value_temporaries,
                    operations,
                    jsx_getters,
                )?;
                let Some(span) = element.origin.primary_span else {
                    return Err(DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-COMPONENT-ORIGIN",
                        "component JSX requires a source origin",
                        GuaranteeClass::Internal,
                    )]));
                };
                if component_targets
                    .insert((span.start(), span.end()), target)
                    .is_some()
                {
                    return Err(DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-COMPONENT-ORIGIN",
                        "component JSX source origins must be unique",
                        GuaranteeClass::Internal,
                    )]));
                }
            } else if root_result.is_some() {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-COMPONENT-ROOT",
                    "only a component JSX root can own the component result",
                    GuaranteeClass::Internal,
                )]));
            }
            for attribute in &element.attributes {
                if let JsxAttribute::Named {
                    value: JsxAttributeValue::Node(node),
                    ..
                } = attribute
                {
                    register_component_nodes(
                        hir,
                        function_id,
                        node,
                        None,
                        temporaries,
                        temporary_names,
                        value_temporaries,
                        operations,
                        component_targets,
                        jsx_getters,
                    )?;
                }
            }
            for child in &element.children {
                if let JsxChild::Node(node) = child {
                    register_component_nodes(
                        hir,
                        function_id,
                        node,
                        None,
                        temporaries,
                        temporary_names,
                        value_temporaries,
                        operations,
                        component_targets,
                        jsx_getters,
                    )?;
                }
            }
        }
        JsxNode::Fragment { children, .. } => {
            if root_result.is_some() {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-COMPONENT-ROOT",
                    "a fragment root cannot own a component result",
                    GuaranteeClass::Internal,
                )]));
            }
            for child in children {
                if let JsxChild::Node(node) = child {
                    register_component_nodes(
                        hir,
                        function_id,
                        node,
                        None,
                        temporaries,
                        temporary_names,
                        value_temporaries,
                        operations,
                        component_targets,
                        jsx_getters,
                    )?;
                }
            }
        }
    }
    Ok(())
}
#[allow(clippy::too_many_arguments)]
fn lower_component_operation(
    hir: &HirFile,
    function_id: FunctionId,
    element: &fict_hir::JsxElement,
    source_result: Option<ValueId>,
    temporaries: &mut Vec<EmitTemporary>,
    temporary_names: &mut NameAllocator,
    value_temporaries: &mut BTreeMap<ValueId, EmitTemporaryId>,
    operations: &mut Vec<EmitOperation>,
    jsx_getters: &jsx_consumers::JsxGetterFacts,
) -> Result<EmitTemporaryId, DiagnosticBundle> {
    let function = &hir.functions[function_id.as_usize()];
    let resettable_boundary = is_runtime_resettable_boundary(hir, &element.name);
    let component = match &element.name {
        JsxElementName::Component(binding) => ComponentTarget::Binding(*binding),
        JsxElementName::Member { root, properties } => ComponentTarget::Member {
            root: *root,
            properties: properties.clone(),
        },
        JsxElementName::Dynamic(value) => {
            ComponentTarget::Dynamic(lower_value(*value, value_temporaries))
        }
        JsxElementName::Intrinsic(_) => unreachable!("intrinsic handled by template lowering"),
    };
    let mut props = Vec::new();
    for attribute in &element.attributes {
        match attribute {
            JsxAttribute::Named { name, value, .. } => {
                let (value, mut getter, mut non_reactive) = match value {
                    JsxAttributeValue::ImplicitTrue => (
                        EmitValueRef::Literal(fict_hir::LiteralValue::Boolean(true)),
                        false,
                        false,
                    ),
                    JsxAttributeValue::Text(value) => (
                        EmitValueRef::Literal(fict_hir::LiteralValue::String(value.clone())),
                        false,
                        false,
                    ),
                    JsxAttributeValue::Expression {
                        value,
                        function_like,
                        ..
                    } => (
                        lower_value(*value, value_temporaries),
                        name != "key"
                            && !function_like
                            && jsx_getters.value_needs_getter(hir, function, *value),
                        *function_like,
                    ),
                    JsxAttributeValue::Node(node) => {
                        props.push(ComponentProp::Node {
                            name: name.clone(),
                            origin: node.origin(),
                        });
                        continue;
                    }
                };
                if name == "key" {
                    getter = false;
                    non_reactive = false;
                }
                let reactive_function = resettable_boundary && name == "resetKeys" && non_reactive;
                if reactive_function {
                    getter = false;
                    non_reactive = false;
                }
                props.push(ComponentProp::Named {
                    name: name.clone(),
                    value,
                    getter,
                    non_reactive,
                    reactive_function,
                });
            }
            JsxAttribute::Spread { value, getter, .. } => {
                props.push(ComponentProp::Spread {
                    value: lower_value(*value, value_temporaries),
                    getter: *getter || jsx_getters.value_needs_getter(hir, function, *value),
                });
            }
        }
    }
    let mut children = Vec::new();
    for child in &element.children {
        let child = match child {
            JsxChild::Text { value, .. } => ComponentChild::Value {
                value: EmitValueRef::Literal(fict_hir::LiteralValue::String(value.clone())),
                getter: false,
                non_reactive: false,
            },
            JsxChild::Expression {
                value,
                function_like,
                ..
            } => ComponentChild::Value {
                value: lower_value(*value, value_temporaries),
                getter: !function_like && jsx_getters.value_needs_getter(hir, function, *value),
                non_reactive: *function_like,
            },
            JsxChild::Spread { value, .. } => ComponentChild::Value {
                value: lower_value(*value, value_temporaries),
                getter: jsx_getters.value_needs_getter(hir, function, *value),
                non_reactive: false,
            },
            JsxChild::Node(node) => ComponentChild::Node(node.origin()),
        };
        children.push(child);
    }
    let preferred = source_result.map_or_else(
        || "__fict_component".to_owned(),
        |result| format!("__fict_component{}", result.index()),
    );
    let target = allocate_temporary(temporaries, temporary_names, preferred, element.origin);
    if let Some(result) = source_result {
        value_temporaries.insert(result, target);
    }
    // VNode component identity (type/key) may itself be reactive. Codegen
    // retains this helper only when an identity or nested child needs it.
    let vnode_reactive_helper = Some(RuntimeHelper::ReactiveGetter);
    operations.push(EmitOperation::InvokeComponent {
        target,
        component,
        prop_helper: props
            .iter()
            .any(|prop| {
                matches!(
                    prop,
                    ComponentProp::Named { getter: true, .. }
                        | ComponentProp::Spread { getter: true, .. }
                )
            })
            .then_some(RuntimeHelper::PropGetter),
        children_helper: children
            .iter()
            .any(|child| matches!(child, ComponentChild::Value { getter: true, .. }))
            .then_some(RuntimeHelper::Prop),
        merge_helper: props
            .iter()
            .any(|prop| matches!(prop, ComponentProp::Spread { .. }))
            .then_some(RuntimeHelper::MergeProps),
        non_reactive_helper: (props.iter().any(|prop| {
            matches!(
                prop,
                ComponentProp::Named {
                    non_reactive: true,
                    ..
                }
            )
        }) || children.iter().any(|child| {
            matches!(
                child,
                ComponentChild::Value {
                    non_reactive: true,
                    ..
                }
            )
        }))
        .then_some(RuntimeHelper::NonReactive),
        reactive_function_helper: props
            .iter()
            .any(|prop| {
                matches!(
                    prop,
                    ComponentProp::Named {
                        reactive_function: true,
                        ..
                    }
                )
            })
            .then_some(RuntimeHelper::ReactiveGetter),
        vnode_reactive_helper,
        fragment_helper: element
            .contains_fragment()
            .then_some(RuntimeHelper::Fragment),
        props,
        children,
        origin: element.origin,
    });
    Ok(target)
}
fn is_runtime_resettable_boundary(hir: &HirFile, name: &JsxElementName) -> bool {
    match name {
        JsxElementName::Component(binding) => hir
            .bindings
            .get(binding.as_usize())
            .and_then(|binding| binding.import.as_ref())
            .is_some_and(|import| {
                matches!(import.source.as_str(), "fict" | "@fictjs/runtime")
                    && matches!(
                        &import.imported,
                        ImportedName::Named(name)
                            if matches!(name.as_str(), "ErrorBoundary" | "Suspense")
                    )
            }),
        JsxElementName::Member { root, properties } => hir
            .bindings
            .get(root.as_usize())
            .and_then(|binding| binding.import.as_ref())
            .is_some_and(|import| {
                matches!(import.source.as_str(), "fict" | "@fictjs/runtime")
                    && matches!(
                        import.imported,
                        ImportedName::Namespace | ImportedName::ImportEquals
                    )
                    && matches!(properties.as_slice(), [name] if matches!(name.as_str(), "ErrorBoundary" | "Suspense"))
            }),
        JsxElementName::Intrinsic(_) | JsxElementName::Dynamic(_) => false,
    }
}
#[cfg(test)]
fn serialize_template(root: &JsxNode) -> Result<SerializedTemplate, DiagnosticBundle> {
    serialize_template_with_lists(root, &BTreeMap::new())
}
fn serialize_template_with_lists(
    root: &JsxNode,
    trusted_lists: &BTreeMap<ValueId, bool>,
) -> Result<SerializedTemplate, DiagnosticBundle> {
    let namespace = match root {
        JsxNode::Element(element) => match &element.name {
            JsxElementName::Intrinsic(name) => resolve_element_namespace(name, None, true),
            _ => DomNamespace::Html,
        },
        JsxNode::Fragment { .. } => DomNamespace::Html,
    };
    let mut html = JavaScriptString::default();
    let mut bindings = Vec::new();
    serialize_node(
        root,
        None,
        true,
        &mut Vec::new(),
        &mut html,
        &mut bindings,
        trusted_lists,
    )?;
    if html.is_empty() {
        html.push_str("<!---->");
    }
    Ok(SerializedTemplate {
        html,
        namespace,
        force_fragment: matches!(root, JsxNode::Fragment { .. }),
        bindings,
    })
}
fn serialize_node(
    node: &JsxNode,
    parent_namespace: Option<DomNamespace>,
    allow_standalone: bool,
    path: &mut Vec<u32>,
    html: &mut JavaScriptString,
    bindings: &mut Vec<TemplateBinding>,
    trusted_lists: &BTreeMap<ValueId, bool>,
) -> Result<u32, DiagnosticBundle> {
    match node {
        JsxNode::Fragment { children, .. } => serialize_children(
            children,
            path,
            html,
            bindings,
            None,
            parent_namespace.unwrap_or(DomNamespace::Html),
            parent_namespace.unwrap_or(DomNamespace::Html),
            trusted_lists,
        ),
        JsxNode::Element(element) => {
            let JsxElementName::Intrinsic(tag) = &element.name else {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-COMPONENT-STAGE",
                    "component/dynamic JSX requires the component lowering phase",
                    GuaranteeClass::Unsupported,
                )]));
            };
            let element_namespace =
                resolve_element_namespace(tag, parent_namespace, allow_standalone);
            let child_namespace =
                resolve_child_namespace(tag, element_namespace, &element.attributes);
            let custom_element = is_custom_element(tag, element_namespace, &element.attributes);
            let has_authored_children = element.children.iter().any(renderable_child);
            let children_attribute = element.attributes.iter().rev().find_map(|attribute| {
                let JsxAttribute::Named {
                    name,
                    value,
                    origin,
                } = attribute
                else {
                    return None;
                };
                (name == "children").then(|| (value.clone(), *origin))
            });
            let final_attributes: BTreeMap<_, _> = element
                .attributes
                .iter()
                .enumerate()
                .filter_map(|(index, attribute)| match attribute {
                    JsxAttribute::Named { name, .. } => Some((
                        normalize_attribute_name(tag, name, element_namespace),
                        index,
                    )),
                    JsxAttribute::Spread { .. } => None,
                })
                .collect();
            if !valid_markup_name(tag) {
                return Err(DiagnosticBundle::new(vec![lower_error(
                    "FICT-EMIT-TAG",
                    "intrinsic JSX tag contains unsafe markup characters",
                    GuaranteeClass::Unsupported,
                )]));
            }
            html.push('<');
            html.push_str(tag);
            let mut seen_spread = false;
            for (attribute_index, attribute) in element.attributes.iter().enumerate() {
                match attribute {
                    JsxAttribute::Named {
                        name,
                        value,
                        origin,
                    } => {
                        let name = normalize_attribute_name(tag, name, element_namespace);
                        if !valid_markup_name(&name) {
                            return Err(DiagnosticBundle::new(vec![lower_error(
                                "FICT-EMIT-ATTRIBUTE",
                                "JSX attribute contains unsafe markup characters",
                                GuaranteeClass::Unsupported,
                            )]));
                        }
                        if name == "key" {
                            if let JsxAttributeValue::Expression { value, .. } = value {
                                bindings.push(TemplateBinding::Evaluate { value: *value });
                            }
                            continue;
                        }
                        if name == "children" {
                            continue;
                        }
                        if final_attributes.get(&name) != Some(&attribute_index) {
                            if let JsxAttributeValue::Expression { value, .. } = value {
                                bindings.push(TemplateBinding::Evaluate { value: *value });
                            }
                            continue;
                        }
                        if name == "dangerouslySetInnerHTML" && has_authored_children {
                            return Err(DiagnosticBundle::new(vec![lower_error(
                                "FICT-J004",
                                "dangerouslySetInnerHTML cannot be used with JSX children",
                                GuaranteeClass::Unsupported,
                            )]));
                        }
                        let binding = dom_binding_plan(
                            &name,
                            tag,
                            element_namespace,
                            custom_element,
                            &element.attributes,
                        );
                        match value {
                            JsxAttributeValue::ImplicitTrue => {
                                if seen_spread || binding.force {
                                    bindings.push(TemplateBinding::StaticAttribute {
                                        path: path.clone(),
                                        kind: binding.kind,
                                        value: fict_hir::LiteralValue::Boolean(true),
                                        origin: *origin,
                                    });
                                } else {
                                    html.push(' ');
                                    html.push_str(&name);
                                    let lower = name.to_ascii_lowercase();
                                    if matches!(
                                        lower.as_str(),
                                        "draggable" | "contenteditable" | "spellcheck"
                                    ) || lower.starts_with("aria-")
                                        || lower.starts_with("data-")
                                    {
                                        html.push_str("=\"true\"");
                                    }
                                }
                            }
                            JsxAttributeValue::Text(value) => {
                                if seen_spread || binding.force {
                                    bindings.push(TemplateBinding::StaticAttribute {
                                        path: path.clone(),
                                        kind: binding.kind,
                                        value: fict_hir::LiteralValue::String(value.clone()),
                                        origin: *origin,
                                    });
                                } else {
                                    html.push(' ');
                                    html.push_str(&name);
                                    html.push_str("=\"");
                                    escape_attribute(value, html);
                                    html.push('"');
                                }
                            }
                            JsxAttributeValue::Expression { value, .. } => {
                                if name == "ref" {
                                    bindings.push(TemplateBinding::Ref {
                                        path: path.clone(),
                                        reference: *value,
                                    });
                                } else if let Some((event, resumable_explicit, options)) =
                                    parse_event_attribute(&name)
                                {
                                    bindings.push(TemplateBinding::Event {
                                        path: path.clone(),
                                        event,
                                        handler: *value,
                                        options,
                                        resumable_explicit,
                                    });
                                } else {
                                    bindings.push(TemplateBinding::Attribute {
                                        path: path.clone(),
                                        kind: binding.kind,
                                        value: *value,
                                    });
                                }
                            }
                            JsxAttributeValue::Node(_) => {
                                return Err(DiagnosticBundle::new(vec![lower_error(
                                    "FICT-EMIT-ATTRIBUTE-NODE",
                                    "JSX node-valued attributes require component lowering",
                                    GuaranteeClass::Unsupported,
                                )]));
                            }
                        }
                    }
                    JsxAttribute::Spread { value, .. } => {
                        seen_spread = true;
                        bindings.push(TemplateBinding::Spread {
                            path: path.clone(),
                            value: *value,
                            namespace: element_namespace,
                            skip_children: has_authored_children || children_attribute.is_some(),
                            excluded: spread_exclusions(
                                tag,
                                element_namespace,
                                &element.attributes,
                                attribute_index,
                            ),
                        });
                    }
                }
            }
            html.push('>');
            let attribute_child = (!has_authored_children)
                .then(|| children_attribute.as_ref().and_then(attribute_as_child))
                .flatten();
            let selected_children = if has_authored_children {
                element.children.as_slice()
            } else {
                attribute_child.as_slice()
            };
            if is_html_void_element(tag, element_namespace) {
                if selected_children.iter().any(renderable_child) {
                    return Err(DiagnosticBundle::new(vec![lower_error(
                        "FICT-EMIT-VOID-CHILD",
                        "HTML void elements cannot contain JSX children",
                        GuaranteeClass::Unsupported,
                    )]));
                }
            } else {
                let bind_text_content = binds_element_text_content(tag, element_namespace)
                    && (children_attribute.is_some()
                        || selected_children
                            .iter()
                            .any(|child| !matches!(child, JsxChild::Text { .. })));
                if bind_text_content {
                    let segments = text_content_segments(selected_children);
                    if !segments.is_empty() {
                        bindings.push(TemplateBinding::TextContent {
                            path: path.clone(),
                            segments,
                        });
                    }
                } else {
                    serialize_children(
                        selected_children,
                        path,
                        html,
                        bindings,
                        Some(tag),
                        element_namespace,
                        child_namespace,
                        trusted_lists,
                    )?;
                }
                html.push_str("</");
                html.push_str(tag);
                html.push('>');
            }
            Ok(1)
        }
    }
}
// Merge props in JSX order when a spread can replace explicit children or
// drop an override, as in `<a class="link" {...extra} />` losing `extra.class`.
fn requires_vnode(node: &JsxNode, reactive: &impl Fn(ValueId) -> bool) -> bool {
    let children = match node {
        JsxNode::Element(element) => {
            if matches!(element.name, JsxElementName::Intrinsic(_)) {
                let mut spread_follows = false;
                let mut may_omit_key = false;
                let explicit_children = !element.children.iter().any(renderable_child);
                for attribute in element.attributes.iter().rev() {
                    match attribute {
                        JsxAttribute::Spread {
                            getter,
                            value,
                            stable_props,
                            ..
                        } => {
                            spread_follows = true;
                            may_omit_key |= !stable_props && (*getter || reactive(*value));
                        }
                        JsxAttribute::Named { name, value, .. } => {
                            let live = matches!(value, JsxAttributeValue::Expression { value, .. } if reactive(*value));
                            if (live && (name == "key" || spread_follows))
                                || (may_omit_key && name != "key")
                                || (spread_follows && name == "children" && explicit_children)
                            {
                                return true;
                            }
                        }
                    }
                }
            }
            if element.attributes.iter().any(|attribute| matches!(attribute, JsxAttribute::Named {value: JsxAttributeValue::Node(node), ..} if requires_vnode(node, reactive))) {
                return true;
            }
            &element.children
        }
        JsxNode::Fragment { children, .. } => children,
    };
    children
        .iter()
        .any(|child| matches!(child, JsxChild::Node(node) if requires_vnode(node, reactive)))
}

fn attribute_as_child((value, origin): &(JsxAttributeValue, Origin)) -> Option<JsxChild> {
    match value {
        JsxAttributeValue::ImplicitTrue => None,
        JsxAttributeValue::Text(value) => Some(JsxChild::Text {
            value: value.clone(),
            origin: *origin,
        }),
        JsxAttributeValue::Expression {
            value,
            function_like,
            contains_fragment,
        } => Some(JsxChild::Expression {
            value: *value,
            kind: JsxExpressionKind::Value,
            contains_fragment: *contains_fragment,
            function_like: *function_like,
            list: None,
            embedded_nodes: Vec::new(),
            origin: *origin,
        }),
        JsxAttributeValue::Node(node) => Some(JsxChild::Node(node.clone())),
    }
}
fn binds_element_text_content(tag: &str, namespace: DomNamespace) -> bool {
    namespace == DomNamespace::Html
        && matches!(
            tag.to_ascii_lowercase().as_str(),
            "script" | "style" | "textarea" | "title"
        )
}
fn text_content_segments(children: &[JsxChild]) -> Vec<TemplateTextSegment> {
    children
        .iter()
        .map(|child| match child {
            JsxChild::Text { value, .. } => TemplateTextSegment::Literal(value.clone()),
            JsxChild::Expression { value, .. } | JsxChild::Spread { value, .. } => {
                TemplateTextSegment::Value(*value)
            }
            JsxChild::Node(node) => TemplateTextSegment::Node(node.origin()),
        })
        .collect()
}
#[allow(clippy::too_many_arguments)]
fn serialize_children(
    children: &[JsxChild],
    parent_path: &mut Vec<u32>,
    html: &mut JavaScriptString,
    bindings: &mut Vec<TemplateBinding>,
    parent_tag: Option<&str>,
    parent_element_namespace: DomNamespace,
    child_namespace: DomNamespace,
    trusted_lists: &BTreeMap<ValueId, bool>,
) -> Result<u32, DiagnosticBundle> {
    // Fragments have no DOM node. Flatten them before assigning paths so the
    // sibling index, adjacent text run and implicit table wrappers all span
    // fragment boundaries. Borrow children instead of cloning their subtrees.
    let mut flattened = Vec::new();
    let mut pending: Vec<_> = children.iter().rev().collect();
    while let Some(child) = pending.pop() {
        if let JsxChild::Node(node) = child
            && let JsxNode::Fragment { children, .. } = node.as_ref()
        {
            pending.extend(children.iter().rev());
        } else {
            flattened.push(child);
        }
    }
    let children = flattened;
    let mut child_index = 0_u32;
    let mut source_index = 0_usize;
    let mut previous_static_text = false;
    while source_index < children.len() {
        let child = children[source_index];
        match child {
            JsxChild::Text { value, .. } => {
                if !value.is_empty() {
                    push_static_child_text(parent_tag, parent_element_namespace, value, html)?;
                    if !previous_static_text {
                        child_index += 1;
                    }
                    previous_static_text = true;
                }
            }
            JsxChild::Expression {
                value,
                kind,
                contains_fragment,
                ..
            } if matches!(
                kind,
                JsxExpressionKind::Conditional | JsxExpressionKind::LogicalAnd
            ) =>
            {
                previous_static_text = false;
                html.push_str("<!----><!---->");
                let mut start_path = parent_path.clone();
                start_path.push(child_index);
                let mut end_path = parent_path.clone();
                end_path.push(child_index + 1);
                bindings.push(TemplateBinding::Conditional {
                    parent_path: parent_path.clone(),
                    start_path,
                    end_path,
                    value: *value,
                    kind: match kind {
                        JsxExpressionKind::Conditional => ConditionalKind::Ternary,
                        JsxExpressionKind::LogicalAnd => ConditionalKind::LogicalAnd,
                        JsxExpressionKind::Value => unreachable!(),
                    },
                    contains_fragment: *contains_fragment,
                    namespace: child_namespace,
                });
                child_index += 2;
            }
            JsxChild::Expression {
                value,
                list: Some(list),
                ..
            } if trusted_lists.contains_key(value) => {
                previous_static_text = false;
                html.push_str("<!----><!---->");
                let mut start_path = parent_path.clone();
                start_path.push(child_index);
                let mut end_path = parent_path.clone();
                end_path.push(child_index + 1);
                bindings.push(TemplateBinding::KeyedList {
                    parent_path: parent_path.clone(),
                    start_path,
                    end_path,
                    value: *value,
                    list: list.clone(),
                    map_dispatch: trusted_lists[value],
                    namespace: child_namespace,
                });
                child_index += 2;
            }
            JsxChild::Expression { value, .. } | JsxChild::Spread { value, .. } => {
                previous_static_text = false;
                html.push_str("<!---->");
                let mut marker_path = parent_path.clone();
                marker_path.push(child_index);
                bindings.push(TemplateBinding::Child {
                    parent_path: parent_path.clone(),
                    marker_path,
                    value: *value,
                    contains_fragment: matches!(
                        child,
                        JsxChild::Expression {
                            contains_fragment: true,
                            ..
                        }
                    ),
                    namespace: child_namespace,
                });
                child_index += 1;
            }
            JsxChild::Node(node) => {
                previous_static_text = false;
                let component = matches!(node.as_ref(), JsxNode::Element(element) if !matches!(element.name, JsxElementName::Intrinsic(_)));
                // Some server HTML parsers tokenize SVG title/style contents as HTML
                // raw text. Build these nodes through the namespace-aware DOM path
                // so their text, child elements, and range markers survive parsing.
                let svg_text_host = child_namespace == DomNamespace::Svg
                    && matches!(node.as_ref(), JsxNode::Element(element) if matches!(&element.name, JsxElementName::Intrinsic(tag) if matches!(tag.as_str(), "title" | "style")));
                let runtime_node =
                    child_namespace == DomNamespace::Parent || component || svg_text_host;
                if runtime_node {
                    html.push_str("<!---->");
                    let mut marker_path = parent_path.clone();
                    marker_path.push(child_index);
                    bindings.push(TemplateBinding::NodeChild {
                        parent_path: parent_path.clone(),
                        marker_path,
                        origin: node.origin(),
                        component,
                        contains_fragment: node.contains_fragment(),
                        namespace: child_namespace,
                    });
                    child_index += 1;
                    source_index += 1;
                    continue;
                }
                if is_implicit_table_child(parent_tag, parent_element_namespace, child, "tr") {
                    parent_path.push(child_index);
                    html.push_str("<tbody>");
                    let mut row_index = 0_u32;
                    while source_index < children.len()
                        && is_implicit_table_child(
                            parent_tag,
                            parent_element_namespace,
                            children[source_index],
                            "tr",
                        )
                    {
                        let JsxChild::Node(row) = children[source_index] else {
                            unreachable!("table child predicate requires a JSX node")
                        };
                        parent_path.push(row_index);
                        serialize_node(
                            row,
                            Some(child_namespace),
                            false,
                            parent_path,
                            html,
                            bindings,
                            trusted_lists,
                        )?;
                        parent_path.pop();
                        row_index += 1;
                        source_index += 1;
                    }
                    html.push_str("</tbody>");
                    parent_path.pop();
                    child_index += 1;
                    continue;
                }
                if is_implicit_table_child(parent_tag, parent_element_namespace, child, "col") {
                    parent_path.push(child_index);
                    html.push_str("<colgroup>");
                    let mut column_index = 0_u32;
                    while source_index < children.len()
                        && is_implicit_table_child(
                            parent_tag,
                            parent_element_namespace,
                            children[source_index],
                            "col",
                        )
                    {
                        let JsxChild::Node(column) = children[source_index] else {
                            unreachable!("table child predicate requires a JSX node")
                        };
                        parent_path.push(column_index);
                        serialize_node(
                            column,
                            Some(child_namespace),
                            false,
                            parent_path,
                            html,
                            bindings,
                            trusted_lists,
                        )?;
                        parent_path.pop();
                        column_index += 1;
                        source_index += 1;
                    }
                    html.push_str("</colgroup>");
                    parent_path.pop();
                    child_index += 1;
                    continue;
                }
                parent_path.push(child_index);
                let node_count = serialize_node(
                    node,
                    Some(child_namespace),
                    false,
                    parent_path,
                    html,
                    bindings,
                    trusted_lists,
                )?;
                parent_path.pop();
                child_index += node_count;
            }
        }
        source_index += 1;
    }
    Ok(child_index)
}
fn push_static_child_text(
    parent_tag: Option<&str>,
    namespace: DomNamespace,
    value: &JavaScriptString,
    html: &mut JavaScriptString,
) -> Result<(), DiagnosticBundle> {
    let raw_tag = parent_tag.filter(|tag| {
        namespace == DomNamespace::Html
            && matches!(tag.to_ascii_lowercase().as_str(), "script" | "style")
    });
    if let Some(tag) = raw_tag {
        if exact_string_contains_ascii_case_insensitive(value, &format!("</{tag}")) {
            return Err(DiagnosticBundle::new(vec![lower_error(
                "FICT-EMIT-RAWTEXT",
                "static raw-text content cannot contain its closing tag",
                GuaranteeClass::Unsupported,
            )]));
        }
        html.push_javascript_string(value);
    } else {
        escape_text(value, html);
    }
    Ok(())
}
fn resolve_element_namespace(
    tag: &str,
    parent: Option<DomNamespace>,
    allow_standalone: bool,
) -> DomNamespace {
    let tag = tag.to_ascii_lowercase();
    match parent {
        None | Some(DomNamespace::Html) => {
            if tag == "svg" {
                DomNamespace::Svg
            } else if tag == "math" {
                DomNamespace::MathMl
            } else if parent.is_none() && allow_standalone && is_standalone_svg_tag(&tag) {
                DomNamespace::Svg
            } else if parent.is_none() && allow_standalone && is_standalone_mathml_tag(&tag) {
                DomNamespace::MathMl
            } else {
                DomNamespace::Html
            }
        }
        Some(DomNamespace::Svg) => DomNamespace::Svg,
        Some(DomNamespace::MathMl) => DomNamespace::MathMl,
        Some(DomNamespace::MathMlTextIntegration) => {
            if tag == "svg" {
                DomNamespace::Svg
            } else if tag == "math" || matches!(tag.as_str(), "mglyph" | "malignmark") {
                DomNamespace::MathMl
            } else {
                DomNamespace::Html
            }
        }
        Some(DomNamespace::MathMlAnnotationXml) => {
            if tag == "svg" {
                DomNamespace::Svg
            } else {
                DomNamespace::MathMl
            }
        }
        Some(DomNamespace::Parent) => DomNamespace::Parent,
    }
}
fn resolve_child_namespace(
    tag: &str,
    element_namespace: DomNamespace,
    attributes: &[JsxAttribute],
) -> DomNamespace {
    let tag = tag.to_ascii_lowercase();
    if element_namespace == DomNamespace::Svg
        && matches!(tag.as_str(), "foreignobject" | "title" | "desc")
    {
        return DomNamespace::Html;
    }
    if element_namespace == DomNamespace::MathMl && tag == "annotation-xml" {
        return match annotation_xml_encoding(attributes) {
            AnnotationXmlEncoding::Html => DomNamespace::Html,
            AnnotationXmlEncoding::Other => DomNamespace::MathMlAnnotationXml,
            AnnotationXmlEncoding::Dynamic => DomNamespace::Parent,
        };
    }
    if element_namespace == DomNamespace::MathMl
        && matches!(tag.as_str(), "mi" | "mo" | "mn" | "ms" | "mtext")
    {
        return DomNamespace::MathMlTextIntegration;
    }
    element_namespace
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AnnotationXmlEncoding {
    Html,
    Other,
    Dynamic,
}
fn annotation_xml_encoding(attributes: &[JsxAttribute]) -> AnnotationXmlEncoding {
    let mut encoding = AnnotationXmlEncoding::Other;
    for attribute in attributes {
        match attribute {
            JsxAttribute::Spread { .. } => encoding = AnnotationXmlEncoding::Dynamic,
            JsxAttribute::Named { name, value, .. } if name.eq_ignore_ascii_case("encoding") => {
                encoding = match value {
                    JsxAttributeValue::Text(value)
                        if ["text/html", "application/xhtml+xml"]
                            .iter()
                            .any(|candidate| {
                                exact_string_eq_ascii_case_insensitive(value, candidate)
                            }) =>
                    {
                        AnnotationXmlEncoding::Html
                    }
                    JsxAttributeValue::Expression { .. } | JsxAttributeValue::Node(_) => {
                        AnnotationXmlEncoding::Dynamic
                    }
                    JsxAttributeValue::ImplicitTrue | JsxAttributeValue::Text(_) => {
                        AnnotationXmlEncoding::Other
                    }
                };
            }
            JsxAttribute::Named { .. } => {}
        }
    }
    encoding
}
fn normalize_attribute_name(tag: &str, name: &str, namespace: DomNamespace) -> String {
    if tag.eq_ignore_ascii_case("annotation-xml") && name.eq_ignore_ascii_case("encoding") {
        return "encoding".to_owned();
    }
    match name {
        "className" => return "class".to_owned(),
        "htmlFor" => return "for".to_owned(),
        "httpEquiv" if namespace == DomNamespace::Html => return "http-equiv".to_owned(),
        "acceptCharset" if namespace == DomNamespace::Html => return "accept-charset".to_owned(),
        _ => {}
    }
    if namespace != DomNamespace::Svg {
        return name.to_owned();
    }
    match name {
        "xmlnsXlink" => "xmlns:xlink",
        "tabIndex" => "tabindex",
        "crossOrigin" => "crossorigin",
        "strokeWidth" => "stroke-width",
        "strokeLinecap" => "stroke-linecap",
        "strokeLinejoin" => "stroke-linejoin",
        "strokeDasharray" => "stroke-dasharray",
        "strokeDashoffset" => "stroke-dashoffset",
        "strokeOpacity" => "stroke-opacity",
        "fillOpacity" => "fill-opacity",
        "fillRule" => "fill-rule",
        "clipRule" => "clip-rule",
        "transformOrigin" => "transform-origin",
        "clipPath" => "clip-path",
        "textAnchor" => "text-anchor",
        "dominantBaseline" => "dominant-baseline",
        "fontSize" => "font-size",
        "fontFamily" => "font-family",
        "fontWeight" => "font-weight",
        "xlinkHref" => "xlink:href",
        "stopColor" => "stop-color",
        "stopOpacity" => "stop-opacity",
        "markerStart" => "marker-start",
        "markerMid" => "marker-mid",
        "markerEnd" => "marker-end",
        "vectorEffect" => "vector-effect",
        "alignmentBaseline" => "alignment-baseline",
        "baselineShift" => "baseline-shift",
        "colorInterpolation" => "color-interpolation",
        "colorInterpolationFilters" => "color-interpolation-filters",
        "floodColor" => "flood-color",
        "floodOpacity" => "flood-opacity",
        "fontSizeAdjust" => "font-size-adjust",
        "fontStretch" => "font-stretch",
        "fontStyle" => "font-style",
        "fontVariant" => "font-variant",
        "imageRendering" => "image-rendering",
        "letterSpacing" => "letter-spacing",
        "lightingColor" => "lighting-color",
        "maskType" => "mask-type",
        "paintOrder" => "paint-order",
        "pointerEvents" => "pointer-events",
        "shapeRendering" => "shape-rendering",
        "strokeMiterlimit" => "stroke-miterlimit",
        "textDecoration" => "text-decoration",
        "textRendering" => "text-rendering",
        "unicodeBidi" => "unicode-bidi",
        "wordSpacing" => "word-spacing",
        "writingMode" => "writing-mode",
        _ => name,
    }
    .to_owned()
}
fn spread_exclusions(
    tag: &str,
    namespace: DomNamespace,
    attributes: &[JsxAttribute],
    spread_index: usize,
) -> Vec<String> {
    let mut excluded = BTreeSet::new();
    let custom_element = is_custom_element(tag, namespace, attributes);
    for attribute in attributes.iter().skip(spread_index + 1) {
        let JsxAttribute::Named { name, .. } = attribute else {
            continue;
        };
        let mut normalized = normalize_attribute_name(tag, name, namespace);
        if normalized.ends_with('$') && parse_event_attribute(&normalized).is_some() {
            normalized.pop();
        }
        if normalized == "key" {
            continue;
        }
        add_spread_exclusion_name(&mut excluded, &normalized);
        if normalized != name.as_str() {
            add_spread_exclusion_name(&mut excluded, name);
        }
        if let Some(property) = custom_element_property_name(&normalized, custom_element) {
            add_spread_exclusion_name(&mut excluded, &property);
        }
        if let Some((_, forced_name)) = parse_forced_binding_name(&normalized) {
            add_spread_exclusion_name(&mut excluded, forced_name);
        }
    }
    excluded.into_iter().collect()
}
fn add_spread_exclusion_name(excluded: &mut BTreeSet<String>, name: &str) {
    excluded.insert(name.to_owned());
    if matches!(name, "class" | "className") {
        excluded.insert("class".to_owned());
        excluded.insert("className".to_owned());
    }
    if matches!(name, "for" | "htmlFor") {
        excluded.insert("for".to_owned());
        excluded.insert("htmlFor".to_owned());
    }
}
fn is_implicit_table_child(
    parent_tag: Option<&str>,
    parent_namespace: DomNamespace,
    child: &JsxChild,
    expected: &str,
) -> bool {
    if parent_namespace != DomNamespace::Html
        || !parent_tag.is_some_and(|tag| tag.eq_ignore_ascii_case("table"))
    {
        return false;
    }
    matches!(
        child,
        JsxChild::Node(node)
            if matches!(
                node.as_ref(),
                JsxNode::Element(element)
                    if matches!(&element.name, JsxElementName::Intrinsic(tag) if tag.eq_ignore_ascii_case(expected))
            )
    )
}
fn renderable_child(child: &JsxChild) -> bool {
    !matches!(child, JsxChild::Text { value, .. } if value.is_empty())
}
fn is_html_void_element(tag: &str, namespace: DomNamespace) -> bool {
    namespace == DomNamespace::Html
        && matches!(
            tag.to_ascii_lowercase().as_str(),
            "area"
                | "base"
                | "br"
                | "col"
                | "embed"
                | "hr"
                | "img"
                | "input"
                | "link"
                | "meta"
                | "param"
                | "source"
                | "track"
                | "wbr"
        )
}
fn is_standalone_svg_tag(tag: &str) -> bool {
    matches!(
        tag,
        "animate"
            | "animatemotion"
            | "animatetransform"
            | "circle"
            | "clippath"
            | "defs"
            | "desc"
            | "ellipse"
            | "feblend"
            | "fecolormatrix"
            | "fecomponenttransfer"
            | "fecomposite"
            | "feconvolvematrix"
            | "fediffuselighting"
            | "fedisplacementmap"
            | "fedistantlight"
            | "fedropshadow"
            | "feflood"
            | "fefunca"
            | "fefuncb"
            | "fefuncg"
            | "fefuncr"
            | "fegaussianblur"
            | "feimage"
            | "femerge"
            | "femergenode"
            | "femorphology"
            | "feoffset"
            | "fepointlight"
            | "fespecularlighting"
            | "fespotlight"
            | "fetile"
            | "feturbulence"
            | "filter"
            | "g"
            | "image"
            | "line"
            | "lineargradient"
            | "marker"
            | "mask"
            | "metadata"
            | "mpath"
            | "path"
            | "pattern"
            | "polygon"
            | "polyline"
            | "radialgradient"
            | "rect"
            | "set"
            | "stop"
            | "switch"
            | "symbol"
            | "text"
            | "textpath"
            | "tspan"
            | "use"
            | "view"
    )
}
fn is_standalone_mathml_tag(tag: &str) -> bool {
    matches!(
        tag,
        "mi" | "mo"
            | "mn"
            | "ms"
            | "mtext"
            | "annotation"
            | "maction"
            | "maligngroup"
            | "malignmark"
            | "menclose"
            | "merror"
            | "mfenced"
            | "mfrac"
            | "mglyph"
            | "mlabeledtr"
            | "mlongdiv"
            | "mmultiscripts"
            | "mover"
            | "mpadded"
            | "mphantom"
            | "mroot"
            | "mrow"
            | "msgroup"
            | "msline"
            | "mspace"
            | "msqrt"
            | "msrow"
            | "mstack"
            | "mstyle"
            | "msub"
            | "msubsup"
            | "msup"
            | "mtable"
            | "mtd"
            | "mtr"
            | "munder"
            | "munderover"
            | "semantics"
    )
}
fn resolved_element(
    root: EmitTemporaryId,
    path: Vec<u32>,
    resolved: &mut BTreeMap<Vec<u32>, EmitTemporaryId>,
    temporaries: &mut Vec<EmitTemporary>,
    temporary_names: &mut NameAllocator,
    operations: &mut Vec<EmitOperation>,
    origin: Origin,
) -> EmitTemporaryId {
    if path.is_empty() {
        return root;
    }
    if let Some(temporary) = resolved.get(&path) {
        return *temporary;
    }
    let target = allocate_temporary(
        temporaries,
        temporary_names,
        format!("__fict_node{}", temporaries.len()),
        origin,
    );
    operations.push(EmitOperation::ResolveElement {
        root,
        path: path.clone(),
        target,
        helper: RuntimeHelper::ResolvePath,
        origin,
    });
    resolved.insert(path, target);
    target
}
#[derive(Debug)]
struct DomBindingPlan {
    kind: DomBindingKind,
    force: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ForcedBindingPrefix {
    Attribute,
    Boolean,
    Property,
}
fn parse_forced_binding_name(name: &str) -> Option<(ForcedBindingPrefix, &str)> {
    if name.len() <= 5 {
        return None;
    }
    [
        ("attr:", ForcedBindingPrefix::Attribute),
        ("bool:", ForcedBindingPrefix::Boolean),
        ("prop:", ForcedBindingPrefix::Property),
    ]
    .into_iter()
    .find_map(|(prefix, kind)| name.strip_prefix(prefix).map(|name| (kind, name)))
}
fn dom_binding_plan(
    name: &str,
    tag: &str,
    namespace: DomNamespace,
    custom_element: bool,
    attributes: &[JsxAttribute],
) -> DomBindingPlan {
    if let Some((prefix, name)) = parse_forced_binding_name(name) {
        let kind = match prefix {
            ForcedBindingPrefix::Attribute => DomBindingKind::Attribute(name.to_owned()),
            ForcedBindingPrefix::Boolean => DomBindingKind::BooleanAttribute(name.to_owned()),
            ForcedBindingPrefix::Property => DomBindingKind::Property(name.to_owned()),
        };
        return DomBindingPlan { kind, force: true };
    }
    let kind = match name {
        // Static class text lives in the template. Only a second writer can
        // share the class cache, so keep the ordinary row fast path otherwise.
        "classList"
            if attributes.iter().any(|attr| match attr {
                JsxAttribute::Spread { .. } => true,
                JsxAttribute::Named {
                    name,
                    value: JsxAttributeValue::Expression { .. },
                    ..
                } => {
                    matches!(name.as_str(), "class" | "className")
                }
                _ => false,
            }) =>
        {
            DomBindingKind::ClassList
        }
        "class" | "className" | "classList" => DomBindingKind::Class,
        "style" => DomBindingKind::Style,
        "value" if namespace == DomNamespace::Html && tag.eq_ignore_ascii_case("option") => {
            if custom_element {
                DomBindingKind::CustomElement(name.to_owned())
            } else {
                DomBindingKind::Attribute(name.to_owned())
            }
        }
        _ if is_dom_property(name) => DomBindingKind::Property(name.to_owned()),
        _ if custom_element_property_name(name, custom_element).is_some() => {
            DomBindingKind::CustomElement(name.to_owned())
        }
        _ => DomBindingKind::Attribute(name.to_owned()),
    };
    let force = matches!(
        kind,
        DomBindingKind::Property(_) | DomBindingKind::CustomElement(_)
    ) || name == "classList";
    DomBindingPlan { kind, force }
}
fn is_dom_property(name: &str) -> bool {
    matches!(
        name,
        "value"
            | "checked"
            | "selected"
            | "disabled"
            | "readOnly"
            | "multiple"
            | "muted"
            | "indeterminate"
            | "innerHTML"
            | "innerText"
            | "textContent"
            | "defaultValue"
            | "defaultChecked"
            | "defaultSelected"
            | "defaultMuted"
            | "dangerouslySetInnerHTML"
    )
}
fn is_custom_element(tag: &str, namespace: DomNamespace, attributes: &[JsxAttribute]) -> bool {
    namespace == DomNamespace::Html
        && (tag.contains('-')
            || attributes.iter().any(
                |attribute| matches!(attribute, JsxAttribute::Named { name, .. } if name == "is"),
            ))
}
fn custom_element_property_name(name: &str, custom_element: bool) -> Option<String> {
    if !custom_element
        || matches!(
            name,
            "is" | "class"
                | "className"
                | "classList"
                | "style"
                | "ref"
                | "children"
                | "dangerouslySetInnerHTML"
        )
    {
        return None;
    }
    if is_dom_property(name) {
        return Some(name.to_owned());
    }
    let mut property = String::new();
    let mut characters = name.chars().peekable();
    while let Some(character) = characters.next() {
        if character == '-'
            && let Some(next) = characters.peek()
            && next.is_ascii_lowercase()
        {
            property.push(
                characters
                    .next()
                    .expect("peeked custom property")
                    .to_ascii_uppercase(),
            );
        } else {
            property.push(character);
        }
    }
    Some(property)
}
fn create_element_helper(namespace: DomNamespace) -> RuntimeHelper {
    match namespace {
        DomNamespace::Html => RuntimeHelper::CreateElement,
        DomNamespace::Svg
        | DomNamespace::MathMl
        | DomNamespace::MathMlTextIntegration
        | DomNamespace::MathMlAnnotationXml => RuntimeHelper::CreateElementInNamespace,
        DomNamespace::Parent => RuntimeHelper::CreateElementInParentNamespace,
    }
}
fn dom_binding_helper(kind: &DomBindingKind, reactive: bool) -> RuntimeHelper {
    match (kind, reactive) {
        (DomBindingKind::Text, true) => RuntimeHelper::BindText,
        (DomBindingKind::Text, false) => RuntimeHelper::SetText,
        (DomBindingKind::TextContent, true) => RuntimeHelper::BindTextContent,
        (DomBindingKind::TextContent, false) => RuntimeHelper::SetTextContent,
        (DomBindingKind::Attribute(_), true) => RuntimeHelper::BindAttribute,
        (DomBindingKind::Attribute(_), false) => RuntimeHelper::SetAttr,
        (DomBindingKind::BooleanAttribute(_), true) => RuntimeHelper::BindBooleanAttribute,
        (DomBindingKind::BooleanAttribute(_), false) => RuntimeHelper::SetBooleanAttribute,
        (DomBindingKind::Property(_), true) => RuntimeHelper::BindProperty,
        (DomBindingKind::Property(_), false) => RuntimeHelper::SetProp,
        (DomBindingKind::CustomElement(_), true) => RuntimeHelper::BindCustomElementProp,
        (DomBindingKind::CustomElement(_), false) => RuntimeHelper::SetCustomElementProp,
        (DomBindingKind::Class | DomBindingKind::ClassList, true) => RuntimeHelper::BindClass,
        (DomBindingKind::Class | DomBindingKind::ClassList, false) => RuntimeHelper::SetClass,
        (DomBindingKind::Style, true) => RuntimeHelper::BindStyle,
        (DomBindingKind::Style, false) => RuntimeHelper::SetStyle,
        (DomBindingKind::Spread, _) => RuntimeHelper::Spread,
    }
}
fn escape_text(value: &JavaScriptString, output: &mut JavaScriptString) {
    for code_unit in value.as_code_units() {
        match *code_unit {
            0x26 => output.push_str("&amp;"),
            0x3c => output.push_str("&lt;"),
            0x3e => output.push_str("&gt;"),
            code_unit => output.push_code_unit(code_unit),
        }
    }
}
fn escape_attribute(value: &JavaScriptString, output: &mut JavaScriptString) {
    for code_unit in value.as_code_units() {
        match *code_unit {
            0x26 => output.push_str("&amp;"),
            0x22 => output.push_str("&quot;"),
            0x3c => output.push_str("&lt;"),
            0x3e => output.push_str("&gt;"),
            code_unit => output.push_code_unit(code_unit),
        }
    }
}
fn exact_string_eq_ascii_case_insensitive(value: &JavaScriptString, expected: &str) -> bool {
    value.as_code_units().len() == expected.len()
        && value
            .as_code_units()
            .iter()
            .copied()
            .zip(expected.bytes())
            .all(|(actual, expected)| {
                u8::try_from(actual).is_ok_and(|actual| actual.eq_ignore_ascii_case(&expected))
            })
}
fn exact_string_contains_ascii_case_insensitive(value: &JavaScriptString, expected: &str) -> bool {
    let expected = expected.as_bytes();
    value.as_code_units().windows(expected.len()).any(|window| {
        window
            .iter()
            .copied()
            .zip(expected)
            .all(|(actual, expected)| {
                u8::try_from(actual).is_ok_and(|actual| actual.eq_ignore_ascii_case(expected))
            })
    })
}
fn valid_markup_name(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.' | b'$')
        })
}
pub fn parse_event_attribute(attribute: &str) -> Option<(String, bool, EventOptions)> {
    let (attribute, resumable_explicit) = match attribute.strip_suffix('$') {
        Some(attribute) => (attribute, true),
        None => (attribute, false),
    };
    if let Some(event) = attribute.strip_prefix("oncapture:") {
        return (!event.is_empty()).then_some((
            event.to_ascii_lowercase(),
            resumable_explicit,
            EventOptions {
                capture: true,
                ..EventOptions::default()
            },
        ));
    }
    if let Some(event) = attribute.strip_prefix("on:") {
        return (!event.is_empty()).then_some((
            event.to_ascii_lowercase(),
            resumable_explicit,
            EventOptions::default(),
        ));
    }
    let mut event = attribute.strip_prefix("on")?.to_owned();
    if !event.chars().next().is_some_and(char::is_uppercase) {
        return None;
    }
    let mut options = EventOptions::default();
    if let Some((known, suffix)) = ["GotPointerCapture", "LostPointerCapture"]
        .into_iter()
        .find_map(|known| event.strip_prefix(known).map(|suffix| (known, suffix)))
        && let Some(parsed) = parse_event_modifier_suffixes(suffix)
    {
        event = known.to_owned();
        options = parsed;
    } else {
        loop {
            if let Some(base) = event.strip_suffix("Capture") {
                event = base.to_owned();
                options.capture = true;
                continue;
            }
            if let Some(base) = event.strip_suffix("Passive") {
                event = base.to_owned();
                options.passive = true;
                continue;
            }
            if let Some(base) = event.strip_suffix("Once") {
                event = base.to_owned();
                options.once = true;
                continue;
            }
            break;
        }
    }
    if event == "DoubleClick" {
        // React's spelling is the only handler name that is not an event name.
        event = "dblclick".to_owned();
    }
    (!event.is_empty()).then(|| (event.to_ascii_lowercase(), resumable_explicit, options))
}
fn parse_event_modifier_suffixes(mut suffix: &str) -> Option<EventOptions> {
    let mut options = EventOptions::default();
    while !suffix.is_empty() {
        if let Some(rest) = suffix.strip_prefix("Capture") {
            options.capture = true;
            suffix = rest;
        } else if let Some(rest) = suffix.strip_prefix("Passive") {
            options.passive = true;
            suffix = rest;
        } else {
            let rest = suffix.strip_prefix("Once")?;
            options.once = true;
            suffix = rest;
        }
    }
    Some(options)
}
fn creation_helper(kind: FunctionKind, macro_kind: FictMacroKind) -> RuntimeHelper {
    let scoped = matches!(
        kind,
        FunctionKind::Component | FunctionKind::Hook | FunctionKind::ReactiveScope
    );
    match (macro_kind, scoped) {
        (FictMacroKind::State, false) => RuntimeHelper::Signal,
        (FictMacroKind::State, true) => RuntimeHelper::UseSignal,
        (FictMacroKind::Memo, false) => RuntimeHelper::Memo,
        (FictMacroKind::Memo, true) => RuntimeHelper::UseMemo,
        (FictMacroKind::Async, false) => RuntimeHelper::AsyncMemo,
        (FictMacroKind::Async, true) => RuntimeHelper::UseAsyncMemo,
        (FictMacroKind::Effect, _) => unreachable!("effect has a dedicated helper"),
    }
}
fn is_runtime_helper_call(
    hir: &HirFile,
    call: &fict_hir::CallInstruction,
    helper: RuntimeHelper,
) -> bool {
    let CallHost::Binding(binding) = call.host else {
        return false;
    };
    let Some(import) = hir
        .bindings
        .get(binding.as_usize())
        .and_then(|binding| binding.import.as_ref())
    else {
        return false;
    };
    let ImportedName::Named(name) = &import.imported else {
        return false;
    };
    let spec = helper.spec();
    name == spec.export
        && [RuntimeFamily::Fict, RuntimeFamily::Runtime]
            .into_iter()
            .any(|family| import.source == spec.module_request(family))
}
fn function_value(function: &HirFunction, value: ValueId) -> Option<FunctionId> {
    match function.values.get(value.as_usize())?.kind {
        ValueKind::Function(function) => Some(function),
        _ => None,
    }
}
fn owns_hook_slots(kind: FunctionKind) -> bool {
    matches!(
        kind,
        FunctionKind::Component | FunctionKind::Hook | FunctionKind::ReactiveScope
    )
}
/// A setup statement that reads state runs in its place and again after every change.
fn statement_effect_helper(kind: FunctionKind) -> RuntimeHelper {
    if owns_hook_slots(kind) {
        RuntimeHelper::UseEffect
    } else {
        RuntimeHelper::Effect
    }
}
/// `$effect` starts once the DOM is mounted, and runs again after the DOM bindings of a change.
fn post_effect_helper(kind: FunctionKind) -> RuntimeHelper {
    if owns_hook_slots(kind) {
        RuntimeHelper::UsePostEffect
    } else {
        RuntimeHelper::PostEffect
    }
}
fn place_local(base: PlaceBase) -> Option<LocalId> {
    match base {
        PlaceBase::Local(local) => Some(local),
        PlaceBase::Ssa(name) => Some(name.local),
        PlaceBase::Global(_) | PlaceBase::Value(_) => None,
    }
}
/// Collect cross-function writes that prevent an implicit derived getter.
pub fn collect_captured_write_bindings(hir: &HirFile) -> BTreeSet<BindingId> {
    hir.functions
        .iter()
        .flat_map(|function| {
            let reassigned = reassigned_locals(function);
            function.locals.iter().filter_map(move |local| {
                (local.kind == LocalKind::Capture && reassigned.contains(&local.id))
                    .then_some(local.binding)
                    .flatten()
            })
        })
        .collect()
}
fn structured_hook_member_by_binding<'a>(
    function: &HirFunction,
    roots: &'a BTreeMap<BindingId, StructuredHookRootSite>,
    place: &fict_hir::Place,
) -> Option<(
    LocalId,
    &'a StructuredHookRootSite,
    ImportedHookPropertyMatch,
)> {
    let local = place_local(place.base)?;
    let binding = function.locals.get(local.as_usize())?.binding?;
    let root = roots.get(&binding)?;
    let property = root.shape.resolve_property(place.projections.first()?)?;
    Some((local, root, property))
}
fn imported_reactive_member(
    hir: &HirFile,
    function: &HirFunction,
    place: &fict_hir::Place,
) -> Option<(LocalId, BindingId, fict_hir::ImportedReactiveMemberMatch)> {
    let local = place_local(place.base)?;
    let binding = function.locals.get(local.as_usize())?.binding?;
    let resolved = hir
        .bindings
        .get(binding.as_usize())?
        .import
        .as_ref()?
        .resolve_reactive_member(&place.projections)?;
    Some((local, binding, resolved))
}
fn hook_direct(
    hir: &HirFile,
    local_hook_returns: &BTreeMap<BindingId, ImportedHookReturn>,
    call: &fict_hir::CallInstruction,
) -> Option<(BindingId, ImportedReactiveKind)> {
    let (binding, shape) = hook_return(hir, local_hook_returns, call)?;
    let kind = shape.direct_accessor?;
    Some((binding, kind))
}
pub(super) fn hook_return<'a>(
    hir: &'a HirFile,
    local_hook_returns: &'a BTreeMap<BindingId, ImportedHookReturn>,
    call: &fict_hir::CallInstruction,
) -> Option<(BindingId, &'a ImportedHookReturn)> {
    let CallHost::Binding(binding) = call.host else {
        return None;
    };
    if call
        .callee_reference
        .as_ref()
        .is_none_or(|place| place.projections.is_empty())
        && let Some(shape) = local_hook_returns.get(&binding)
    {
        return Some((binding, shape));
    }
    let import = hir.bindings.get(binding.as_usize())?.import.as_ref()?;
    let shape = match call.callee_reference.as_ref() {
        Some(place) if !place.projections.is_empty() => {
            import.resolve_hook_member(&place.projections)?
        }
        Some(_) | None => import.hook_return.as_ref()?,
    };
    Some((binding, shape))
}
fn hook_member(
    calls: &BTreeMap<ValueId, (BindingId, ImportedHookReturn, Origin)>,
    locals: &BTreeMap<LocalId, ValueId>,
    place: &fict_hir::Place,
) -> Option<(
    ValueId,
    Option<LocalId>,
    BindingId,
    ImportedHookPropertyMatch,
)> {
    let (call, local) = match place.base {
        PlaceBase::Value(value) => (value, None),
        PlaceBase::Local(local) => (*locals.get(&local)?, Some(local)),
        PlaceBase::Ssa(name) => (*locals.get(&name.local)?, Some(name.local)),
        PlaceBase::Global(_) => return None,
    };
    let (hook, shape, _) = calls.get(&call)?;
    if shape.direct_accessor.is_some() {
        return None;
    }
    let property = shape.resolve_property(place.projections.first()?)?;
    Some((call, local, *hook, property))
}
fn reject_hook_member_mutation(
    calls: &BTreeMap<ValueId, (BindingId, ImportedHookReturn, Origin)>,
    locals: &BTreeMap<LocalId, ValueId>,
    place: &fict_hir::Place,
) -> Result<(), DiagnosticBundle> {
    let Some((_, _, _, property)) = hook_member(calls, locals, place) else {
        return Ok(());
    };
    reject_hook_property_mutation(property, place)
}
fn reject_captured_hook_member_mutation(
    function: &HirFunction,
    roots: &BTreeMap<BindingId, StructuredHookRootSite>,
    place: &fict_hir::Place,
) -> Result<(), DiagnosticBundle> {
    let Some((_, _, property)) = structured_hook_member_by_binding(function, roots, place) else {
        return Ok(());
    };
    reject_hook_property_mutation(property, place)
}
fn reject_hook_property_mutation(
    property: ImportedHookPropertyMatch,
    place: &fict_hir::Place,
) -> Result<(), DiagnosticBundle> {
    match property.kind {
        ImportedReactiveKind::Resource | ImportedReactiveKind::Reader => Ok(()),
        ImportedReactiveKind::Store if place.projections.len() > 1 => Ok(()),
        ImportedReactiveKind::Store => Err(DiagnosticBundle::new(vec![
            lower_error(
                "FICT-METADATA-READONLY",
                "cannot replace or delete a store returned by a hook",
                GuaranteeClass::Unsupported,
            )
            .with_help("mutate a nested store property, or expose an explicit setter from the hook"),
        ])),
        ImportedReactiveKind::Memo | ImportedReactiveKind::Async | ImportedReactiveKind::AsyncAccessor if place.projections.len() == 1 => {
            Err(DiagnosticBundle::new(vec![
                lower_error(
                    "FICT-METADATA-READONLY",
                    "cannot mutate a memo accessor returned by a hook",
                    GuaranteeClass::Unsupported,
                )
                .with_help("perform the update inside the hook and expose an explicit setter"),
            ]))
        }
        ImportedReactiveKind::Signal | ImportedReactiveKind::Memo | ImportedReactiveKind::Async | ImportedReactiveKind::AsyncAccessor => Err(DiagnosticBundle::new(
            vec![lower_error(
                "FICT-M",
                "mutating a hook return accessor member is not yet guaranteed",
                GuaranteeClass::Fallback,
            )
            .with_help(
                "call a returned signal accessor with the next value, or expose an explicit setter from the hook",
            )],
        )),
    }
}
fn ensure_writable_hook_return(
    slots: &[ReactiveSlot],
    slot: EmitSlotId,
) -> Result<(), DiagnosticBundle> {
    if slots.get(slot.as_usize()).is_some_and(|slot| {
        matches!(
            slot.kind,
            ReactiveSlotKind::Async | ReactiveSlotKind::AsyncAccessor
        )
    }) {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-ASYNC-READONLY",
            "async results and accessor objects cannot be assigned, updated, or mutated reactively",
            GuaranteeClass::Unsupported,
        ).with_help("change producer inputs, use the manual accessor refresh method, or make an explicit immutable copy")]));
    }
    if slots.get(slot.as_usize()).is_some_and(|slot| {
        slot.kind == ReactiveSlotKind::Memo
            && matches!(
                slot.storage,
                ReactiveSlotStorage::HookReturn { .. } | ReactiveSlotStorage::HookBinding
            )
    }) {
        return Err(DiagnosticBundle::new(vec![lower_error(
            "FICT-METADATA-READONLY",
            "cannot mutate a memo accessor returned by a hook",
            GuaranteeClass::Unsupported,
        )]));
    }
    Ok(())
}
fn lower_value(value: ValueId, temporaries: &BTreeMap<ValueId, EmitTemporaryId>) -> EmitValueRef {
    temporaries
        .get(&value)
        .copied()
        .map_or(EmitValueRef::Hir(value), EmitValueRef::Temporary)
}
fn allocate_temporary(
    temporaries: &mut Vec<EmitTemporary>,
    names: &mut NameAllocator,
    preferred: String,
    origin: Origin,
) -> EmitTemporaryId {
    let id = EmitTemporaryId::new(count_u32(temporaries.len()));
    let name = names.allocate(&preferred);
    temporaries.push(EmitTemporary { id, name, origin });
    id
}
fn preserve(
    operations: &mut Vec<EmitOperation>,
    block: BlockId,
    instruction: usize,
    hir: &HirInstruction,
) {
    operations.push(EmitOperation::PreserveHir {
        block,
        instruction: count_u32(instruction),
        origin: hir.origin,
    });
}
fn reactive_site_origin(function: &HirFunction, result: ValueId) -> Origin {
    function
        .instruction_for_result(result)
        .map_or(function.origin, |instruction| instruction.origin)
}
fn lower_error(
    code: &'static str,
    message: impl Into<String>,
    guarantee: GuaranteeClass,
) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new(code).expect("lowering diagnostic literal"),
        DiagnosticSeverity::Error,
        message,
    )
    .with_guarantee_class(guarantee)
}
fn count_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}
#[cfg(test)]
mod namespace_tests;
