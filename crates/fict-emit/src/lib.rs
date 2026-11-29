#![forbid(unsafe_code)]

//! OXC-independent EmitIR and verified runtime-helper intent for Fict output.

mod conditional_return;
mod control_flow_region;
mod ir;
mod lower;
mod name_allocator;
mod runtime_abi;
mod verify;

pub use ir::{
    CleanupOwner, ComponentChild, ComponentProp, ComponentRoot, ComponentRootHazard,
    ComponentTarget, ConditionalKind, ControlFlowRegionOutput, DomBindingKind, DomNamespace,
    DomTextSegment, EmitContext, EmitControlArm, EmitFunction, EmitModulePlan, EmitOperation,
    EmitPreviewComponent, EmitPreviewHandler, EmitPreviewLexicalCapture, EmitPreviewLocalHandler,
    EmitPreviewModuleCapture, EmitPreviewPlan, EmitPreviewPropCapture, EmitPreviewPropRestCapture,
    EmitProgram, EmitPropBinding, EmitPropCheck, EmitPropMode, EmitPropsDefault, EmitPropsPlan,
    EmitPropsRest, EmitSlotId, EmitTemporary, EmitTemporaryId, EmitValueRef, EventOptions,
    PropsOperation, ReactiveCallMode, ReactiveExecutionCapability, ReactivePatternTarget,
    ReactiveSlot, ReactiveSlotKind, ReactiveSlotStorage, RuntimeImportIntent,
};
pub use lower::{
    NoJsxLoweringOptions, collect_captured_write_bindings, derived_declarations, lower_core,
    lower_core_with_hook_returns, lower_no_jsx, parse_event_attribute,
};

pub use runtime_abi::{
    ALL_RUNTIME_HELPERS, DELEGATED_EVENTS, FICT_INTERNAL_MODULE, FICT_LIST_MODULE,
    RUNTIME_ABI_VERSION, RUNTIME_HELPER_SPECS, RuntimeFamily, RuntimeHelper, RuntimeHelperModule,
    RuntimeHelperSpec, RuntimeHelperStability, STANDALONE_INTERNAL_MODULE, STANDALONE_LIST_MODULE,
    verify_runtime_abi,
};
pub use verify::verify_emit_program;
