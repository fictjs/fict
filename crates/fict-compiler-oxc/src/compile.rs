use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use fict_diagnostics::{
    Diagnostic, DiagnosticBundle, DiagnosticCode, DiagnosticSeverity, GuaranteeClass, SourceSpan,
};
use oxc::{
    allocator::Allocator,
    ast::{
        AstKind,
        ast::{JSXAttributeValue, JSXText},
    },
    ast_visit::{Visit, walk::walk_jsx_attribute_value},
    codegen::{Codegen, CodegenOptions},
    diagnostics::{OxcDiagnostic, Severity},
    parser::{ParseOptions, Parser, ParserReturn},
    semantic::SemanticBuilder,
    span::{GetSpan, SourceType, Span},
    transformer::{JsxOptions, Module, TransformOptions, Transformer},
};

use crate::commonjs::lower_standard_esm_to_commonjs;
use crate::typescript::{
    configure_transform, passthrough_blockers, plan_typescript_program,
    rewrite_import_equals_extensions,
};
use crate::typescript_namespace::lower_namespace_compatibility;

/// Source grammar supplied by the Fict orchestration layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OxcSourceLanguage {
    /// JavaScript without JSX.
    JavaScript,
    /// JavaScript with JSX.
    JavaScriptJsx,
    /// TypeScript without JSX.
    TypeScript,
    /// TypeScript with JSX.
    TypeScriptJsx,
}

/// Module grammar supplied by the Fict orchestration layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OxcModuleKind {
    /// ECMAScript module.
    Module,
    /// Classic script.
    Script,
    /// CommonJS/CTS.
    CommonJs,
    /// OXC syntax-based module/script inference.
    Unambiguous,
}

/// M1 OXC frontend/codegen options for syntax-only pass-through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OxcCompileOptions {
    /// Source grammar.
    pub language: OxcSourceLanguage,
    /// Module grammar.
    pub module_kind: OxcModuleKind,
    /// TypeScript compatibility controls.
    pub typescript: crate::OxcTypeScriptOptions,
    /// Emit a Source Map v3 JSON payload.
    pub sourcemap: bool,
}

/// Direct ESM bindings from the current application graph, never package metadata.
#[derive(Default)]
pub struct OxcTemplateLinks {
    pub imports: BTreeMap<fict_hir::BindingId, u32>,
    pub exports: BTreeMap<fict_hir::BindingId, Vec<String>>,
    pub default_expression: bool,
}

/// Arena-independent output returned to the compiler orchestrator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OxcCompileOutput {
    /// Generated JavaScript, empty when diagnostics prevent emission.
    pub code: String,
    /// Source Map v3 JSON, when requested and emission succeeds.
    pub source_map_json: Option<String>,
    /// Standalone Preview handler modules emitted from the same in-memory OXC program.
    pub handler_artifacts: Vec<OxcHandlerArtifact>,
    /// Runtime helper keys whose imports remain in the emitted module.
    pub runtime_helpers: Vec<String>,
    /// Export name to unkeyed component depth before reaching a standalone DOM template.
    pub template_exports: BTreeMap<String, u32>,
    /// Opt-in source/EmitIR/final-output trace; syntax-only and failed output omit it.
    pub reactive_graph: Option<crate::OxcReactiveGraph>,
    /// Owned structured diagnostics.
    pub diagnostics: Vec<Diagnostic>,
}

/// Arena-independent handler module returned by OXC code generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OxcHandlerArtifact {
    pub id: String,
    pub code: String,
    pub source_map_json: Option<String>,
    pub source_export_name: String,
    pub artifact_export_name: String,
    pub module_specifier: String,
    pub source_span: SourceSpan,
}

/// Parse, run semantic checks, strip ordinary TypeScript, and generate code.
///
/// JSX is parsed for accurate diagnostics but deliberately rejected until the
/// Fict-owned JSX lowering pipeline is connected. No OXC React transform runs.
#[must_use]
pub fn compile_passthrough(
    source: &str,
    filename: &str,
    options: OxcCompileOptions,
) -> OxcCompileOutput {
    compile_syntax(source, filename, options, false)
}

/// Parse, strip ordinary TypeScript, and preserve authored JSX when Fict compilation is disabled.
#[must_use]
pub fn compile_disabled(
    source: &str,
    filename: &str,
    options: OxcCompileOptions,
) -> OxcCompileOutput {
    compile_syntax(source, filename, options, true)
}

fn compile_syntax(
    source: &str,
    filename: &str,
    options: OxcCompileOptions,
    preserve_jsx: bool,
) -> OxcCompileOutput {
    let allocator = Allocator::default();
    let source_type = source_type(options);
    let parsed = parse_source(&allocator, source, options);

    if !parsed.diagnostics.is_empty() {
        return failed_output(convert_diagnostics(parsed.diagnostics, "FICT-PARSE"));
    }

    let mut program = parsed.program;
    let authored_module = crate::commonjs::contains_standard_esm(&program);
    let semantic = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .with_enum_eval(true)
        .build(&program);
    let semantic_has_errors = semantic.diagnostics.has_errors();
    let semantic_diagnostics = convert_diagnostics(semantic.diagnostics, "FICT-SEMANTIC");
    if semantic_has_errors {
        return failed_output(semantic_diagnostics);
    }

    if source_type.is_jsx() && !preserve_jsx {
        let mut diagnostics = semantic_diagnostics;
        diagnostics.push(
            Diagnostic::new(
                static_code("FICT-NATIVE-JSX"),
                DiagnosticSeverity::Error,
                "the syntax-only OXC pass-through entrypoint does not lower JSX",
            )
            .with_help("route JSX through the complete Fict EmitIR pipeline")
            .with_guarantee_class(GuaranteeClass::Unsupported),
        );
        return failed_output(diagnostics);
    }

    let typescript_plan = source_type.is_typescript().then(|| {
        plan_typescript_program(
            &program,
            semantic.semantic.scoping(),
            options.module_kind,
            &options.typescript,
        )
    });
    if let Some(plan) = &typescript_plan {
        let blockers = passthrough_blockers(plan);
        if !blockers.is_empty() {
            let mut diagnostics = semantic_diagnostics;
            diagnostics.extend(blockers);
            return failed_output(diagnostics);
        }
    }
    let mut diagnostics = semantic_diagnostics;
    let mut scoping = semantic.semantic.into_scoping();
    if let Some(plan) = &typescript_plan {
        let compatibility = lower_namespace_compatibility(&allocator, &mut program, &scoping, plan);
        let compatibility_failed = !compatibility.diagnostics.is_empty();
        diagnostics.extend(compatibility.diagnostics);
        if compatibility_failed {
            return failed_output(diagnostics);
        }
        if compatibility.changed {
            let rebuilt = SemanticBuilder::new()
                .with_check_syntax_error(true)
                .with_enum_eval(true)
                .build(&program);
            let rebuild_failed = rebuilt.diagnostics.has_errors();
            diagnostics.extend(convert_diagnostics(
                rebuilt.diagnostics,
                "FICT-SEMANTIC-POST-COMPAT",
            ));
            if rebuild_failed {
                return failed_output(diagnostics);
            }
            scoping = rebuilt.semantic.into_scoping();
        }
    }

    let path = Path::new(filename);
    let mut transform_options = TransformOptions {
        jsx: JsxOptions::disable(),
        ..TransformOptions::default()
    };
    if options.module_kind == OxcModuleKind::CommonJs {
        transform_options.env.module = Module::CommonJS;
    }
    if let Some(plan) = &typescript_plan {
        configure_transform(plan, &options.typescript, &mut transform_options);
    }
    if options.typescript.rewrite_import_extensions {
        rewrite_import_equals_extensions(&allocator, &mut program);
    }
    let transformed = Transformer::new(&allocator, path, &transform_options)
        .build_with_scoping(scoping, &mut program);
    let transform_has_errors = transformed.diagnostics.has_errors();
    let transformed_scoping = transformed.scoping;
    diagnostics.extend(convert_diagnostics(
        transformed.diagnostics,
        "FICT-TRANSFORM",
    ));
    if transform_has_errors {
        return failed_output(diagnostics);
    }
    if options.module_kind == OxcModuleKind::CommonJs
        && let Err(diagnostic) = lower_standard_esm_to_commonjs(
            &allocator,
            &mut program,
            transformed_scoping,
            authored_module,
        )
    {
        diagnostics.push(*diagnostic);
        return failed_output(diagnostics);
    }

    let rebuilt = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .with_enum_eval(true)
        .build(&program);
    let rebuilt_has_errors = rebuilt.diagnostics.has_errors();
    diagnostics.extend(convert_diagnostics(
        rebuilt.diagnostics,
        "FICT-SEMANTIC-POST-TS",
    ));
    if rebuilt_has_errors {
        return failed_output(diagnostics);
    }

    let generated = Codegen::new()
        .with_options(CodegenOptions {
            source_map_path: options.sourcemap.then(|| PathBuf::from(filename)),
            ..CodegenOptions::default()
        })
        .with_source_text(source)
        .with_source_type(source_type)
        .with_scoping(Some(rebuilt.semantic.into_scoping()))
        .build(&program);

    OxcCompileOutput {
        code: generated.code,
        source_map_json: generated.map.map(|map| map.to_json_string()),
        handler_artifacts: Vec::new(),
        runtime_helpers: Vec::new(),
        template_exports: BTreeMap::new(),
        reactive_graph: None,
        diagnostics: sorted(diagnostics),
    }
}

pub(crate) fn source_type(options: OxcCompileOptions) -> SourceType {
    let language = match options.language {
        OxcSourceLanguage::JavaScript => SourceType::mjs(),
        OxcSourceLanguage::JavaScriptJsx => SourceType::jsx(),
        OxcSourceLanguage::TypeScript => SourceType::ts(),
        OxcSourceLanguage::TypeScriptJsx => SourceType::tsx(),
    };

    match options.module_kind {
        OxcModuleKind::Module => language.with_module(true),
        OxcModuleKind::Script => language.with_script(true),
        OxcModuleKind::CommonJs => language.with_commonjs(true),
        OxcModuleKind::Unambiguous => language.with_unambiguous(true),
    }
}

pub(crate) fn parse_source<'a>(
    allocator: &'a Allocator,
    source: &'a str,
    options: OxcCompileOptions,
) -> ParserReturn<'a> {
    let requested_source_type = source_type(options);
    let parse_options = ParseOptions {
        allow_return_outside_function: options.module_kind == OxcModuleKind::CommonJs,
        ..ParseOptions::default()
    };
    let parsed = Parser::new(allocator, source, requested_source_type)
        .with_options(parse_options)
        .parse();
    let mut parsed = if options.module_kind == OxcModuleKind::CommonJs
        && !parsed.diagnostics.is_empty()
        && parsed
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.message == "Unexpected import.meta expression")
    {
        Parser::new(allocator, source, requested_source_type.with_module(true))
            .with_options(parse_options)
            .parse()
    } else {
        parsed
    };
    if parsed.diagnostics.is_empty()
        && let Some(diagnostic) = crate::syntax_depth::check(&parsed.program)
    {
        parsed.diagnostics.push(diagnostic);
    }
    let check_tokens = requested_source_type.is_typescript() && source.contains(['\\', '_']);
    if parsed.diagnostics.is_empty() && (requested_source_type.is_jsx() || check_tokens) {
        let mut collector = SourceDiagnostics {
            source,
            check_tokens,
            diagnostics: Vec::new(),
        };
        collector.visit_program(&parsed.program);
        parsed.diagnostics.extend(collector.diagnostics);
    }
    parsed
}

struct SourceDiagnostics<'s> {
    source: &'s str,
    check_tokens: bool,
    diagnostics: Vec<OxcDiagnostic>,
}

// Skip ordinary decimal separators, especially in large arrays. Leave prefixed
// literals and separators at the edge of a digit run to the lexer.
fn needs_number_probe(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    raw.match_indices('_').any(|(i, _)| {
        raw.starts_with('0')
            || !bytes[..i].last().is_some_and(u8::is_ascii_digit)
            || !bytes.get(i + 1).is_some_and(u8::is_ascii_digit)
    })
}

impl SourceDiagnostics<'_> {
    fn check_entities(&mut self, span: Span) {
        let Some(value) = self.source.get(span.start as usize..span.end as usize) else {
            return;
        };
        for range in crate::jsx_text::invalid_numeric_entity_ranges(value) {
            let Ok(start) = u32::try_from(range.start) else {
                continue;
            };
            let Ok(end) = u32::try_from(range.end) else {
                continue;
            };
            let Some(start) = span.start.checked_add(start) else {
                continue;
            };
            let Some(end) = span.start.checked_add(end) else {
                continue;
            };
            self.diagnostics.push(
                OxcDiagnostic::error("Invalid JSX numeric character reference")
                    .with_help("use a Unicode code point at or below 0x10FFFF")
                    .with_label(Span::new(start, end)),
            );
        }
    }
}

impl<'a> Visit<'a> for SourceDiagnostics<'_> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        // OXC 0.139 can discard an earlier lexer error when speculative TypeScript
        // parsing rewinds (e.g. \i << x). Recheck only the original token in
        // isolation, before any consumer can use its recovered value.
        if !self.check_tokens || !self.diagnostics.is_empty() {
            return;
        }
        let raw = || kind.span().source_text(self.source);
        let probe;
        let token = match kind {
            AstKind::IdentifierName(_)
            | AstKind::IdentifierReference(_)
            | AstKind::BindingIdentifier(_)
            | AstKind::LabelIdentifier(_)
            | AstKind::PrivateIdentifier(_)
                if raw().contains('\\') =>
            {
                // A property name may legally spell an escaped keyword.
                probe = format!("o.{}", raw());
                probe.as_str()
            }
            AstKind::JSXIdentifier(_) if raw().contains('\\') => {
                // JSX names can also include hyphens.
                probe = format!("<a {}/>", raw());
                probe.as_str()
            }
            AstKind::StringLiteral(_) if raw().contains("\\u") || raw().contains("\\x") => raw(),
            AstKind::NumericLiteral(_) | AstKind::BigIntLiteral(_) if needs_number_probe(raw()) => {
                raw()
            }
            _ => return,
        };
        let allocator = Allocator::default();
        let parsed = Parser::new(&allocator, token, SourceType::jsx()).parse();
        if let Some(error) = parsed.diagnostics.into_iter().next() {
            // A trailing separator can look like EOF in the isolated probe.
            let error = match kind {
                AstKind::NumericLiteral(_) | AstKind::BigIntLiteral(_) => {
                    OxcDiagnostic::error("Numeric separators must appear between digits")
                }
                _ => error,
            };
            self.diagnostics.push(error.with_label(kind.span()));
        }
    }

    fn visit_jsx_attribute_value(&mut self, value: &JSXAttributeValue<'a>) {
        if let JSXAttributeValue::StringLiteral(literal) = value {
            // Quoted JSX attributes use character references instead of JS escapes.
            self.check_entities(literal.span());
        } else {
            walk_jsx_attribute_value(self, value);
        }
    }

    fn visit_jsx_text(&mut self, text: &JSXText<'a>) {
        self.check_entities(text.span());
    }
}

pub(crate) fn failed_output(diagnostics: Vec<Diagnostic>) -> OxcCompileOutput {
    OxcCompileOutput {
        code: String::new(),
        source_map_json: None,
        handler_artifacts: Vec::new(),
        runtime_helpers: Vec::new(),
        template_exports: BTreeMap::new(),
        reactive_graph: None,
        diagnostics: sorted(diagnostics),
    }
}

pub(crate) fn sorted(diagnostics: Vec<Diagnostic>) -> Vec<Diagnostic> {
    DiagnosticBundle::new(diagnostics).into_sorted()
}

pub(crate) fn convert_diagnostics(
    diagnostics: impl IntoIterator<Item = OxcDiagnostic>,
    code: &'static str,
) -> Vec<Diagnostic> {
    diagnostics
        .into_iter()
        .map(|diagnostic| convert_diagnostic(diagnostic, code))
        .collect()
}

fn convert_diagnostic(diagnostic: OxcDiagnostic, code: &'static str) -> Diagnostic {
    let code = if diagnostic.code.scope.as_deref() == Some("FICT-SYNTAX-DEPTH") {
        "FICT-RESOURCE-LIMIT"
    } else {
        code
    };
    let severity = match diagnostic.severity {
        Severity::Error => DiagnosticSeverity::Error,
        Severity::Warning => DiagnosticSeverity::Warning,
        Severity::Advice => DiagnosticSeverity::Info,
    };
    let labels: Vec<_> = diagnostic.labels.iter().collect();
    let primary_index = labels.iter().position(|label| label.primary()).unwrap_or(0);
    let mut converted =
        Diagnostic::new(static_code(code), severity, diagnostic.message.to_string())
            .with_guarantee_class(GuaranteeClass::Unsupported);

    if let Some(primary) = labels.get(primary_index)
        && let Some(span) = convert_span(primary.offset(), primary.len())
    {
        converted = converted.with_primary_span(span);
        if let Some(label) = primary.label() {
            converted = converted.with_note(label);
        }
    }
    for (index, label) in labels.into_iter().enumerate() {
        if index == primary_index {
            continue;
        }
        if let Some(span) = convert_span(label.offset(), label.len()) {
            converted = converted.with_secondary_label(span, label.label().unwrap_or("related"));
        }
    }
    if let Some(help) = diagnostic.help.as_deref() {
        converted = converted.with_help(help);
    }
    if let Some(note) = diagnostic.note.as_deref() {
        converted = converted.with_note(note);
    }
    if diagnostic.code.is_some() {
        converted = converted.with_note(format!("OXC diagnostic: {}", diagnostic.code));
    }
    converted
}

fn convert_span(start: u32, length: u32) -> Option<SourceSpan> {
    let end = start.checked_add(length)?;
    SourceSpan::new(start, end)
}

fn static_code(value: &'static str) -> DiagnosticCode {
    DiagnosticCode::new(value).expect("compiler diagnostic literals must be valid")
}

#[cfg(test)]
mod tests {
    use super::{
        OxcCompileOptions, OxcModuleKind, OxcSourceLanguage, compile_disabled, compile_passthrough,
    };

    fn options(language: OxcSourceLanguage) -> OxcCompileOptions {
        OxcCompileOptions {
            language,
            module_kind: OxcModuleKind::Module,
            typescript: crate::OxcTypeScriptOptions::default(),
            sourcemap: false,
        }
    }

    #[test]
    fn strips_plain_typescript_and_preserves_plain_javascript() {
        let typescript = compile_passthrough(
            "export const value: number = 1;",
            "value.ts",
            options(OxcSourceLanguage::TypeScript),
        );
        assert!(typescript.diagnostics.is_empty());
        assert!(typescript.code.contains("export const value = 1"));
        assert!(!typescript.code.contains(": number"));

        let javascript = compile_passthrough(
            "export const value = 1;",
            "value.js",
            options(OxcSourceLanguage::JavaScript),
        );
        assert!(javascript.diagnostics.is_empty());
        assert!(javascript.code.contains("export const value = 1"));
    }

    #[test]
    fn returns_structured_parser_errors_without_output() {
        let output = compile_passthrough(
            "export const = ;",
            "broken.ts",
            options(OxcSourceLanguage::TypeScript),
        );
        assert!(output.code.is_empty());
        assert_eq!(output.diagnostics[0].code.as_str(), "FICT-PARSE");
        assert!(output.diagnostics[0].primary_span.is_some());
    }

    #[test]
    fn rejects_lexical_errors_lost_during_typescript_lookahead() {
        for language in [
            OxcSourceLanguage::TypeScript,
            OxcSourceLanguage::TypeScriptJsx,
        ] {
            for (source, invalid) in [
                (r"\i<<x", r"\i"),
                (r"let abc\q = 1; a << b;", r"abc\q"),
                (r"const obj = { \u0030: 0 }; a << b;", r"\u0030"),
                (r"class C { #\q; } a << 1;", r"#\q"),
                (r#"const x = "\u"; a < (b, c);"#, r#""\u""#),
                (r#"const x = "a\x"; a << b;"#, r#""a\x""#),
                ("let x = 1_; a << 1;", "1_"),
                ("let x = 1_n; a << 1;", "1_n"),
                ("let x = 1_0e2_; a << 1;", "1_0e2_"),
                ("let x = 1_.23; a << 1;", "1_.23"),
            ] {
                let output = compile_disabled(source, "input.ts", options(language));
                assert!(output.code.is_empty(), "{source}: {}", output.code);
                let error = &output.diagnostics[0];
                assert_eq!(error.code.as_str(), "FICT-PARSE", "{source}");
                if invalid.contains('_') {
                    assert!(error.message.contains("Numeric separators"));
                }
                let span = error.primary_span.expect("invalid token");
                assert_eq!(&source[span.start() as usize..span.end() as usize], invalid);
            }
        }
    }

    #[test]
    fn checks_jsx_names_even_when_the_attribute_value_is_quoted() {
        for source in [r"<bad\i/>; a << b;", r#"<div bad\i="ok"/>; a << b;"#] {
            let output = compile_disabled(
                source,
                "input.tsx",
                options(OxcSourceLanguage::TypeScriptJsx),
            );
            assert!(output.code.is_empty(), "{source}: {}", output.code);
            let error = &output.diagnostics[0];
            assert_eq!(error.code.as_str(), "FICT-PARSE");
            let span = error.primary_span.expect("invalid JSX name");
            assert_eq!(
                &source[span.start() as usize..span.end() as usize],
                r"bad\i"
            );
        }
    }

    #[test]
    fn preserves_valid_escapes_and_non_javascript_literal_contexts() {
        let source = r#"
            const \u0061 = [1_000, 1_000.00_1e1_0, 0xAB_CD, 0b10_10, 0o7_6];
            const escaped = "\u0041\x42";
            const text = tag`\x`;
            const el = <span data-\u0061- title="\x">\u</span>;
            const result = fn<<T>(v: T) => T>();
            obj.\u0069f(a << 1, 1_000n, /\\x/);
        "#;
        let output = compile_disabled(
            source,
            "input.tsx",
            options(OxcSourceLanguage::TypeScriptJsx),
        );
        assert!(output.diagnostics.is_empty(), "{:#?}", output.diagnostics);
        assert!(!output.code.is_empty());
    }

    #[test]
    fn rejects_out_of_range_jsx_entities_at_the_shared_parse_boundary() {
        let source = "export const view = <div title=\"&#1114112;\">&#x110000;</div>;";
        let output = compile_disabled(
            source,
            "invalid-entity.tsx",
            options(OxcSourceLanguage::TypeScriptJsx),
        );
        assert!(output.code.is_empty());
        assert_eq!(output.diagnostics.len(), 2, "{:#?}", output.diagnostics);
        let rejected: Vec<_> = output
            .diagnostics
            .iter()
            .map(|diagnostic| {
                assert_eq!(diagnostic.code.as_str(), "FICT-PARSE");
                let span = diagnostic.primary_span.expect("entity span");
                &source[span.start() as usize..span.end() as usize]
            })
            .collect();
        assert_eq!(rejected, ["&#1114112;", "&#x110000;"]);
    }

    #[test]
    fn parses_but_refuses_to_emit_jsx_before_fict_lowering() {
        let output = compile_passthrough(
            "export const view = <div />;",
            "view.tsx",
            options(OxcSourceLanguage::TypeScriptJsx),
        );
        assert!(output.code.is_empty());
        assert_eq!(output.diagnostics[0].code.as_str(), "FICT-NATIVE-JSX");
    }

    #[test]
    fn lowers_esm_syntax_to_commonjs_output() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            "import { value } from './value'; export const doubled: number = value * 2;",
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        assert!(
            output.code.contains("__fict_cjs_load(require(\"./value\")"),
            "{}",
            output.code
        );
        assert!(
            output
                .code
                .contains("Object.defineProperty(__fict_cjs_exports, \"doubled\"")
                || output
                    .code
                    .contains("Object.defineProperty(__fict_cjs_exports, 'doubled'"),
            "{}",
            output.code
        );
        assert!(!output.code.contains("import {"), "{}", output.code);
        assert!(!output.code.contains("export const"), "{}", output.code);
    }

    #[test]
    fn lowers_import_meta_in_commonjs_without_losing_top_level_return() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            "if (process.env.SKIP) return; const moduleUrl = import.meta.url; module.exports = moduleUrl;",
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        assert!(output.code.contains("return"), "{}", output.code);
        assert!(
            output.code.contains("pathToFileURL(__filename).href"),
            "{}",
            output.code
        );
        assert!(!output.code.contains("import.meta"), "{}", output.code);
    }

    #[test]
    fn preserves_reexports_and_avoids_commonjs_helper_collisions() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            concat!(
                "import primary, { value as imported } from './dependency';\n",
                "const __fict_cjs_require = 'user';\n",
                "function probe() { const __fict_cjs_import = 'nested'; return imported + __fict_cjs_import; }\n",
                "export { imported as live, probe };\n",
                "export * from './other';\n",
                "export default primary;",
            ),
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        assert!(
            output
                .code
                .contains("__fict_cjs_load(require(\"./dependency\")"),
            "{}",
            output.code
        );
        assert!(
            output.code.contains("new WeakMap()")
                && output.code.contains("Object.create(null)")
                && output
                    .code
                    .contains("Object.getOwnPropertyDescriptor(value, key)"),
            "{}",
            output.code
        );
        assert!(
            output
                .code
                .contains("__fict_cjs_export_all(__fict_cjs_import_2)"),
            "{}",
            output.code
        );
        assert!(
            output.code.contains("const __fict_cjs_require = \"user\"")
                && output.code.contains("const __fict_cjs_import = \"nested\""),
            "{}",
            output.code
        );
        assert!(
            output.code.contains("const __fict_cjs_import_1 =")
                && output.code.contains("__fict_cjs_export_all"),
            "{}",
            output.code
        );
        assert!(
            output.code.contains("\"live\"")
                && output.code.contains("\"probe\"")
                && output.code.contains("\"default\""),
            "{}",
            output.code
        );
        assert!(!output.code.contains("export "), "{}", output.code);
        assert!(!output.code.contains(" from './"), "{}", output.code);
    }

    #[test]
    fn preserves_authored_free_commonjs_and_runner_identifiers() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            concat!(
                "export const values = [\n",
                "  typeof __fict_cjs_exports,\n",
                "  typeof __vite_ssr_exports__,\n",
                "  typeof __vite_ssr_import__,\n",
                "  typeof __vite_ssr_exportAll__,\n",
                "  typeof __vite_ssr_dynamic_import__,\n",
                "  typeof __vite_ssr_import_meta__,\n",
                "];\n",
                "export function readMissing() { return __vite_ssr_exports__; }\n",
                "export async function callMissing() { return await __vite_ssr_import__('./authored'); }\n",
            ),
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        assert!(
            output.code.contains("const __fict_cjs_exports_1 = exports"),
            "{}",
            output.code
        );
        for name in [
            "__fict_cjs_exports",
            "__vite_ssr_exports__",
            "__vite_ssr_import__",
            "__vite_ssr_exportAll__",
            "__vite_ssr_dynamic_import__",
            "__vite_ssr_import_meta__",
        ] {
            assert!(
                output.code.contains(&format!("typeof {name}")),
                "missing authored free identifier {name}: {}",
                output.code
            );
        }
        assert!(
            output.code.contains("__vite_ssr_import__(\"./authored\")"),
            "{}",
            output.code
        );
        assert!(
            !output.code.contains("require(\"./authored\")"),
            "{}",
            output.code
        );
    }

    #[test]
    fn preserves_default_binding_in_mixed_namespace_imports() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            "import primary, * as namespace from './dependency.cjs'; export const values = [primary, primary(), namespace.default];",
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        assert!(!output.code.contains("[primary,"), "{}", output.code);
        assert!(output.code.contains(".default"), "{}", output.code);
        assert!(output.code.contains("(0,"), "{}", output.code);
    }

    #[test]
    fn renames_top_level_commonjs_host_bindings() {
        let mut commonjs = options(OxcSourceLanguage::TypeScript);
        commonjs.module_kind = OxcModuleKind::CommonJs;
        let output = compile_passthrough(
            concat!(
                "const require = 'user-require';\n",
                "const exports = 'user-exports';\n",
                "const module = 'user-module';\n",
                "const __filename = 'user-filename';\n",
                "const __dirname = 'user-dirname';\n",
                "const arguments = 'user-arguments';\n",
                "const Object = 'user-object';\n",
                "const WeakMap = 'user-weak-map';\n",
                "import dependency from './dependency.cjs';\n",
                "export const values = [require, exports, module, __filename, __dirname, arguments, Object, WeakMap, dependency.value];",
            ),
            "entry.cts",
            commonjs,
        );

        assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
        for name in [
            "require",
            "exports",
            "module",
            "filename",
            "dirname",
            "arguments",
            "Object",
            "WeakMap",
        ] {
            assert!(
                output.code.contains(&format!("__fict_cjs_user_{name}")),
                "missing renamed {name}: {}",
                output.code
            );
        }
        assert!(
            output
                .code
                .contains("__fict_cjs_load(require(\"./dependency.cjs\")"),
            "{}",
            output.code
        );
    }
}
