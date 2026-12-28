#![forbid(unsafe_code)]

//! OXC-facing adapter boundary for the Fict compiler.
//!
//! Fict-owned IR crates must not depend on OXC directly. The adapter is kept as
//! a real workspace member from the first toolchain pin so Cargo resolves and
//! locks the exact OXC version used by every later compiler milestone.

mod commonjs;
mod compile;
mod compiler_stack;
mod emit_codegen;
mod facts;
mod frontend;
mod hir_builder;
mod jsx_text;
mod preview_codegen;
pub mod reactive_graph;
mod scan;
mod source_map;
mod syntax_depth;
mod typescript;
mod typescript_namespace;

pub use compile::{
    OxcCompileOptions, OxcCompileOutput, OxcHandlerArtifact, OxcModuleKind, OxcSourceLanguage,
    OxcTemplateLinks, compile_disabled, compile_passthrough,
};
pub use compiler_stack::with_compiler_stack;
pub use emit_codegen::{emit_program, emit_program_with_trace};
pub use facts::{
    FictDirectiveKind, FictReturnShape, FrontendDirective, FrontendSourceFacts,
    FrontendSuppression, ParsedFictReturn, PureAnnotation, PureComment, PureCommentKind,
    PureTargetKind, ReactiveValueKind, SuppressionMode,
};
pub use frontend::{
    FrontendBinding, FrontendBindingKind, FrontendMacroCall, FrontendMacroImport,
    FrontendMacroValueUse, FrontendNamespaceExport, FrontendOutput, FrontendReaderTarget,
    FrontendScope, FrontendScopeKind, FrontendSourceSummary, FrontendSummary, NamespaceMacroCall,
    analyze_frontend,
};
pub use hir_builder::{
    HirAnalysisBudgets, HirBuildOptions, HirBuildOutput, OxcSyntaxFragment, build_hir,
};
pub use reactive_graph::OxcReactiveGraph;
pub use scan::{
    OxcScanOutput, ScanModuleRequest, ScanModuleRequestKind, scan_static_module_requests,
};
pub use source_map::{compose_source_map_json, validate_source_map_json};
pub use typescript::{
    OxcTypeScriptOptions, TypeScriptCompatibilityOutput, TypeScriptCompatibilityPlan,
    TypeScriptFeature, TypeScriptFeatureKind, TypeScriptLoweringOwner, TypeScriptNamespaceMember,
    TypeScriptNamespacePlan, TypeScriptNamespaceReference, TypeScriptNamespaceSegment,
    analyze_typescript_compatibility,
};

use oxc::{allocator::Allocator, parser::Parser, span::SourceType};

/// Exact OXC release compiled into this adapter.
pub const OXC_VERSION: &str = "0.139.0";

/// Owned parse information that is safe to cross the OXC arena boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParseProbe {
    /// Number of top-level statements parsed from the source.
    pub statement_count: u32,
    /// Number of parser diagnostics produced for the source.
    pub diagnostic_count: u32,
}

/// Parse TSX without exposing an arena-backed OXC AST to callers.
#[must_use]
pub fn parse_tsx_probe(source: &str) -> ParseProbe {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::tsx()).parse();

    ParseProbe {
        statement_count: u32::try_from(parsed.program.body.len()).unwrap_or(u32::MAX),
        diagnostic_count: u32::try_from(parsed.diagnostics.len()).unwrap_or(u32::MAX),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_tsx_probe;

    #[test]
    fn pinned_oxc_release_parses_tsx() {
        let parsed = parse_tsx_probe(
            "export const View = (props: { value: number }) => <div>{props.value}</div>;",
        );

        assert_eq!(parsed.diagnostic_count, 0);
        assert_eq!(parsed.statement_count, 1);
    }

    #[test]
    fn parser_diagnostics_are_owned_summary_data() {
        let parsed = parse_tsx_probe("export const Broken = <div>;");

        assert!(parsed.diagnostic_count > 0);
    }
}
