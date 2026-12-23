#![forbid(unsafe_code)]

//! Typed, OXC-independent high-level intermediate representation for Fict.

mod async_contract;
mod ids;
mod ir;
mod jsx;
mod module;
mod origin;
mod printer;
mod reactive_method;
mod syntax;
mod verify;

pub use async_contract::{async_accessor_identity, async_place_kind, async_value_kind};
pub use fict_diagnostics::SourceSpan;
pub use ids::{
    BindingId, BlockId, FileId, FunctionId, GlobalId, LocalId, RegionId, ScopeId, SsaName,
    SsaVersion, SyntaxFragmentId, TemplateId, ValueId,
};
pub use ir::{
    ArrayElement, BinaryOperator, Binding, BindingKind, CallArgument, CallHost, CallInstruction,
    CompoundAssignmentOperator, ContextValueKind, DeclarationKind, DeleteTarget, DerivationPlan,
    EditTarget, EvaluationMode, FictMacroKind, FunctionFlags, FunctionKind, HirBlock, HirFile,
    HirFunction, HirGlobal, HirInstruction, HirInstructionKind, HirLocal, HirObjectParameterCheck,
    HirObjectParameterMode, HirObjectParameterProperty, HirObjectParameterRest, HirParameter,
    HirPatternWrite, HirScope, HirTerminator, HirValue, ImportBinding, ImportKind, ImportPhase,
    ImportedHookMember, ImportedHookPropertyCollection, ImportedHookPropertyMatch,
    ImportedHookReturn, ImportedName, ImportedReactiveKind, ImportedReactiveMember,
    ImportedReactiveMemberMatch, ImportedReactiveProperty, InstructionSemantics, IterationKind,
    LiveRegion, LocalGetterMap, LocalKind, MutationEffect, ObjectEntry, ObjectPropertyKind, Place,
    PlaceBase, Projection, PropertyKey, Purity, ReactiveCallKind, ReactiveScopeHost,
    ReactiveScopeKind, ResourceInputPlan, RuntimeBindingFact, RuntimeBindingKind, ScopeKind,
    StructuredSourceHint, StructuredSourceKind, StructuredSwitchCaseHint, SwitchCase,
    SynchronousReads, TaggedTemplateQuasi, TerminatorKind, UnaryOperator, UpdateOperator,
    ValueKind,
};
pub use jsx::{
    JsxAttribute, JsxAttributeValue, JsxChild, JsxElement, JsxElementName, JsxExpressionKind,
    JsxInsertion, JsxListExpression, JsxListReceiver, JsxNode, JsxTemplate,
};
pub use module::{
    ModuleExport, ModuleLocalExport, ModulePlan, print_module_plan, verify_module_plan,
};
pub use origin::{DesugaringKind, GeneratedOrigin, Origin, OriginKind};
pub use printer::print_hir;
pub use reactive_method::{
    StateMethodCallSemantics, StateReceiverKind, assumed_read_method_message,
    assumed_state_method_result, assumed_state_receiver, classify_state_method_call,
    classify_state_method_result, classify_state_property_result, is_builtin_read_method,
    is_mutating_array_method, state_method_name, state_method_returns_scalar,
};
pub use syntax::{
    JavaScriptString, LiteralValue, NumberLiteral, PatternPropertyBinding, PatternSummary,
    SyntaxFragment, SyntaxFragmentKind, SyntaxSummary,
};
pub use verify::verify_hir;
