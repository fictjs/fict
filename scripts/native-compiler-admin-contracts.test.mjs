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
