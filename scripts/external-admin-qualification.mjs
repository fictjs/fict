import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

import { chromium } from '@playwright/test'
import { verifyCounter, verifySharedCounters } from './lib/csr-application.mjs'
import { runtimeSourceBytes } from './lib/csr-attribution.mjs'
import { verifyTemplateLinks } from './lib/csr-template-links.mjs'
import {
  authorCommit,
  authorRepository,
  candidateRevision,
  checkoutAdmin,
  removeWorkarounds,
} from './lib/external-admin-source.mjs'
import { exerciseGraphDiagnostics } from './lib/external-vite-diagnostics.mjs'
import { measureKeyedRows, verifyKeyedRows } from './lib/external-keyed-rows.mjs'
import { exerciseAdmin } from './lib/external-admin-browser.mjs'
import { isolatedNpmEnvironment } from './lib/npm-smoke-environment.mjs'
import { nativeHostTarget, nativeTargetDefinition } from './native-compiler-packages.mjs'

const root = path.resolve(import.meta.dirname, '..')
const reportFile = path.join(root, 'test-results/external-admin.json')
const command = (file, args, cwd, env = process.env) =>
  execFileSync(file, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
  })
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const report = {
  authorRepository,
  authorCommit,
  fictCommit: candidateRevision(root),
  tarballs: {},
  cases: [],
}
const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fict-external-admin-')))
let browser
try {
  const packed = path.join(temporary, 'packed')
  await mkdir(packed)
  const host = nativeTargetDefinition(nativeHostTarget())
  const directories = [
    'packages/fict',
    'packages/runtime',
    'packages/compiler',
    'packages/vite-plugin',
    host.packageDirectory,
  ]
  const dependencies = { vite: '8.1.0', typescript: '6.0.3', rolldown: '1.1.3' }
  for (const directory of directories) {
    const cwd = path.join(root, directory)
    const manifest = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'))
    command('pnpm', ['pack', '--pack-destination', packed], cwd)
    const file = manifest.name.replace(/^@/, '').replace('/', '-') + '-' + manifest.version + '.tgz'
    dependencies[manifest.name] = 'file:./packed/' + file
    report.tarballs[manifest.name] = {
      version: manifest.version,
      sha256: digest(await readFile(path.join(packed, file))),
    }
  }
  const manifest = path.join(temporary, 'package.json')
  await writeFile(
    manifest,
    JSON.stringify({
      name: 'external-admin-verification',
      private: true,
      type: 'module',
      dependencies,
    }),
  )
  const npmUserConfig = path.join(temporary, 'npmrc')
  await writeFile(npmUserConfig, '')
  command(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
    temporary,
    isolatedNpmEnvironment(process.env, npmUserConfig),
  )
  const consumer = createRequire(manifest)
  assert.ok(consumer.resolve(host.packageName).startsWith(temporary))
  delete process.env.FICT_COMPILER_NATIVE_PATH
  const { nativeCompilerInfo } = consumer('@fictjs/compiler')
  report.compiler = nativeCompilerInfo()
  const vite = await import(pathToFileURL(consumer.resolve('vite')))
  const plugin = consumer('@fictjs/vite-plugin').default
  const packageDirs = {
    runtime: path.dirname(consumer.resolve('@fictjs/runtime/internal')),
    fict: path.dirname(consumer.resolve('fict')),
  }
  const original = path.join(temporary, 'original')
  await checkoutAdmin(temporary, original, process.env.FICT_EXTERNAL_ADMIN_CHECKOUT)
  const natural = path.join(temporary, 'natural')
  await cp(original, natural, { recursive: true })
  await removeWorkarounds(natural)
  browser = await chromium.launch()
  report.chromium = browser.version()
  report.vite = vite.version
  report.node = process.version
  report.typescript = consumer('typescript').version
  report.rolldown = consumer('rolldown/package.json').version
  for (const [name, application] of [
    ['original', original],
    ['natural', natural],
  ]) {
    command(
      process.execPath,
      [
        consumer.resolve('typescript/bin/tsc'),
        '--project',
        path.join(application, 'tsconfig.json'),
      ],
      temporary,
    )
    for (const fineGrainedDom of [true, false]) {
      for (const mode of ['production', 'development']) {
        process.env.NODE_ENV = mode
        const config = {
          root: application,
          mode,
          logLevel: 'warn',
          ...(fineGrainedDom
            ? { configFile: path.join(application, 'vite.config.ts') }
            : { configFile: false, plugins: [plugin({ fineGrainedDom: false })] }),
          server: { port: 0, host: '127.0.0.1' },
          preview: { port: 0, host: '127.0.0.1' },
        }
        const entry = { name, fineGrainedDom, mode }
        let server
        try {
          if (mode === 'production') {
            await vite.build(config)
            const dir = path.join(application, 'dist/assets')
            const js = (await readdir(dir)).filter(file => file.endsWith('.js'))
            const assets = await Promise.all(js.map(file => readFile(path.join(dir, file))))
            entry.jsBytes = assets.reduce((sum, asset) => sum + asset.length, 0)
            entry.gzipBytes = assets.reduce((sum, asset) => sum + gzipSync(asset).length, 0)
            const traced = await vite.build({
              ...config,
              build: { write: false, sourcemap: 'hidden' },
            })
            const chunks = traced.output.filter(asset => asset.type === 'chunk')
            assert.deepEqual(
              chunks.map(chunk => digest(chunk.code)).sort(),
              assets.map(digest).sort(),
            )
            entry.runtimeSourceBytes = await runtimeSourceBytes(chunks, packageDirs)
            server = await vite.preview(config)
          } else {
            server = await vite.createServer(config)
            await server.listen()
          }
          Object.assign(entry, await exerciseAdmin(browser, server.resolvedUrls.local[0]))
          report.cases.push(entry)
          console.log(
            name,
            mode,
            fineGrainedDom ? 'DOM' : 'VNode',
            entry.requests.length + ' requests',
            entry.gzipBytes ?? '',
          )
        } finally {
          await server?.close()
        }
      }
    }
  }
  process.env.NODE_ENV = 'production'
  // Use the same JSX and checks as the workspace build, with installed
  // tarballs and the consumer's pinned Rolldown version.
  const csr = path.join(temporary, 'counter')
  await mkdir(csr)
  const setup = {
    vite,
    fict: plugin,
    root: csr,
    browser,
    runtimeDir: packageDirs.runtime,
  }
  report.counterGzipBytes = await verifyCounter(setup, 11_700)
  report.sharedCounterGzipBytes = await verifySharedCounters(
    setup,
    await readFile(path.join(root, 'examples/counter-basic/src/main.tsx'), 'utf8'),
    { counter: 12_000, example: 13_500 },
  )
  await verifyTemplateLinks(setup)
  await exerciseGraphDiagnostics(vite, plugin, path.join(temporary, 'diagnostics'))
  const workspaceVite = createRequire(path.join(root, 'packages/vite-plugin/package.json'))
  await exerciseGraphDiagnostics(
    await import(pathToFileURL(workspaceVite.resolve('vite'))),
    plugin,
    path.join(temporary, 'diagnostics-workspace-vite'),
  )
  report.diagnostics = 'dependency location and default warnings checked on fresh and cached builds'
  report.keyedRows = await measureKeyedRows(
    vite,
    plugin,
    browser,
    path.join(temporary, 'keyed-rows'),
  )
  verifyKeyedRows(report.keyedRows)
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'
  report.error = String(error.stack ?? error)
  throw error
} finally {
  await browser?.close()
  await mkdir(path.dirname(reportFile), { recursive: true })
  await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n')
  await rm(temporary, { recursive: true, force: true })
}
