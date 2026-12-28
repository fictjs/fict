import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import { runtimeSourceBytes } from './csr-attribution.mjs'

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

const derived = `
  import { $state, render } from 'fict'
  function Counter() {
    let count = $state(0)
    const twice = count * 2
    return <div>
      <button onClick={() => count++}>Up</button>
      <button onClick={() => count--}>Down</button>
      <output>{count} / {twice}</output>
    </div>
  }
  render(() => <Counter />, document.getElementById('main')!)
`

async function bundle(
  { vite, fict, root, runtimeDir, nativeCompilerPath },
  name,
  source,
  options = {},
  trace = false,
) {
  const input = path.join(root, name + '.tsx')
  await writeFile(input, source)
  const result = await vite.build({
    root,
    configFile: false,
    mode: 'production',
    logLevel: 'warn',
    plugins: [fict({ strictGuarantee: true, nativeCompilerPath, cache: false, ...options })],
    build: {
      write: false,
      reportCompressedSize: false,
      sourcemap: trace && 'hidden',
      rollupOptions: { input },
    },
  })
  const chunks = result.output.filter(asset => asset.type === 'chunk')
  assert.equal(chunks.length, 1, 'A split bundle needs a budget for all its chunks')
  const [{ code, imports, dynamicImports, moduleIds }] = chunks
  assert.deepEqual(
    [...imports, ...dynamicImports],
    [],
    'Expected a self-contained production build',
  )
  const modules = moduleIds.map(vite.normalizePath)
  const runtime = vite.normalizePath(runtimeDir) + '/'
  assert.ok(
    modules.some(id => id.startsWith(runtime)),
    modules.join('\n'),
  )
  assert.ok(!modules.some(id => /\/(?:fict|runtime)\/src\//.test(id)))
  if (trace) {
    const bytes = await runtimeSourceBytes(chunks, { runtime: runtimeDir })
    assert.equal(
      bytes['runtime/vnode-reconcile.ts'] ?? 0,
      0,
      name + ' retained VNode reconciliation',
    )
  }
  return code
}

async function checkCounter(page, step = 1) {
  const button = page.locator('button')
  await button.waitFor()
  const node = await button.evaluateHandle(el => el.firstChild)
  for (const n of [0, 1, 2]) {
    if (n) await button.click()
    assert.equal(await button.innerHTML(), `${n * step}<!---->`)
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

async function checkDerived(page) {
  const output = page.locator('output')
  const text = await output.evaluateHandle(el => el.lastChild.previousSibling)
  assert.ok(await text.evaluate(node => node.nodeType === Node.TEXT_NODE))
  let previous = 0
  for (const n of [0, 1, 2, 1, 0, -1]) {
    if (n !== previous)
      await page.getByRole('button', { name: n > previous ? 'Up' : 'Down' }).click()
    assert.equal(await output.textContent(), `${n} / ${2 * n}`)
    assert.ok(await output.evaluate((el, node) => el.lastChild.previousSibling === node, text))
    previous = n
  }
}

async function verify(setup, name, source, check, limit, expectedLogs) {
  const { browser, vite } = setup
  const code = await bundle(setup, name, source)
  const enabled = await bundle(setup, name, source, { statePreservingHmr: true })
  assert.ok(enabled === code, 'The HMR setting changed the production bundle')
  assert.ok(
    (await bundle(setup, name, source, {}, true)) === code,
    'Source mapping changed the measured JavaScript',
  )
  assert.doesNotMatch(code, /__fictHot|virtual:fict-refresh|import\.meta\.hot/)
  const gzip = gzipSync(code).length
  console.log(
    `[csr] Vite ${vite.version} ${name}: ${Buffer.byteLength(code)} B, ${gzip} B gzip (limit ${limit} B)`,
  )
  const page = await browser.newPage()
  const errors = []
  const logs = []
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  if (expectedLogs)
    page.on('console', entry => {
      if (entry.type() === 'log') logs.push(entry.text())
    })
  const mount = name === 'counter-basic' ? 'app' : 'main'
  await page.setContent(`<!doctype html><div id="${mount}"></div>`)
  await page.addScriptTag({ type: 'module', content: code })
  await check(page)
  if (expectedLogs) assert.deepEqual(logs, expectedLogs)
  assert.deepEqual(errors, [])
  await page.close()
  assert.ok(gzip <= limit, `${name} exceeds its gzip budget by ${gzip - limit} B`)
  return gzip
}

export const verifyCounter = (setup, limit) =>
  verify(setup, 'counter', counter, checkCounter, limit)

export async function verifyLocalCounters(setup, limit) {
  const arrow = counter.replace('function Counter()', 'const Counter = () =>')
  assert.notEqual(arrow, counter)
  await verifyCounter(setup, limit)
  await verify(setup, 'arrow', arrow, checkCounter, limit)
  await verify(setup, 'derived', derived, checkDerived, limit)
}

// Mount the same counter across an ESM boundary without assuming that all
// other uses of its export are HTML.
export async function verifySharedCounters(
  setup,
  example,
  limits = { counter: 10_000, example: 12_000 },
) {
  const view = `
    import { $state } from 'fict'
    export function Counter() {
      let count = $state(0)
      return <button onClick={() => count++}>{count}</button>
    }
  `
  await writeFile(path.join(setup.root, 'view.tsx'), view)
  const entry = `
    import { render } from 'fict'
    import { Counter } from './view'
    render(() => <Counter />, document.getElementById('main')!)
  `
  const imported = await verify(setup, 'imported', entry, checkCounter, limits.counter)
  // Vite can change the quotes around an HTML template with attributes.
  await writeFile(
    path.join(setup.root, 'styled.tsx'),
    view.replace('<button ', `<button class="primary" title="What's next?" `),
  )
  const styled = await verify(
    setup,
    'imported-styled',
    entry.replace('./view', './styled'),
    async page => {
      await checkCounter(page)
      assert.equal(await page.locator('button').getAttribute('class'), 'primary')
      assert.equal(await page.locator('button').getAttribute('title'), "What's next?")
    },
    limits.counter,
  )
  const forwarded = `
    import { render } from 'fict'
    import { Counter } from './view'
    const App = () => <Counter label="count" />
    render(() => <App/>, document.getElementById('main')!)
  `
  const importedChain = await verify(
    setup,
    'imported-chain',
    forwarded,
    checkCounter,
    limits.counter,
  )
  await writeFile(
    path.join(setup.root, 'wrapper.tsx'),
    view.replace('export function Counter', 'function Button') +
      'export function Counter() { return <Button /> }',
  )
  const exportedChain = await verify(
    setup,
    'exported-chain',
    entry.replace('./view', './wrapper'),
    checkCounter,
    limits.counter,
  )
  const counterBasic = await verify(
    setup,
    'counter-basic',
    example,
    page => checkCounter(page, 2),
    limits.example,
    ['current 0', 'prev 0', 'current 1', 'prev 1', 'current 2'],
  )
  return { imported, styled, importedChain, exportedChain, counterBasic }
}

export async function verifyCsrTable(setup, table) {
  // The archive benchmark keeps App local. The checked-in fixture also exports it,
  // so its callers may supply a different namespace. Track both module shapes.
  const local = table.replace(/\nexport default App\s*$/, '\n')
  assert.notEqual(local, table)
  await verify(setup, 'keyed', local, checkTable, 19_000)
  await verify(setup, 'keyed-exported', table, checkTable, 20_000)
}
