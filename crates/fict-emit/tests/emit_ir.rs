use fict_emit::{
    EmitFunction, EmitModulePlan, EmitOperation, EmitProgram, EmitSlotId, EmitTemporary,
    EmitTemporaryId, EmitValueRef, ReactiveSlot, ReactiveSlotKind, ReactiveSlotStorage,
    RuntimeFamily, RuntimeHelper, RuntimeImportIntent, verify_emit_program,
};
use fict_hir::{
    BlockId, FileId, FunctionFlags, FunctionId, FunctionKind, GlobalId, HirBlock, HirFile,
    HirFunction, HirGlobal, HirScope, HirTerminator, LiteralValue, Origin, ScopeId, ScopeKind,
    SourceSpan, TerminatorKind,
};
use fict_reactivity::RegionAnalysis;

fn origin() -> Origin {
    Origin::source(SourceSpan::empty(0))
}

fn hir() -> HirFile {
    HirFile {
        id: FileId::new(0),
        source_len: 0,
        root_function: FunctionId::new(0),
        scopes: vec![HirScope {
            id: ScopeId::new(0),
            parent: None,
            kind: ScopeKind::Module,
            origin: origin(),
        }],
        bindings: Vec::new(),
        globals: Vec::new(),
        authored_free_names: Vec::new(),
        runtime_bindings: Vec::new(),
        resource_input_snapshots: Default::default(),
        derivations: Default::default(),
        replayed_hooks: Default::default(),
        returned_reads: Default::default(),
        settled_state: Default::default(),
        hook_calls: Default::default(),
        synchronous_reads: Default::default(),
        known_edits: Default::default(),
        live_regions: Default::default(),
        local_getters: Default::default(),
        functions: vec![HirFunction {
            id: FunctionId::new(0),
            parent: FunctionId::new(0),
            binding: None,
            scope: ScopeId::new(0),
            kind: FunctionKind::Module,
            flags: FunctionFlags::default(),
            parameters: Vec::new(),
            locals: Vec::new(),
            values: vec![fict_hir::HirValue {
                id: fict_hir::ValueId::new(0),
                kind: fict_hir::ValueKind::Literal(LiteralValue::Undefined),
                origin: origin(),
            }],
            blocks: vec![HirBlock {
                id: BlockId::new(0),
                scope: ScopeId::new(0),
                instructions: Vec::new(),
                terminator: HirTerminator {
                    kind: TerminatorKind::Return { value: None },
                    origin: origin(),
                },
                source_hint: None,
                origin: origin(),
            }],
            entry: BlockId::new(0),
            effect_statements: Vec::new(),
            regions: Vec::new(),
            origin: origin(),
        }],
        templates: Vec::new(),
        syntax_fragments: Vec::new(),
    }
}

fn regions() -> Vec<RegionAnalysis> {
    vec![RegionAnalysis {
        regions: Vec::new(),
        regions_by_block: vec![Vec::new()],
        top_level_regions: Vec::new(),
        stats: Default::default(),
    }]
}

fn program() -> EmitProgram {
    EmitProgram {
        runtime_family: RuntimeFamily::Runtime,
        dev: false,
        getter_cache: true,
        full_optimization: false,
        optimize: true,
        inline_derived_memos: true,
        preview: false,
        preview_plan: None,
        strict_rejected: false,
        local_hook_returns: Default::default(),
        hook_calls: Default::default(),
        jsx_getter_bindings: Vec::new(),
        jsx_getter_calls: Vec::new(),
        jsx_getter_members: Vec::new(),
        module: EmitModulePlan {
            source_fragment: None,
            reserved_names: vec!["createSignal".into(), "value".into()],
        },
        imports: vec![RuntimeImportIntent {
            helper: RuntimeHelper::Signal,
            module_request: "@fictjs/runtime/internal".into(),
            imported: "createSignal".into(),
            local: "createSignal".into(),
        }],
        functions: vec![EmitFunction {
            source: FunctionId::new(0),
            kind: FunctionKind::Module,
            pure: false,
            origin: origin(),
            context: None,
            props: None,
            iteration_receiver_targets: Vec::new(),
            slots: vec![ReactiveSlot {
                id: EmitSlotId::new(0),
                kind: ReactiveSlotKind::Signal,
                storage: ReactiveSlotStorage::Owned,
                binding: None,
                control_path: Vec::new(),
                origin: origin(),
            }],
            temporaries: vec![EmitTemporary {
                id: EmitTemporaryId::new(0),
                name: "value".into(),
                origin: origin(),
            }],
            regions: Vec::new(),
            control_flow: fict_reactivity::structurize_cfg(
                &hir().functions[0],
                &fict_reactivity::analyze_cfg(&hir().functions[0]).expect("CFG"),
            )
            .expect("structured CFG"),
            operations: vec![
                EmitOperation::CreateReactive {
                    slot: EmitSlotId::new(0),
                    source_result: fict_hir::ValueId::new(0),
                    local: None,
                    name: None,
                    initializer: Some(EmitValueRef::Literal(LiteralValue::Undefined)),
                    helper: RuntimeHelper::Signal,
                    origin: origin(),
                },
                EmitOperation::WriteReactive {
                    slot: EmitSlotId::new(0),
                    source_result: Some(fict_hir::ValueId::new(0)),
                    projections: Vec::new(),
                    value: EmitValueRef::Literal(LiteralValue::Undefined),
                    target: Some(EmitTemporaryId::new(0)),
                    origin: origin(),
                },
                EmitOperation::Return {
                    component_root: None,
                    value: Some(EmitValueRef::Temporary(EmitTemporaryId::new(0))),
                    origin: origin(),
                },
            ],
        }],
    }
}

#[test]
fn accepts_exact_helper_intents_and_defined_temporaries() {
    verify_emit_program(&hir(), &regions(), &program()).expect("valid EmitIR");
}

#[test]
fn rejects_generated_names_that_capture_authored_free_identifiers() {
    let mut hir = hir();
    hir.globals.push(HirGlobal {
        id: GlobalId::new(0),
        name: "createSignal".into(),
        origin: origin(),
    });
    hir.authored_free_names = vec!["createSignal".into(), "value".into()];

    let diagnostics = verify_emit_program(&hir, &regions(), &program())
        .expect_err("generated imports and temporaries must preserve authored globals");
    let codes = diagnostics
        .as_slice()
        .iter()
        .map(|diagnostic| diagnostic.code.as_str())
        .collect::<Vec<_>>();
    assert!(codes.contains(&"FICT-EMIT-IMPORT-COLLISION"), "{codes:?}");
    assert!(codes.contains(&"FICT-EMIT-TEMP"), "{codes:?}");
}

#[test]
fn rejects_partial_strict_output_and_preview_helper_leaks() {
    let mut program = program();
    program.strict_rejected = true;
    program.preview = false;
    program.imports[0] = RuntimeImportIntent {
        helper: RuntimeHelper::Qrl,
        module_request: "@fictjs/runtime/internal".into(),
        imported: "__fictQrl".into(),
        local: "__fictQrl".into(),
    };
    let EmitOperation::CreateReactive { helper, .. } = &mut program.functions[0].operations[0]
    else {
        unreachable!()
    };
    *helper = RuntimeHelper::Qrl;
    let diagnostics =
        verify_emit_program(&hir(), &regions(), &program).expect_err("invalid output");
    let codes: Vec<_> = diagnostics
        .as_slice()
        .iter()
        .map(|d| d.code.as_str())
        .collect();
    assert!(codes.contains(&"FICT-EMIT-REJECTED"));
    assert!(codes.contains(&"FICT-EMIT-PREVIEW"));
}

#[test]
fn rejects_unordered_duplicate_or_out_of_bounds_jsx_call_hints() {
    for spans in [vec![(0, 1)], vec![(0, 0), (0, 0)], vec![(1, 1), (0, 0)]] {
        let mut program = program();
        program.jsx_getter_calls = spans
            .into_iter()
            .map(|(start, end)| SourceSpan::new(start, end).expect("ordered span"))
            .collect();
        let diagnostics =
            verify_emit_program(&hir(), &regions(), &program).expect_err("invalid hints");
        assert!(
            diagnostics
                .as_slice()
                .iter()
                .any(|d| d.code.as_str() == "FICT-EMIT-JSX-CALL")
        );
    }
}
