#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDir = path.join(rootDir, 'packages/runtime')
const smokeDir = path.join(runtimeDir, '.tmp-bundler-smoke')
const entryPath = path.join(smokeDir, 'entry.js')
const bundleDir = path.join(smokeDir, 'out')
const bundlePath = path.join(bundleDir, 'entry.js')
const packageJson = JSON.parse(readFileSync(path.join(runtimeDir, 'package.json'), 'utf8'))

function fail(message) {
  console.error(`[runtime-bundler-smoke] ${message}`)
  process.exit(1)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: 'pipe',
    ...options,
  })
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    fail(`${command} ${args.join(' ')} failed${output ? `:\n${output}` : '.'}`)
  }
  return result
}

if (packageJson.sideEffects !== false) {
  fail(
    'Expected @fictjs/runtime to keep sideEffects:false; update this smoke if the policy changes.',
  )
}

for (const file of ['dist/internal.js']) {
  const target = path.join(runtimeDir, file)
  if (!existsSync(target)) {
    fail(
      `Missing runtime build artifact: ${path.relative(rootDir, target)}. Run pnpm --filter @fictjs/runtime build first.`,
    )
  }
}

if (!readdirSync(path.join(runtimeDir, 'dist')).some(file => /^dom-[\w-]+\.js$/.test(file))) {
  fail('Missing runtime DOM chunk. Run pnpm --filter @fictjs/runtime build first.')
}

rmSync(smokeDir, { recursive: true, force: true })
mkdirSync(smokeDir, { recursive: true })

async function checkProductionBundles() {
  const require = createRequire(import.meta.url)
  const { build } = createRequire(require.resolve('@size-limit/esbuild'))('esbuild')
  const production = {
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    tsconfigRaw: { compilerOptions: {} },
    define: { __DEV__: 'false', 'process.env.NODE_ENV': '"production"' },
  }
  const render = await build({
    ...production,
    stdin: { resolveDir: smokeDir, contents: "export { render } from '@fictjs/runtime'" },
    write: false,
  })
  const client = render.outputFiles[0].text
  if (/registerSignal|registerComponent|data-fict-component-id/.test(client)) {
    fail('Production render retained component or reactive graph inspection hooks.')
  }
  if (!client.includes('cycleDetected') || !client.includes('flush-budget-exceeded')) {
    fail('Production render lost cycle detection or reporting.')
  }

  const session = await build({
    ...production,
    stdin: {
      resolveDir: smokeDir,
      contents: "export { __fictIsSSRSessionActive } from '@fictjs/runtime/internal'",
    },
    write: false,
  })
  const sessionCode = session.outputFiles[0].text
  if (/fict:store-(?:proxy|target)/.test(sessionCode)) {
    fail('Checking the active SSR session retained the reactive store implementation.')
  }
  if (/fict:(?:dispose-registration|cleanup-index|cleanup-gaps)/.test(sessionCode)) {
    fail('Checking the active SSR session retained prefetch cleanup registration.')
  }
  if (
    /fict[.:](?:async-pending|children-binding-cache|committed-ssr-state-error|lazy-component)/.test(
      sessionCode,
    )
  ) {
    fail('Checking the active SSR session retained unrelated runtime symbols.')
  }

  const memo = await build({
    ...production,
    stdin: { resolveDir: smokeDir, contents: "export { createMemo } from '@fictjs/runtime'" },
    write: false,
  })
  if (/asyncReader|asyncReads|asyncFailure|asyncSuspension/.test(memo.outputFiles[0].text)) {
    fail('Synchronous memo retained async readers, rejection state or boundary waits.')
  }

  const outfile = path.join(smokeDir, 'state.mjs')
  await build({
    ...production,
    stdin: {
      resolveDir: smokeDir,
      contents: `import { batch, createEffect } from '@fictjs/runtime'
import { createSignal, createAsyncMemo } from '@fictjs/runtime/advanced'
const value = createSignal(1)
const doubled = createAsyncMemo(() => value() * 2)
const results = []
const stop = createEffect(() => { results.push(doubled()) })
batch(() => value(3))
stop()
doubled.dispose()
if (results.join(',') !== '2,6') throw new Error('Bundled state did not update')
`,
    },
    outfile,
  })
  const code = readFileSync(outfile, 'utf8')
  if (code.includes('beforeinput') || code.includes('pointermove')) {
    fail('State-only bundle retained the delegated DOM event table.')
  }
  if (/fict:(?:prop-getter|(?:non-)?reactive-fn)/.test(code)) {
    fail('State-only bundle retained the DOM callback marker registries.')
  }
  if (code.includes('approaching effect limit') || code.includes('nearing effect limit')) {
    fail('Production bundle retained development-only cycle warnings.')
  }
  if (!code.includes('flush-budget-exceeded')) fail('Production cycle protection was dropped.')
  if (
    code.includes('registerRoot') ||
    code.includes('rootSuspend') ||
    code.includes('disposeRoot')
  ) {
    fail('Production state bundle retained root inspection hooks.')
  }
  if (code.includes('high-usage-window') || code.includes('This indicates a reactive cycle')) {
    fail('Production state bundle retained unused cycle diagnostics.')
  }
  await import(pathToFileURL(outfile).href)

  const configured = path.join(smokeDir, 'configured.mjs')
  await build({
    ...production,
    stdin: {
      resolveDir: smokeDir,
      contents: `import { batch, createEffect } from '@fictjs/runtime'
import { createSignal, setCycleProtectionOptions } from '@fictjs/runtime/advanced'
const value = createSignal(0)
let runs = 0
const stop = createEffect(() => {
  const next = value()
  if (next && ++runs < 10) value(next + 1)
})
setCycleProtectionOptions({ enabled: true, devMode: true, maxEffectRunsPerFlush: 2 })
try {
  batch(() => value(1))
  throw new Error('Production cycle limit was ignored')
} catch (error) {
  if (!String(error).includes('flush-budget-exceeded') || runs !== 2) throw error
} finally {
  stop()
}
`,
    },
    outfile: configured,
  })
  await import(pathToFileURL(configured).href)
}

try {
  await checkProductionBundles()
  writeFileSync(
    entryPath,
    `import { createPortal, render } from '@fictjs/runtime'
import { assign, reactive, spread } from '@fictjs/runtime/internal'

// The public portal must materialize VNodes without a prior render or spread.
const target = document.createElement('section')
const portal = createPortal(() => ({ type: 'strong', props: { children: 'ready' } }), target)
if (target.querySelector('strong')?.textContent !== 'ready') {
  throw new Error('Tree-shaken portal failed to render a VNode')
}
portal.dispose()
if (target.childNodes.length) throw new Error('Portal failed to release its child nodes')


const root = document.createElement('section')
const stop = render(() => ({ type: 'b', props: { children: 'client' } }), root)
if (root.innerHTML !== '<b>client</b>') throw new Error('Client render failed')
stop()

const host = document.createElement('section')
const assigned = document.createElement('section')

spread(
  host,
  {
    children: reactive(() => ({
      type: 'span',
      props: { id: 'child', children: 'ok' },
      key: undefined,
    })),
  },
  false,
  false,
)

assign(
  assigned,
  {
    children: reactive(() => ({
      type: 'span',
      props: { id: 'assigned-child', children: 'assigned' },
      key: undefined,
    })),
  },
  false,
  false,
  {},
)

await Promise.resolve()

const child = host.querySelector('#child')
if (!child || child.textContent !== 'ok' || host.innerHTML !== '<span id="child">ok</span>') {
  throw new Error(\`Expected tree-shaken internal spread bundle to render VNode children, got: \${host.innerHTML}\`)
}

const assignedChild = assigned.querySelector('#assigned-child')
if (
  !assignedChild ||
  assignedChild.textContent !== 'assigned' ||
  assigned.innerHTML !== '<span id="assigned-child">assigned</span>'
) {
  throw new Error(\`Expected tree-shaken internal assign bundle to render VNode children, got: \${assigned.innerHTML}\`)
}
`,
  )

  const buildEntry = () => {
    run('pnpm', [
      '-C',
      runtimeDir,
      'exec',
      'tsdown',
      entryPath,
      '--no-config',
      '--format',
      'esm',
      '--out-dir',
      bundleDir,
      '--platform',
      'browser',
      '--logLevel',
      'silent',
      '--no-sourcemap',
    ])
    return readFileSync(bundlePath, 'utf8')
  }
  const hydrationDiagnostic = '[fict/hydration] Missing DOM node while claiming'
  const hostDiagnostic = 'Cannot create resumable <fict-host>'
  const client = buildEntry()
  if (client.includes(hydrationDiagnostic)) {
    fail('A client-only bundle retained the template hydration matcher.')
  }
  if (client.includes(hostDiagnostic)) {
    fail('A client-only bundle retained the SSR scope host implementation.')
  }
  if (client.includes('scopeIdentifierPrefix')) {
    fail('A client-only bundle retained the default SSR session allocator.')
  }
  for (const ssrMarker of ['fict:component-start', 'fict:failed', 'fict:child-start']) {
    if (client.includes(ssrMarker)) {
      fail(`A client-only bundle retained SSR marker ${ssrMarker}.`)
    }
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
    await import(pathToFileURL(bundlePath).href)
    writeFileSync(
      entryPath,
      `import { hydrate, render } from '@fictjs/runtime'

const view = () => ({ type: 'b', props: { children: 'ok' } })
const host = document.createElement('div')
const stop = render(view, host)
stop()
host.innerHTML = '<b>ok</b>'
const element = host.firstChild
const text = element.firstChild
const dispose = hydrate(view, host, { strictHydration: true })
if (host.firstChild !== element || element.firstChild !== text) {
  throw new Error('A bundled hydration entry replaced matching server nodes')
}
dispose()
if (host.firstChild) throw new Error('Hydration failed to release its child nodes')
`,
    )
    const hydrating = buildEntry()
    if (!hydrating.includes(hydrationDiagnostic)) {
      fail('Hydration bundle did not retain its template matcher.')
    }
    if (hydrating.includes(hostDiagnostic)) {
      fail('A hydration bundle retained the SSR scope host implementation.')
    }
    await import(pathToFileURL(bundlePath).href + '?hydrate')

    // Build each activation path alone. An unrelated import must not be what
    // keeps the scope host builder reachable in a tree-shaken application.
    for (const [activate, setup, teardown] of [
      ['__fictEnableSSR', 'activate()', 'disableSSR()'],
      ['__fictEnableResumable', 'activate()', 'disableResumable()'],
      ['__fictRunWithSSRSession', 'activate(session, check)', ''],
      [
        '__fictInstallSSRSessionCarrier',
        'const restore = activate({ getStore: () => session })',
        'restore()',
      ],
    ]) {
      writeFileSync(
        entryPath,
        `import { render } from '@fictjs/runtime'
import {
  ${activate} as activate, __fictDisableSSR as disableSSR,
  __fictDisableResumable as disableResumable, __fictCreateSSRSession,
  __fictGetScopeRegistry,
} from '@fictjs/runtime/internal'

const session = __fictCreateSSRSession()
session.ssrEnabled = session.captureScopes = true
const container = document.createElement('div')
const view = () => ({ type: function Child() { return 'child' }, props: {} })
function check() {
  const stop = render(view, container)
  const host = container.firstChild
  const registry = __fictGetScopeRegistry()
  if (host.localName !== 'fict-host' || host.textContent !== 'child' ||
      registry.get(host.getAttribute('data-fict-s'))?.host !== host) {
    throw new Error('Missing bundled scope host for ${activate}')
  }
  stop()
  if (registry.size) throw new Error('Unmount retained an SSR scope')
}
${setup}
${activate === '__fictRunWithSSRSession' ? '' : 'check()'}
${teardown}
const stop = render(view, container)
if (container.firstChild.nodeType !== 3) throw new Error('Scope capture leaked to client render')
stop()
`,
      )
      if (!buildEntry().includes(hostDiagnostic)) fail(`Missing SSR guard for ${activate}`)
      await import(pathToFileURL(bundlePath).href + '?' + activate)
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
} finally {
  rmSync(smokeDir, { recursive: true, force: true })
}

console.log('[runtime-bundler-smoke] Client rendering, hydration and resumable hosts passed.')
