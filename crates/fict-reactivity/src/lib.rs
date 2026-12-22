#![forbid(unsafe_code)]

//! CFG, SSA, reactivity, region, and optimizer passes over Fict-owned HIR.

mod alias;
mod async_dependencies;
mod cfg;
mod cycles;
mod effects;
mod optimize;
mod regions;
mod scopes;
mod shapes;
mod ssa;
mod structurize;

pub use alias::bindings::{
    immutable_binding_aliases, immutable_local_functions, propagate_binding_aliases,
    reassigned_bindings, reassigned_locals,
};
pub use alias::{
    AliasAnalysis, AliasClass, AliasEdge, AliasInvalidation, AliasInvalidationReason, AliasStats,
    analyze_aliases, verify_aliases,
};
pub use cfg::{CfgAnalysis, analyze_cfg};
pub use cycles::{
    ReactiveCycle, ReactiveCycleAnalysis, ReactiveCycleKind, ReactiveCycleStats, ReactiveGraphEdge,
    analyze_reactive_cycles, verify_reactive_cycles,
};
pub use effects::{
    BarrierFact, BarrierKind, CallbackDisposition, CallbackFact, DependencyAnalysis,
    DependencyBase, DependencyPath, DependencySegment, DependencyStats, EscapeFact, EscapeKind,
    InstructionLocation, ReadFact, WriteFact, analyze_dependencies, imported_reactive_dependency,
    verify_dependencies,
};
pub use optimize::{
    ConstantPropagation, ConstantPropagationOptions, ConstantPropagationStats, CseAnalysis,
    CseReplacement, CseStats, DceAnalysis, DceStats, InlineCandidate, SsaConstantFact, TrivialPhi,
    ValueConstantFact, analyze_constants, analyze_cse, analyze_dce, apply_constant_folding,
    apply_cse_rewrites, apply_dce, consumed_values, verify_constants, verify_cse, verify_dce,
};
pub use regions::{
    ReactiveRegion, RegionAnalysis, RegionInstructionRange, RegionStats, analyze_regions,
    materialize_regions, verify_regions,
};
pub use scopes::{
    ReactiveBindingFact, ReactiveBindingKind, ReactiveBlockFact, ReactiveScopeAnalysis,
    ReactiveScopeStats, analyze_reactive_scopes, verify_reactive_scopes,
};
pub use shapes::{
    PropertyAccessFact, PropertyAccessKind, ShapeAnalysis, ShapeFact, ShapeKey, ShapeKind,
    ShapeSource, ShapeStats, ValueShape, analyze_shapes, verify_shapes,
};
pub use ssa::{
    SsaAnalysis, SsaDefinition, SsaDefinitionKind, SsaDefinitionLocation, SsaPhi, SsaStats, SsaUse,
    SsaUseKind, SsaUseLocation, analyze_ssa, materialize_ssa, print_ssa, verify_ssa,
};
pub use structurize::{
    StateMachineFallback, StructuredConstruct, StructuredConstructKind, StructuredLoopKind,
    StructuredSwitchArm, StructurizeAnalysis, StructurizeFallbackReason, StructurizeStats,
    structurize_cfg, verify_structurized_cfg,
};

pub use async_dependencies::async_dependent_locals;
