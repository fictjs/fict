import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type {
  CompileRequest,
  CompileResult,
  ModuleReactiveMetadata,
  ScanRequest,
  ScanResult,
} from '@fictjs/compiler'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => {
  const info = {
    backend: 'rust' as const,
    nativeTarget: 'aarch64-apple-darwin',
    oxcVersion: '0.139.0',
    nodeApiVersion: 10,
    compilerBuildId: `fict-rust-p1-oxc0.139.0-m3-${'1'.repeat(64)}`,
    compilerBuildRevision: null,
    compilerProtocolVersion: 1,
    metadataSchemaVersion: 3,
    compilerCapabilityManifestVersion: 2,
    compilerCapabilityManifestDigest: `sha256:${'0'.repeat(64)}`,
    compilerCapabilityPackageVersion: 'test-capability-package',
  }
  return {
    info,
    scan: vi.fn(),
    scanSync: vi.fn(),
    transform: vi.fn(),
    load: vi.fn(),
  }
})

vi.mock('@fictjs/compiler/native', () => ({
  loadNativeCompilerBinding: native.load,
}))

import fict, { __fictVitePluginInternals } from '..'

function createTestPlugin(options: Parameters<typeof fict>[0] = {}) {
  return fict(options) as any
}

const config = {
  command: 'build' as const,
  mode: 'production',
  root: '/project',
  base: '/',
  build: { ssr: true },
  resolve: { alias: [], preserveSymlinks: false },
  server: { fs: { allow: ['/project'] } },
}

function compileResult(overrides: Partial<CompileResult> = {}): CompileResult {
  return {
    protocolVersion: 1,
    code: 'export const App = 1;\n',
    map: null,
    diagnostics: [],
    moduleMetadata: { version: 1, exports: {} },
    metadataDependencies: [],
    unresolvedMetadataRequests: [],
    metadataIncomplete: false,
    explain: null,
    artifacts: [],
    stats: null,
    compilerBuildId: native.info.compilerBuildId,
    ...overrides,
  }
}

function scanResult(request: ScanRequest, overrides: Partial<ScanResult> = {}): ScanResult {
  const dependencyStart = request.code.indexOf("'dep'")
  const legacyStart = request.code.indexOf("'legacy'")
  const hiddenStart = request.code.indexOf("'hidden'")
  const moduleRequests: ScanResult['moduleRequests'] = []
  if (dependencyStart !== -1) {
    moduleRequests.push({
      source: 'dep',
      kind: 'import',
      typeOnly: false,
      span: { start: dependencyStart, end: dependencyStart + 5 },
    })
  }
  if (legacyStart !== -1) {
    moduleRequests.push({
      source: 'legacy',
      kind: 'importEquals',
      typeOnly: false,
      span: { start: legacyStart, end: legacyStart + 8 },
    })
  }
  if (hiddenStart !== -1) {
    moduleRequests.push({
      source: 'hidden',
      kind: 'importEquals',
      typeOnly: true,
      span: { start: hiddenStart, end: hiddenStart + 8 },
    })
  }
  return {
    protocolVersion: 1,
    moduleRequests,
    hasModuleSyntax: moduleRequests.length > 0,
    diagnostics: [],
    compilerBuildId: native.info.compilerBuildId,
    ...overrides,
  }
}

function scanAllStaticImports(request: ScanRequest): ScanResult {
  const moduleRequests: ScanResult['moduleRequests'] = []
  const pattern = /(?:\bfrom\s*|\bimport\s*)['"]([^'"]+)['"]/g
  for (const match of request.code.matchAll(pattern)) {
    const source = match[1]!
    const start = match.index + match[0].lastIndexOf(source)
    moduleRequests.push({
      source,
      kind: 'import',
      typeOnly: false,
      span: { start, end: start + source.length },
    })
  }
  return {
    protocolVersion: 1,
    moduleRequests,
    hasModuleSyntax: moduleRequests.length > 0,
    diagnostics: [],
    compilerBuildId: native.info.compilerBuildId,
  }
}

function binding() {
  return {
    nativeCompilerInfo: () => native.info,
    parseTsxProbeSync: () => ({ statementCount: 1, diagnosticCount: 0, internalError: null }),
    parseTsxProbeAsync: async () => ({
      statementCount: 1,
      diagnosticCount: 0,
      internalError: null,
    }),
    transformSync: vi.fn(),
    transform: native.transform,
    scanSync: native.scanSync,
    scan: native.scan,
    analyzeSync: vi.fn(),
    analyze: vi.fn(),
  }
}

function context() {
  return {
    emitFile: vi.fn(),
    warn: vi.fn(),
    error(error: unknown): never {
      if (error && typeof error === 'object' && 'message' in error) {
        throw new Error(String(error.message))
      }
      throw error instanceof Error ? error : new Error(String(error))
    },
  }
}

describe('Vite alias metadata resolution', () => {
  it.each(['g', 'y', 'gy'])(
    'applies a stateful /%s RegExp from the same position for matching and replacement',
    flags => {
      const find = new RegExp('^dep', flags)
      find.lastIndex = 7

      expect(
        __fictVitePluginInternals.applyAlias('dep/subpath', [
          { find, replacement: 'actual-package' },
        ]),
      ).toBe('actual-package/subpath')
      expect(find.lastIndex).toBe(7)
    },
  )

  it.each(['', 'g', 'y'])('does not mutate a frozen /%s RegExp alias', flags => {
    const find = Object.freeze(new RegExp('^dep', flags))

    expect(
      __fictVitePluginInternals.applyAlias('dep/subpath', [
        { find, replacement: 'actual-package' },
      ]),
    ).toBe('actual-package/subpath')
    expect(find.lastIndex).toBe(0)
  })
})

describe('Vite package metadata mapping', () => {
  it('removes invalid preserved declarations while applying generated mappings', () => {
    const pkg: Record<string, unknown> = {
      fict: {
        metadata: 42,
        exportsV2: { './invalid-value': false, './preserved': './preserved.v2.json' },
        exports: {
          hooks: './invalid-key.fict.meta.json',
          './invalid-value': 42,
          './preserved': './preserved.fict.meta.json',
        },
      },
    }

    expect(
      __fictVitePluginInternals.applyFictPackageMappings(
        pkg,
        new Map([
          ['.', './index.fict.meta.json'],
          ['./hooks', './hooks.fict.meta.json'],
        ]),
        new Map([['./hooks.fict.meta.json', './hooks.fict.meta.v2.json']]),
      ),
    ).toBe(true)
    expect(pkg.fict).toEqual({
      exportsV2: { './hooks': './hooks.fict.meta.v2.json', './preserved': './preserved.v2.json' },
      exports: {
        '.': './index.fict.meta.json',
        './hooks': './hooks.fict.meta.json',
        './preserved': './preserved.fict.meta.json',
      },
    })
  })

  it('ignores invalid runtime export targets beside a valid entry', () => {
    const result = __fictVitePluginInternals.buildFictPackageMappingResult(
      [{ chunkFileName: 'index.js', metadataFileName: 'index.fict.meta.json' }],
      {
        exports: {
          '.': './index.js',
          './invalid': './dist/../index.js',
          './%2Fescape': './index.js',
          './%5cescape': './index.js',
          './%00escape': './index.js',
          './invalid%': './index.js',
          './NODE_MODULES/escape': './index.js',
        },
      },
      '/package',
      '/package',
    )

    expect([...result.mappings]).toEqual([['.', './index.fict.meta.json']])
    expect(result.unmappedAssets).toEqual([])
  })

  it('does not publish a non-invertible public export pattern', () => {
    const asset = {
      chunkFileName: 'shared.js',
      metadataFileName: 'shared.fict.meta.json',
    }
    const result = __fictVitePluginInternals.buildFictPackageMappingResult(
      [asset],
      { exports: { './*': './shared.js' } },
      '/package',
      '/package',
    )

    expect([...result.mappings]).toEqual([])
    expect(result.unmappedAssets).toEqual([asset])
  })
})

describe('Rust compiler backend', () => {
  beforeEach(() => {
    native.load.mockReset()
    native.scan.mockReset()
    native.scanSync.mockReset()
    native.transform.mockReset()
    native.scan.mockImplementation(async request => scanResult(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanResult(request as ScanRequest))
    native.load.mockReturnValue(binding())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['serve command', 'serve', 'production', {}, true],
    ['development build', 'build', 'development', {}, true],
    ['production build', 'build', 'production', {}, false],
    ['explicit serve opt-out', 'serve', 'development', { dev: false }, false],
    ['explicit production opt-in', 'build', 'production', { dev: true }, true],
  ])('derives compiler dev for %s', async (_label, command, mode, compilerOptions, expected) => {
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
      ...compilerOptions,
    })
    plugin.configResolved?.({ ...config, command, mode } as never)

    await plugin.transform?.call(
      context() as never,
      'export const value = true',
      '/project/src/dev-default.ts',
    )

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.options?.dev).toBe(expected)
  })

  it('forces strict guarantees in production through the shared compiler policy', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('FICT_STRICT_GUARANTEE', 'false')
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
      strictGuarantee: false,
    })
    plugin.configResolved?.(config as never)

    await plugin.transform?.call(
      context() as never,
      'export const value = true',
      '/project/src/strict.ts',
    )

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.options?.strictGuarantee).toBe(true)
  })

  it('uses Rust for the whole build', async () => {
    native.transform.mockResolvedValue(
      compileResult({ code: 'export const selectedByDefault = true;\n' }),
    )
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)

    const result = (await plugin.transform?.call(
      context() as never,
      'export const source = true',
      '/project/src/default.ts',
    )) as { code: string }

    expect(result.code).toContain('selectedByDefault')
    expect(native.transform).toHaveBeenCalledOnce()
  })

  it.each(['typescript', '@typescript/typescript6'])(
    'prefers the project language service from %s for imported array types',
    async provider => {
      const root = await mkdtemp(path.join(tmpdir(), 'fict-project-service-'))
      const require = createRequire(import.meta.url)
      const file = path.join(root, 'app.ts')
      const source =
        "import type {Fields} from './types'; export function App(p:Fields){return p.items.map(x=>x)}"
      const plugin = createTestPlugin({ cache: false, functionSplitting: false })
      try {
        await writeFile(file, source)
        await writeFile(
          path.join(root, 'types.d.ts'),
          'export interface Fields { items: string[] }',
        )
        await writeFile(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}')
        for (const id of ['typescript', '@typescript/typescript6']) {
          const dir = path.join(root, 'node_modules', id)
          await mkdir(dir, { recursive: true })
          const api = `const ts = require(${JSON.stringify(require.resolve('typescript'))})
            module.exports = { ...ts, calls: 0, createLanguageService(...args) {
              module.exports.calls++
              return ts.createLanguageService(...args)
            }}`
          // TypeScript 7's root entry provides version info without the legacy service.
          await writeFile(
            path.join(dir, 'index.js'),
            id === 'typescript' && id !== provider ? "module.exports = { version: '7.1.2' }" : api,
          )
        }
        native.transform.mockResolvedValue(compileResult())
        plugin.configResolved?.({ ...config, root } as never)
        await plugin.transform.call(context(), source, file)
        const load = createRequire(file)
        expect(load(provider).calls).toBe(1)
        if (provider === 'typescript') expect(load('@typescript/typescript6').calls).toBe(0)
        const request = native.transform.mock.calls[0]![0] as CompileRequest
        const start = source.indexOf('p.items')
        expect(request.options?.arrayReceiverSpans).toEqual([[start, start + 'p.items'.length]])
      } finally {
        plugin.buildStart()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('only reuses unchanged TypeScript libraries in an opted-in dev client', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-hmr-libs-')))
    const provider = path.join(root, 'node_modules/typescript')
    const lib = path.join(provider, 'lib.d.ts')
    const file = path.join(root, 'App.tsx')
    const types = path.join(root, 'lib.types.d.ts')
    const tsconfig = path.join(root, 'tsconfig.json')
    const plugin = createTestPlugin({ cache: false, statePreservingHmr: true })
    const client = {
      name: 'client',
      hot: { send: vi.fn() },
      moduleGraph: { invalidateAll: vi.fn() },
      close: vi.fn(),
      transformRequest: (code: string): Promise<unknown> =>
        plugin.transform.call({ ...context(), environment: client }, code, file),
    }
    try {
      const require = createRequire(import.meta.url)
      await mkdir(provider, { recursive: true })
      await writeFile(
        path.join(provider, 'index.js'),
        `
        const ts = require(${JSON.stringify(require.resolve('typescript'))})
        module.exports = {
          ...ts,
          getDefaultLibFilePath: () => ${JSON.stringify(lib)},
          createLanguageService(...args) {
            return module.exports.service = ts.createLanguageService(...args)
          },
        }
      `,
      )
      await writeFile(lib, 'interface Builtin { value: number }')
      await writeFile(types, 'interface User { id: number }')
      await writeFile(tsconfig, '{"compilerOptions":{"strict":true}}')
      const serve = {
        ...config,
        root,
        command: 'serve',
        mode: 'development',
        build: {},
        server: { ...config.server, watch: null },
      }
      native.transform.mockResolvedValue(compileResult())
      plugin.configResolved(serve)
      plugin.configureServer.handler({
        config: serve,
        watcher: { add: vi.fn() },
        environments: { client },
      })
      const load = createRequire(file)
      const compile = async (timestamp: number, changed = file) => {
        const code = 'export const revision = ' + timestamp
        await writeFile(file, code)
        if (timestamp)
          plugin.hotUpdate.call(
            { environment: client },
            {
              type: 'update',
              file: changed,
              modules: [],
              timestamp,
            },
          )
        await client.transformRequest(code)
        const program = load('typescript').service.getProgram()
        expect(program.getSourceFile(file).text).toBe(code)
        return { lib: program.getSourceFile(lib), types: program.getSourceFile(types) }
      }
      const initial = await compile(0)
      expect(initial.lib).toBeDefined()
      expect(initial.types).toBeDefined()
      const next = await compile(1)
      expect(next.lib).toBe(initial.lib)
      expect(next.types).not.toBe(initial.types)
      await writeFile(types, 'interface User { id: string }')
      await writeFile(lib, 'interface Builtin { value: string }')
      const replaced = await compile(2, types)
      expect(replaced.types.text).toContain('id: string')
      expect(replaced.lib.text).toContain('value: string')
      await writeFile(tsconfig, '{"compilerOptions":{"strict":false}}')
      expect((await compile(3, tsconfig)).lib).not.toBe(replaced.lib)
    } finally {
      await client.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('forwards every native TypeScript lowering option', async () => {
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
      typescriptOptions: {
        allowNamespaces: false,
        onlyRemoveTypeImports: true,
        optimizeConstEnums: true,
        optimizeEnums: true,
        rewriteImportExtensions: true,
        removeClassFieldsWithoutInitializer: true,
      },
    })
    plugin.configResolved?.(config as never)

    await plugin.transform?.call(
      context() as never,
      'export const value: number = 1',
      '/project/src/options.ts',
    )

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.options?.typescript).toEqual({
      allowNamespaces: false,
      onlyRemoveTypeImports: true,
      optimizeConstEnums: true,
      optimizeEnums: true,
      rewriteImportExtensions: true,
      removeClassFieldsWithoutInitializer: true,
    })
  })

  it('passes a serializable metadata snapshot to the native compile stage', async () => {
    native.transform.mockResolvedValue(
      compileResult({
        diagnostics: [
          {
            code: 'FICT-R006',
            severity: 'warning',
            message: 'reactive loop fallback',
            primarySpan: { start: 0, end: 6 },
            secondaryLabels: [],
            help: null,
            notes: [],
            guaranteeClass: 'fallback',
          },
        ],
        moduleMetadata: {
          version: 1,
          exports: { App: 'signal' },
        },
        metadataDependencies: ['dep'],
        explain: {
          version: 1,
          fileName: '/project/src/App.tsx',
          helpers: ['signal'],
          diagnostics: [],
          events: [
            {
              kind: 'source-signal',
              message: 'signal source',
              name: 'App',
              code: null,
              span: { start: 0, end: 6 },
            },
          ],
        },
      }),
    )
    const dependency: ModuleReactiveMetadata = {
      version: 1,
      exports: { count: 'signal' },
    }
    const warnings = vi.fn()
    const explanations = vi.fn()
    const metadataDependencies = vi.fn()
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
      resolveModuleMetadata: source => (source === 'dep' ? dependency : undefined),
      onModuleMetadataDependency: metadataDependencies,
      onWarn: warnings,
      explain: explanations,
    })
    plugin.configResolved?.(config as never)
    const source = `
      import { count } from 'dep'
      import legacy = require('legacy')
      import type hidden = require('hidden')
      export function App() { return [count, legacy] }
    `
    const transformed = (await plugin.transform?.call(
      context() as never,
      source,
      '/project/src/App.tsx?import',
    )) as { code: string }

    expect(transformed.code).toBe('export const App = 1;\n')
    expect(native.load).toHaveBeenCalledOnce()
    expect(native.scan).toHaveBeenCalled()
    expect(native.scanSync).toHaveBeenCalled()
    expect(native.scan.mock.calls[0]?.[0]).toMatchObject({
      code: source,
      filename: '/project/src/App.tsx',
      moduleId: '/project/src/App.tsx?import',
    })
    expect(native.transform).toHaveBeenCalledOnce()
    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request).toMatchObject({
      code: source,
      filename: '/project/src/App.tsx',
      moduleId: '/project/src/App.tsx?import',
      options: {
        sourcemap: true,
        explain: true,
        fineGrainedDom: true,
        strictGuarantee: true,
        typescript: { allowNamespaces: true },
      },
    })
    expect(request.metadata).toEqual([
      expect.objectContaining({
        request: 'dep',
        resolvedId: 'dep',
        status: 'resolved',
        metadata: dependency,
      }),
      expect.objectContaining({
        request: 'legacy',
        resolvedId: null,
        status: 'missing',
        metadata: null,
      }),
    ])
    expect(request.metadata).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ request: 'hidden' })]),
    )
    expect(request.metadata?.[0]?.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(Object.values(request.options ?? {})).not.toContain(expect.any(Function))
    expect(warnings).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'FICT-R006', line: 1, column: 1 }),
    )
    expect(explanations).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 1,
        events: [expect.objectContaining({ name: 'App', line: 1, column: 1 })],
      }),
    )
    expect(metadataDependencies).toHaveBeenCalledWith('dep')
  })

  it('marks only plain packages opaque and fails closed for broken Fict declarations', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-package-state-'))
    const importer = path.join(root, 'src', 'App.ts')
    const plainPackage = path.join(root, 'node_modules', 'plain-library')
    const brokenPackage = path.join(root, 'node_modules', 'broken-library')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(plainPackage, { recursive: true })
    await mkdir(brokenPackage, { recursive: true })
    await writeFile(importer, 'export {}')
    await writeFile(
      path.join(plainPackage, 'package.json'),
      JSON.stringify({ name: 'plain-library' }),
    )
    await writeFile(
      path.join(brokenPackage, 'package.json'),
      JSON.stringify({ name: 'broken-library', fict: { metadata: './index.fict.meta.json' } }),
    )
    await writeFile(path.join(brokenPackage, 'index.fict.meta.json'), '{')

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
      })
      plugin.configResolved?.({
        ...config,
        root,
        server: { fs: { allow: [root] } },
      } as never)

      await plugin.transform?.call(
        context() as never,
        "import 'plain-library'; import { useBroken } from 'broken-library'; export const value = useBroken();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            request: 'plain-library',
            resolvedId: 'plain-library',
            status: 'opaque',
            metadata: null,
          }),
          expect.objectContaining({
            request: 'broken-library',
            resolvedId: null,
            status: 'missing',
            metadata: null,
          }),
        ]),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('skips optimized bundles outside node_modules without skipping similarly named source', async () => {
    const plugin = createTestPlugin({ cache: false, useTypeScriptProject: false })
    plugin.configResolved({ ...config, command: 'serve' })
    const file = '/project/generated/deps/counter.js'
    const ctx = {
      ...context(),
      environment: {
        depsOptimizer: {
          isOptimizedDepFile: (id: string) => id.startsWith('/project/generated/deps'),
          metadata: { depInfoList: [{ file }] },
        },
      },
    }
    const code = 'export const value = 1'
    native.transform.mockResolvedValue(compileResult())
    expect(await plugin.transform.call(ctx, code, file + '?v=123')).toBeNull()
    expect(native.transform).not.toHaveBeenCalled()
    await plugin.transform.call(ctx, code, '/project/generated/deps-local.tsx')
    expect(native.transform).toHaveBeenCalledOnce()
  })

  const packageResolutions = ['build', 'pending', 'chunk', 'unlisted']
  it.each(packageResolutions)('resolves package metadata (%s)', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-host-package-'))
    const importer = path.join(root, 'src', 'App.ts')
    // A pending optimized entry must find the non-ancestor copy. For a chunk
    // with no known source, only the original bare request is authoritative.
    const fallback = mode === 'chunk' || mode === 'unlisted'
    const packageRoot = path.join(root, fallback ? '' : '.store', 'node_modules', 'virtual-hook')
    const packageEntry = path.join(packageRoot, 'index.js')
    const packageJsonPath = path.join(packageRoot, 'package.json')
    const metadataPath = path.join(packageRoot, 'index.fict.meta.json')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(path.join(root, 'package.json'), '{"name":"consumer"}')
    await writeFile(importer, 'export {}')
    await writeFile(packageEntry, 'export function useVirtual() {}')
    await writeFile(
      packageJsonPath,
      JSON.stringify({
        name: 'virtual-hook',
        fict: { metadata: './index.fict.meta.json' },
      }),
    )
    await writeFile(
      metadataPath,
      JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
    )

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const metadataDependencies = vi.fn()
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
        onModuleMetadataDependency: metadataDependencies,
      })
      plugin.configResolved?.({
        ...config,
        command: mode === 'build' ? 'build' : 'serve',
        root,
        server: { fs: { allow: [root] } },
      } as never)
      const file = path.join(root, 'node_modules/.vite/deps/virtual-hook.js')
      if (fallback) {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, 'export {}')
      }
      const entry = fallback ? { file } : { file, src: packageEntry }
      const environment = {
        depsOptimizer: {
          isOptimizedDepFile: (id: string) => id === file,
          metadata: { depInfoList: mode === 'unlisted' ? [] : [entry] },
        },
      }
      const resolve = vi.fn(async (source: string) =>
        source === 'virtual-hook'
          ? { id: mode === 'build' ? packageEntry : file + '?v=123' }
          : null,
      )

      await plugin.transform?.call(
        { ...context(), resolve, environment } as never,
        "import { useVirtual } from 'virtual-hook'; export const value = useVirtual();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual([
        expect.objectContaining({
          request: 'virtual-hook',
          resolvedId: fallback ? 'virtual-hook' : packageEntry,
          status: 'resolved',
          metadata: { version: 1, exports: {}, hooks: { useVirtual: {} } },
        }),
      ])
      expect(resolve).toHaveBeenCalledWith('virtual-hook', importer, { skipSelf: true })
      expect(metadataDependencies).toHaveBeenCalledWith(packageJsonPath)
      expect(metadataDependencies).toHaveBeenCalledWith(metadataPath)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('loads package metadata for Vite-resolved package imports', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-package-imports-'))
    const importer = path.join(root, 'src', 'App.ts')
    const packageRoot = path.join(root, '.store', 'node_modules', 'hook-lib')
    const packageEntry = path.join(packageRoot, 'index.js')
    const packageJsonPath = path.join(packageRoot, 'package.json')
    const metadataPath = path.join(packageRoot, 'index.fict.meta.json')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(importer, 'export {}')
    await writeFile(packageEntry, 'export function useVirtual() {}')
    await writeFile(
      packageJsonPath,
      JSON.stringify({
        name: 'hook-lib',
        exports: './index.js',
        fict: { metadata: './index.fict.meta.json' },
      }),
    )
    await writeFile(
      metadataPath,
      JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
    )

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const metadataDependencies = vi.fn()
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
        onModuleMetadataDependency: metadataDependencies,
      })
      plugin.configResolved?.({
        ...config,
        root,
        server: { fs: { allow: [root] } },
      } as never)
      const resolve = vi.fn(async (source: string) =>
        source === '#virtual-hook' ? { id: packageEntry } : null,
      )

      await plugin.transform?.call(
        { ...context(), resolve } as never,
        "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual([
        expect.objectContaining({
          request: '#virtual-hook',
          resolvedId: packageEntry,
          status: 'resolved',
          metadata: { version: 1, exports: {}, hooks: { useVirtual: {} } },
        }),
      ])
      expect(resolve).toHaveBeenCalledWith('#virtual-hook', importer, { skipSelf: true })
      expect(metadataDependencies).toHaveBeenCalledWith(packageJsonPath)
      expect(metadataDependencies).toHaveBeenCalledWith(metadataPath)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails closed for a Vite-resolved non-invertible package export pattern', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-package-pattern-'))
    const importer = path.join(root, 'src', 'App.ts')
    const packageRoot = path.join(root, '.store', 'node_modules', 'hook-lib')
    const packageEntry = path.join(packageRoot, 'shared.js')
    const metadataPath = path.join(packageRoot, 'shared.fict.meta.json')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(importer, 'export {}')
    await writeFile(packageEntry, 'export function useVirtual() {}')
    await writeFile(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'hook-lib',
        exports: { './*': './shared.js' },
        fict: { exports: { './*': './shared.fict.meta.json' } },
      }),
    )
    await writeFile(
      metadataPath,
      JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
    )

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
      })
      plugin.configResolved?.({
        ...config,
        root,
        server: { fs: { allow: [root] } },
      } as never)
      const resolve = vi.fn(async (source: string) =>
        source === '#virtual-hook' ? { id: packageEntry } : null,
      )

      await plugin.transform?.call(
        { ...context(), resolve } as never,
        "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual([
        expect.objectContaining({
          request: '#virtual-hook',
          resolvedId: null,
          status: 'missing',
          metadata: null,
        }),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('loads package metadata for package imports externalized to a bare package', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-external-package-imports-'))
    const importer = path.join(root, 'src', 'App.ts')
    const packageRoot = path.join(root, 'node_modules', 'hook-lib')
    const packageJsonPath = path.join(packageRoot, 'package.json')
    const metadataPath = path.join(packageRoot, 'index.fict.meta.json')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(importer, 'export {}')
    await writeFile(
      packageJsonPath,
      JSON.stringify({
        name: 'hook-lib',
        fict: { metadata: './index.fict.meta.json' },
      }),
    )
    await writeFile(
      metadataPath,
      JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
    )

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const metadataDependencies = vi.fn()
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
        onModuleMetadataDependency: metadataDependencies,
      })
      plugin.configResolved?.({
        ...config,
        root,
        server: { fs: { allow: [root] } },
      } as never)
      const resolve = vi.fn(async (source: string) =>
        source === '#virtual-hook' ? { id: 'hook-lib', external: true } : null,
      )

      await plugin.transform?.call(
        { ...context(), resolve } as never,
        "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual([
        expect.objectContaining({
          request: '#virtual-hook',
          resolvedId: 'hook-lib',
          status: 'resolved',
          metadata: { version: 1, exports: {}, hooks: { useVirtual: {} } },
        }),
      ])
      expect(resolve).toHaveBeenCalledWith('#virtual-hook', importer, { skipSelf: true })
      expect(metadataDependencies).toHaveBeenCalledWith(packageJsonPath)
      expect(metadataDependencies).toHaveBeenCalledWith(metadataPath)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('loads package metadata for package imports externalized to a physical entry', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-external-package-entry-'))
    const importer = path.join(root, 'src', 'App.ts')
    const packageRoot = path.join(root, 'node_modules', 'hook-lib')
    const packageEntry = path.join(packageRoot, 'index.js')
    const packageJsonPath = path.join(packageRoot, 'package.json')
    const metadataPath = path.join(packageRoot, 'index.fict.meta.json')
    await mkdir(path.dirname(importer), { recursive: true })
    await mkdir(packageRoot, { recursive: true })
    await writeFile(importer, 'export {}')
    await writeFile(packageEntry, 'export function useVirtual() {}')
    await writeFile(
      packageJsonPath,
      JSON.stringify({
        name: 'hook-lib',
        exports: './index.js',
        fict: { metadata: './index.fict.meta.json' },
      }),
    )
    await writeFile(
      metadataPath,
      JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
    )

    try {
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      native.transform.mockResolvedValue(compileResult())
      const plugin = createTestPlugin({
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
        publicIdentityNamespace: 'native-test@1',
      })
      plugin.configResolved?.({
        ...config,
        root,
        server: { fs: { allow: [root] } },
      } as never)
      const resolve = vi.fn(async (source: string) =>
        source === '#virtual-hook' ? { id: packageEntry, external: true } : null,
      )

      await plugin.transform?.call(
        { ...context(), resolve } as never,
        "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
        importer,
      )

      const request = native.transform.mock.calls[0]![0] as CompileRequest
      expect(request.metadata).toEqual([
        expect.objectContaining({
          request: '#virtual-hook',
          resolvedId: packageEntry,
          status: 'resolved',
          metadata: { version: 1, exports: {}, hooks: { useVirtual: {} } },
        }),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    [
      'browser entry',
      { main: './server.js', browser: './browser.js' },
      ['browser', 'module'],
      'browser.js',
    ],
    [
      'browser object entry',
      { main: './server.js', browser: { './server.js': './browser.js' } },
      ['browser', 'module'],
      'browser.js',
    ],
    [
      'custom main field',
      { main: './server.js', customMain: './custom.js' },
      ['customMain'],
      'custom.js',
    ],
    ['implicit index entry', {}, ['browser', 'module'], 'index.js'],
    [
      'valid root entry beside an invalid runtime target',
      {
        exports: {
          '.': './index.js',
          './invalid': './dist/../index.js',
        },
      },
      ['browser', 'module'],
      'index.js',
    ],
    [
      'valid root entry beside invalid encoded entries',
      {
        exports: {
          '.': './index.js',
          './%2Fescape': './index.js',
          './%5cescape': './index.js',
          './%00escape': './index.js',
          './invalid%': './index.js',
          './NODE_MODULES/escape': './index.js',
        },
      },
      ['browser', 'module'],
      'index.js',
    ],
  ] as const)(
    'loads package-import metadata from a Vite-resolved %s',
    async (_label, entryManifest, mainFields, entryFileName) => {
      const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-package-import-entry-'))
      const importer = path.join(root, 'src', 'App.ts')
      const packageRoot = path.join(root, '.store', 'node_modules', 'hook-lib')
      const packageEntry = path.join(packageRoot, entryFileName)
      const packageJsonPath = path.join(packageRoot, 'package.json')
      const metadataPath = path.join(packageRoot, 'index.fict.meta.json')
      await mkdir(path.dirname(importer), { recursive: true })
      await mkdir(packageRoot, { recursive: true })
      await writeFile(importer, 'export {}')
      for (const entry of ['server.js', 'browser.js', 'custom.js', 'index.js']) {
        await writeFile(path.join(packageRoot, entry), 'export function useVirtual() {}')
      }
      await writeFile(
        packageJsonPath,
        JSON.stringify({
          name: 'hook-lib',
          ...entryManifest,
          fict: { metadata: './index.fict.meta.json' },
        }),
      )
      await writeFile(
        metadataPath,
        JSON.stringify({ version: 1, exports: {}, hooks: { useVirtual: {} } }),
      )

      try {
        native.scan.mockImplementation(async request =>
          scanAllStaticImports(request as ScanRequest),
        )
        native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
        native.transform.mockResolvedValue(compileResult())
        const plugin = createTestPlugin({
          cache: false,
          functionSplitting: false,
          useTypeScriptProject: false,
          publicIdentityNamespace: 'native-test@1',
        })
        plugin.configResolved?.({
          ...config,
          root,
          resolve: { ...config.resolve, mainFields: [...mainFields] },
          server: { fs: { allow: [root] } },
        } as never)
        const resolve = vi.fn(async (source: string) =>
          source === '#virtual-hook' ? { id: packageEntry } : null,
        )

        await plugin.transform?.call(
          { ...context(), resolve } as never,
          "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
          importer,
        )

        const request = native.transform.mock.calls[0]![0] as CompileRequest
        expect(request.metadata).toEqual([
          expect.objectContaining({
            request: '#virtual-hook',
            resolvedId: packageEntry,
            status: 'resolved',
            metadata: { version: 1, exports: {}, hooks: { useVirtual: {} } },
          }),
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['virtual scheme', { id: 'virtual:hook' }],
    ['one-character hierarchical scheme', { id: 'x://hook' }],
    ['internal id', { id: '\0virtual-hook' }],
    ['external scheme', { id: 'node:hook', external: true }],
  ] as const)('keeps a package import resolved to an opaque %s', async (_label, resolution) => {
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)
    const resolve = vi.fn(async (source: string) =>
      source === '#virtual-hook' ? resolution : null,
    )

    await plugin.transform?.call(
      { ...context(), resolve } as never,
      "import { useVirtual } from '#virtual-hook'; export const value = useVirtual();",
      '/project/src/App.ts',
    )

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.metadata).toEqual([
      expect.objectContaining({
        request: '#virtual-hook',
        resolvedId: resolution.id,
        status: 'opaque',
        metadata: null,
      }),
    ])
  })

  it('keeps scheme imports opaque instead of reporting missing package metadata', async () => {
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)
    const sources = ['node:async_hooks', 'virtual:hook', 'x://hook', 'https://example.test/hook.js']
    const code = sources
      .map((source, index) => `import { useHook as useHook${index} } from '${source}'`)
      .join('\n')

    await plugin.transform?.call(context() as never, code, '/project/src/App.ts')

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.metadata).toEqual(
      expect.arrayContaining(
        sources.map(source =>
          expect.objectContaining({
            request: source,
            resolvedId: source,
            status: 'opaque',
            metadata: null,
          }),
        ),
      ),
    )
    expect(request.metadata).toHaveLength(sources.length)
  })

  it('prepares local metadata from a mixed-case file URL resolver result', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-file-url-'))
    const hookFile = path.join(root, 'hooks.ts')
    const appFile = path.join(root, 'app.ts')
    const hookSource = 'export function useCounter() { return 1 }'
    const appSource = "import { useCounter } from '#file-hook'; export const value = useCounter()"
    await writeFile(hookFile, hookSource)
    await writeFile(appFile, appSource)
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockImplementation(async request => {
      const input = request as CompileRequest
      return compileResult({
        moduleMetadata:
          input.filename === hookFile
            ? {
                version: 1,
                exports: {},
                hooks: { useCounter: { directAccessor: 'signal' } },
              }
            : { version: 1, exports: {} },
      })
    })
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.({ ...config, root } as never)
    const hookUrl = pathToFileURL(hookFile).href.replace(/^file:/, 'FiLe:')
    const resolve = vi.fn(async (source: string) =>
      source === '#file-hook' ? { id: hookUrl } : null,
    )

    try {
      await plugin.transform?.call({ ...context(), resolve } as never, appSource, appFile)
      const appRequest = native.transform.mock.calls
        .map(call => call[0] as CompileRequest)
        .find(request => request.filename === appFile)
      expect(appRequest?.metadata).toEqual([
        expect.objectContaining({
          request: '#file-hook',
          resolvedId: hookFile,
          status: 'resolved',
          metadata: {
            version: 1,
            exports: {},
            hooks: { useCounter: { directAccessor: 'signal' } },
          },
        }),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['build', 'serve'])(
    'expands a dependency captured by a concurrent transform during %s',
    async command => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-vite-concurrent-')))
      const entry = path.join(root, 'entry.ts')
      const shared = path.join(root, 'shared.ts')
      const core = path.join(root, 'core.ts')
      const source = "import './shared'; import 'virtual:sibling'"
      const sharedInput = "export { useCounter } from './core'"
      const coreInput = 'export function useCounter() { return 1 }'
      await writeFile(entry, source)
      await writeFile(shared, "export { useCounter } from './core.ts'")
      await writeFile(core, coreInput)
      native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
      native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
      const metadata: ModuleReactiveMetadata = {
        version: 1,
        exports: {},
        hooks: { useCounter: { directAccessor: 'signal' } },
      }
      native.transform.mockImplementation(async ({ filename }: CompileRequest) =>
        compileResult(filename === core ? { moduleMetadata: metadata } : {}),
      )
      const plugin = createTestPlugin({ cache: false, useTypeScriptProject: false })
      plugin.configResolved?.({ ...config, command, root } as never)
      let release!: () => void
      const entryDone = new Promise<void>(resolve => {
        release = resolve
      })
      let concurrent: Promise<unknown> | undefined
      const ctx = {
        ...context(),
        environment: {
          async transformRequest(url: string) {
            expect(command).toBe('serve')
            expect(url).toMatch(/\/core\.ts$/)
            await plugin.transform.call(ctx, coreInput, core)
          },
        },
        async resolve(source: string) {
          if (source !== 'virtual:sibling') return null
          // Like an eager glob, another importer starts shared after entry discovered it.
          // Keep that transform active until entry has prepared its own metadata snapshot.
          concurrent ??= plugin.transform.call(
            {
              ...ctx,
              resolve: async () => {
                await entryDone
                return null
              },
            },
            sharedInput,
            shared,
          )
          return { id: '\0sibling' }
        },
        async load({ id }: { id: string }) {
          expect(command).toBe('build')
          expect(id).toBe(core)
          await plugin.transform.call(ctx, coreInput, id)
          return { id }
        },
      }
      try {
        await expect(plugin.transform.call(ctx, source, entry)).resolves.toBeTruthy()
        expect(native.transform).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: shared,
            code: sharedInput,
            metadata: [
              expect.objectContaining({ request: './core', status: 'resolved', metadata }),
            ],
          }),
        )
      } finally {
        release()
        await concurrent
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('propagates partial local metadata as incompleteCycle without discarding known facts', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-partial-metadata-'))
    const hookFile = path.join(root, 'hooks.ts')
    const appFile = path.join(root, 'app.ts')
    const hookSource = `
      export function useCounter() { return 1 }
      export * from 'ordinary-package'
    `
    const appSource = `
      import { useCounter } from './hooks'
      export const value = useCounter()
    `
    await writeFile(hookFile, hookSource)
    await writeFile(appFile, appSource)
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockImplementation(async request => {
      const input = request as CompileRequest
      if (input.filename === hookFile) {
        return compileResult({
          moduleMetadata: {
            version: 1,
            exports: {},
            hooks: { useCounter: { directAccessor: 'signal' } },
          },
          metadataIncomplete: true,
          unresolvedMetadataRequests: ['ordinary-package'],
        })
      }
      return compileResult()
    })
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.({ ...config, root } as never)

    try {
      await plugin.transform?.call(context() as never, appSource, appFile)
      const appRequest = native.transform.mock.calls
        .map(call => call[0] as CompileRequest)
        .find(request => request.filename === appFile)
      expect(appRequest?.metadata).toEqual([
        expect.objectContaining({
          request: './hooks',
          resolvedId: hookFile,
          status: 'incompleteCycle',
          metadata: {
            version: 1,
            exports: {},
            hooks: { useCounter: { directAccessor: 'signal' } },
          },
        }),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('certifies a real metadata SCC after partial facts reach a fixed point', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-vite-metadata-scc-'))
    const aFile = path.join(root, 'a.ts')
    const bFile = path.join(root, 'b.ts')
    const aSource = `import { useB } from './b'; export function useA() { return useB() }`
    const bSource = `import { useA } from './a'; export function useB() { return useA() }`
    await writeFile(aFile, aSource)
    await writeFile(bFile, bSource)
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockImplementation(async request => {
      const input = request as CompileRequest
      const incomplete = input.metadata?.some(entry => entry.status === 'incompleteCycle') ?? false
      const hook = input.filename === aFile ? 'useA' : 'useB'
      return compileResult({
        moduleMetadata: {
          version: 1,
          exports: {},
          hooks: { [hook]: { directAccessor: 'signal' } },
        },
        metadataIncomplete: incomplete,
        unresolvedMetadataRequests: incomplete
          ? (input.metadata?.map(entry => entry.request) ?? [])
          : [],
      })
    })
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.({ ...config, root } as never)

    try {
      await plugin.transform?.call(context() as never, aSource, aFile)
      const requests = native.transform.mock.calls.map(call => call[0] as CompileRequest)
      expect(
        requests.some(request =>
          request.metadata?.some(entry => entry.status === 'incompleteCycle'),
        ),
      ).toBe(true)
      for (const filename of [aFile, bFile]) {
        const moduleRequests = requests.filter(request => request.filename === filename)
        const lastRequest = moduleRequests[moduleRequests.length - 1]
        expect(lastRequest?.metadata).toEqual([
          expect.objectContaining({ status: 'resolved', metadata: expect.any(Object) }),
        ])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports advisories once per source, including a fresh build using the persistent cache', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-warning-cache-'))
    const filename = path.join(root, 'view.tsx')
    const source = 'export const view = 1'
    const diagnostic = {
      code: 'FICT-TEST',
      severity: 'warning',
      message: 'check this binding',
      primarySpan: { start: 7, end: 12 },
      secondaryLabels: [],
      help: 'read its source',
      notes: [],
      guaranteeClass: 'advisory',
    } as const
    native.transform.mockResolvedValue(
      compileResult({ diagnostics: [{ ...diagnostic, secondaryLabels: [], notes: [] }] }),
    )
    try {
      for (let build = 0; build < 2; build++) {
        const plugin = createTestPlugin({
          cache: { enabled: true, persistent: true, dir: path.join(root, 'cache') },
          functionSplitting: false,
          useTypeScriptProject: false,
          publicIdentityNamespace: 'warning-test@1',
        })
        plugin.configResolved?.({ ...config, root } as never)
        const ctx = context()
        await plugin.transform?.call(ctx as never, source, filename)
        await plugin.transform?.call(ctx as never, source, filename)
        expect(ctx.warn).toHaveBeenCalledTimes(1)
        expect(ctx.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            id: filename,
            pluginCode: 'FICT-TEST',
            loc: { file: filename, line: 1, column: 7 },
            message: expect.stringContaining('read its source'),
          }),
        )
      }
      expect(native.transform).toHaveBeenCalledTimes(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('surfaces structured native errors with source locations', async () => {
    native.transform.mockResolvedValue(
      compileResult({
        code: '',
        diagnostics: [
          {
            code: 'FICT-PARSE',
            severity: 'error',
            message: 'unexpected token',
            primarySpan: { start: 7, end: 8 },
            secondaryLabels: [],
            help: 'fix the token',
            notes: [],
            guaranteeClass: 'unsupported',
          },
        ],
      }),
    )
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)

    await expect(
      plugin.transform?.call(context() as never, 'const =', '/project/src/broken.ts'),
    ).rejects.toThrow(/\[FICT-PARSE\].*unexpected token[\s\S]*broken\.ts:1:8/)
  })

  it('attributes a dependency error to the file and UTF-16 column that produced it', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-diagnostic-owner-'))
    const bad = path.join(root, 'bad.ts')
    const entry = path.join(root, 'main.tsx')
    const badSource = 'const café = nope()'
    const source = "import './bad'; export const App = 1"
    await writeFile(bad, badSource)
    await writeFile(entry, source)
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockImplementation(async request =>
      compileResult({
        diagnostics:
          (request as CompileRequest).filename === bad
            ? [
                {
                  code: 'FICT-TEST',
                  severity: 'error',
                  message: 'invalid dependency',
                  primarySpan: { start: 14, end: 18 },
                  secondaryLabels: [],
                  help: null,
                  notes: [],
                  guaranteeClass: 'unsupported',
                },
              ]
            : [],
      }),
    )
    const plugin = createTestPlugin({
      cache: false,
      useTypeScriptProject: false,
      functionSplitting: false,
    })
    plugin.configResolved?.({ ...config, root } as never)
    const error = vi.fn((diagnostic: unknown): never => {
      throw diagnostic
    })
    try {
      await expect(
        plugin.transform?.call({ ...context(), error } as never, source, entry),
      ).rejects.toMatchObject({
        id: bad,
        pluginCode: 'FICT-TEST',
        loc: { file: bad, line: 1, column: 13 },
      })
      plugin.buildStart()
      error.mockClear()
      const rolldown = { ...context(), meta: { rolldownVersion: '1.1.3' }, error }
      // Metadata preparation may be the only visit to a failing dependency.
      await expect(plugin.transform?.call(rolldown as never, source, entry)).resolves.toBeNull()
      expect(error).not.toHaveBeenCalled()
      expect(() => plugin.buildEnd.call(rolldown)).toThrow()
      expect(error.mock.lastCall?.[0]).toMatchObject({
        id: bad,
        loc: { file: bad, line: 1, column: 13 },
      })
      expect(() => plugin.buildEnd.call(rolldown)).not.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports a failed Rolldown preload once even when load resolves after a transform error', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-rolldown-owner-'))
    const bad = path.join(root, 'bad.ts')
    const entry = path.join(root, 'main.ts')
    const badSource = 'const ='
    const source = "import './bad'"
    await writeFile(bad, badSource)
    await writeFile(entry, source)
    native.scan.mockImplementation(async input => {
      const request = input as ScanRequest
      const result = scanAllStaticImports(request)
      if (request.filename === bad) {
        result.diagnostics.push({
          code: 'FICT-PARSE',
          severity: 'error',
          message: 'unexpected token',
          primarySpan: { start: 6, end: 7 },
          secondaryLabels: [],
          help: null,
          notes: [],
          guaranteeClass: 'unsupported',
        })
      }
      return result
    })
    const plugin = createTestPlugin({ cache: false, useTypeScriptProject: false })
    plugin.configResolved?.({ ...config, root } as never)
    const error = vi.fn((diagnostic: unknown): never => {
      throw diagnostic
    })
    const rolldown = {
      ...context(),
      meta: { rolldownVersion: '1.6.0' },
      error,
      async load({ id }: { id: string }) {
        expect(id).toBe(bad)
        await expect(plugin.transform.call(rolldown, badSource, id)).rejects.toMatchObject({
          id: bad,
          pluginCode: 'FICT-PARSE',
          loc: { file: bad, line: 1, column: 6 },
        })
        return { id }
      },
    }
    try {
      await expect(plugin.transform.call(rolldown, source, entry)).resolves.toBeNull()
      expect(native.scan.mock.calls.filter(([input]) => input.filename === bad)).toHaveLength(1)
      const failed = Object.assign(new Error('Build failed'), {
        errors: [error.mock.calls[0]?.[0]],
      })
      expect(() => plugin.buildEnd.call(rolldown, failed)).not.toThrow()
      expect(error).toHaveBeenCalledTimes(1)
      plugin.buildStart()
      expect(() => plugin.buildEnd.call(rolldown)).not.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retries only its stale Rolldown watch loads and uses the new pipeline input', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-rolldown-watch-'))
    const dep = path.join(root, 'dep.ts')
    const entry = path.join(root, 'entry.ts')
    const source = "import './dep'"
    await writeFile(dep, 'export const value = "disk"')
    await writeFile(entry, source)
    native.scan.mockImplementation(async request => scanAllStaticImports(request as ScanRequest))
    native.scanSync.mockImplementation(request => scanAllStaticImports(request as ScanRequest))
    native.transform.mockResolvedValue(compileResult())
    const plugin = createTestPlugin({ cache: false, useTypeScriptProject: false })
    plugin.configResolved?.({ ...config, root } as never)
    const loadModulePromiseMap = new Map<string, Promise<unknown>>()
    let version = 0
    const rolldown = {
      ...context(),
      meta: { watchMode: true, rolldownVersion: '1.1.3' },
      data: { loadModulePromiseMap },
      async load({ id }: { id: string }) {
        // Older Rolldown keeps the promise after discarding the module info.
        const cached = loadModulePromiseMap.get(id)
        if (cached) {
          await cached
          return null
        }
        const input = `export const value = ${++version}`
        const pending = plugin.transform.call(rolldown, input, id)
        loadModulePromiseMap.set(id, pending)
        await pending
        return { id }
      },
    }
    const build = () => {
      plugin.buildStart()
      return plugin.transform.call(rolldown, source, entry)
    }
    try {
      await expect(build()).resolves.toBeTruthy()
      plugin.buildEnd.call(rolldown, new Error('previous build failed'))
      await expect(build()).resolves.toBeTruthy()
      expect(version).toBe(2)
      expect(native.transform).toHaveBeenCalledWith(
        expect.objectContaining({ filename: dep, code: 'export const value = 2' }),
      )
      expect(native.transform).not.toHaveBeenCalledWith(
        expect.objectContaining({ code: expect.stringContaining('disk') }),
      )
      const previous = loadModulePromiseMap.get(dep)
      rolldown.meta.watchMode = false
      await expect(build()).rejects.toThrow('did not provide compiler input')
      expect(loadModulePromiseMap.get(dep)).toBe(previous)
      rolldown.meta.watchMode = true
      rolldown.meta.rolldownVersion = '1.3.4'
      await expect(build()).rejects.toThrow('did not provide compiler input')
      expect(loadModulePromiseMap.get(dep)).toBe(previous)
      rolldown.meta.rolldownVersion = '1.1.3'
      const other = Promise.resolve()
      loadModulePromiseMap.set(dep, other)
      await expect(build()).rejects.toThrow('did not provide compiler input')
      expect(loadModulePromiseMap.get(dep)).toBe(other)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails before compilation when the native module scan reports a parser error', async () => {
    native.scan.mockImplementation(async request =>
      scanResult(request as ScanRequest, {
        diagnostics: [
          {
            code: 'FICT-PARSE',
            severity: 'error',
            message: 'invalid import declaration',
            primarySpan: { start: 7, end: 8 },
            secondaryLabels: [],
            help: null,
            notes: [],
            guaranteeClass: 'unsupported',
          },
        ],
      }),
    )
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)

    await expect(
      plugin.transform?.call(context() as never, 'import {', '/project/src/broken.ts'),
    ).rejects.toThrow(/\[FICT-PARSE\].*invalid import declaration[\s\S]*broken\.ts:1:8/)
    expect(native.transform).not.toHaveBeenCalled()
  })

  it('consumes structured Rust Preview handlers without reparsing compiler output', async () => {
    native.transform.mockResolvedValue(
      compileResult({
        code: `
          import { __fictQrl } from 'fict/internal'
          const button = document.createElement('button')
          button.setAttribute('on:click', __fictQrl("fict:compiler-artifact:handler-0", "default"))
          const fallbackButton = document.createElement('button')
          fallbackButton.setAttribute('on:click', __fictQrl("fict:compiler-artifact:handler-0", "default"))
          export { button, fallbackButton }
        `,
        map: {
          version: 3,
          sources: ['/sources/App.tsx'],
          sourcesContent: ['export const source = true'],
          names: [],
          mappings: 'AAAA;AACA;AACA;AACA;AACA',
        },
        artifacts: [
          {
            id: 'handler-0',
            kind: 'handlerModule',
            code: 'export default (_scopeId, event) => event.type;\n',
            map: {
              version: 3,
              sources: ['/sources/App.tsx'],
              sourcesContent: ['export const source = true'],
              names: [],
              mappings: 'AAAA',
            },
            handler: {
              sourceExportName: '__fict_e0',
              artifactExportName: 'default',
              moduleSpecifier: 'fict:compiler-artifact:handler-0',
              sourceSpan: { start: 0, end: 6 },
            },
          },
        ],
      }),
    )
    const plugin = createTestPlugin({
      resumable: true,
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    plugin.configResolved?.(config as never)
    const pluginContext = context()
    const transformed = (await plugin.transform?.call(
      pluginContext as never,
      'export const source = true',
      '/project/src/App.tsx',
    )) as { code: string; map: unknown }

    const request = native.transform.mock.calls[0]![0] as CompileRequest
    expect(request.options?.preview).toEqual({
      resumable: true,
      autoExtractHandlers: true,
      autoExtractThreshold: 3,
    })
    expect(transformed.code).not.toContain('fict:compiler-artifact:handler-0')
    const handlerModuleIds = [...transformed.code.matchAll(/"(virtual:fict-handler:[^"]+)"/g)].map(
      match => match[1],
    )
    expect(handlerModuleIds).toHaveLength(2)
    expect(new Set(handlerModuleIds).size).toBe(1)
    const handlerModuleId = handlerModuleIds[0]
    expect(handlerModuleId).toBeTruthy()
    expect(transformed.map).toMatchObject({ sources: ['/sources/App.tsx'] })

    const resolved = await plugin.resolveId?.call(pluginContext as never, handlerModuleId!)
    const loaded = (await plugin.load?.call(pluginContext as never, resolved as string)) as {
      code: string
      map: unknown
    }
    expect(loaded.code).toBe('export default (_scopeId, event) => event.type;\n')
    expect(JSON.parse(loaded.map as string)).toMatchObject({ sources: ['/sources/App.tsx'] })
  })

  it.each([false, true])(
    'invalidates each environment once per HMR timestamp (resumable=%s)',
    resumable => {
      const plugin = createTestPlugin({ resumable, useTypeScriptProject: false })
      const serverConfig = {
        ...config,
        command: 'serve',
        server: { ...config.server, watch: null },
      }
      plugin.configResolved(serverConfig)
      const environment = () => ({
        hot: { send: vi.fn() },
        moduleGraph: { invalidateAll: vi.fn() },
      })
      const client = environment()
      const ssr = environment()
      plugin.configureServer.handler({ config: serverConfig, environments: { client, ssr } })
      for (const timestamp of [1, 2]) {
        const update = { type: 'update', file: '/project/src/App.tsx', modules: [], timestamp }
        plugin.hotUpdate.call({ environment: client }, update)
        plugin.hotUpdate.call({ environment: ssr }, update)
        expect(client.moduleGraph.invalidateAll).toHaveBeenCalledTimes(timestamp)
        expect(ssr.moduleGraph.invalidateAll).toHaveBeenCalledTimes(timestamp)
      }
      // A slow client hook can allow the next save to reach the plugin before
      // Vite dispatches the first save to the SSR environment.
      for (const environment of [client, ssr]) {
        for (const timestamp of [3, 4]) {
          plugin.hotUpdate.call(
            { environment },
            { type: 'update', file: '/project/src/App.tsx', modules: [], timestamp },
          )
        }
      }
      expect(client.moduleGraph.invalidateAll).toHaveBeenCalledTimes(4)
      expect(ssr.moduleGraph.invalidateAll).toHaveBeenCalledTimes(4)
    },
  )

  it('abandons stale speculative warmups without rejecting or retrying them', async () => {
    const plugin = createTestPlugin({ useTypeScriptProject: false })
    const serverConfig = { ...config, command: 'serve', server: { ...config.server, watch: null } }
    plugin.configResolved(serverConfig)
    let timestamp = 0
    const file = '/project/src/Field.tsx'
    const warmupRequest = vi.fn(async (_url: string) => {
      plugin.hotUpdate.call(
        { environment: client },
        { type: 'update', file, modules: [], timestamp: ++timestamp },
      )
    })
    const client = {
      warmupRequest,
      hot: { send: vi.fn() },
      moduleGraph: { invalidateAll: vi.fn() },
    }
    plugin.configureServer.handler({ config: serverConfig, environments: { client } })
    await expect(client.warmupRequest('/src/Field.tsx')).resolves.toBeUndefined()
    expect(warmupRequest).toHaveBeenCalledTimes(1)
    warmupRequest.mockRejectedValueOnce(new Error('plugin failure'))
    await expect(client.warmupRequest('/src/Field.tsx')).rejects.toThrow('plugin failure')
  })

  it('allows HTML entry resolution during HMR without trusting nested transforms', async () => {
    const plugin = createTestPlugin({ useTypeScriptProject: false })
    const serve = { ...config, command: 'serve', server: { ...config.server, watch: null } }
    plugin.configResolved(serve)
    const file = '/project/src/main.tsx'
    let finish!: () => void
    const request = new Promise<void>(resolve => {
      finish = resolve
    })
    const transform = vi.fn(async (_code: string, _id: string) => null)
    const pluginContainer = {
      transform,
      async resolveId(id: string, _importer?: string) {
        if (id === '/src/nested.tsx') await pluginContainer.transform('stale', file)
        return { id: file }
      },
    }
    const client = {
      pluginContainer,
      hot: { send: vi.fn() },
      moduleGraph: { invalidateAll: vi.fn() },
      _pendingRequests: new Map([[file, { abort: vi.fn(), request }]]),
    }
    plugin.configureServer.handler({ config: serve, environments: { client } })
    plugin.hotUpdate.call(
      { environment: client },
      { type: 'update', file, modules: [], timestamp: 1 },
    )
    try {
      await expect(pluginContainer.resolveId('/src/main.tsx')).resolves.toEqual({ id: file })
      await expect(pluginContainer.resolveId('/src/main.tsx', file)).rejects.toThrow('pre-HMR')
      await expect(pluginContainer.resolveId('/src/nested.tsx')).rejects.toThrow('pre-HMR')
      await expect(pluginContainer.transform('stale', file)).rejects.toThrow('pre-HMR')
      expect(transform).not.toHaveBeenCalled()
    } finally {
      finish()
    }
  })

  it('cancels pending warmups and leaves a closed Vite 7 watcher closed', async () => {
    const plugin = createTestPlugin({ useTypeScriptProject: false })
    const serve = { ...config, command: 'serve' }
    plugin.configResolved(serve)
    const watcher = { closed: false, options: {}, add: vi.fn() }
    let finish!: () => void
    const pending = new Promise<void>(resolve => {
      finish = resolve
    })
    const pluginContainer = { watcher, load: () => pending }
    const warmupRequest = vi.fn(async () => {
      // A pending plugin load and an outside-root read both settle during close.
      await Promise.all([
        expect(pluginContainer.load()).rejects.toMatchObject({ code: 'ERR_CLOSED_SERVER' }),
        pending.then(() => pluginContainer.watcher?.add('/linked/dist/internal.js')),
      ])
    })
    const client = { pluginContainer, warmupRequest, close: finish }
    plugin.configureServer.handler.call(
      { meta: { viteVersion: '7.3.8' } },
      { config: serve, watcher, environments: { client } },
    )
    const request = client.warmupRequest()
    watcher.closed = true
    await client.close()
    await request
    await client.warmupRequest()
    expect(warmupRequest).toHaveBeenCalledOnce()
    expect(watcher.add).not.toHaveBeenCalled()
  })

  it('only resolves the state-preserving client for an opted-in dev server', () => {
    const serve = { ...config, command: 'serve', mode: 'development', build: {} }
    const client = (options = {}, resolved: unknown = serve) => {
      const plugin = createTestPlugin({ statePreservingHmr: true, ...options })
      plugin.configResolved(resolved)
      return plugin.resolveId('virtual:fict-refresh')
    }
    expect(client()).toMatch(/refresh-client\.[jt]s$/)
    expect(client({}, config)).toBeNull()
    expect(client({}, { ...serve, isProduction: true })).toBeNull()
    expect(client({}, { ...serve, server: { ...serve.server, hmr: false } })).toBeNull()
    for (const options of [
      { statePreservingHmr: false },
      { dev: false },
      { resumable: true },
      { functionSplitting: true },
      { library: true },
    ])
      expect(client(options)).toBeNull()
  })

  it.each(['7.0.0', '7.0.5', '7.0.6', '7.0.10', '7.1.0', '8.0.0'])(
    'checks the dev server version before accepting TSX edits on Vite %s',
    viteVersion => {
      const warn = vi.fn()
      const serve = {
        ...config,
        command: 'serve',
        mode: 'development',
        build: {},
        logger: { warn },
      }
      const context = { meta: { viteVersion } }
      const plugin = createTestPlugin({ statePreservingHmr: true })
      plugin.configResolved.call(context, serve)
      const legacy = viteVersion === '7.0.0' || viteVersion === '7.0.5'
      expect(Boolean(plugin.resolveId('virtual:fict-refresh'))).toBe(!legacy)
      if (legacy) expect(warn).toHaveBeenCalledWith(expect.stringContaining('7.0.6'))
      else expect(warn).not.toHaveBeenCalled()
      warn.mockClear()
      createTestPlugin().configResolved.call(context, serve)
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it('leaves only self-accepting plain CSS updates to Vite without resetting Fict', () => {
    const file = '/project/src/style.css'
    const app = { id: '/project/src/App.tsx' }
    const style = {
      file,
      id: file,
      type: 'js',
      isSelfAccepting: true,
      importers: new Set([app]),
    }
    const update = (type: string, modules: unknown[], include?: string[], changed = file) => {
      const plugin = createTestPlugin({
        ...(include ? { include } : {}),
        cache: false,
        useTypeScriptProject: false,
      })
      plugin.configResolved?.({ ...config, command: 'serve' } as never)
      const send = vi.fn()
      const invalidateAll = vi.fn()
      const environment = { hot: { send }, moduleGraph: { invalidateAll } }
      const result = plugin.hotUpdate.call(
        { environment },
        { type, file: changed, modules, timestamp: 1 },
      )
      return { result, send, invalidateAll }
    }

    for (const modules of [[style], [style, { ...style, type: 'css', id: file + '?direct' }]]) {
      const { result, send, invalidateAll } = update('update', modules)
      expect(result).toBeUndefined()
      expect(send).not.toHaveBeenCalled()
      expect(invalidateAll).not.toHaveBeenCalled()
    }

    function expectReload({ result, send, invalidateAll }: ReturnType<typeof update>) {
      expect(result).toEqual([])
      expect(send).toHaveBeenCalledWith({ type: 'full-reload', path: '*' })
      expect(invalidateAll).toHaveBeenCalledOnce()
    }

    for (const query of ['?raw', '?inline', '?url', '?custom']) {
      expectReload(update('update', [style, { ...style, id: file + query }]))
    }
    for (const type of ['create', 'delete']) expectReload(update(type, [style]))
    for (const change of [
      { isSelfAccepting: false },
      { isSelfAccepting: undefined },
      { id: null },
      { id: '/project/src/other.css' },
    ]) {
      expectReload(update('update', [{ ...style, ...change }]))
    }
    for (const changed of ['/project/src/style.module.css', '/project/src/shared.scss']) {
      expectReload(update('update', [{ ...style, file: changed, id: changed }], undefined, changed))
    }
    expectReload(update('update', [style], ['**/*.css']))

    const importers = new Set<object>()
    const dependency = { id: '/project/src/data.json', importers }
    importers.add(dependency)
    expect(update('update', [dependency], undefined, dependency.id).send).not.toHaveBeenCalled()
    importers.add(app)
    expectReload(update('update', [dependency], undefined, dependency.id))
    expect(native.load).not.toHaveBeenCalled()
  })

  it('preserves the Vite full-reload contract without loading the native compiler', () => {
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })
    const send = vi.fn()

    plugin.configResolved?.({ ...config, command: 'serve' } as never)
    const result = plugin.handleHotUpdate?.({
      file: '/project/src/App.tsx',
      server: { ws: { send } },
    } as never)

    expect(result).toEqual([])
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith({ type: 'full-reload', path: '*' })
    expect(native.load).not.toHaveBeenCalled()
    expect(native.scan).not.toHaveBeenCalled()
    expect(native.scanSync).not.toHaveBeenCalled()
    expect(native.transform).not.toHaveBeenCalled()
  })

  it('adds an equivalent physical dev root to the Vite filesystem allowlist', async () => {
    const physicalRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-vite-real-root-')))
    const logicalRoot = `${physicalRoot}-logical`
    const allow = [logicalRoot]
    const plugin = createTestPlugin({
      cache: false,
      functionSplitting: false,
      useTypeScriptProject: false,
      publicIdentityNamespace: 'native-test@1',
    })

    try {
      await symlink(physicalRoot, logicalRoot, process.platform === 'win32' ? 'junction' : 'dir')
      plugin.configResolved?.({
        ...config,
        command: 'serve',
        root: logicalRoot,
        server: { fs: { allow } },
      } as never)

      expect(allow).toContain(physicalRoot)
    } finally {
      await rm(logicalRoot, { recursive: true, force: true })
      await rm(physicalRoot, { recursive: true, force: true })
    }
  })
})
