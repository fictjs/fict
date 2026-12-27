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

const app = ({ caller, output }) => `function App(){${caller};return <p>{String(${output})}</p>}
    export function mount(host){root=host;return render(()=><App/>,host)}
    export function observe(){return root.textContent}`

/** `hook` is the body of `useValue`, `caller` the setup of the component that renders `output`. */
function program({ module = '', hook = '', ...component }) {
  return `import {$state,$store,$memo,$effect,createMemo,untrack,render} from 'fict';
    let root;let bump=()=>{};export const update=()=>bump();${module}
    function useValue(notify){${hook}}
    ${app(component)}`
}

function transform(source, strictGuarantee = true, metadata = undefined) {
  const code = typeof source === 'string' ? source : program(source)
  return native.transformSync({
    filename: '/hook-results.tsx',
    moduleKind: 'commonjs',
    code,
    ...(metadata && { metadata }),
    options: { dev: false, strictGuarantee },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error')

async function observe(code) {
  const steps = [
    { kind: 'record', label: 'first' },
    { kind: 'call', exportName: 'update', arguments: [] },
    { kind: 'record', label: 'next' },
  ]
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  return (await executeDomCommonJs(code, scenario)).map(row => row.value)
}

async function assertLive(source, expected) {
  const result = transform(source)
  const label = JSON.stringify(source)
  assert.deepEqual(errors(result), [], label)
  assert.deepEqual(await observe(result.code), expected, label)
}

/** Compiles the hook as a module of its own. The caller only knows the metadata of that module. */
function transformModules({ hook, ...component }) {
  const dependency = transform(`import {$state,$store,$memo} from 'fict';
    export let bump=()=>{};export function useValue(notify){${hook}}`)
  const metadata = {
    request: './hook',
    resolvedId: '/hook.ts',
    status: 'resolved',
    metadata: dependency.moduleMetadata,
    fingerprint: 'sha256:hook',
  }
  const caller = transform(
    `import {$state,$effect,$memo,render} from 'fict';import {useValue,bump} from './hook';
    let root;export const update=()=>bump();${app(component)}`,
    true,
    [metadata],
  )
  return [dependency, caller]
}

async function assertLiveAcrossModules(source, expected) {
  const label = `imported: ${JSON.stringify(source)}`
  const [dependency, caller] = transformModules(source)
  assert.deepEqual([...errors(dependency), ...errors(caller)], [], label)
  const code = `const hook={exports:{}};
    (function(module,exports){${dependency.code}\n})(hook,hook.exports);
    (function(require){${caller.code}\n})(name=>name==='./hook'?hook.exports:require(name));`
  assert.deepEqual(await observe(code), expected, label)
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

test('other names of a hook result and copies of its members stay live', async () => {
  for (const [value, expected] of [
    ['n', ['2', '3']],
    ['twice', ['3', '5']],
  ]) {
    const hook = `${state}const twice=n*2;`
    for (const [returned, caller, output] of [
      [`{value:${value}}`, 'const result=useValue();const same=result', 'same.value+1'],
      [`{value:${value}}`, 'const result=useValue();const key="value"', 'result[key]+1'],
      [
        `{value:${value}}`,
        'const result=useValue();const key="value";const other=key',
        'result[other]+1',
      ],
      [`[0,${value}]`, 'const result=useValue();const key=1', 'result[key]+1'],
      [`{value:${value}}`, 'const result=useValue();let same=result', 'same.value+1'],
      [`{value:${value}}`, 'const a=useValue();const b=a;const c=b;const {value}=c', 'value+1'],
      [`{value:${value}}`, 'const a=useValue();const b=a;const read=()=>b.value+1', 'read()'],
      [`{value:${value}}`, 'const a=useValue();const b=a;const next=b.value+1', 'next'],
      [`{value:${value}}`, 'const result=useValue();const copy=result.value', 'copy+1'],
      [`{value:${value}}`, 'const result=useValue();const copy=result.value;const c=copy', 'c+1'],
      [`{value:${value}}`, 'const {value}=useValue();const copy=value', 'copy+1'],
      [`[0,${value}]`, 'const result=useValue();const same=result', 'same[1]+1'],
      [`[0,${value}]`, 'const result=useValue();const copy=result[1]', 'copy+1'],
      [value, 'const value=useValue();const copy=value', 'copy+1'],
      [value, 'const value=useValue();const copy=value;const read=()=>copy+1', 'read()'],
    ]) {
      const source = { hook: `${hook}return ${returned}`, caller, output }
      await assertLive(source, expected)
      await assertLiveAcrossModules(source, expected)
    }
  }
})

test('an accessor that the hook creates or takes from another hook stays live', async () => {
  const created = 'createMemo(()=>n)'
  const same = 'const useSame=()=>useValue();'
  for (const [module, returned, caller, value] of [
    ['', created, 'const value=useValue()', 'value()'],
    ['', `{value:${created}}`, 'const {value}=useValue()', 'value()'],
    ['', `{value:${created}}`, 'const result=useValue()', 'result.value()'],
    [same, created, 'const value=useSame()', 'value()'],
    [same, 'n', 'const value=useSame()', 'value'],
    [same, '{value:n}', 'const {value}=useSame()', 'value'],
    [`${same}function useOther(){return useSame()}`, 'n', 'const value=useOther()', 'value'],
  ]) {
    const source = { module, hook: `${state}return ${returned}` }
    for (const [setup, output] of [
      ['const get=()=>VALUE;const copy=get()', 'copy'],
      ['const copy=[0].map(()=>VALUE)[0]', 'copy'],
      ['const box={get v(){return VALUE}};const copy=box.v', 'copy'],
      ['let copy=0;if(VALUE>0)copy=VALUE', 'copy'],
      ['if(!VALUE)return null', 'VALUE'],
      ['if(VALUE>9)return <i/>', 'VALUE'],
    ]) {
      const [use, shown] = [setup, output].map(code => code.replaceAll('VALUE', value))
      await assertLive({ ...source, caller: `${caller};${use}`, output: shown }, ['1', '2'])
    }
    for (const setup of ['let copy;copy=VALUE', 'const list=[];list.push(VALUE);const [copy]=list'])
      assertReported(
        { ...source, caller: `${caller};${setup.replaceAll('VALUE', value)}`, output: 'copy' },
        'FICT-R006',
      )
  }
  // A call is the usual way to read a created accessor, so it does not ask for a snapshot.
  assertReported(
    {
      hook: `${state}const value=${created};return value()`,
      caller: 'const value=useValue()',
      output: 'value',
    },
    'FICT-H002',
  )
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

test('a hook can extend the result of another hook', async () => {
  const caller = 'const value=usePair()'
  for (const extend of [
    'const usePair=()=>({...useBase(),extra:1})',
    'function usePair(){return {...useBase(),extra:1}}',
    'function usePair(){const base=useBase();return {...base,extra:1}}',
    'const useMid=()=>({...useBase()});const usePair=()=>({...useMid(),extra:1})',
  ]) {
    const module = result =>
      `function useBase(){let n=$state(1);const row=$store({at:1});bump=()=>{n++;row.at++};${result}}${extend};`
    for (const [result, output, expected] of [
      ['return {twice:()=>n*2}', 'value.twice()', ['2', '4']],
      ['const api={twice:()=>n*2};return api', 'value.twice()', ['2', '4']],
      ['return {n,twice:()=>n*2}', 'value.n+value.extra', ['2', '3']],
      ['return {row}', 'value.row.at', ['1', '2']],
    ])
      await assertLive({ module: module(result), caller, output }, expected)
    // The copy keeps what the getter answered.
    const getter = module('return {get twice(){return n*2}}')
    assertReported({ module: getter, caller, output: 'value.twice' }, 'FICT-R006')
  }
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

const box = 'const box=$store({v:1,in:{v:1}});'
const change = 'bump=()=>{box.v++;box.in.v++};'

test('a store that a hook returns stays live for every kind of caller', async () => {
  for (const [returned, caller, output] of [
    ['box', 'const value=useValue()', 'value.v'],
    ['box', 'const {v}=useValue()', 'v'],
    ['box', 'const value=useValue();const next=value.in.v+0', 'next'],
    ['box', 'const value=useValue();const {v}=value;let next=1;if(v>1)next=2', 'next'],
    ['{box}', 'const {box}=useValue();const next=box.v+0', 'next'],
    ['{box}', 'const value=useValue();const {in:{v}}=value.box', 'v'],
    ['{page:{box}}', 'const {page}=useValue();const next=page.box.v', 'next'],
    ['[box]', 'const [box]=useValue();const next=box.in.v+0', 'next'],
  ])
    for (const source of [
      { hook: `${box}${change}return ${returned}`, caller, output },
      { module: box, hook: `${change}return ${returned}`, caller, output },
    ]) {
      await assertLive(source, ['1', '2'])
      if (!source.module) await assertLiveAcrossModules(source, ['1', '2'])
    }
})

test('setup cannot take a member of a store in the expression that calls the hook', async () => {
  for (const [returned, member] of [
    ['box', 'v'],
    ['box', 'in.v'],
    ['{box}', 'box.v'],
    ['[box]', '[0].v'],
  ]) {
    const path = member.startsWith('[') ? member : `.${member}`
    const source = { hook: `${box}${change}return ${returned}`, output: 'value' }
    for (const caller of [
      `const value=useValue()${path}`,
      `const value=useValue()${path}+0`,
      `let value=0;value=useValue()${path}`,
    ])
      assertReported({ ...source, caller }, 'FICT-R006')
    const [dependency, caller] = transformModules({
      ...source,
      caller: `const value=useValue()${path}`,
    })
    assert.deepEqual(errors(dependency), [])
    assert.deepEqual(
      errors(caller).map(d => d.code),
      ['FICT-R006'],
      path,
    )
    const later = `const result=useValue();const value=result${path}+0`
    await assertLive({ ...source, caller: later }, ['1', '2'])
  }
  const module = `${box}function useBox(){${change}$effect(()=>{box.v});return box}`
  const caller = 'const value=useValue()'
  assertReported({ module, hook: 'return useBox().v', caller, output: 'value' }, 'FICT-H002')
})

test('setup reads a function or getter of a hook once, also over module state', async () => {
  for (const [hook, read] of [
    ['const v=box.v;return {get v(){return v}}', 'result.v'],
    ['const v=box.v;return {v:()=>v}', 'result.v()'],
    ['track(box.v);return {v:()=>box.v}', 'result.v()'],
  ]) {
    const source = { module: `${box}const track=v=>v;`, hook: change + hook }
    for (const caller of [
      `const value=${read}+0`,
      `const items=[${read}];const value=items.map(v=>v+0)`,
      `const box={at:${read}+0};const value=box.at`,
    ])
      assertReported(
        { ...source, caller: `const result=useValue();${caller}`, output: 'value' },
        'FICT-R006',
      )
    await assertLive({ ...source, caller: 'const result=useValue()', output: read }, ['1', '2'])
  }
})

test('a hook that runs again with its reader does not make setup writes live', async () => {
  for (const [returned, caller] of [
    ['box', 'const {v}=useValue()'],
    ['{v:box.v}', 'const {v}=useValue()'],
    ['[box.v]', 'const [v]=useValue()'],
  ]) {
    const source = { module: `${box}export const inc=()=>{box.v++};`, hook: `return ${returned}` }
    for (const [setup, output] of [
      ['let y=0;y=v*1', 'y'],
      ['const y=[];y.push(v*1)', 'y[0]'],
      ['const y={v:0};y.v=v*1', 'y.v'],
    ])
      assertReported({ ...source, caller: `${change}${caller};${setup}`, output }, 'FICT-R006')
    for (const setup of ['let y=1;if(v>1)y=2', 'let y;switch(v){case 1:y=1;break;default:y=2}'])
      await assertLive({ ...source, caller: `${change}${caller};${setup}`, output: 'y' }, [
        '1',
        '2',
      ])
  }
})

test('a hook inside an expression that is computed again runs once', async () => {
  // The hook has state of its own, so another call after setup throws.
  const hook = `let own=$state(1);runs++;$effect(()=>{void own});
    return {pre:'a',add:v=>v+1,list:[1,2,3],count:()=>runs}`
  const module = 'let runs=0;const Show=props=><b>{props.value}{props.children}</b>;'
  const own = 'let n=$state(1);bump=()=>{n++};'
  for (const [setup, output, expected] of [
    ['const value=useValue().pre+n', 'value', ['a1', 'a2']],
    ['const value=`${useValue()?.pre}-${n}`', 'value', ['a-1', 'a-2']],
    ['const value=useValue().add(n)', 'value', ['2', '3']],
    ['const value=useValue().list.filter(i=>i>n).join()', 'value', ['2,3', '3']],
    ['const value={at:useValue().pre+n}', 'value.at', ['a1', 'a2']],
    ['const {a,b}={a:useValue().pre,b:n}', 'a+b', ['a1', 'a2']],
    ['const value=useValue().pre+n+useValue().pre', 'value', ['a1a', 'a2a']],
    ['const first=1,value=useSum(first)+n', 'value', ['2', '3']],
    ['let plus=1;const value=useSum(plus)+n+plus;plus=5', 'value+plus', ['8', '9']],
    ['const value=[n];value.push(useValue().pre)', 'value.join()', ['1,a', '2,a']],
    [
      'const next=n+1;const value=useValue().pre+next;const twice=value+value',
      'twice',
      ['a2a2', 'a3a3'],
    ],
    ['', 'useValue().pre+n', ['a1', 'a2']],
    ['', 'useValue().list.map(i=>i*n).join()', ['1,2,3', '2,4,6']],
    ['', '<Show value={useValue().pre+n}/>', ['a1', 'a2']],
    ['', '<Show>{useValue().pre+n}</Show>', ['a1', 'a2']],
    ['', '<><i>{n}</i>{useValue().pre+n}</>', ['1a1', '2a2']],
  ]) {
    const useSum = 'function useSum(v){let own=$state(1);$effect(()=>{void own});return v}'
    const view = output.startsWith('<') ? output : `<p>{${output}}</p>`
    const source = `import {$state,$effect,render} from 'fict';let root;let bump=()=>{};
      export const update=()=>bump();${module}${useSum}
      function useValue(){${hook}}
      function App(){${own}${setup};return ${view}}
      export function mount(host){root=host;return render(()=><App/>,host)}
      export function observe(){return root.textContent+' '+runs}`
    const calls = source.split('useValue()').length - 2
    await assertLive(
      source,
      expected.map(text => `${text} ${calls}`),
    )
  }
  // JSX reads the accessor that these hooks return, and that is no call of the hook.
  for (const hook of ['const v=box.v;return v', 'const v=$memo(()=>box.v);return v'])
    await assertLive(
      `import {$store,$memo,render} from 'fict';let root;${box}export const update=()=>{box.v++};
      function useValue(){${hook}}function App(){const value=useValue();return <p>{value}</p>}
      export function mount(host){root=host;return render(()=><App/>,host)}
      export function observe(){return root.textContent}`,
      ['1', '2'],
    )
})

test('a hook that comes from another module runs once inside an expression', async () => {
  const hook = `let own=$state(1);bump=()=>{own++;notify?.()};const twice=own*2;
    return {pre:'a',own,twice,read:()=>own}`
  const caller = 'let n=$state(1);const value=useValue(()=>{n++}).pre+n'
  await assertLiveAcrossModules({ hook, caller, output: 'value' }, ['a1', 'a2'])
  // JSX reads the accessors of the result again.
  for (const output of ['useValue().own', 'useValue().twice/2', 'useValue().read()'])
    for (const check of [assertLive, assertLiveAcrossModules])
      await check({ hook, caller: '', output }, ['1', '2'])
})

test('hook results that cannot become stale are accepted', async () => {
  const caller = 'const value=useValue()'
  for (const [source, expected] of [
    // Nothing in this file writes the store.
    [{ module: box, hook: 'return box', caller, output: 'value.v' }, ['1', '1']],
    [
      { module: `${box}const useBox=()=>box;`, caller: 'const b=useBox()', output: 'b.v' },
      ['1', '1'],
    ],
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

test('returning a module reader preserves its identity but calling it snapshots its result', async () => {
  const module = 'const box=$store({v:1});function read(){return box.v}const alias=read;'
  for (const reader of ['read', 'alias']) {
    const setup = 'bump=()=>{box.v++};'
    await assertLive(
      {
        module,
        hook: setup + `return {value:${reader}}`,
        caller: 'const c=useValue()',
        output: 'c.value()',
      },
      ['1', '2'],
    )
    assertReported(
      {
        module,
        hook: setup + `return {value:${reader}()}`,
        caller: '',
        output: 'useValue().value',
      },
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

const children = `const Child=props=><b>{props.result.value+1}</b>;const Copy=props=><b>{props.value+1}</b>;
  const Call=props=><b>{props.result.twice()}</b>;const next=result=>result.value+1;
  const useAll=()=>{const inner=useValue();return inner};const usePair=()=>({...useValue()});`

/** Like `program`, with a view that can be JSX. */
const rendered = (hook, caller, view) => `import {$state,$store,render} from 'fict';
  let root;let bump=()=>{};export const update=()=>bump();${children}function useValue(){${hook}}
  function App(){${caller};return <p>{${view}}</p>}
  export function mount(host){root=host;return render(()=><App/>,host)}
  export function observe(){return root.textContent}`

test('code that receives a whole hook result cannot read its accessors', async () => {
  const hook = `${state}return {value:n,twice:()=>n*2}`
  for (const [caller, view] of [
    ['const result=useValue()', '<Child result={result}/>'],
    ['', '<Child result={useValue()}/>'],
    ['const result=useValue()', '<Copy {...result}/>'],
    ['const result=useValue()', 'next(result)'],
    ['const result=useValue();const all=[result]', 'all[0].value+1'],
    ['const result=useValue();const box={result}', 'box.result.value+1'],
    ['const result=useValue();const box={...result}', 'box.value+1'],
    ['const result=useValue();const same=result||{}', 'same.value+1'],
    ['let result;result=useValue()', 'result.value+1'],
    ['const result=useValue();const read=()=>result', 'read().value+1'],
    // The compiler calls an accessor only where it sees the name of the member.
    ['const result=useValue();const key=String("value")', 'result[key]+1'],
  ]) {
    const source = rendered(hook, caller, view)
    assertReported(source, 'FICT-H002')
    const shown = await observe(transform(source, false).code)
    assert.notDeepEqual(shown, ['2', '3'], `${caller} => ${view}`)
  }
  // Every derived value is an accessor, however it reads the state.
  for (const derived of [
    'n',
    'n*2',
    'row.at',
    'row.at*2',
    'row["at"]',
    '`${row.at}`',
    'next(row.at)',
  ])
    assertReported(
      rendered(
        `${state}let row=$state({at:1});const value=${derived};return {value}`,
        'const result=useValue()',
        '<Child result={result}/>',
      ),
      'FICT-H002',
    )
  for (const [caller, view, expected] of [
    ['const result=useValue()', '<Copy value={result.value}/>', ['2', '3']],
    ['const result=useValue()', '<Child result={{value:result.value}}/>', ['2', '3']],
    ['const {value}=useValue()', 'next({value})', ['2', '3']],
    ['const result=useAll()', 'result.value+1', ['2', '3']],
    ['const result=usePair()', 'result.value+1', ['2', '3']],
    ['const result=useValue()', 'Object.keys(result).length+result.value', ['3', '4']],
    // The DOM calls the accessor that it receives.
    ['const result=useValue();const key=String("value")', 'result[key]', ['1', '2']],
  ])
    await assertLive(rendered(hook, caller, view), expected)
})

test('JSX attributes distinguish hook accessors from handlers behind literal keys', async () => {
  const hook = `let checked=$state(false); let text=$state('A')
    bump=()=>{checked=!checked;text=checked?'B':'A'}
    return {checked,text,run:()=>bump()}`
  for (const fineGrainedDom of [true, false]) {
    const code = `import {$state,render} from 'fict'
      let root,bump
      function useValue(){${hook}}
      function App(){
        const h=useValue(), flag='checked', key='text' as const, action='run'
        return <div title={h[key]}>
          <input type="checkbox" checked={h[flag]}/><input value={h[key]}/>
          <button onClick={h[action]}>{h[key]}</button>
        </div>
      }
      export function mount(host){root=host;return render(()=><App/>,host)}
      export function observe(){
        const [box,input]=root.querySelectorAll('input')
        return [box.checked,input.value,root.firstChild.title,root.textContent]
      }`
    const result = native.transformSync({
      code,
      filename: '/hook-fields.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(errors(result), [])
    const rows = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'on' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'off' },
      ],
    })
    assert.deepEqual(
      rows.map(row => row.value),
      [
        [false, 'A', 'A', 'A'],
        [true, 'B', 'B', 'B'],
        [false, 'A', 'A', 'A'],
      ],
    )
  }
  for (const key of ['const key=String("text")', 'let key="text";key="checked"']) {
    const source = rendered(hook, `const h=useValue();${key}`, '<input value={h[key]}/>')
    assertReported(source, 'FICT-H002')
    const component = 'const Decorated=props=><b>{props.children+"!"}</b>'
    assertReported(
      rendered(hook, `const h=useValue();${key};${component}`, '<Decorated>{h[key]}</Decorated>'),
      'FICT-H002',
    )
  }
})

test('a hook result that holds only functions or stores can be passed on', async () => {
  const caller = 'const result=useValue()'
  for (const [returned, view, expected] of [
    ['return {twice:()=>n*2}', '<Call result={result}/>', ['2', '4']],
    ['const twice=()=>n*2;return {twice}', '<Call result={result}/>', ['2', '4']],
    ['function twice(){return n*2}return {twice}', '<Call result={result}/>', ['2', '4']],
    ['const read=()=>n*2;const twice=read;return {twice}', '<Call result={result}/>', ['2', '4']],
    [
      'const value=$store({at:1});bump=()=>{value.at++};return {value}',
      '<b>{(box=>box.value.at)(result)}</b>',
      ['1', '2'],
    ],
  ])
    await assertLive(rendered(`${state}${returned}`, caller, view), expected)
})

test('setup reads a function of a hook result once', async () => {
  for (const returned of [
    '{total:()=>n*2,inc:()=>{n++}}',
    '{total,inc:()=>{n++}};function total(){return n*2}',
  ]) {
    const hook = `${state}return ${returned}`
    const caller = 'const {total,inc}=useValue()'
    assertReported({ hook, caller: `${caller};const shown=total()`, output: 'shown' }, 'FICT-R006')
    for (const [setup, output] of [
      ['', 'total()'],
      ['const shown=$memo(()=>total())', 'shown'],
      ['const shown=()=>total()', 'shown()'],
    ])
      await assertLive({ hook, caller: `${caller};${setup}`, output }, ['2', '4'])
  }
  // The function can also come from a hook that this hook calls, or from a selected result.
  const module = 'const useAll=()=>{const all=useValue();return {total:all.total,all}};'
  for (const result of ['useAll()', 'useAll().all', 'useValue()??{total:()=>0}'])
    assertReported(
      {
        module,
        hook: `${state}return {total:()=>n*2}`,
        caller: `const result=${result};const shown=result.total()`,
        output: 'shown',
      },
      'FICT-R006',
    )
})

test('callers may not change the state of a hook in place', () => {
  const hook = 'let row=$state({v:1,list:[1]});'
  for (const [returned, setup] of [
    ['row', 'const value=useValue()'],
    ['row', 'const result=useValue();const value=result'],
    ['{row}', 'const {row:value}=useValue()'],
    ['{row}', 'const result=useValue();const value=result.row'],
    ['[row]', 'const [value]=useValue()'],
  ])
    for (const [write, accepted] of [
      ['value.v=2', 'const next={...value,v:2}'],
      ['delete value.v', 'const {v,...rest}=value'],
      ['value.list.push(2)', 'const next=[...value.list,2]'],
      ['value.list.sort()', 'const next=value.list.toSorted()'],
      ['const list=value.list;list.push(2)', 'const list=[...value.list];list.push(2)'],
    ]) {
      const source = code => ({
        hook: `${hook}return ${returned}`,
        caller: `${setup};const change=()=>{${code}}`,
        output: 'value.v,change',
      })
      const label = `${returned} ${setup} ${write}`
      const compiled = code => [transform(source(code)), transformModules(source(code))[1]]
      for (const result of compiled(write))
        assert.ok(
          errors(result).some(d => d.code === 'FICT-M'),
          `${label} ${JSON.stringify(result.diagnostics)}`,
        )
      for (const result of compiled(accepted)) assert.deepEqual(errors(result), [], label)
    }
})
