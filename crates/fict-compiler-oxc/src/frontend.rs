use std::collections::{BTreeMap, BTreeSet};

use fict_diagnostics::{
    Diagnostic, DiagnosticCode, DiagnosticSeverity, GuaranteeClass, SourceSpan,
};
use fict_emit::RuntimeFamily;
use fict_hir::{
    BindingId, FictMacroKind, ImportBinding, ImportKind, ImportedName, ModuleExport,
    ModuleLocalExport, Origin, ScopeId,
};
use oxc::{
    allocator::Allocator,
    ast::ast::{
        CallExpression, Expression, ImportDeclaration, ImportDeclarationSpecifier,
        ImportOrExportKind, Statement, TSExportAssignment, TSImportEqualsDeclaration,
        TSModuleDeclaration, TSModuleDeclarationBody, TSModuleDeclarationName, TSModuleReference,
    },
    ast_visit::{
        Visit,
        walk::{
            walk_call_expression, walk_export_named_declaration, walk_ts_import_equals_declaration,
            walk_ts_module_declaration,
        },
    },
    semantic::{Scoping, Semantic, SemanticBuilder},
    span::{GetSpan, Span},
    syntax::{
        module_record::{ExportExportName, ExportImportName, ModuleRecord},
        reference::ReferenceId,
        scope::ScopeFlags,
        symbol::SymbolFlags,
        symbol::SymbolId,
    },
};

use crate::{OxcCompileOptions, OxcModuleKind, OxcSourceLanguage};

use super::compile::{convert_diagnostics, parse_source, sorted};
use super::facts::{FictDirectiveKind, FrontendSourceFacts, collect_source_facts};

const FICT_MACRO_MODULES: &[&str] = &["fict", "fict/slim"];
const MEMO_MACRO_MODULES: &[&str] = &["fict", "fict/slim", "fict/plus"];
const FICT_RUNTIME_MODULES: &[&str] = &[
    "fict",
    "fict/advanced",
    "fict/internal",
    "fict/internal/list",
    "fict/jsx-runtime",
    "fict/jsx-dev-runtime",
    "fict/experimental/loader",
    "fict/plus",
    "fict/slim",
];
const STANDALONE_RUNTIME_MODULES: &[&str] = &[
    "@fictjs/runtime",
    "@fictjs/runtime/advanced",
    "@fictjs/runtime/internal",
    "@fictjs/runtime/internal/list",
    "@fictjs/runtime/jsx-runtime",
    "@fictjs/runtime/jsx-dev-runtime",
    "@fictjs/runtime/experimental/loader",
];

/// Owned source and semantic counts produced by the OXC frontend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendSourceSummary {
    /// Requested source language.
    pub language: OxcSourceLanguage,
    /// Requested module grammar.
    pub requested_module_kind: OxcModuleKind,
    /// Whether OXC resolved the parsed program as an ECMAScript module.
    pub parsed_as_module: bool,
    /// Whether OXC resolved the parsed program as CommonJS.
    pub parsed_as_commonjs: bool,
    /// UTF-8 source byte length.
    pub source_len: u32,
    /// Number of top-level statements.
    pub statement_count: u32,
    /// Number of semantic AST nodes.
    pub node_count: u32,
    /// Number of semantic scopes.
    pub scope_count: u32,
    /// Number of semantic symbols, including erased type-only symbols.
    pub symbol_count: u32,
    /// Number of identifier references.
    pub reference_count: u32,
}

/// Owned scope category independent of OXC scope flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FrontendScopeKind {
    /// File root scope.
    Module,
    /// Function scope.
    Function,
    /// Class static block.
    ClassStaticBlock,
    /// TypeScript namespace/module block.
    TypeScriptNamespace,
    /// Catch clause.
    Catch,
    /// Dynamic `with` scope.
    With,
    /// Ordinary lexical block.
    Block,
}

/// Arena-independent semantic scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendScope {
    /// Dense frontend scope identity.
    pub id: ScopeId,
    /// Lexical parent.
    pub parent: Option<ScopeId>,
    /// Scope category.
    pub kind: FrontendScopeKind,
    /// Whether strict mode applies.
    pub strict: bool,
    /// Whether the scope contains direct `eval`.
    pub contains_direct_eval: bool,
}

/// Owned semantic binding category before TypeScript runtime erasure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FrontendBindingKind {
    /// Function-scoped `var` or parameter.
    Var,
    /// Block-scoped `let`.
    Let,
    /// `const`.
    Const,
    /// Function declaration or named function expression.
    Function,
    /// Class binding.
    Class,
    /// Runtime import.
    Import,
    /// Runtime TypeScript `import alias = Local.Entity` binding.
    Alias,
    /// Catch parameter.
    Catch,
    /// Runtime enum.
    Enum,
    /// Runtime namespace/module.
    Namespace,
    /// Type-only declaration or import.
    TypeOnly,
    /// Ambient value declaration with no runtime storage in this file.
    Ambient,
    /// Semantic category not yet lowered by the HIR builder.
    Other,
}

/// Arena-independent semantic binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendBinding {
    /// Dense binding identity in semantic source order.
    pub id: BindingId,
    /// Declaring scope.
    pub scope: ScopeId,
    /// Binding category.
    pub kind: FrontendBindingKind,
    /// Source spelling for diagnostics only.
    pub display_name: String,
    /// Declaration span.
    pub declaration_span: SourceSpan,
    /// Import identity, if any.
    pub import: Option<ImportBinding>,
    /// Whether this declaration produces a runtime binding in the current file.
    pub is_runtime: bool,
    /// Number of resolved semantic references.
    pub reference_count: u32,
    /// Whether semantic analysis observed a write after declaration.
    pub mutated: bool,
}

/// Direct compiler-macro import confirmed from module and exported symbol identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendMacroImport {
    /// Macro semantics.
    pub kind: FictMacroKind,
    /// Resolved local binding identity.
    pub binding: BindingId,
    /// Exact source module.
    pub source: String,
    /// Exact imported name.
    pub imported_name: String,
    /// Local source spelling for diagnostics only.
    pub local_name: String,
    /// Import specifier span.
    pub span: SourceSpan,
}

/// Direct compiler-macro call or unresolved reserved macro spelling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendMacroCall {
    /// Macro semantics.
    pub kind: FictMacroKind,
    /// Resolved imported binding identity, absent only for an unresolved reserved spelling.
    pub binding: Option<BindingId>,
    /// Full call span.
    pub call_span: SourceSpan,
    /// Callee identifier span.
    pub callee_span: SourceSpan,
    /// Whether optional-call syntax was authored.
    pub optional: bool,
    /// OXC pure-comment fact on the call.
    pub pure: bool,
}

/// Imported macro binding used somewhere other than a direct call callee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendMacroValueUse {
    /// Macro semantics.
    pub kind: FictMacroKind,
    /// Resolved imported binding identity.
    pub binding: BindingId,
    /// Identifier reference span.
    pub span: SourceSpan,
}

/// Namespace macro-shaped call, retained for a structured unsupported diagnostic.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NamespaceMacroCall {
    /// Macro semantics implied by the statically known property.
    pub kind: FictMacroKind,
    /// Namespace import binding identity.
    pub namespace_binding: BindingId,
    /// Exact source module.
    pub source: String,
    /// Full call span.
    pub call_span: SourceSpan,
    /// Static or computed property span.
    pub property_span: SourceSpan,
    /// Whether optional-call syntax was authored.
    pub optional: bool,
}

/// Runtime binding exported from a local TypeScript namespace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendNamespaceExport {
    /// Namespace object binding that owns the exported property.
    pub namespace: BindingId,
    /// Exported property spelling.
    pub exported: String,
    /// Runtime binding assigned to the namespace property.
    pub target: BindingId,
    /// Authored member declaration origin.
    pub origin: SourceSpan,
}

/// A callable stored in an intact data property of an exported object literal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrontendReaderTarget {
    /// Resolve the function's reads after the call graph has converged.
    Local(fict_hir::FunctionId),
    /// An imported function already identified by the dependency's metadata.
    ImportedReader,
}

/// Complete owned frontend summary. No arena-backed AST or OXC ID escapes this value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendSummary {
    /// Source and semantic counts.
    pub source: FrontendSourceSummary,
    /// Directives, suppressions, pure annotations, and Fict JSDoc facts.
    pub source_facts: FrontendSourceFacts,
    /// Scopes in deterministic semantic order.
    pub scopes: Vec<FrontendScope>,
    /// Bindings in deterministic semantic order.
    pub bindings: Vec<FrontendBinding>,
    /// Whether the parser observed ECMAScript module syntax.
    pub has_module_syntax: bool,
    /// Package family selected from all authored static runtime imports.
    pub runtime_family: RuntimeFamily,
    /// Runtime module exports in deterministic source order using frontend binding identities.
    pub module_exports: Vec<ModuleExport>,
    /// Local TypeScript namespace exports in deterministic source order.
    pub namespace_exports: Vec<FrontendNamespaceExport>,
    /// Potential readers, keyed by module export and static property name.
    pub record_members: BTreeMap<String, BTreeMap<String, FrontendReaderTarget>>,
    /// Binding-confirmed macro imports.
    pub macro_imports: Vec<FrontendMacroImport>,
    /// Binding-confirmed macro calls in source order.
    pub macro_calls: Vec<FrontendMacroCall>,
    /// Invalid value uses of direct compiler macro imports.
    pub macro_value_uses: Vec<FrontendMacroValueUse>,
    /// Unsupported namespace macro-shaped calls in source order.
    pub namespace_macro_calls: Vec<NamespaceMacroCall>,
}

impl FrontendSummary {
    /// Whether the file-root directive prologue explicitly disables Fict compilation.
    #[must_use]
    pub fn program_compiler_disabled(&self) -> bool {
        let root_scope = self
            .scopes
            .iter()
            .find(|scope| scope.parent.is_none() && scope.kind == FrontendScopeKind::Module)
            .map(|scope| scope.id);
        self.source_facts.directives.iter().any(|directive| {
            Some(directive.scope) == root_scope
                && directive.kind == FictDirectiveKind::DisableFictCompiler
        })
    }
}

/// Frontend result. `summary` is absent whenever parser or semantic errors exist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontendOutput {
    /// Owned frontend facts on success.
    pub summary: Option<FrontendSummary>,
    /// Structured parser/semantic diagnostics.
    pub diagnostics: Vec<Diagnostic>,
}

/// Parse and semantically analyze source into an arena-independent frontend summary.
#[must_use]
pub fn analyze_frontend(source: &str, options: OxcCompileOptions) -> FrontendOutput {
    with_analyzed_frontend(source, options, |summary, diagnostics, _, _| {
        FrontendOutput {
            summary: Some(summary),
            diagnostics,
        }
    })
    .unwrap_or_else(|diagnostics| FrontendOutput {
        summary: None,
        diagnostics,
    })
}

// The callback can reuse the verified AST and semantic graph within this request.
// Its result cannot borrow the local arena, preserving the owned-IR boundary.
pub(crate) fn with_analyzed_frontend<T>(
    source: &str,
    options: OxcCompileOptions,
    finish: impl FnOnce(
        FrontendSummary,
        Vec<Diagnostic>,
        &oxc::ast::ast::Program<'_>,
        &Semantic<'_>,
    ) -> T,
) -> Result<T, Vec<Diagnostic>> {
    let Ok(source_len) = u32::try_from(source.len()) else {
        return Err(vec![
            Diagnostic::new(
                diagnostic_code("FICT-SOURCE-LIMIT"),
                DiagnosticSeverity::Error,
                "source exceeds the native compiler's 32-bit byte-offset limit",
            )
            .with_guarantee_class(GuaranteeClass::Unsupported),
        ]);
    };

    let allocator = Allocator::default();
    let parsed = parse_source(&allocator, source, options);
    if !parsed.diagnostics.is_empty() {
        return Err(sorted(convert_diagnostics(
            parsed.diagnostics,
            "FICT-PARSE",
        )));
    }

    let module_record = parsed.module_record;
    let program = parsed.program;
    let semantic_result = SemanticBuilder::new()
        .with_build_nodes(true)
        .with_check_syntax_error(true)
        .with_enum_eval(true)
        .build(&program);
    let has_errors = semantic_result.diagnostics.has_errors();
    let diagnostics = sorted(convert_diagnostics(
        semantic_result.diagnostics,
        "FICT-SEMANTIC",
    ));
    if has_errors {
        return Err(diagnostics);
    }

    let semantic = semantic_result.semantic;
    let summary = build_summary(
        source,
        source_len,
        options,
        &program,
        &module_record,
        &semantic,
    );
    Ok(finish(summary, diagnostics, &program, &semantic))
}

fn build_summary(
    source_text: &str,
    source_len: u32,
    options: OxcCompileOptions,
    program: &oxc::ast::ast::Program<'_>,
    module_record: &ModuleRecord<'_>,
    semantic: &Semantic<'_>,
) -> FrontendSummary {
    let mut import_collector = ImportCollector::default();
    import_collector.visit_program(program);
    let ImportCollector {
        records: import_records,
        local_aliases,
    } = import_collector;
    let import_by_symbol: BTreeMap<_, _> = import_records
        .iter()
        .map(|record| (record.symbol, record))
        .collect();

    let scoping = semantic.scoping();
    let scopes = build_scopes(scoping);
    let bindings = build_bindings(scoping, &import_by_symbol, &local_aliases);
    let symbol_to_binding: BTreeMap<_, _> = scoping
        .symbol_ids()
        .enumerate()
        .map(|(index, symbol)| (symbol, binding_id(index)))
        .collect();
    let module_exports = build_module_exports(
        program,
        module_record,
        scoping,
        &symbol_to_binding,
        &bindings,
    );
    let mut namespace_collector = NamespaceExportCollector {
        symbol_to_binding: &symbol_to_binding,
        stack: Vec::new(),
        exports: Vec::new(),
    };
    namespace_collector.visit_program(program);
    namespace_collector
        .exports
        .sort_by_key(|export| (export.origin.start(), export.origin.end()));
    let has_typescript_export_assignment = program
        .body
        .iter()
        .any(|statement| matches!(statement, Statement::TSExportAssignment(_)));

    let mut direct_macros = BTreeMap::new();
    let mut namespace_macros = BTreeMap::new();
    let mut macro_imports = Vec::new();
    for record in &import_records {
        let Some(binding) = symbol_to_binding.get(&record.symbol).copied() else {
            continue;
        };
        if record.type_only {
            continue;
        }
        match &record.imported {
            ImportedName::Named(imported_name) => {
                if let Some(kind) = macro_kind(&record.source, imported_name) {
                    direct_macros.insert(record.symbol, (kind, binding));
                    macro_imports.push(FrontendMacroImport {
                        kind,
                        binding,
                        source: record.source.clone(),
                        imported_name: imported_name.clone(),
                        local_name: record.local_name.clone(),
                        span: record.span,
                    });
                }
            }
            ImportedName::Namespace | ImportedName::ImportEquals
                if FICT_MACRO_MODULES.contains(&record.source.as_str())
                    || MEMO_MACRO_MODULES.contains(&record.source.as_str()) =>
            {
                namespace_macros.insert(record.symbol, (binding, record.source.clone()));
            }
            ImportedName::Default | ImportedName::Namespace | ImportedName::ImportEquals => {}
        }
    }

    let mut macro_collector = MacroCollector {
        scoping,
        direct_macros: &direct_macros,
        namespace_macros: &namespace_macros,
        calls: Vec::new(),
        namespace_calls: Vec::new(),
        callee_references: BTreeSet::new(),
    };
    macro_collector.visit_program(program);

    let mut macro_value_uses = Vec::new();
    for (symbol, (kind, binding)) in &direct_macros {
        for reference_id in scoping.get_resolved_reference_ids(*symbol) {
            if macro_collector.callee_references.contains(reference_id) {
                continue;
            }
            let reference = scoping.get_reference(*reference_id);
            if !reference.is_value() {
                continue;
            }
            macro_value_uses.push(FrontendMacroValueUse {
                kind: *kind,
                binding: *binding,
                span: source_span(semantic.reference_span(reference)),
            });
        }
    }

    macro_imports.sort_by_key(|fact| (fact.span.start(), fact.binding));
    macro_collector
        .calls
        .sort_by_key(|fact| (fact.call_span.start(), fact.binding));
    macro_value_uses.sort_by_key(|fact| (fact.span.start(), fact.binding));
    macro_collector
        .namespace_calls
        .sort_by_key(|fact| (fact.call_span.start(), fact.namespace_binding));

    let stats = semantic.stats();
    FrontendSummary {
        source: FrontendSourceSummary {
            language: options.language,
            requested_module_kind: options.module_kind,
            parsed_as_module: program.source_type.is_module(),
            parsed_as_commonjs: program.source_type.is_commonjs(),
            source_len,
            statement_count: count_u32(program.body.len()),
            node_count: stats.nodes,
            scope_count: stats.scopes,
            symbol_count: stats.symbols,
            reference_count: stats.references,
        },
        source_facts: collect_source_facts(source_text, program),
        scopes,
        bindings,
        has_module_syntax: module_record.has_module_syntax || has_typescript_export_assignment,
        runtime_family: detect_runtime_family(program),
        module_exports,
        namespace_exports: namespace_collector.exports,
        record_members: BTreeMap::new(),
        macro_imports,
        macro_calls: macro_collector.calls,
        macro_value_uses,
        namespace_macro_calls: macro_collector.namespace_calls,
    }
}

fn detect_runtime_family(program: &oxc::ast::ast::Program<'_>) -> RuntimeFamily {
    let mut saw_standalone = false;
    for statement in &program.body {
        let source = match statement {
            Statement::ImportDeclaration(declaration) => Some(declaration.source.value.as_str()),
            Statement::ExportNamedDeclaration(declaration) => declaration
                .source
                .as_ref()
                .map(|source| source.value.as_str()),
            Statement::ExportAllDeclaration(declaration) => Some(declaration.source.value.as_str()),
            Statement::TSImportEqualsDeclaration(declaration) => {
                if let TSModuleReference::ExternalModuleReference(reference) =
                    &declaration.module_reference
                {
                    Some(reference.expression.value.as_str())
                } else {
                    None
                }
            }
            _ => None,
        };
        let Some(source) = source else { continue };
        if FICT_RUNTIME_MODULES.contains(&source) {
            return RuntimeFamily::Fict;
        }
        saw_standalone |= STANDALONE_RUNTIME_MODULES.contains(&source);
    }
    if saw_standalone {
        RuntimeFamily::Runtime
    } else {
        RuntimeFamily::Fict
    }
}

struct NamespaceExportCollector<'facts> {
    symbol_to_binding: &'facts BTreeMap<SymbolId, BindingId>,
    stack: Vec<SymbolId>,
    exports: Vec<FrontendNamespaceExport>,
}

impl NamespaceExportCollector<'_> {
    fn push(&mut self, binding: &oxc::ast::ast::BindingIdentifier<'_>) {
        let Some(symbol) = binding.symbol_id.get() else {
            return;
        };
        self.push_parts(symbol, binding.name.to_string(), binding.span);
    }

    fn push_parts(&mut self, symbol: SymbolId, exported: String, span: Span) {
        let (Some(namespace), Some(target)) = (
            self.stack
                .last()
                .and_then(|symbol| self.symbol_to_binding.get(symbol)),
            self.symbol_to_binding.get(&symbol),
        ) else {
            return;
        };
        self.exports.push(FrontendNamespaceExport {
            namespace: *namespace,
            exported,
            target: *target,
            origin: source_span(span),
        });
    }

    fn collect_declaration(&mut self, declaration: &oxc::ast::ast::Declaration<'_>) {
        use oxc::ast::ast::Declaration;
        match declaration {
            Declaration::VariableDeclaration(variable) => {
                let mut names = NamespaceBindingCollector::default();
                for declarator in &variable.declarations {
                    names.visit_binding_pattern(&declarator.id);
                }
                for (symbol, name, span) in names.bindings {
                    self.push_parts(symbol, name, span);
                }
            }
            Declaration::FunctionDeclaration(function) => {
                if let Some(binding) = &function.id {
                    self.push(binding);
                }
            }
            Declaration::ClassDeclaration(class) => {
                if let Some(binding) = &class.id {
                    self.push(binding);
                }
            }
            Declaration::TSEnumDeclaration(enumeration) => self.push(&enumeration.id),
            Declaration::TSImportEqualsDeclaration(import) => self.push(&import.id),
            Declaration::TSModuleDeclaration(namespace) => {
                if let TSModuleDeclarationName::Identifier(binding) = &namespace.id {
                    self.push(binding);
                }
            }
            Declaration::TSTypeAliasDeclaration(_)
            | Declaration::TSInterfaceDeclaration(_)
            | Declaration::TSGlobalDeclaration(_) => {}
        }
    }
}

impl<'a> Visit<'a> for NamespaceExportCollector<'_> {
    fn visit_export_named_declaration(
        &mut self,
        declaration: &oxc::ast::ast::ExportNamedDeclaration<'a>,
    ) {
        if !self.stack.is_empty()
            && let Some(runtime) = &declaration.declaration
        {
            self.collect_declaration(runtime);
        }
        walk_export_named_declaration(self, declaration);
    }

    fn visit_ts_module_declaration(&mut self, namespace: &TSModuleDeclaration<'a>) {
        let TSModuleDeclarationName::Identifier(identifier) = &namespace.id else {
            walk_ts_module_declaration(self, namespace);
            return;
        };
        let Some(symbol) = identifier.symbol_id.get() else {
            walk_ts_module_declaration(self, namespace);
            return;
        };
        self.stack.push(symbol);
        if let Some(TSModuleDeclarationBody::TSModuleDeclaration(nested)) = &namespace.body
            && let TSModuleDeclarationName::Identifier(binding) = &nested.id
        {
            self.push(binding);
        }
        walk_ts_module_declaration(self, namespace);
        self.stack.pop();
    }
}

#[derive(Default)]
struct NamespaceBindingCollector {
    bindings: Vec<(SymbolId, String, Span)>,
}

impl<'a> Visit<'a> for NamespaceBindingCollector {
    fn visit_binding_identifier(&mut self, binding: &oxc::ast::ast::BindingIdentifier<'a>) {
        if let Some(symbol) = binding.symbol_id.get() {
            self.bindings
                .push((symbol, binding.name.to_string(), binding.span));
        }
    }
}

pub(super) fn default_export_expression<'a>(
    program: &'a oxc::ast::ast::Program<'a>,
) -> Option<&'a Expression<'a>> {
    program.body.iter().find_map(|statement| {
        let Statement::ExportDefaultDeclaration(decl) = statement else {
            return None;
        };
        Some(decl.declaration.as_expression()?.get_inner_expression())
    })
}

fn build_module_exports(
    program: &oxc::ast::ast::Program<'_>,
    module_record: &ModuleRecord<'_>,
    scoping: &Scoping,
    symbol_to_binding: &BTreeMap<SymbolId, BindingId>,
    bindings: &[FrontendBinding],
) -> Vec<ModuleExport> {
    let mut exports = Vec::new();

    for assignment in program.body.iter().filter_map(|statement| {
        let Statement::TSExportAssignment(assignment) = statement else {
            return None;
        };
        Some(assignment)
    }) {
        exports.push(ModuleExport::Local {
            exported: "default".into(),
            target: export_assignment_target(assignment, scoping, symbol_to_binding, bindings),
            origin: Origin::source(source_span(assignment.span)),
        });
    }

    let default_expression = default_export_expression(program);
    for entry in &module_record.local_export_entries {
        if entry.is_type {
            continue;
        }
        let Some(exported) = export_name(&entry.export_name) else {
            continue;
        };
        let expression = matches!(entry.export_name, ExportExportName::Default(_))
            .then_some(default_expression)
            .flatten();
        let reference = expression.and_then(Expression::get_identifier_reference);
        let name = reference
            .map(|id| id.name.as_str())
            .or_else(|| entry.local_name.name().map(|name| name.as_str()));
        let target = if let Some(local_name) = name {
            let Some(symbol) = scoping.get_root_binding(local_name.into()) else {
                continue;
            };
            let Some(binding) = symbol_to_binding.get(&symbol).copied() else {
                continue;
            };
            if !bindings
                .get(binding.as_usize())
                .is_some_and(|binding| binding.is_runtime)
            {
                continue;
            }
            if reference.is_some() {
                ModuleLocalExport::DefaultReference(binding)
            } else {
                ModuleLocalExport::Binding(binding)
            }
        } else {
            ModuleLocalExport::DefaultExpression
        };
        exports.push(ModuleExport::Local {
            exported,
            target,
            origin: Origin::source(source_span(expression.map_or(entry.span, GetSpan::span))),
        });
    }

    for entry in &module_record.indirect_export_entries {
        if entry.is_type {
            continue;
        }
        let (Some(exported), Some(module_request), Some(imported)) = (
            export_name(&entry.export_name),
            entry.module_request.as_ref(),
            re_export_import(&entry.import_name),
        ) else {
            continue;
        };
        exports.push(ModuleExport::ReExport {
            exported,
            source: module_request.name.to_string(),
            imported,
            origin: Origin::source(source_span(entry.span)),
        });
    }

    for entry in &module_record.star_export_entries {
        if entry.is_type {
            continue;
        }
        let Some(module_request) = entry.module_request.as_ref() else {
            continue;
        };
        exports.push(ModuleExport::Star {
            source: module_request.name.to_string(),
            origin: Origin::source(source_span(entry.span)),
        });
    }

    exports.sort_by_key(|export| {
        let span = export.origin().primary_span;
        let rank = match export {
            ModuleExport::Local { .. } => 0_u8,
            ModuleExport::ReExport { .. } => 1,
            ModuleExport::Star { .. } => 2,
        };
        (
            span.map_or(u32::MAX, SourceSpan::start),
            span.map_or(u32::MAX, SourceSpan::end),
            rank,
        )
    });
    exports
}

fn export_assignment_target(
    assignment: &TSExportAssignment<'_>,
    scoping: &Scoping,
    symbol_to_binding: &BTreeMap<SymbolId, BindingId>,
    bindings: &[FrontendBinding],
) -> ModuleLocalExport {
    let Expression::Identifier(identifier) = &assignment.expression else {
        return ModuleLocalExport::DefaultExpression;
    };
    let Some(symbol) = identifier
        .reference_id
        .get()
        .and_then(|reference| scoping.get_reference(reference).symbol_id())
    else {
        return ModuleLocalExport::DefaultExpression;
    };
    let Some(binding) = symbol_to_binding.get(&symbol).copied() else {
        return ModuleLocalExport::DefaultExpression;
    };
    if bindings
        .get(binding.as_usize())
        .is_some_and(|binding| binding.is_runtime)
    {
        ModuleLocalExport::Binding(binding)
    } else {
        ModuleLocalExport::DefaultExpression
    }
}

fn export_name(name: &ExportExportName<'_>) -> Option<String> {
    match name {
        ExportExportName::Name(name) => Some(name.name.to_string()),
        ExportExportName::Default(_) => Some("default".into()),
        ExportExportName::Null => None,
    }
}

fn re_export_import(name: &ExportImportName<'_>) -> Option<ImportedName> {
    match name {
        ExportImportName::Name(name) if name.name == "default" => Some(ImportedName::Default),
        ExportImportName::Name(name) => Some(ImportedName::Named(name.name.to_string())),
        ExportImportName::All => Some(ImportedName::Namespace),
        ExportImportName::AllButDefault | ExportImportName::Null => None,
    }
}

fn build_scopes(scoping: &Scoping) -> Vec<FrontendScope> {
    scoping
        .scope_descendants_from_root()
        .enumerate()
        .map(|(index, scope)| {
            let flags = scoping.scope_flags(scope);
            FrontendScope {
                id: scope_id(index),
                parent: scoping
                    .scope_parent_id(scope)
                    .map(|parent| scope_id(parent.index())),
                kind: scope_kind(flags),
                strict: flags.is_strict_mode(),
                contains_direct_eval: flags.contains_direct_eval(),
            }
        })
        .collect()
}

fn build_bindings(
    scoping: &Scoping,
    imports: &BTreeMap<SymbolId, &ImportRecord>,
    local_aliases: &BTreeSet<SymbolId>,
) -> Vec<FrontendBinding> {
    scoping
        .symbol_ids()
        .enumerate()
        .map(|(index, symbol)| {
            let flags = scoping.symbol_flags(symbol);
            let import = imports.get(&symbol).map(|record| ImportBinding {
                source: record.source.clone(),
                namespace_path: Vec::new(),
                imported: record.imported.clone(),
                kind: if record.type_only {
                    ImportKind::TypeOnly
                } else {
                    ImportKind::Value
                },
                reactive: None,
                reactive_members: Vec::new(),
                hook_return: None,
                hook_members: Vec::new(),
            });
            FrontendBinding {
                id: binding_id(index),
                scope: scope_id(scoping.symbol_scope_id(symbol).index()),
                kind: if local_aliases.contains(&symbol) && symbol_is_runtime(flags) {
                    FrontendBindingKind::Alias
                } else {
                    binding_kind(flags)
                },
                display_name: scoping.symbol_name(symbol).into(),
                declaration_span: source_span(scoping.symbol_span(symbol)),
                import,
                is_runtime: symbol_is_runtime(flags),
                reference_count: count_u32(scoping.get_resolved_reference_ids(symbol).len()),
                mutated: scoping.symbol_is_mutated(symbol),
            }
        })
        .collect()
}

pub(crate) fn symbol_is_runtime(flags: SymbolFlags) -> bool {
    flags.is_value() && !flags.contains(SymbolFlags::Ambient | SymbolFlags::TypeImport)
}

fn scope_kind(flags: ScopeFlags) -> FrontendScopeKind {
    if flags.is_top() {
        FrontendScopeKind::Module
    } else if flags.is_function() {
        FrontendScopeKind::Function
    } else if flags.is_class_static_block() {
        FrontendScopeKind::ClassStaticBlock
    } else if flags.is_ts_module_block() {
        FrontendScopeKind::TypeScriptNamespace
    } else if flags.is_catch_clause() {
        FrontendScopeKind::Catch
    } else if flags.is_with() {
        FrontendScopeKind::With
    } else {
        FrontendScopeKind::Block
    }
}

fn binding_kind(flags: SymbolFlags) -> FrontendBindingKind {
    if flags.contains(SymbolFlags::Ambient) {
        FrontendBindingKind::Ambient
    } else if flags.contains(SymbolFlags::TypeImport) || (flags.is_type() && !flags.is_value()) {
        FrontendBindingKind::TypeOnly
    } else if flags.contains(SymbolFlags::Import) {
        FrontendBindingKind::Import
    } else if flags.contains(SymbolFlags::CatchVariable) {
        FrontendBindingKind::Catch
    } else if flags.is_function() {
        FrontendBindingKind::Function
    } else if flags.is_class() {
        FrontendBindingKind::Class
    } else if flags.contains(SymbolFlags::Enum) {
        FrontendBindingKind::Enum
    } else if flags.intersects(SymbolFlags::ValueModule | SymbolFlags::NamespaceModule) {
        FrontendBindingKind::Namespace
    } else if flags.is_const_variable() {
        FrontendBindingKind::Const
    } else if flags.contains(SymbolFlags::BlockScopedVariable) {
        FrontendBindingKind::Let
    } else if flags.contains(SymbolFlags::FunctionScopedVariable) {
        FrontendBindingKind::Var
    } else {
        FrontendBindingKind::Other
    }
}

#[derive(Debug, Clone)]
struct ImportRecord {
    symbol: SymbolId,
    source: String,
    imported: ImportedName,
    local_name: String,
    type_only: bool,
    span: SourceSpan,
}

#[derive(Default)]
struct ImportCollector {
    records: Vec<ImportRecord>,
    local_aliases: BTreeSet<SymbolId>,
}

impl<'a> Visit<'a> for ImportCollector {
    fn visit_import_declaration(&mut self, declaration: &ImportDeclaration<'a>) {
        let Some(specifiers) = &declaration.specifiers else {
            return;
        };
        for specifier in specifiers {
            let local = specifier.local();
            let Some(symbol) = local.symbol_id.get() else {
                continue;
            };
            let (imported, specifier_type_only) = match specifier {
                ImportDeclarationSpecifier::ImportSpecifier(specifier) => (
                    ImportedName::Named(specifier.imported.name().to_string()),
                    specifier.import_kind == ImportOrExportKind::Type,
                ),
                ImportDeclarationSpecifier::ImportDefaultSpecifier(_) => {
                    (ImportedName::Default, false)
                }
                ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => {
                    (ImportedName::Namespace, false)
                }
            };
            self.records.push(ImportRecord {
                symbol,
                source: declaration.source.value.to_string(),
                imported,
                local_name: local.name.to_string(),
                type_only: declaration.import_kind == ImportOrExportKind::Type
                    || specifier_type_only,
                span: source_span(specifier.span()),
            });
        }
    }

    fn visit_ts_import_equals_declaration(&mut self, declaration: &TSImportEqualsDeclaration<'a>) {
        if let Some(symbol) = declaration.id.symbol_id.get() {
            match &declaration.module_reference {
                TSModuleReference::ExternalModuleReference(reference) => {
                    self.records.push(ImportRecord {
                        symbol,
                        source: reference.expression.value.to_string(),
                        imported: ImportedName::ImportEquals,
                        local_name: declaration.id.name.to_string(),
                        type_only: declaration.import_kind == ImportOrExportKind::Type,
                        span: source_span(declaration.id.span),
                    });
                }
                TSModuleReference::IdentifierReference(_) | TSModuleReference::QualifiedName(_) => {
                    self.local_aliases.insert(symbol);
                }
            }
        }
        walk_ts_import_equals_declaration(self, declaration);
    }
}

struct MacroCollector<'semantic, 'facts> {
    scoping: &'semantic Scoping,
    direct_macros: &'facts BTreeMap<SymbolId, (FictMacroKind, BindingId)>,
    namespace_macros: &'facts BTreeMap<SymbolId, (BindingId, String)>,
    calls: Vec<FrontendMacroCall>,
    namespace_calls: Vec<NamespaceMacroCall>,
    callee_references: BTreeSet<ReferenceId>,
}

impl<'a> Visit<'a> for MacroCollector<'_, '_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let (callee, sequence_wrapped) = unwrap_macro_callee(&call.callee);
        match callee {
            Expression::Identifier(identifier) => {
                if let Some((reference_id, symbol)) = resolved_identifier(self.scoping, identifier)
                    && let Some((kind, binding)) = self.direct_macros.get(&symbol)
                {
                    if *kind == FictMacroKind::Memo || !sequence_wrapped {
                        self.callee_references.insert(reference_id);
                        self.calls.push(FrontendMacroCall {
                            kind: *kind,
                            binding: Some(*binding),
                            call_span: source_span(call.span),
                            callee_span: source_span(identifier.span),
                            optional: call.optional,
                            pure: call.pure,
                        });
                    }
                } else if identifier.reference_id.get().is_some_and(|reference| {
                    self.scoping.get_reference(reference).symbol_id().is_none()
                }) && let Some(kind) = macro_kind("fict", identifier.name.as_str())
                {
                    self.calls.push(FrontendMacroCall {
                        kind,
                        binding: None,
                        call_span: source_span(call.span),
                        callee_span: source_span(identifier.span),
                        optional: call.optional,
                        pure: call.pure,
                    });
                }
            }
            Expression::StaticMemberExpression(_) | Expression::ComputedMemberExpression(_) => {
                let member = match callee {
                    Expression::StaticMemberExpression(member) => Some((
                        &member.object,
                        member.property.name.as_str(),
                        member.property.span,
                        member.optional,
                    )),
                    Expression::ComputedMemberExpression(member) => {
                        match unwrap_transparent_callee(&member.expression) {
                            Expression::StringLiteral(property) => Some((
                                &member.object,
                                property.value.as_str(),
                                property.span,
                                member.optional,
                            )),
                            _ => None,
                        }
                    }
                    _ => None,
                };
                if let Some((object, property, property_span, member_optional)) = member
                    && let Expression::Identifier(object) = unwrap_transparent_callee(object)
                    && let Some((_, symbol)) = resolved_identifier(self.scoping, object)
                    && let Some((binding, source)) = self.namespace_macros.get(&symbol)
                    && let Some(kind) = macro_kind(source, property)
                {
                    self.namespace_calls.push(NamespaceMacroCall {
                        kind,
                        namespace_binding: *binding,
                        source: source.clone(),
                        call_span: source_span(call.span),
                        property_span: source_span(property_span),
                        optional: call.optional || member_optional,
                    });
                }
            }
            _ => {}
        }
        walk_call_expression(self, call);
    }
}

fn unwrap_macro_callee<'expression>(
    expression: &'expression Expression<'_>,
) -> (&'expression Expression<'expression>, bool) {
    let mut current = expression;
    let mut sequence_wrapped = false;
    loop {
        current = match current {
            Expression::ParenthesizedExpression(expression) => &expression.expression,
            Expression::TSAsExpression(expression) => &expression.expression,
            Expression::TSSatisfiesExpression(expression) => &expression.expression,
            Expression::TSTypeAssertion(expression) => &expression.expression,
            Expression::TSNonNullExpression(expression) => &expression.expression,
            Expression::TSInstantiationExpression(expression) => &expression.expression,
            Expression::SequenceExpression(expression) => {
                let Some(last) = expression.expressions.last() else {
                    return (current, sequence_wrapped);
                };
                sequence_wrapped = true;
                last
            }
            _ => return (current, sequence_wrapped),
        };
    }
}

fn resolved_identifier(
    scoping: &Scoping,
    identifier: &oxc::ast::ast::IdentifierReference<'_>,
) -> Option<(ReferenceId, SymbolId)> {
    let reference_id = identifier.reference_id.get()?;
    let symbol = scoping.get_reference(reference_id).symbol_id()?;
    Some((reference_id, symbol))
}

fn unwrap_transparent_callee<'expression>(
    expression: &'expression Expression<'_>,
) -> &'expression Expression<'expression> {
    let mut current = expression;
    loop {
        current = match current {
            Expression::ParenthesizedExpression(expression) => &expression.expression,
            Expression::TSAsExpression(expression) => &expression.expression,
            Expression::TSSatisfiesExpression(expression) => &expression.expression,
            Expression::TSTypeAssertion(expression) => &expression.expression,
            Expression::TSNonNullExpression(expression) => &expression.expression,
            Expression::TSInstantiationExpression(expression) => &expression.expression,
            _ => return current,
        };
    }
}

pub(crate) fn macro_kind(source: &str, imported_name: &str) -> Option<FictMacroKind> {
    match imported_name {
        "$state" if FICT_MACRO_MODULES.contains(&source) => Some(FictMacroKind::State),
        "$effect" if FICT_MACRO_MODULES.contains(&source) => Some(FictMacroKind::Effect),
        "$memo" if MEMO_MACRO_MODULES.contains(&source) => Some(FictMacroKind::Memo),
        "$async" if FICT_MACRO_MODULES.contains(&source) => Some(FictMacroKind::Async),
        _ => None,
    }
}

fn source_span(span: Span) -> SourceSpan {
    SourceSpan::new(span.start, span.end).expect("OXC spans must be ordered")
}

fn binding_id(index: usize) -> BindingId {
    BindingId::new(count_u32(index))
}

pub(super) fn scope_id(index: usize) -> ScopeId {
    ScopeId::new(count_u32(index))
}

fn count_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn diagnostic_code(value: &'static str) -> DiagnosticCode {
    DiagnosticCode::new(value).expect("frontend diagnostic literals must be valid")
}
