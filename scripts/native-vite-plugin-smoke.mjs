#!/usr/bin/env node

import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

import fict from '../packages/vite-plugin/dist/index.js'

const repositoryRoot = path.resolve(import.meta.dirname, '..')
const requireFromVitePlugin = createRequire(
  path.join(repositoryRoot, 'packages', 'vite-plugin', 'package.json'),
)
const { build } = await import(pathToFileURL(requireFromVitePlugin.resolve('vite')).href)
const nativeCompilerPath = path.resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(repositoryRoot, 'target', 'release', 'fict_compiler_napi.node'),
)
await access(nativeCompilerPath)

const root = await mkdtemp(path.join(tmpdir(), 'fict-native-vite-'))
const sourceDirectory = path.join(root, 'src')
try {
  await mkdir(sourceDirectory, { recursive: true })
  await Promise.all([
    writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'fict-native-vite-smoke', version: '1.0.0', private: true }),
    ),
    writeFile(
      path.join(sourceDirectory, 'hooks.ts'),
      `
        import { $state } from 'fict'
        export function useCounter() {
          const count = $state(1)
          return { count }
        }
      `,
    ),
    writeFile(
      path.join(sourceDirectory, 'main.ts'),
      `
        import { useCounter } from './hooks'
        export function App() {
          const api = useCounter()
          return api.count
        }
      `,
    ),
    writeFile(
      path.join(sourceDirectory, 'preview.tsx'),
      `
        import { $state } from 'fict'
        export function PreviewApp() {
          const count = $state(0)
          return <button onClick$={(event) => { event.preventDefault(); count++ }}>{count}</button>
        }
      `,
    ),
  ])

  const result = await build({
    root,
    logLevel: 'silent',
    plugins: [
      fict({
        nativeCompilerPath,
        cache: false,
        functionSplitting: false,
        useTypeScriptProject: false,
      }),
    ],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.join(sourceDirectory, 'main.ts'),
        formats: ['es'],
        fileName: () => 'app.js',
      },
      rollupOptions: {
        external: id => id === 'fict' || id.startsWith('fict/'),
      },
    },
  })
  const outputs = Array.isArray(result) ? result : [result]
  const code = outputs
    .flatMap(output => ('output' in output ? output.output : []))
    .filter(output => output.type === 'chunk')
    .map(output => output.code)
    .join('\n')

  assert.doesNotMatch(code, /\$state\s*\(/)
  assert.match(code, /api\.count\(\)/)
  assert.match(code, /__fictUseSignal/)

  const runtimeImport = /import\s*\{[^}]*\}\s*from\s*["']fict\/internal["'];?/
  assert.match(code, runtimeImport)
  const baseline = JSON.parse(
    await readFile(path.join(repositoryRoot, 'scripts/fixtures/runtime-abi-v1.json'), 'utf8'),
  )
  const generated = ts.createSourceFile(
    'compiled.mjs',
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  for (const statement of generated.statements.filter(ts.isImportDeclaration)) {
    if (statement.moduleSpecifier.text !== baseline.families.fict.internal) continue
    const names = statement.importClause?.namedBindings
    assert.ok(names && ts.isNamedImports(names), 'expected named Core ABI imports')
    for (const name of names.elements)
      assert.ok(baseline.coreImports.includes(`internal/${(name.propertyName ?? name.name).text}`))
  }
  const modules = path.join(root, 'node_modules')
  await mkdir(modules, { recursive: true })
  await symlink(path.join(repositoryRoot, 'packages/fict'), path.join(modules, 'fict'), 'junction')
  await writeFile(path.join(root, 'compiled.mjs'), code)
  const runner = path.join(root, 'evaluate.mjs')
  await writeFile(
    runner,
    `
    import { App } from './compiled.mjs'
    import { __fictPushContext, __fictPopContext, __fictRender, unwrap } from 'fict/internal'
    export function evaluate() {
      const ctx = __fictPushContext()
      try {
        return __fictRender(ctx, () => unwrap(App()))
      } finally {
        __fictPopContext()
      }
    }
  `,
  )
  assert.equal((await import(pathToFileURL(runner).href)).evaluate(), 1)

  const previewResult = await build({
    root,
    logLevel: 'silent',
    plugins: [
      fict({
        nativeCompilerPath,
        cache: false,
        functionSplitting: false,
        resumable: true,
        autoExtractHandlers: false,
        useTypeScriptProject: false,
      }),
    ],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.join(sourceDirectory, 'preview.tsx'),
        formats: ['es'],
        fileName: () => 'preview.js',
      },
      rollupOptions: {
        external: id => id === 'fict' || id.startsWith('fict/'),
      },
    },
  })
  const previewOutputs = (Array.isArray(previewResult) ? previewResult : [previewResult]).flatMap(
    output => ('output' in output ? output.output : []),
  )
  const previewChunks = previewOutputs.filter(output => output.type === 'chunk')
  const previewCode = previewChunks.map(output => output.code).join('\n')
  const handlerChunk = previewChunks.find(output => output.name === 'handler-__fict_e0')

  assert.doesNotMatch(previewCode, /fict:compiler-artifact:/)
  assert.match(previewCode, /on:click/)
  assert.ok(handlerChunk, 'Rust Preview build must emit the structured handler chunk')
  assert.match(handlerChunk.code, /export\s*\{[^}]+ as default/)
  assert.match(handlerChunk.code, /__fictUseLexicalScope/)

  process.stdout.write(
    `${JSON.stringify({ backend: 'rust', nativeCompilerPath, outputBytes: code.length, previewChunks: previewChunks.length })}\n`,
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
