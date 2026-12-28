// ============================================================================
// Types and Constants
// ============================================================================

import type { MODULE_REACTIVE_METADATA_VERSION } from './metadata-protocol.generated'

export {
  MAX_METADATA_NAMESPACE_DEPTH,
  MODULE_REACTIVE_METADATA_VERSION,
} from './metadata-protocol.generated'

export type FictDiagnosticSeverity = 'error' | 'warning' | 'info'

export type FictDiagnosticGuaranteeClass =
  | 'notApplicable'
  | 'advisory'
  | 'fallback'
  | 'unsupported'
  | 'internal'

/** Half-open UTF-8 byte range in the compilation source. */
export interface FictSourceSpan {
  start: number
  end: number
}

export interface FictDiagnosticLabel {
  span: FictSourceSpan
  message: string
}

/** Structured native diagnostic before host-specific code-frame rendering. */
export interface FictDiagnostic {
  code: string
  severity: FictDiagnosticSeverity
  message: string
  primarySpan: FictSourceSpan | null
  secondaryLabels: FictDiagnosticLabel[]
  help: string | null
  notes: string[]
  guaranteeClass: FictDiagnosticGuaranteeClass
}

/** Sanitized context present only when the native boundary contains an internal panic. */
export interface CompilerInternalError {
  schemaVersion: 1
  incidentId: string
  stage: string
  compilerVersion: string
  compilerBuildId: string
  sourceRevision: string | null
  nativeTarget: string
  requestFingerprint: string | null
  sourceHash: string | null
  optionsFingerprint: string | null
  panicCategory: string
  backtraceHash: string | null
}

export type CompilerExplainEventKind =
  | 'source-signal'
  | 'source-effect'
  | 'source-memo'
  | 'source-async'
  | 'source-jsx'
  | 'source-control-flow'
  | 'runtime-helper'
  | 'diagnostic'

export type ReactiveExportKind =
  | 'signal'
  | 'memo'
  | 'store'
  | 'async'
  | 'asyncAccessor'
  | 'resource'
  | 'reader'

export type ModuleReactiveMetadataVersion = 1 | 2 | typeof MODULE_REACTIVE_METADATA_VERSION

export interface HookReturnInfoSerializable {
  objectProps?: Record<string, ReactiveExportKind> | undefined
  arrayProps?: Record<string, ReactiveExportKind> | undefined
  directAccessor?: ReactiveExportKind | undefined
}

export interface ModuleReactiveMetadata {
  version: ModuleReactiveMetadataVersion
  exports: Record<string, ReactiveExportKind>
  hooks?: Record<string, HookReturnInfoSerializable>
  origins?: Record<string, [string, string] | null>
  namespaces?: Record<string, ModuleReactiveMetadata>
}

export type MetadataResolutionStatus = 'resolved' | 'opaque' | 'missing' | 'incompleteCycle'

/** Bundler-authoritative metadata snapshot; callbacks never cross the native boundary. */
export interface ResolvedMetadataInput {
  request: string
  resolvedId: string | null
  status: MetadataResolutionStatus
  metadata: ModuleReactiveMetadata | null
  fingerprint: string
}

export const COMPILER_PROTOCOL_VERSION = 1

export type CompilerProtocolVersion = typeof COMPILER_PROTOCOL_VERSION

export type SourceLanguage = 'js' | 'jsx' | 'ts' | 'tsx'

export type ModuleKind = 'module' | 'script' | 'commonjs' | 'unambiguous'

export type NativeOptimizeLevel = 'safe' | 'full'

export type NativeWarningLevel = 'off' | 'warn' | 'error'

export interface CompilerPreviewOptions {
  /**
   * @experimental Enables the unfrozen resumable-handler/QRL protocol. Omit this option or use
   * eager event handlers for the stable compilation path.
   */
  resumable?: boolean
  /**
   * @experimental Selects handlers for the unfrozen resumable protocol automatically. Keep this
   * disabled and use eager event handlers for stable behavior.
   */
  autoExtractHandlers?: boolean
  /**
   * @experimental Tunes a heuristic of the unfrozen resumable protocol. Keep automatic extraction
   * disabled for the stable compilation path.
   */
  autoExtractThreshold?: number
}

export interface NativeTypeScriptOptions {
  allowNamespaces?: boolean
  onlyRemoveTypeImports?: boolean
  optimizeConstEnums?: boolean
  optimizeEnums?: boolean
  rewriteImportExtensions?: boolean
  removeClassFieldsWithoutInitializer?: boolean
}

/** Serializable options accepted by the native core; callbacks and host I/O are excluded. */
export interface NativeCompilerOptions {
  /** Include source labels for reactive runtime DevTools registrations. */
  dev?: boolean
  sourcemap?: boolean
  explain?: boolean
  /**
   * Lower supported reactive control-flow returns through lazy runtime branches. Disabling this
   * capability makes reactive branch returns a strict FICT-R006 fallback.
   */
  lazyConditional?: boolean
  /** Cache repeated signal/accessor reads within safe synchronous callback blocks. */
  getterCache?: boolean
  fineGrainedDom?: boolean
  optimize?: boolean
  /** Select conservative output or opt-in proven algebraic and constant folding. */
  optimizeLevel?: NativeOptimizeLevel
  /** Inline eligible single-use derived memos with user-authored names. */
  inlineDerivedMemos?: boolean
  strictReactivity?: boolean
  strictGuarantee?: boolean
  warningsAsErrors?: boolean | string[]
  warningLevels?: Record<string, NativeWarningLevel>
  /**
   * Direct identifier or static-member names whose first callback argument is
   * a reactive scope (for example, `renderHook(...)` or `utils.renderHook(...)`).
   * Computed and aliased calls are intentionally not matched.
   */
  reactiveScopes?: string[]
  /** UTF-8 receiver spans with a standard array contract from the host TypeScript project. */
  arrayReceiverSpans?: [number, number][]
  /** UTF-8 spans of arguments and receivers that are primitives in the host TypeScript project. */
  primitiveValueSpans?: [number, number][]
  /** @internal Verified direct ESM producers from this build, keyed by source request. */
  templateImports?: Record<string, TemplateExports>
  typescript?: NativeTypeScriptOptions
  preview?: CompilerPreviewOptions | null
}

/** Standard non-indexed Source Map v3. Hosts must flatten indexed `sections` before a request. */
export interface RawSourceMap {
  version: 3
  file?: string
  sourceRoot?: string
  sources: string[]
  sourcesContent?: (string | null)[]
  names?: string[]
  mappings: string
  x_google_ignoreList?: number[]
}

/** Native per-request ceilings. Values may be lowered but cannot exceed the documented hard cap. */
export interface RequestLimits {
  /** Default 16 MiB; hard cap 64 MiB. Checked before parsing. */
  maxSourceBytes?: number
  /** Default 64 MiB; hard cap 256 MiB. Counts the complete decoded JSON request. */
  maxRequestBytes?: number
  /** Default 32 MiB; hard cap 128 MiB. Applies to input and aggregate generated maps. */
  maxSourceMapBytes?: number
  /** Default 16 MiB; hard cap 64 MiB. */
  maxMetadataBytes?: number
  /** Default 1,000,000; hard cap 8,000,000. Checked before HIR construction. */
  maxAstNodes?: number
  /** Default 250,000; hard cap 1,000,000. Checked before HIR construction. */
  maxScopes?: number
  /** Default 500,000; hard cap 2,000,000. Checked before HIR construction. */
  maxSymbols?: number
  /** Default 2,000,000; hard cap 8,000,000. Checked before compiler passes. */
  maxHirNodes?: number
  /** Default 2,048; hard cap 16,384. */
  maxDiagnostics?: number
  /** Default 64 MiB; hard cap 256 MiB. Counts the complete result JSON. */
  maxOutputBytes?: number
}

export interface CompileRequest extends ScanRequest {
  /** Stable graph-host identity embedded in Preview QRLs instead of a physical path. */
  publicModuleId?: string | null
  /** Optional non-indexed Source Map v3 produced by an upstream transform. */
  inputSourceMap?: RawSourceMap | null
  options?: NativeCompilerOptions
  metadata?: ResolvedMetadataInput[]
  integrationDiagnostics?: FictDiagnostic[]
}

export type ScanModuleRequestKind = 'import' | 'reExport' | 'importEquals'

/** Parse-only request used by bundler module-graph hosts. */
export interface ScanRequest {
  protocolVersion?: CompilerProtocolVersion
  code: string
  /** Physical identity; put bundler query and fragment identity in `moduleId`. */
  filename: string
  moduleId?: string | null
  language?: SourceLanguage | null
  moduleKind?: ModuleKind | null
  /** Native limits only. The host owns deadlines, cancellation and isolation. */
  limits?: RequestLimits
}

/** One static import, re-export, or TypeScript import-equals edge. */
export interface ScanModuleRequest {
  source: string
  kind: ScanModuleRequestKind
  typeOnly: boolean
  /** Half-open UTF-8 byte span of the module string literal. */
  span: FictSourceSpan
}

/** Arena-independent result returned by native scan entrypoints. */
export interface ScanResult {
  protocolVersion: CompilerProtocolVersion
  moduleRequests: ScanModuleRequest[]
  hasModuleSyntax: boolean
  diagnostics: FictDiagnostic[]
  compilerBuildId: string
  internalError?: CompilerInternalError
}

export type NativeAnalyzeVerbosity = 'minimal' | 'verbose'

/** Serializable controls accepted by native editor/tooling analysis. */
export interface NativeAnalyzeOptions {
  includeRegions?: boolean
  includeDiagnostics?: boolean
  verbosity?: NativeAnalyzeVerbosity
  compilerOptions?: NativeCompilerOptions
}

/** Source-file request accepted by native sync and worker-pool analysis. */
export interface AnalyzeRequest extends ScanRequest {
  /** Bundler-authoritative snapshot used to classify imported reactive values and hooks. */
  metadata?: ResolvedMetadataInput[]
  /** Diagnostics produced by the official host before native analysis. */
  integrationDiagnostics?: FictDiagnostic[]
  options?: NativeAnalyzeOptions
}

export type CompilerArtifactKind = 'handlerModule' | 'auxiliaryModule'

export interface HandlerArtifactMetadata {
  /** Request-local source export retained for QRL and diagnostic identity. */
  sourceExportName: string
  /** Export loaded from the standalone handler module, normally `default`. */
  artifactExportName: string
  /** Compiler-owned placeholder embedded in main output for graph-host replacement. */
  moduleSpecifier: string
  /** Authored handler expression used by artifact source-map probes. */
  sourceSpan: FictSourceSpan
}

export interface CompilerArtifact {
  id: string
  kind: CompilerArtifactKind
  code: string
  map: RawSourceMap | null
  handler: HandlerArtifactMetadata | null
}

export interface NativeCompilerExplainEvent {
  kind: CompilerExplainEventKind
  message: string
  name: string | null
  code: string | null
  span: FictSourceSpan | null
}

export interface NativeCompilerExplainArtifact {
  version: number
  fileName: string
  helpers: string[]
  diagnostics: FictDiagnostic[]
  events: NativeCompilerExplainEvent[]
  /** Observational source/EmitIR/final-main-output trace, absent when no reactive output is emitted. */
  reactiveGraph?: NativeReactiveGraph
}

/** Static syntax and compiler decisions; these counts are not runtime allocations or cost. */
export interface NativeReactiveGraph {
  version: 1
  scope: 'main-module'
  bindings: {
    id: number
    name: string
    declaration: FictSourceSpan | null
    references: { span: FictSourceSpan; owner: FictSourceSpan | null; write: boolean }[]
  }[]
  functions: {
    id: number
    kind: string
    span: FictSourceSpan | null
    contextHelper: string | null
    regions: number[]
    slots: {
      id: number
      binding: number | null
      kind: string
      storage: 'owned' | 'alias' | 'captured' | 'captured-hook-return' | 'imported' | 'hook-return'
      owner: number | null
    }[]
  }[]
  operations: {
    id: number
    function: number
    index: number
    kind: string
    slot: number | null
    binding: number | null
    helper: string | null
    span: FictSourceSpan | null
    purpose: string
    cleanup: { kind: 'function' | 'slot' | 'region'; id: number } | null
  }[]
  decisions: { binding: number; action: string; reason: string }[]
  calls: {
    id: number
    helper: string
    /** UTF-8 byte offsets in generated JavaScript. */
    span: FictSourceSpan
    sourceSpan: FictSourceSpan | null
    owner: number | null
    operations: number[]
  }[]
  owners: {
    id: number
    parent: number | null
    kind: string
    /** Lexical function span in generated JavaScript, not an inferred cleanup root. */
    span: FictSourceSpan
    sourceSpan: FictSourceSpan | null
    function: number | null
  }[]
  counters: Record<string, number>
  sourceAnchorsVerified: boolean
  fusion: 'not-attempted:no-general-fusion-pass'
}

export interface CompilerStats {
  /** Non-negative JavaScript safe integers; overflow saturates at Number.MAX_SAFE_INTEGER. */
  stageDurationsNs: Record<string, number>
  /** Non-negative JavaScript safe integers; overflow saturates at Number.MAX_SAFE_INTEGER. */
  counters: Record<string, number>
}

/** @internal Valid only for this emitted module and a matching standalone render. */
export interface TemplateExports {
  runtime: 'fict' | '@fictjs/runtime'
  /** Number of unkeyed component returns before the HTML template, by export name. */
  depths: Record<string, number>
}

export interface CompileResult {
  protocolVersion: CompilerProtocolVersion
  code: string
  map: RawSourceMap | null
  diagnostics: FictDiagnostic[]
  moduleMetadata: ModuleReactiveMetadata
  templateExports?: TemplateExports
  metadataDependencies: string[]
  unresolvedMetadataRequests: string[]
  metadataIncomplete: boolean
  explain: NativeCompilerExplainArtifact | null
  artifacts: CompilerArtifact[]
  stats: CompilerStats | null
  compilerBuildId: string
  internalError?: CompilerInternalError
}
