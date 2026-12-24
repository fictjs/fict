#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDir = path.join(rootDir, 'packages/runtime')
const runtimeDist = path.join(runtimeDir, 'dist')
const typeSmokeDir = path.join(runtimeDir, '.tmp-package-smoke')
const runtimePackageJson = JSON.parse(readFileSync(path.join(runtimeDir, 'package.json'), 'utf8'))

const requiredDistFiles = [
  'index.js',
  'index.cjs',
  'index.d.ts',
  'internal.js',
  'internal.cjs',
  'internal.d.ts',
  'internal-list.js',
  'internal-list.cjs',
  'internal-list.d.ts',
  'advanced.js',
  'advanced.cjs',
  'advanced.d.ts',
  'experimental/loader.js',
  'experimental/loader.cjs',
  'experimental/loader.d.ts',
  'jsx-runtime.js',
  'jsx-runtime.cjs',
  'jsx-runtime.d.ts',
  'jsx-dev-runtime.js',
  'jsx-dev-runtime.cjs',
  'jsx-dev-runtime.d.ts',
]

const forbiddenDistFiles = ['index.dev.js', 'index.dev.js.map']

const exportChecks = [
  ['.', ['render', 'createEffect', 'useContextAccessor']],
  ['./internal', ['insertBetween', 'hydrateComponent', '__fictRunWithSSRSession']],
  ['./internal/list', ['createKeyedList', 'toNodeArray']],
  [
    './advanced',
    [
      'createRenderEffect',
      'createContext',
      'useContextAccessor',
      'createAsyncMemo',
      'createAsyncEffect',
    ],
  ],
  ['./experimental/loader', ['installResumableLoader', 'waitForPendingHandlers']],
  ['./jsx-runtime', ['jsx', 'jsxs', 'Fragment']],
  ['./jsx-dev-runtime', ['jsxDEV', 'Fragment']],
]
const esmEntries = new Map()
const cjsEntries = new Map()

function fail(message) {
  console.error(`[runtime-package-smoke] ${message}`)
  process.exitCode = 1
}

for (const file of requiredDistFiles) {
  const filePath = path.join(runtimeDist, file)
  if (!existsSync(filePath)) {
    fail(`Missing runtime build artifact: ${path.relative(rootDir, filePath)}`)
  }
}

for (const file of forbiddenDistFiles) {
  const filePath = path.join(runtimeDist, file)
  if (existsSync(filePath)) {
    fail(`Unexpected non-exported runtime artifact: ${path.relative(rootDir, filePath)}`)
  }
}

if (process.exitCode) {
  console.error('[runtime-package-smoke] Run `pnpm --filter @fictjs/runtime build` first.')
  process.exit()
}

for (const [subpath, names] of exportChecks) {
  const entry = runtimePackageJson.exports?.[subpath]
  if (
    !entry?.import?.default ||
    !entry?.require?.default ||
    !entry.import.types ||
    !entry.require.types
  ) {
    fail(
      `Package export ${subpath} must define runtime and type targets for both import and require.`,
    )
    continue
  }

  const importTarget = path.join(runtimeDir, entry.import.default)
  const requireTarget = path.join(runtimeDir, entry.require.default)
  for (const target of [entry.import.types, entry.require.types]) {
    if (!existsSync(path.join(runtimeDir, target))) {
      fail(`Types target for ${subpath} is missing: ${target}`)
    }
  }

  const esm = await import(pathToFileURL(importTarget).href)
  const cjs = require(requireTarget)
  esmEntries.set(subpath, esm)
  cjsEntries.set(subpath, cjs)
  for (const name of names) {
    if (!(name in esm)) {
      fail(`ESM export ${subpath}#${name} is missing.`)
    }
    if (!(name in cjs)) {
      fail(`CJS export ${subpath}#${name} is missing.`)
    }
  }
}

const productionCycleSmoke = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '--eval',
    `import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { JSDOM } = createRequire(${JSON.stringify(path.join(runtimeDir, 'package.json'))})('jsdom')
const document = new JSDOM('', { url: 'http://localhost/' }).window.document
globalThis.document = document
const variants = [
  [
    'ESM',
    await import(${JSON.stringify(pathToFileURL(path.join(runtimeDist, 'index.js')).href)}),
    await import(${JSON.stringify(pathToFileURL(path.join(runtimeDist, 'advanced.js')).href)}),
    await import(${JSON.stringify(pathToFileURL(path.join(runtimeDist, 'internal.js')).href)}),
  ],
  [
    'CJS',
    require(${JSON.stringify(path.join(runtimeDist, 'index.cjs'))}),
    require(${JSON.stringify(path.join(runtimeDist, 'advanced.cjs'))}),
    require(${JSON.stringify(path.join(runtimeDist, 'internal.cjs'))}),
  ],
]

for (const [label, runtime, advanced, internal] of variants) {
  const [, , otherAdvanced, otherInternal] = variants.find(([format]) => format !== label)
  const frozen = advanced.reactive(Object.freeze(() => 1))
  assert.equal(otherAdvanced.isReactive(frozen), true, label + ' shares frozen reactive getters')
  otherAdvanced.nonReactive(frozen)
  assert.equal(advanced.isReactive(frozen), false, label + ' shares callback overrides')
  const get = internal.__fictProp(Object.freeze(() => 2))
  assert.equal(otherAdvanced.isReactive(get), true, label + ' shares frozen prop getters')
  assert.equal(otherInternal.createPropsProxy({ value: get }).value, 2)
  for (const tag of ['a', 'area', 'base', 'link']) {
    const node = document.createElement(tag)
    const previous = {}
    internal.assign(node, { href: '' }, false, false, previous)
    assert.equal(node.getAttribute('href'), '', label + ' explicit empty ' + tag + ' URL')
    internal.assign(node, { href: '/docs' }, false, false, previous)
    internal.assign(node, {}, false, false, previous)
    assert.equal(node.getAttribute('href'), null, label + ' omitted ' + tag + ' URL')
    internal.assign(node, { href: '/docs' }, false, false, previous)
    internal.assign(node, { href: null }, false, false, previous)
    assert.equal(node.getAttribute('href'), null, label + ' null ' + tag + ' URL')
  }
  for (const [tag, key] of [['a', 'href'], ['option', 'value']]) {
    const host = document.createElement('div')
    const enabled = advanced.createSignal(true)
    const stop = runtime.render(() => advanced.reactive(() => ({
      type: tag,
      props: { [key]: enabled() },
    })), host)
    const node = host.firstElementChild
    assert.equal(node.getAttribute(key), '', label + ' true ' + tag + ' attribute')
    runtime.batch(() => enabled(false))
    assert.equal(node.getAttribute(key), null, label + ' false ' + tag + ' attribute')
    stop()
  }
  const warnings = []
  console.warn = (message, detail) => warnings.push({ message, detail })
  const value = advanced.createSignal(0)
  let runs = 0
  runtime.createEffect(() => {
    const current = value()
    runs++
    if (runs < 200000) value(current + 1)
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  const warning = warnings.find(entry => entry.message.includes('flush-budget-exceeded'))
  if (
    runs !== 100001 ||
    warning?.detail?.effectRuns !== 100001 ||
    warning?.detail?.limit !== 100000 ||
    warning?.detail?.hardLimit !== true
  ) {
    throw new Error(
      label + ' production cycle guard did not stop at its immutable limit: ' +
        JSON.stringify({ runs, warnings }),
    )
  }
}
`,
  ],
  {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  },
)
if (productionCycleSmoke.status !== 0) {
  const output = [productionCycleSmoke.stdout, productionCycleSmoke.stderr]
    .filter(Boolean)
    .join('\n')
    .trim()
  fail(`Production package cycle guard failed:\n${output}`)
}

const fragmentEntries = [
  ['ESM root', esmEntries.get('.')],
  ['ESM jsx-runtime', esmEntries.get('./jsx-runtime')],
  ['ESM jsx-dev-runtime', esmEntries.get('./jsx-dev-runtime')],
  ['CJS root', cjsEntries.get('.')],
  ['CJS jsx-runtime', cjsEntries.get('./jsx-runtime')],
  ['CJS jsx-dev-runtime', cjsEntries.get('./jsx-dev-runtime')],
]

// Exercise the distributed graph across public root/advanced entry points.
// Source tests alone cannot establish that bundling preserves shared ownership.
for (const [label, root, advanced] of [
  ['ESM', esmEntries.get('.'), esmEntries.get('./advanced')],
  ['CJS', cjsEntries.get('.'), cjsEntries.get('./advanced')],
]) {
  const requests = []
  const commits = []
  const cleanups = []
  const owner = root.createRoot(() => {
    const input = advanced.createSignal(0)
    const value = advanced.createAsyncMemo(context => {
      const id = input()
      if (id === 0) return 0
      return new Promise(resolve => requests.push({ id, signal: context.signal, resolve }))
    })
    const doubled = root.createMemo(() => value() * 2)
    const [pending, start] = root.useTransition()
    advanced.createAsyncEffect(input, current => {
      commits.push(current)
      return () => cleanups.push(current)
    })
    assert.equal(doubled(), 0)
    return { input, value, doubled, pending, start }
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const { input, value, doubled, pending, start } = owner.value
  try {
    start(() => input(1))
    await settle()
    assert.equal(pending(), true, `${label}: transition follows the activated async node`)
    assert.equal(value.state().status, 'refreshing')
    assert.equal(value.latest(), 0)
    const token = value.state().pending
    assert.throws(doubled, error => error === token)
    start(() => input(2))
    await settle()
    assert.deepEqual(
      requests.map(request => request.id),
      [1, 2],
    )
    assert.equal(requests[0].signal.aborted, true)
    requests[0].resolve(99)
    await settle()
    assert.equal(
      value.latest(),
      0,
      `${label}: a stale publication cannot replace the current value`,
    )
    assert.equal(pending(), true)
    requests[1].resolve(3)
    await settle()
    assert.equal(value(), 3)
    assert.equal(doubled(), 6)
    assert.equal(pending(), false)
    assert.deepEqual(commits, [0, 1, 2])
    assert.deepEqual(cleanups, [0, 1])
    owner.dispose()
    assert.deepEqual(cleanups, [0, 1, 2])
    assert.equal(requests[1].signal.aborted, true)
    assert.throws(value, advanced.AsyncDisposedError)
    input(4)
    await settle()
    assert.equal(requests.length, 2)
    assert.deepEqual(commits, [0, 1, 2])
  } finally {
    owner.dispose()
  }
}

const canonicalFragment = esmEntries.get('.')?.Fragment
for (const [label, entry] of fragmentEntries) {
  if (entry?.Fragment !== canonicalFragment) {
    fail(`${label} must share the root Fragment identity.`)
  }
}

rmSync(typeSmokeDir, { recursive: true, force: true })
mkdirSync(typeSmokeDir, { recursive: true })
try {
  const typeSmokePath = path.join(typeSmokeDir, 'fragment-types.ts')
  writeFileSync(
    typeSmokePath,
    `import { Fragment as RootFragment } from '../dist/index.js'
import { Fragment as JsxFragment, jsx } from '../dist/jsx-runtime.js'
import { Fragment as DevFragment, jsxDEV } from '../dist/jsx-dev-runtime.js'
import { createAsyncMemo, createAsyncEffect, type AsyncMemo } from '../dist/advanced.js'

const asyncValue: AsyncMemo<number> = createAsyncMemo(context => {
  const signal: AbortSignal = context.signal
  const previous: number | undefined = context.previous
  void [signal, previous]
  return Promise.resolve(1)
})
const snapshot = asyncValue.state()
if (snapshot.status === 'ready') {
  const resolved: number = snapshot.value
  void resolved
}
const disposeAsyncEffect: () => void = createAsyncEffect(asyncValue, value => {
  const resolved: number = value
  return () => { void resolved }
})
void disposeAsyncEffect

const rootFromJsx: typeof RootFragment = JsxFragment
const rootFromDev: typeof RootFragment = DevFragment
const jsxFromRoot: typeof JsxFragment = RootFragment
const devFromRoot: typeof DevFragment = RootFragment
jsx(RootFragment, {})
jsxDEV(RootFragment, {})
void [rootFromJsx, rootFromDev, jsxFromRoot, devFromRoot]
`,
  )
  const typecheck = spawnSync(
    'pnpm',
    [
      'exec',
      'tsc',
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      typeSmokePath,
    ],
    { cwd: rootDir, encoding: 'utf8' },
  )
  if (typecheck.status !== 0) {
    const output = [typecheck.stdout, typecheck.stderr].filter(Boolean).join('\n').trim()
    fail(`Runtime public declarations are incompatible across entries:\n${output}`)
  }
} finally {
  rmSync(typeSmokeDir, { recursive: true, force: true })
}

const runtimeRequire = createRequire(path.join(runtimeDir, 'package.json'))
const { JSDOM } = runtimeRequire('jsdom')
const dom = new JSDOM('<!doctype html><html><body></body></html>')
const previousGlobals = new Map()
for (const name of [
  'window',
  'document',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'DocumentFragment',
  'Text',
  'Comment',
]) {
  previousGlobals.set(name, globalThis[name])
  globalThis[name] = dom.window[name]
}

try {
  for (const [label, entries] of [
    ['ESM', esmEntries],
    ['CJS', cjsEntries],
  ]) {
    // The loader and serializer live outside the ordinary DOM entry. A resumed
    // host must still be owned by the same registry when the DOM entry hydrates.
    const runtime = entries.get('.')
    const internal = entries.get('./internal')
    const loader = entries.get('./experimental/loader')
    const host = document.createElement('section')
    host.innerHTML = '<b>ready</b>'
    const child = host.firstChild
    const id = 'scope-' + label
    internal.__fictEnsureScope(id, host, {
      id,
      slots: [[0, 'raw', 42]],
      vars: { answer: 0 },
    })
    assert.deepEqual(loader.__fictUseLexicalScope(id, ['answer']), [42])
    const dispose = runtime.hydrate(() => ({ type: 'b', props: { children: 'ready' } }), host, {
      strictHydration: true,
    })
    assert.equal(host.firstChild, child)
    internal.__fictDisableResumable()
    assert.equal(host.firstChild, null, label + ' failed to release the resumed root')
    assert.throws(() => loader.__fictUseLexicalScope(id, []), /Missing resumed scope/)
    dispose()

    // Session flags may change after entry. Both module formats must read
    // the current mode and share the host factory with the rendering entry.
    const session = internal.__fictCreateSSRSession()
    function Child() {
      return 'ready'
    }
    const view = () => ({ type: Child, props: {} })
    internal.__fictRunWithSSRSession(session, () => {
      session.ssrEnabled = true
      const stop = runtime.render(view, host)
      assert.equal(host.firstChild.nodeType, Node.COMMENT_NODE)
      stop()
      session.captureScopes = true
      const release = runtime.render(view, host)
      const scope = host.firstChild
      assert.equal(scope.localName, 'fict-host', label)
      assert.equal(session.scopeRegistry.get(scope.getAttribute('data-fict-s'))?.host, scope)
      release()
      assert.equal(session.scopeRegistry.size, 0)
    })
    const stop = runtime.render(view, host)
    assert.equal(host.firstChild.nodeType, Node.TEXT_NODE)
    stop()

    // Compiled listeners use a separate entry but can share a document with
    // another runtime. Replacing a listener must not adopt its old owner.
    const other = entries === esmEntries ? cjsEntries : esmEntries
    const next = other.get('./internal')
    const button = document.body.appendChild(document.createElement('button'))
    const seen = []
    const first = runtime.createRoot(() =>
      internal.__fictRowEvent(button, 'click', item => seen.push(item), 'first'),
    )
    const saved = button.$$click
    const second = other
      .get('.')
      .createRoot(() => next.__fictTemplateEvent(button, 'click', () => () => seen.push('second')))
    first.dispose()
    button.click()
    saved(new dom.window.Event('click'))
    assert.deepEqual(seen, ['second', 'first'], label)
    internal.clearDelegatedEvents(document)
    const third = other
      .get('.')
      .createRoot(() => next.__fictRowEvent(button, 'click', item => seen.push(item), 'third'))
    second.dispose()
    button.click()
    third.dispose()
    assert.equal(button.$$click, undefined, label)
    button.click()
    assert.deepEqual(seen, ['second', 'first', 'third'], label)
    next.clearDelegatedEvents(document)
    button.remove()
  }

  for (const [label, runtime, jsxRuntime, factoryName] of [
    ['ESM production', esmEntries.get('.'), esmEntries.get('./jsx-runtime'), 'jsxs'],
    ['ESM development', esmEntries.get('.'), esmEntries.get('./jsx-dev-runtime'), 'jsxDEV'],
    ['CJS production', cjsEntries.get('.'), cjsEntries.get('./jsx-runtime'), 'jsxs'],
    ['CJS development', cjsEntries.get('.'), cjsEntries.get('./jsx-dev-runtime'), 'jsxDEV'],
  ]) {
    const container = document.createElement('main')
    const dispose = runtime.render(
      () =>
        jsxRuntime[factoryName](jsxRuntime.Fragment, {
          children: [
            jsxRuntime.jsx('span', { children: 'a' }),
            jsxRuntime.jsx('span', { children: 'b' }),
          ],
        }),
      container,
    )
    if (container.innerHTML !== '<span>a</span><span>b</span>') {
      fail(`${label} JSX Fragment rendered an unexpected wrapper: ${container.innerHTML}`)
    }
    dispose()
  }
} finally {
  for (const [name, value] of previousGlobals) {
    if (value === undefined) {
      delete globalThis[name]
    } else {
      globalThis[name] = value
    }
  }
  dom.window.close()
}

if (!process.exitCode) {
  console.log('[runtime-package-smoke] Runtime package exports are usable.')
}
