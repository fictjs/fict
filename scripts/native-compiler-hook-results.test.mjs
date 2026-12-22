import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

// A hook runs once for each caller. A strict build may accept a hook only if callers see every
// later change of what it returns.
const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

const state = 'let n=$state(1);let list=$state([1,2]);bump=()=>{n++;list=[...list,n]};'

/** `hook` is the body of `useValue`, `caller` the setup of the component that renders `output`. */
function program({ module = '', hook = '', caller, output }) {
  return `import {$state,$store,$memo,untrack,render} from 'fict';
    let root;let bump=()=>{};export const update=()=>bump();${module}
    function useValue(){${hook}}
    function App(){${caller};return <p>{String(${output})}</p>}
    export function mount(host){root=host;return render(()=><App/>,host)}
    export function observe(){return root.textContent}`
}

function transform(source, strictGuarantee = true) {
  const code = typeof source === 'string' ? source : program(source)
  return native.transformSync({
    filename: '/hook-results.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error')

async function assertLive(source, expected) {
  const result = transform(source)
  const label = JSON.stringify(source)
  assert.deepEqual(errors(result), [], label)
  const steps = [
    { kind: 'record', label: 'first' },
    { kind: 'call', exportName: 'update', arguments: [] },
    { kind: 'record', label: 'next' },
  ]
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  const seen = (await executeDomCommonJs(result.code, scenario)).map(row => row.value)
  assert.deepEqual(seen, expected, label)
}

function assertReported(source, code) {
  const label = JSON.stringify(source)
  const strict = transform(source)
  assert.ok(
    errors(strict).some(d => d.code === code),
    `${label} ${JSON.stringify(strict.diagnostics)}`,
  )
  assert.ok(!strict.code, label)
  const fallback = transform(source, false)
  assert.ok(fallback.code, label)
  assert.ok(
    fallback.diagnostics.some(d => d.code === code && d.severity === 'warning'),
    label,
  )
}

test('state and derived values that a hook returns stay live for every kind of caller', async () => {
  for (const [value, expected] of [
    ['n', ['1', '2']],
    ['twice', ['2', '4']],
  ]) {
    const hook = `${state}const twice=n*2;`
    for (const [returned, caller, output] of [
      [value, 'const value=useValue()', 'value'],
      [`{value:${value}}`, 'const {value}=useValue()', 'value'],
      [`{value:${value}}`, 'const {value:renamed}=useValue()', 'renamed'],
      [`{value:${value}}`, 'const result=useValue()', 'result.value'],
      [`{value:${value}}`, 'const value=useValue().value', 'value'],
      [`{value:${value}}`, 'const value=useValue()["value"]', 'value'],
      [`{value:${value}}`, 'const value=useValue().value;const copy=value+0', 'copy'],
      [`[0,${value}]`, 'const [,value]=useValue()', 'value'],
      [`[0,${value}]`, 'const value=useValue()[1]', 'value'],
    ])
      await assertLive({ hook: `${hook}return ${returned}`, caller, output }, expected)
  }
})

test('a value that the return computes from reactive state reports H002', async () => {
  for (const [setup, value, expected] of [
    ['', 'n*2', ['2', '4']],
    ['', '`n${n}`', ['n1', 'n2']],
    ['', 'n>1&&"many"', ['false', 'many']],
    ['', 'n>1?"many":"one"', ['one', 'many']],
    ['', 'typeof list[2]', ['undefined', 'number']],
    // Setup runs a function that reads the state.
    ['', '(()=>n)()', ['1', '2']],
    ['', 'list.map(v=>v*n).join()', ['1,2', '2,4,4']],
    ['', '[1,2].map(v=>v*n).join()', ['1,2', '2,4']],
    ['', '{get current(){return n}}.current', ['1', '2']],
    ['const total=()=>n+1;', 'total()', ['2', '3']],
    ['function total(){return n+1}const text=()=>"t"+total();', 'text()', ['t2', 't3']],
    ['const box={get current(){return n}};', 'box.current', ['1', '2']],
    ['const scale=v=>v*n;', '[1,2].map(scale).join()', ['1,2', '2,4']],
    ['const read=()=>({total:n});', 'read().total', ['1', '2']],
    ['const read=()=>` ${n} `;', 'read().trim()', ['1', '2']],
    ['const many=()=>n>1;', '!many()', ['true', 'false']],
    ['const read=()=>n;', '(read() as number)', ['1', '2']],
  ])
    for (const [returned, caller, output] of [
      [value, 'const value=useValue()', 'value'],
      [`{value:${value}}`, 'const {value}=useValue()', 'value'],
      [`[${value}]`, 'const [value]=useValue()', 'value'],
    ]) {
      assertReported({ hook: `${state}${setup}return ${returned}`, caller, output }, 'FICT-H002')
      // The documented fix.
      const fixed = returned.replace(value, () => 'result')
      const hook = `${state}${setup}const result=${value};return ${fixed}`
      await assertLive({ hook, caller, output }, expected)
    }
  const spread = 'const box={get current(){return n}};return {...box}'
  assertReported(
    { hook: state + spread, caller: 'const box=useValue()', output: 'box.current' },
    'FICT-H002',
  )
})

test('a reactive condition cannot select the result of a hook', async () => {
  for (const body of [
    'if(n>1)return "many";return "one"',
    'if(n>1)return;return "one"',
    'switch(n){case 1:return "one";default:return "many"}',
    'for(const v of list){if(v===3)return "many"}return "one"',
    'const many=()=>n>1;if(many())return "many";return "one"',
    'const a=n+1;const b=n+2;return n>1?a:b',
    'const a=n+1;const b=n+2;if(n>1)return {v:a};return {v:b}',
  ])
    assertReported(
      { hook: state + body, caller: 'const value=useValue()', output: 'value' },
      'FICT-H002',
    )
  const caller = 'const value=useValue()'
  for (const [body, expected] of [
    ['const value=n>1?"many":"one";return value', ['one', 'many']],
    ['const a=n+1;const b=n+2;const value=n>1?a:b;return value', ['3', '3']],
    ['if(n<0)throw new Error("negative");return n', ['1', '2']],
    ['if(list.length>9)return n;return n', ['1', '2']],
  ])
    await assertLive({ hook: state + body, caller, output: 'value' }, expected)
})

test('an accessor behind a computed key is not published', () => {
  assertReported(
    {
      module: 'const key="value";',
      hook: `${state}return {[key]:n}`,
      caller: 'const result=useValue()',
      output: 'result.value',
    },
    'FICT-H002',
  )
})

test('one expression cannot call a hook and read the accessor that it returns', async () => {
  const hook = `${state}return {value:n,twice:()=>n*2}`
  for (const caller of [
    'const value=useValue().value+1',
    'const value="v"+useValue().value',
    'const value=[useValue().value]',
    'const {value}={value:useValue().value*2}',
  ])
    assertReported({ hook, caller, output: 'value' }, 'FICT-R006')
  await assertLive(
    { hook, caller: 'const result=useValue();const value=result.value+1', output: 'value' },
    ['2', '3'],
  )
  // Reading an initial value once is the purpose of state.
  await assertLive(
    { hook, caller: 'let value=$state(useValue().value);const next=value+1', output: 'next' },
    ['2', '2'],
  )
})

test('hook results that cannot become stale are accepted', async () => {
  const caller = 'const value=useValue()'
  for (const [source, expected] of [
    // An explicit read asks for the current value.
    [{ hook: `${state}return n()`, caller, output: 'value' }, ['1', '1']],
    [{ hook: `${state}return {v:n()}`, caller, output: 'value.v' }, ['1', '1']],
    [{ hook: `${state}return untrack(()=>n*2)`, caller, output: 'value' }, ['2', '2']],
    // Nothing writes this state.
    [{ hook: 'let n=$state(1);return n+1', caller, output: 'value' }, ['2', '2']],
    [
      { hook: 'let n=$state(1);const read=()=>n;return read()', caller, output: 'value' },
      ['1', '1'],
    ],
    // Closures read the state when the caller runs them.
    [{ hook: `${state}return ()=>n*2`, caller, output: 'value()' }, ['2', '4']],
    [{ hook: `${state}return {get v(){return n*2}}`, caller, output: 'value.v' }, ['2', '4']],
    // A hook without state runs again when its argument changes.
    [
      {
        module: 'const useTwice=v=>v*2;function useSize(v){if(v>1)return "many";return "one"}',
        caller: `${state}const a=useTwice(untrack(()=>n));const b=useSize(3)`,
        output: 'a+b',
      },
      ['2many', '2many'],
    ],
  ])
    await assertLive(source, expected)
})

test('values read through functions follow module stores', async () => {
  const module = 'const box=$store({v:1});const read=()=>box.v;const twice=()=>read()*2;'
  const setup = 'bump=()=>{box.v++}'
  for (const [value, expected] of [
    ['read()', ['1', '2']],
    ['twice()+1', ['3', '5']],
    ['[1,2].map(v=>v*box.v).join()', ['1,2', '2,4']],
  ]) {
    await assertLive({ module, caller: `${setup};const value=${value}`, output: 'value' }, expected)
    const hook = `${setup};const value=${value};return {value}`
    await assertLive(
      { module, hook, caller: 'const {value}=useValue()', output: 'value' },
      expected,
    )
    assertReported(
      { module, hook: `${setup};return {value:${value}}`, caller: '', output: 'useValue().value' },
      'FICT-H002',
    )
  }
})

test('setup cannot keep the result of code that the compiler does not follow', async () => {
  for (const [setup, value, expected] of [
    ['class Box{get v(){return n}}const box=new Box();', 'box.v', ['1', '2']],
    ['class Box{read(){return n}}', 'new Box().read()', ['1', '2']],
    ['class Box{v=n}', 'new Box().v', ['1', '2']],
    ['class Box{constructor(){this.v=n}}', 'new Box().v', ['1', '2']],
    ['const make=()=>({read:()=>n});const box=make();', 'box.read()', ['1', '2']],
    ['const make=()=>({get v(){return n}});const box=make();', 'box.v', ['1', '2']],
    ['let read=()=>0;read=()=>n;', 'read()', ['1', '2']],
    ['function* each(){yield n}', 'each().next().value', ['1', '2']],
    ['function* each(){yield n}', '[...each()].join()', ['1', '2']],
    ['const tag=(_,v)=>v+n;', 'tag`a${1}`', ['2', '3']],
    ['const box={toString(){return "n"+n}};', '`${box}`', ['n1', 'n2']],
    ['const reads=new Map([["n",()=>n]]);', 'reads.get("n")()', ['1', '2']],
    ['const box=new Proxy({},{get:()=>n});', 'box.v', ['1', '2']],
    ['', 'JSON.stringify([1],(k,v)=>k?v+n:v)', ['[2]', '[3]']],
  ]) {
    const declared = { caller: `${state}${setup}const value=${value}`, output: 'value' }
    assertReported(declared, 'FICT-R006')
    const returned = `${state}${setup}return {value:${value}}`
    assertReported(
      { hook: returned, caller: 'const {value}=useValue()', output: 'value' },
      'FICT-R006',
    )
    // The same code is live where the value is used, and harmless when nothing renders it.
    await assertLive({ caller: `${state}${setup}`, output: value }, expected)
    if (value.startsWith('box.')) {
      const memo = `${state}${setup}const value=$memo(()=>${value})`
      await assertLive({ caller: memo, output: 'value' }, expected)
    }
    await assertLive({ caller: `${declared.caller};void value`, output: 'n' }, ['1', '2'])
  }
  const reader = 'return {read:()=>n,get v(){return n}}'
  for (const caller of [
    'const value=useValue().read()',
    'const box=useValue();const value=box.read()',
    'const {read}=useValue();const value=read()+1',
    'const {v:value}=useValue()',
  ])
    assertReported({ hook: state + reader, caller, output: 'value' }, 'FICT-R006')
  await assertLive({ hook: state + reader, caller: 'const box=useValue()', output: 'box.read()' }, [
    '1',
    '2',
  ])
})
