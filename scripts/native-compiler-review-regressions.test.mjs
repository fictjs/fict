import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const native = require(
  process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
)

function transform(code, options = {}, request = {}) {
  return native.transformSync({
    filename: '/review.tsx',
    moduleKind: 'commonjs',
    code,
    ...request,
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const record = { kind: 'record', label: 'value' }
const click = { kind: 'click', selector: 'button' }

async function renderCase(
  { body, declarations = '', observe = 'root.textContent', steps = [record], options = {} },
  fineGrainedDom,
) {
  const source = `import {$state,$effect,$memo,$async,render} from 'fict';
    let root;
    ${declarations}
    function App(){${body}}
    export function mount(host){root=host;return render(()=> <App/>,host)}
    export function observe(){return ${observe}}`
  const result = transform(source, { ...options, fineGrainedDom })
  assert.ok(result.code, JSON.stringify(result.diagnostics))
  assert.deepEqual(
    result.diagnostics.filter(d => d.severity === 'error'),
    [],
  )
  const trace = await executeDomCommonJs(result.code, {
    mountExport: 'mount',
    observeExport: 'observe',
    steps,
  })
  return trace.map(row => row.value)
}

test('C22 directly bound components retain their owner through parentheses and type wrappers', async () => {
  for (const suffix of ['', ' satisfies (()=>unknown)']) {
    const declarations =
      'const Panel=(()=>{let n=$state(0);return <button onClick={()=>n++}>{n}</button>})' +
      suffix +
      ';'
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          { declarations, body: 'return <Panel/>', steps: [record, click, record] },
          fine,
        ),
        ['0', '1'],
      )
  }
})
