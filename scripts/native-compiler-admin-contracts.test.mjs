import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const native = require(
  process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
)

const listSources = [
  {
    name: 'manual signal',
    declaration: 'const records = createSignal([{id:1,title:"A"},{id:2,title:"B"}])',
    read: 'records()',
    edit: 'records([{id:1,title:"updated"},{id:2,title:"B"}])',
  },
  {
    name: 'nested store array',
    declaration: 'const store = $store({records:[{id:1,title:"A"},{id:2,title:"B"}]})',
    read: 'store.records',
    edit: 'store.records = [{id:1,title:"updated"},{id:2,title:"B"}]',
  },
]

for (const source of listSources) {
  for (const fineGrainedDom of [true, false]) {
    for (const hydrated of [false, true]) {
      test(`editing another row retains the keyed input (${source.name}, DOM=${fineGrainedDom}, hydration=${hydrated})`, async () => {
        const result = native.transformSync({
          filename: '/admin-list.tsx',
          moduleKind: 'commonjs',
          options: { strictGuarantee: true, fineGrainedDom },
          code: `import { $store, render, hydrate } from 'fict'
            import { createSignal } from 'fict/advanced'
            import { renderToString } from '@fictjs/ssr'
            let root, input
            function App() {
              ${source.declaration}
              return <main><button onClick={() => {${source.edit}}}>Edit first</button>
                <ul>{${source.read}.map(row=><li key={row.id}>{row.title}<input /></li>)}</ul></main>
            }
            export function mount(container) {
              root = container
              if (${hydrated}) {
                root.innerHTML = renderToString(() => <App/>)
                input = root.querySelectorAll('input')[1]
                return hydrate(() => <App/>, root, { strictHydration:true })
              }
              const stop = render(() => <App/>, root)
              input = root.querySelectorAll('input')[1]
              return stop
            }
            export function edit() { input.focus(); input.value = 'draft'; root.querySelector('button').click() }
            export function observe() {
              const current = root.querySelectorAll('input')[1]
              return [root.querySelector('li').textContent, current === input, current === document.activeElement, current.value]
            }`,
        })
        assert.deepEqual(result.diagnostics, [])
        const trace = await executeDomCommonJs(result.code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'call', exportName: 'edit' },
            { kind: 'record', label: 'edited' },
          ],
        })
        assert.deepEqual(trace, [{ label: 'edited', value: ['updated', true, true, 'draft'] }])
      })
    }
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`selectors accept the row's original string key (DOM=${fineGrainedDom})`, async () => {
    const code = `import { $state, render, createSelector } from 'fict'
      let root
      function App(){
        let selected = $state('01')
        const matches = createSelector(() => selected)
        let rows = $state([{id:'01'},{id:'1'}])
        return <main><button onClick={() => selected='1'}>Next</button>
          <ul>{rows.map(row => <li key={row.id} class={matches(row.id) ? 'selected' : ''}>{row.id}</li>)}</ul></main>
      }
      export function mount(container) { root=container; return render(() => <App/>,root) }
      export function selectNext() { root.querySelector('button').click() }
      export function observe() { return Array.from(root.querySelectorAll('.selected'), row=>row.textContent) }`
    const compile = source =>
      native.transformSync({
        code: source,
        filename: 'selector-keys.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee: true, fineGrainedDom },
      })
    const result = compile(code)
    assert.deepEqual(result.diagnostics, [])
    assert.deepEqual(
      await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'before' },
          { kind: 'call', exportName: 'selectNext' },
          { kind: 'record', label: 'after' },
        ],
      }),
      [
        { label: 'before', value: ['01'] },
        { label: 'after', value: ['1'] },
      ],
    )
    for (const factory of ['opaque', 'createSelector(() => selected, externalPredicate)']) {
      const unknown = compile(code.replace('createSelector(() => selected)', factory))
      assert.ok(unknown.diagnostics.some(d => d.code === 'FICT-R002'))
    }
  })
}
