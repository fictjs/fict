import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, before, test } from 'node:test'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const { JSDOM } = require('../packages/runtime/node_modules/jsdom')
const binding = require(path.join(root, 'target/release/fict_compiler_napi.node'))
const runtime = require(path.join(root, 'packages/runtime/dist/internal.cjs'))
const corpus = JSON.parse(
  readFileSync(
    path.join(root, 'crates/fict-compiler/tests/rust_frozen_codegen_corpus.json'),
    'utf8',
  ),
)
const acceptanceReview = JSON.parse(
  readFileSync(path.join(root, 'scripts/fixtures/compiler_rust_acceptance_reviews.json'), 'utf8'),
)

let dom

before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  })
  for (const name of [
    'window',
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'SVGElement',
    'MathMLElement',
    'Text',
    'Comment',
    'Document',
    'DocumentFragment',
    'ShadowRoot',
    'MutationObserver',
    'Event',
    'CustomEvent',
  ]) {
    if (name in dom.window) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: dom.window[name],
        writable: true,
      })
    }
  }
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window)
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window)
})

after(() => {
  dom.window.close()
})

// These programs keep their state private and ignore what a called function receives. The adapted
// ones expose a setter and collect those values, so that a probe can read them after an update.
const strictAcceptance = ({
  id,
  app = '<App />',
  observe = '',
  rewrite: [from, to] = ['', ''],
  ...probe
}) => ({
  ...probe,
  id: `${id}:strictGuarantee=true`,
  prefix: 'let setCount; const received = [];',
  adapt: source =>
    source
      .replace(from, to)
      .replace(
        /(?:let|const) count = \$state\((\d)\)/,
        'let count = $state($1); setCount = next => { count = next }',
      )
      .replace(/return (value|fn|callbacks\.read)\n/, 'received.push($1); return $1\n'),
  suffix: `export function probe() { return ${app} }
    export function update(next) { setCount(next) }
    export function observe() { return [${observe}] }`,
  renderToDom: true,
})

const probes = [
  ...[
    {
      id: 'packages/compiler/test/reactivity-guarantee-contract.test.ts:1114:transform',
      updates: [2, 0],
      expected: [
        ['h1', 'empty'],
        ['h1', 'count:2'],
        ['h1', 'empty'],
      ],
    },
    {
      id: 'packages/compiler/test/reactivity-torture.test.ts:172:transformWithCompilerDefaults',
      diagnosticCodes: ['FICT-R002', 'FICT-R005'],
      observe: 'received[0]()',
      updates: [2],
      expected: [
        ['div', '0', 0],
        ['div', '2', 2],
      ],
    },
    {
      id: 'packages/compiler/test/semantic-validation.test.ts:168:transform',
      diagnosticCodes: ['FICT-R002', 'FICT-R005'],
      app: '<output>{received[0]()}</output>',
      updates: [2],
      expected: [
        ['output', '1'],
        ['output', '2'],
      ],
    },
    {
      id: 'packages/compiler/test/semantic-validation.test.ts:777:transform',
      diagnosticCodes: ['FICT-R005'],
      // A compiled event handler has no result, so it shows what it reads in another way.
      rewrite: ['() => count', '() => { received[1] = count * 1 }'],
      observe: 'received[0].type, (received[0].props.onClick(), received[1])',
      updates: [2],
      expected: [
        ['div', '', 'button', 0],
        ['div', '', 'button', 2],
      ],
    },
    {
      id: 'packages/compiler/test/semantic-validation.test.ts:809:transform',
      diagnosticCodes: Array(4).fill(['FICT-R002', 'FICT-R005']).flat(),
      observe:
        'received[0](), received[1](), received.findLast(value => value.value !== undefined)',
      updates: [2],
      expected: [
        ['div', '0', 0, 1, { value: 0 }],
        ['div', '2', 2, 1, { value: 2 }],
      ],
    },
    {
      id: 'packages/compiler/test/warnings-as-errors.test.ts:203:transformWithCompilerDefaults',
      diagnosticCodes: ['FICT-J003'],
      expected: ['div', 'Hello', { id: 'demo', title: 'Demo' }],
    },
    {
      id: 'packages/compiler/test/warnings-as-errors.test.ts:584:transformWithCompilerDefaults',
      diagnosticCodes: ['FICT-M', 'FICT-R002', 'FICT-R005'],
      observe: 'globalThis.saved()',
      updates: [2],
      expected: [
        ['div', '0', 0],
        ['div', '2', 2],
      ],
    },
  ].map(strictAcceptance),
  ...[1623, 1638].map(line => ({
    id: `packages/compiler/test/semantic-validation.test.ts:${line}:transform:strictGuarantee=true`,
    suffix: 'export function probe() { return <App /> }',
    renderToDom: true,
    expected: ['div', ''],
  })),
  ...[
    [
      'packages/compiler/test/reactivity-torture.test.ts:191:transformWithCompilerDefaults',
      'field',
      'name',
      'city',
      'Ada',
      'London',
    ],
    [
      'packages/compiler/test/warnings-as-errors.test.ts:224:transform',
      'key',
      'count',
      'missing',
      '0',
      '',
    ],
  ].map(([id, prop, start, end, first, next]) => ({
    id: id + ':strictGuarantee=true',
    suffix: `import {createSignal} from 'fict/advanced'
      const picked=createSignal('${start}')
      export function update(v){picked(v)}
      export function probe(){return <App ${prop}={picked()}/>}`,
    renderToDom: true,
    updates: [end],
    expected: [
      ['div', first],
      ['div', next],
    ],
  })),
  {
    id: 'packages/compiler/test/base-transform.test.ts:586:transformRawTypeScript',
    suffix: 'export function probe() { return [Color.Red, Color[1]] }',
    expected: [1, 'Red'],
  },
  {
    id: 'packages/compiler/test/base-transform.test.ts:594:transformRawTypeScript',
    suffix: 'export function probe() { return [Color.Red, Color[1]] }',
    expected: [1, 'Red'],
  },
  {
    id: 'packages/compiler/test/control-flow-runtime.test.ts:2959:compileAndRunHook',
    suffix: '',
    exportName: 'useRun',
    expectedError: 'ReferenceError',
  },
  {
    id: 'packages/compiler/test/control-flow-runtime.test.ts:4531:transformCommonJS',
    suffix: `
      export function useProbe() {
        return useRun()
      }
    `,
    exportName: 'useProbe',
    resolveAccessor: true,
    expected: 1,
  },
  {
    id: 'packages/compiler/test/control-flow-runtime.test.ts:4590:compileAndRunHook',
    suffix: `
      export function useProbe() {
        const result = useRun()
        const before = result.view()
        result.set(4)
        return [before, result.view()]
      }
    `,
    exportName: 'useProbe',
    expected: ['01', '0123'],
  },
  {
    id: 'packages/compiler/test/control-flow.test.ts:953:runTransform',
    suffix: `
      export function probe() {
        const node = Component()
        return [node.type, node.props.children]
      }
    `,
    diagnosticCodes: ['FICT-R006'],
    expected: ['div', 'none'],
  },
  {
    id: 'packages/compiler/test/do-while-break.test.ts:33:transform',
    diagnosticCodes: ['FICT-R006'],
    resolveReactiveResult: true,
    suffix: 'export function probe() { return Component() }',
    expected: 5,
  },
  {
    id: 'packages/compiler/test/do-while-break.test.ts:50:transform',
    diagnosticCodes: ['FICT-R006'],
    resolveReactiveResult: true,
    suffix: 'export function probe() { return Component() }',
    expected: 6,
  },
  {
    id: 'packages/compiler/test/do-while-break.test.ts:82:transform',
    resolveReactiveResult: true,
    suffix: 'export function probe() { return Component() }',
    expected: 15,
  },
  {
    id: 'packages/compiler/test/warnings-as-errors.test.ts:156:transform',
    suffix: `
      import { $state } from 'fict'
      let setMode
      function AuditApp() {
        let mode = $state(2)
        setMode = next => { mode = next }
        return <App mode={mode} />
      }
      export function probe() {
        return <AuditApp />
      }
      export function update(next) { setMode(next) }
    `,
    renderToDom: true,
    expected: [
      ['span', '2'],
      ['div', '0'],
      ['div', '1'],
      ['span', '3'],
    ],
    updates: [0, 1, 3],
  },
]

const acceptancePolicies = new Set(Object.keys(acceptanceReview.policies))
const acceptanceFixtures = corpus.fixtures.filter(fixture =>
  acceptancePolicies.has(fixture.deviationPolicy),
)
const fixturesById = new Map(acceptanceFixtures.map(fixture => [fixture.id, fixture]))
const reviewsById = new Map(acceptanceReview.reviews.map(review => [review.id, review]))

test('runtime probes cover every explicitly classified Rust acceptance exactly once', () => {
  assert.equal(probes.length, 21)
  assert.deepEqual(
    probes.map(probe => probe.id).sort(),
    acceptanceFixtures.map(fixture => fixture.id).sort(),
  )
  assert.deepEqual(
    probes.map(probe => probe.id).sort(),
    acceptanceReview.reviews.map(review => review.id).sort(),
  )
  assert.equal(
    acceptanceReview.reviews.filter(
      review => acceptanceReview.policies[review.policy].capabilityClaim,
    ).length,
    16,
  )
})

function compileProbe(probe) {
  const fixture = fixturesById.get(probe.id)
  assert.ok(fixture, probe.id)
  const result = binding.transformSync({
    code: `${probe.prefix ?? ''}${(probe.adapt ?? String)(fixture.source)}\n${probe.suffix}`,
    filename: `/fixtures/capability-expansion-${probes.indexOf(probe)}.tsx`,
    language: 'tsx',
    moduleKind: 'commonjs',
    options: { ...fixture.options, fineGrainedDom: false },
  })
  assert.deepEqual(
    result.diagnostics.map(diagnostic => diagnostic.code),
    probe.diagnosticCodes ?? [],
    `${probe.id}: ${result.diagnostics.map(diagnostic => diagnostic.message).join('\n')}`,
  )
  assert.notEqual(result.code, '', probe.id)
  return result.code
}

function loadProbe(code) {
  const module = { exports: {} }
  const requireRuntime = request => {
    if (request === '@fictjs/testing-library') {
      return {
        renderHook: hook => runtime.__fictRender({ slots: [], cursor: 0 }, hook),
      }
    }
    if (request === 'fict/advanced')
      return require(path.join(root, 'packages/runtime/dist/advanced.cjs'))
    if (request === 'fict/internal' || request === '@fictjs/runtime/internal') return runtime
    throw new Error(`Unexpected capability-expansion import ${JSON.stringify(request)}`)
  }
  new Function('require', 'module', 'exports', code)(requireRuntime, module, module.exports)
  return module.exports
}

for (const probe of probes) {
  const review = reviewsById.get(probe.id)
  assert.ok(review, probe.id)
  test(`executes reviewed Rust acceptance (${review.policy}): ${probe.id}`, async () => {
    const compiled = loadProbe(compileProbe(probe))
    const entry = compiled[probe.exportName ?? 'probe']
    assert.equal(typeof entry, 'function', probe.id)
    runtime.__fictResetContext()
    try {
      const invoke = () => {
        if (probe.renderToDom) {
          const container = document.createElement('div')
          const dispose = runtime.render(
            () => runtime.__fictRender({ slots: [], cursor: 0 }, () => entry()),
            container,
          )
          const snapshot = () => {
            const element = container.firstElementChild
            const attributes = [...(element?.attributes ?? [])].map(({ name, value }) => [
              name,
              value,
            ])
            return [
              element?.tagName.toLowerCase(),
              container.textContent,
              ...(attributes.length > 0 ? [Object.fromEntries(attributes)] : []),
              ...(compiled.observe?.() ?? []),
            ]
          }
          if (probe.updates === undefined) {
            try {
              return snapshot()
            } finally {
              dispose()
            }
          }
          return (async () => {
            try {
              const snapshots = [snapshot()]
              const update = compiled.update
              assert.equal(typeof update, 'function', `${probe.id}: update export`)
              for (const value of probe.updates) {
                update(value)
                await new Promise(resolve => queueMicrotask(resolve))
                snapshots.push(snapshot())
              }
              return snapshots
            } finally {
              dispose()
            }
          })()
        }
        return runtime.__fictRender({ slots: [], cursor: 0 }, () => entry())
      }
      if (probe.expectedError !== undefined) {
        assert.throws(invoke, error => error?.constructor?.name === probe.expectedError)
      } else {
        let value = await invoke()
        if (probe.resolveReactiveResult) {
          assert.equal(value[Symbol.for('fict:reactive-fn')], true)
          value = value()
        }
        assert.deepEqual(probe.resolveAccessor ? value() : value, probe.expected)
      }
    } finally {
      runtime.__fictResetContext()
    }
  })
}
