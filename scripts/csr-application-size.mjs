#!/usr/bin/env node

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

import { chromium } from '@playwright/test'

import fict from '../packages/vite-plugin/dist/index.js'

const repo = path.resolve(import.meta.dirname, '..')
const requireVite = createRequire(path.join(repo, 'packages/vite-plugin/package.json'))
const { build, normalizePath, version } = await import(
  pathToFileURL(requireVite.resolve('vite')).href
)
const nativeCompilerPath = path.resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(repo, 'target/release/fict_compiler_napi.node'),
)

// Exercise the default JSX child and the same keyed table as the runtime benchmark.
// Build each entry independently so shared chunks cannot hide a dependency.
const counter = `
  import { $state, render } from 'fict'
  function Counter() {
    let count = $state(0)
    return <button onClick={() => count++}>{count}</button>
  }
  render(() => <Counter />, document.getElementById('main')!)
`

async function bundle(root, name, source, options = {}) {
  const input = path.join(root, name + '.tsx')
  await writeFile(input, source)
  const result = await build({
    root,
    configFile: false,
    mode: 'production',
    logLevel: 'warn',
    plugins: [fict({ strictGuarantee: true, nativeCompilerPath, cache: false, ...options })],
    build: { write: false, reportCompressedSize: false, rollupOptions: { input } },
  })
  const chunks = result.output.filter(asset => asset.type === 'chunk')
  assert.equal(chunks.length, 1, 'A split bundle needs a budget for all its chunks')
  const [{ code, imports, dynamicImports, moduleIds }] = chunks
  assert.deepEqual(
    [...imports, ...dynamicImports],
    [],
    'Expected a self-contained production build',
  )
  const modules = moduleIds.map(normalizePath)
  const packages = normalizePath(path.join(repo, 'packages')) + '/'
  assert.ok(
    modules.some(id => id.startsWith(packages + 'runtime/dist/')),
    modules.join('\n'),
  )
  assert.ok(!modules.some(id => /\/(?:fict|runtime)\/src\//.test(id)))
  return code
}

async function checkCounter(page) {
  const button = page.locator('button')
  await button.waitFor()
  const node = await button.evaluateHandle(el => el.firstChild)
  for (const n of [0, 1, 2]) {
    if (n) await button.click()
    assert.equal(await button.innerHTML(), `${n}<!---->`)
    assert.ok(await button.evaluate((el, text) => el.firstChild === text, node))
  }
}

async function checkTable(page) {
  await page.locator('#runlots').click()
  const rows = page.locator('tbody tr')
  assert.equal(await rows.count(), 10_000)
  const second = await rows.nth(1).elementHandle()
  await page.locator('#update').click()
  assert.equal(await page.locator('tbody tr a').filter({ hasText: ' !!!' }).count(), 1_000)
  await page.locator('#swaprows').click()
  assert.ok(await rows.nth(998).evaluate((el, row) => row === el, second))
  await page.locator('#clear').click()
  assert.equal(await rows.count(), 0)
}

const root = await mkdtemp(path.join(tmpdir(), 'fict-csr-'))
let browser
try {
  await mkdir(path.join(root, 'node_modules'))
  await symlink(path.join(repo, 'packages/fict'), path.join(root, 'node_modules/fict'), 'junction')
  const table = await readFile(
    new URL('./fixtures/runtime-benchmark/main.tsx', import.meta.url),
    'utf8',
  )
  // The archive benchmark keeps App local. The checked-in fixture also exports it,
  // so its callers may supply a different namespace. Track both module shapes.
  const local = table.replace(/\nexport default App\s*$/, '\n')
  assert.notEqual(local, table)
  browser = await chromium.launch()
  for (const [name, source, check, limit] of [
    ['counter', counter, checkCounter, 10_000],
    ['keyed', local, checkTable, 20_000],
    ['keyed-exported', table, checkTable, 33_000],
  ]) {
    const code = await bundle(root, name, source)
    if (name === 'counter') {
      const enabled = await bundle(root, name, source, { statePreservingHmr: true })
      assert.ok(enabled === code, 'The HMR setting changed the production bundle')
      assert.doesNotMatch(code, /__fictHot|virtual:fict-refresh|import\.meta\.hot/)
    }
    const gzip = gzipSync(code).length
    console.log(
      `[csr] Vite ${version} ${name}: ${Buffer.byteLength(code)} B, ${gzip} B gzip (limit ${limit} B)`,
    )
    const page = await browser.newPage()
    const errors = []
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<!doctype html><div id="main"></div>')
    await page.addScriptTag({ type: 'module', content: code })
    await check(page)
    assert.deepEqual(errors, [])
    await page.close()
    assert.ok(gzip <= limit, `${name} exceeds its gzip budget by ${gzip - limit} B`)
  }
} finally {
  await browser?.close()
  await rm(root, { recursive: true, force: true })
}
