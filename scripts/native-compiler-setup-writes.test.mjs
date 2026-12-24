import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

// Setup runs once. A strict build may accept a program only if its output always equals what the
// same setup code gives when plain JavaScript runs it again with the current state.
const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

const states = [
  { n: 1, on: false, text: 'ab', list: [3, 1, 2] },
  { n: 2 },
  { on: true },
  // One batch writes `n` before `text`, so consumers of `n` are notified first.
  { n: 3, text: 'x' },
  { list: [5, 4] },
  { n: 1, on: false },
]
const kinds = ['component', 'props', 'hook']
const state = `let n=$state(1);let on=$state(false);let text=$state('ab');let list=$state([3,1,2]);
  apply=s=>{if('n' in s)n=s.n;if('on' in s)on=s.on;if('text' in s)text=s.text;if('list' in s)list=s.list};`

function program(kind, setup, output) {
  const view = value => `<p>{String(${value})}</p>`
  const bodies = {
    component: `function App(){${state}${setup};return ${view(output)}}`,
    props: `function View({n,on,text,list}){${setup};return ${view(output)}}
      function App(){${state}return <View n={n} on={on} text={text} list={list}/>}`,
    hook: `function useValue(){${state}${setup};const output=${output};return {output}}
      function App(){const {output}=useValue();return ${view('output')}}`,
  }
  return `import {$state,$memo,mergeProps,render} from 'fict';
    let root;let apply=()=>{};export const update=s=>apply(s);
    ${bodies[kind]}
    export function mount(host){root=host;return render(()=><App/>,host)}
    export function observe(){return root.textContent}`
}

function transform(code, options = {}) {
  return native.transformSync({
    filename: '/setup-writes.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error')

async function render(code, updates = states.slice(1)) {
  const steps = [{ kind: 'record', label: 'first' }]
  for (const update of updates)
    steps.push(
      { kind: 'call', exportName: 'update', arguments: [update] },
      { kind: 'record', label: 'next' },
    )
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  return (await executeDomCommonJs(code, scenario)).map(row => row.value)
}

/** The output of plain setup code, run again for every state. */
function replay(setup, output) {
  const run = new Function('n', 'on', 'text', 'list', `${setup};return String(${output})`)
  let current = {}
  return states.map(change => {
    current = { ...current, ...change }
    return run(current.n, current.on, current.text, [...current.list])
  })
}

async function assertLive(setup, output) {
  const expected = replay(setup, output)
  for (const kind of kinds)
    for (const fineGrainedDom of [true, false]) {
      const label = `${kind} fineGrainedDom=${fineGrainedDom}: ${setup} => ${output}`
      const result = transform(program(kind, setup, output), { fineGrainedDom })
      assert.deepEqual(errors(result), [], label)
      assert.deepEqual(await render(result.code), expected, label)
    }
}

function assertRejected(setup, output, only = kinds) {
  for (const kind of only) {
    const label = `${kind}: ${setup} => ${output}`
    const code = program(kind, setup, output)
    const strict = transform(code)
    assert.ok(
      errors(strict).some(d => d.code === 'FICT-R006'),
      `${label} ${JSON.stringify(strict.diagnostics)}`,
    )
    assert.ok(!strict.code, label)
  }
}

test('a derived value keeps the plain locals it read when setup changes them later', async () => {
  for (const [setup, output] of [
    ['let k=1;const d=n+k;k=10', 'd+":"+k'],
    ['let k=1;const d=n+k;k++;const e=n+k;k++', '[d,e,k]'],
    ['let k=1;const d=[...list].map(v=>v+k);k=5', 'd'],
    ['let label="a";const d=on?label:text;label="b"', 'd+label'],
    ['let k=1;const {f}={f:n+k};k=9', 'f'],
    ['let k=1;const {f,g}={f:n+k,g:text+k};k=9', '[f,g]'],
    ['let k=1;const [a=k]=[n];k=9', 'a'],
  ])
    await assertLive(setup, output)
})

test('strict builds follow a one-time value through the locals of the functions that read it', async () => {
  const once = 'let p=n*2;p=Math.min(p,5);'
  for (const [setup, output] of [
    // Inline callbacks run before the position of their own declarations.
    [once + 'const r=list.map(v=>{const q=p;return v*q})', 'r'],
    [once + 'const r=list.reduce((s,v)=>{const q=v*p;return s+q},0)', 'r'],
    [once + 'const r=list.map(row);function row(v){const q=v*p;return q}', 'r'],
    [once + 'const r=(()=>{const {q}={q:p};return q})()', 'r'],
    [once + 'const r=(()=>{const f=()=>{const q=p;return q};const v=f();return v+1})()', 'r'],
    [once, 'list.map(v=>{const q=p;return v*q})'],
    ['const s=new Set();s.add(n);const r=list.map(v=>{const has=s.has(v);return has})', 'r'],
    ['const o={};o.f=n;const r=list.map(v=>{const {f}=o;return v+f})', 'r'],
    // The value enters a container that a consumer takes as a whole.
    [once + 'const a=[];a.push(p)', 'a'],
    [once + 'const a=[];list.slice(0,1).forEach(v=>{const q=v*p;a.push(q)})', 'a'],
    [once + 'const o={};o.f=p', 'JSON.stringify(o)'],
    // The control flow of a callback has no report of its own.
    ['const o={};try{check((()=>{if(n>2)return 1;return 0})())}catch{o.f=n}', 'o.f'],
  ])
    assertRejected(setup, output)
  for (const [setup, output] of [
    ['let p=n*2;p=5;const r=(()=>{const q=p;return q})()', 'r+n'],
    ['let p=n*2;const r=list.map(v=>{const q=p;return v*q})', 'r'],
    ['const a=[n];a.push(2);const r=list.map(v=>{const [q]=a;return v*q})', 'r'],
  ])
    await assertLive(setup, output)
})

test('statements that edit a derived container run whenever it is rebuilt', async () => {
  for (const [setup, output] of [
    ['const a=[...list];a.sort()', 'a'],
    ['const a=[...list];a.sort((x,y)=>y-x);a.push(9);a.reverse()', 'a'],
    ['const a=[n,3];a.push(9);const b=a.length', '[b,a]'],
    ['const a=[n,3];[4,5].forEach(v=>a.push(v))', 'a'],
    ['const a=[n,3];[a[0],a[1]]=[a[1],a[0]]', 'a'],
    ['const a=[n,3];a.length>1&&a.push(7)', 'a'],
    ['const a=["btn",text];on&&a.push("on")', 'a.join(" ")'],
    ['const a={f:n};a.f=a.f*2;a.g=text', 'a.f+a.g'],
    ['const a={f:n,g:2};a.f++;Object.assign(a,{g:4})', 'a.f+a.g'],
    ['const a=new Set([text.length]);a.delete(1)', 'a.size'],
    ['const add=v=>v+1;const a=[n];a.push(add(1))', 'a'],
    // The consumer also reads state that the container does not depend on.
    ['const a=[text.length,5];a.reverse()', 'a+":"+n'],
    ['const a=new Set([text.length]);a.delete(1)', 'a.size+":"+n'],
  ])
    await assertLive(setup, output)
})

test('callbacks stored while building a derived container still write through state setters', async () => {
  const scenario = {
    mountExport: 'mount',
    observeExport: 'observe',
    steps: [
      { kind: 'record', label: 'initial' },
      { kind: 'click', selector: 'button' },
      { kind: 'record', label: 'first' },
      { kind: 'click', selector: 'button' },
      { kind: 'record', label: 'second' },
    ],
  }
  for (const [write, expected] of [
    ['n++', ['1', '2', '3']],
    ['n+=2', ['1', '3', '5']],
    ['n=7', ['1', '7', '7']],
    ['[n]=[n+1]', ['1', '2', '3']],
  ]) {
    const code = `import { $state, render } from 'fict'
      let root
      function App() {
        let n = $state(1)
        const actions = [{label: n, run: () => {}}]
        actions.push({label: 'add', run: () => { ${write} }})
        return <button onClick={actions[1].run}>{n}</button>
      }
      export function mount(host) { root = host; return render(() => <App/>, host) }
      export function observe() { return root.textContent }`
    for (const fineGrainedDom of [true, false]) {
      const result = transform(code, { fineGrainedDom })
      assert.deepEqual(errors(result), [], write)
      const rows = await executeDomCommonJs(result.code, scenario)
      assert.deepEqual(
        rows.map(row => row.value),
        expected,
        write,
      )
    }
  }
})

test('rebuilding a derived container cannot repeat writes outside of it', async () => {
  for (const edit of [
    'rows.push(n++)',
    'rows.push(n=4)',
    'rows.push((()=>n++)())',
    '[1].forEach(() => rows.push(n++))',
    'rows.sort((a,b)=>{n++;return a-b})',
    'rows.push(setTimeout(()=>{},5))',
  ]) {
    assertRejected(`const rows=[n,0];${edit}`, 'rows.join()+":"+n', ['component', 'hook'])
  }
  const source = program('component', 'const rows=[n];rows.push(nextId())', 'rows.join()')
  const effects = 'let calls=0;function nextId(){return ++calls}'
  const strict = transform(effects + source)
  assert.ok(errors(strict).some(d => d.code === 'FICT-R006'))
  assert.ok(!strict.code)
  const once = `import {$effect} from 'fict'
    function useOnce(){let own=$state(1);calls++;$effect(()=>{void own});return {value:2}}`
  const withHook = extra =>
    transform(
      effects +
        once +
        program(
          'component',
          `const rows=[n];rows.push(useOnce().value${extra})`,
          'rows.join()+":"+calls',
        ),
    )
  const hoisted = withHook('')
  assert.deepEqual(errors(hoisted), [])
  assert.deepEqual(await render(hoisted.code, [{ n: 2 }]), ['1,2:1', '2,2:1'])
  assert.ok(errors(withHook(',nextId()')).some(d => d.code === 'FICT-R006'))

  // A side effect in setup still runs once when guarantees are off.
  const loose = transform(
    program('component', 'const rows=[n];rows.push(n++)', 'rows.join()+":"+n'),
    { strictGuarantee: false },
  )
  assert.deepEqual(errors(loose), [])
  assert.deepEqual(await render(loose.code, [{ n: 4 }, { n: 8 }]), ['2:2', '4:4', '8:8'])
  await assertLive('const rows=[n];rows.push((x=>{x++;return x})(n))', 'rows.join()')
})

test('a function that reads a derived literal or a destructured default stays reactive', async () => {
  for (const [setup, output] of [
    ['const a=[n,1];const read=()=>a[0];const b=read()', 'b'],
    ['const a={f:n};const read=x=>x+(a.f??0);const b=read(1)', 'b'],
    ['const {f=0}={f:n};function times(x){return x*f}', 'times(2)'],
    ['const a=[n];const b=[a[0],2];const read=()=>b[0];const c=read()', 'c'],
  ])
    await assertLive(setup, output)
})

test('strict builds reject setup writes that cannot follow reactive state', () => {
  for (const [setup, output] of [
    // Values read from reactive state and stored in plain locals.
    ['let p=n*60;p=Math.min(p,100)', 'p'],
    ['let c="btn";on&&(c="btn on")', 'c'],
    ['let c="";on?(c="on"):(c="off")', 'c'],
    ['let t=0;[1,2].forEach(v=>{t+=v*n})', 't'],
    ['let k=1;try{k=n}catch{k=0}const d=k+1', 'd'],
    // Containers that setup edits only once.
    ['const s=new Set();s.add(n)', 's.size+[...s].join()'],
    ['const m=new Map();m.set("k",n)', 'm.get("k")'],
    ['const d=new Date(2024,0,1);d.setDate(n)', 'd.getDate()'],
    ['const a=[];on&&a.push("on")', 'a.join()'],
    ['const o={v:1};o.v+=n', 'o.v'],
    ['const o={};o.f=n;const {f=0}=o', 'f'],
    ['const o={v:1};if(on)delete o.v', '"v" in o'],
    ['const a=[n];if(on)a.push(2)', 'a'],
    // Contents that change after a derived value read them.
    ['const a=[n,3];const b=a[0];a.reverse()', '[b,a[0]]'],
    ['const a=[1];const b=a.length+n;a.push(2)', 'b'],
    ['const a=[1];const size=()=>a.length;const b=size()+n;a.push(2)', 'b'],
    ['let k=1;const read=()=>k;const b=read()+n;k=5', 'b'],
    ['let k=1;const read=()=>k;const b=read()+k+n;k=5', 'b'],
    // Derivations that continue from their previous result.
    ['let t=0;const r=list.map(v=>(t+=v))', 'r'],
    ['const seen=[];const r=list.map(v=>{seen.push(v);return seen.length})', 'r'],
  ])
    assertRejected(setup, output)
  assertRejected('let label="a";const el=<b>{label+n}</b>;label="b"', 'el', ['component'])
})

const factory = 'const make=()=>{let v=0;return {put(x){v=x},read(){return v}}}'
const moduleProgram = (module, setup, output) =>
  program('component', setup, output).replace('let root;', `let root;${module};`)

test('strict builds follow an edit to every local that shares the container', () => {
  for (const [setup, output] of [
    // A plain local carries the reactive value into the container.
    ['let v=n*2;const m=new Map();m.set("k",v);v=0', 'm.get("k")'],
    ['let v=n*2;const a=[];a.push(Math.max(v,1));v=0', 'a.join()'],
    // The container is inside another one, or was taken from it.
    ['const rows=[];const s={rows};rows.push(n)', 's.rows.join()'],
    ['const s={rows:[]};const rows=s.rows;rows.push(n)', 's.rows.join()'],
    ['const s={rows:[]};const {rows}=s;rows.push(n)', 's.rows.join()'],
    ['const rows=[[]];const m=new Map([["k",rows]]);rows[0].push(n)', 'm.get("k").join()'],
    // Another function or a borrowed method performs the edit.
    ['const fill=l=>{l.push(n)};const a=[];fill(a)', 'a.join()'],
    ['const a=[];const push=a.push.bind(a);push(n)', 'a.join()'],
    ['const a=[];Array.prototype.push.call(a,n)', 'a.join()'],
    ['const a=[];const m="push";a[m](n)', 'a.join()'],
    ['const b={items:[],add(v){this.items.push(v)}};b.add(n)', 'b.items.join()'],
    [`${factory};const b=make();b.put(n)`, 'b.read()'],
    [`${factory};const {put,read}=make();put(n)`, 'read()'],
    ['class Box{v=0;put(x){this.v=x}};const b=new Box();b.put(n)', 'b.v'],
    // A destructured name is reactive only when its own value is.
    ['let a=1;const {f:b}={f:a};if(b){a+=n}', 'a'],
  ])
    assertRejected(setup, output, ['component', 'props'])
  for (const [module, setup, output] of [
    ['let current=0', 'current=n', 'current'],
    ['const shared=new Map()', 'shared.set("k",n)', 'shared.get("k")'],
    ['const shared={};const save=v=>{shared.v=v}', 'save(n)', 'shared.v'],
    [factory + ';const box=make()', 'box.put(n)', 'box.read()'],
  ]) {
    const label = `${module}: ${setup} => ${output}`
    const result = transform(moduleProgram(module, setup, output))
    assert.ok(
      errors(result).some(d => d.code === 'FICT-R006'),
      `${label} ${JSON.stringify(result.diagnostics)}`,
    )
  }
})

test('private storage that later calls cannot tell apart stays accepted', async () => {
  const cases = [
    // Caches return the same value whether or not an earlier call filled them.
    [
      'const c=new Map();const get=k=>{if(!c.has(k))c.set(k,k*2);return c.get(k)}',
      'const x=get(n*1);const y=get(n+1)',
      '[x,y]',
    ],
    [
      'const c=new Map();const get=k=>{const hit=c.get(k);if(hit!==undefined)return hit;const v=k*2;c.set(k,v);return v}',
      'const x=get(n*1);const y=get(n+1)',
      '[x,y]',
    ],
    ['const c={};const get=k=>c[k]??=k*2', 'const x=get(n*1);const y=get(n+1)', '[x,y]'],
    ['let key,last;const get=k=>{if(k!==key){key=k;last=k*2}return last}', 'const x=get(n*1)', 'x'],
    [
      'let key,last;const get=k=>{if(k===key)return last;key=k;last=k*2;return last}',
      'const x=get(n*1)',
      'x',
    ],
    // Each call replaces what the previous one left.
    ['let t;const twice=v=>{t=v*2;return t}', 'const x=twice(n*1)', 'x'],
    [
      'const buffer=[];const pair=v=>{buffer.length=0;buffer.push(v,v);return buffer.join("")}',
      'const x=pair(n*1)',
      'x',
    ],
    // Nothing shows what the calls recorded.
    ['const log=[];const note=v=>{log.push(v);return v}', 'const x=note(n*1)', 'x'],
  ]
  for (const [storage, setup, output] of cases) {
    const expected = replay(`${storage};${setup}`, output)
    for (const code of [
      program('component', `${storage};${setup}`, output),
      moduleProgram(storage, setup, output),
    ]) {
      const result = transform(code)
      assert.deepEqual(errors(result), [], `${storage};${setup}`)
      assert.deepEqual(await render(result.code), expected, `${storage};${setup}`)
    }
  }
})

test('private storage that keeps the history of earlier calls is rejected', () => {
  for (const [setup, output] of [
    ['let t=0;const add=v=>{t+=v;return t};const x=add(n*1)', 'x'],
    ['let t=0;const add=v=>{t+=v;return t}', 'add(n*1)'],
    ['const seen=[];const count=v=>{seen.push(v);return seen.length};const x=count(n*1)', 'x'],
    ['let first;const once=v=>first??=v*2;const x=once(n*1)', 'x'],
    [
      'let k=1;const c=new Map();const get=i=>{if(!c.has(i))c.set(i,i*n);return c.get(i)}',
      'get(3)',
    ],
    ['const log=[];const note=v=>{log.push(v);return v};const x=note(n*1)', 'x+"/"+log.length'],
  ])
    assertRejected(setup, output, ['component'])
})

test('setup writes keep running once outside of strict builds', async () => {
  // Only edits of a container that the derivation creates may move into it.
  for (const [setup, output] of [
    ['let s=$state({nested:{v:1}});const alias=s;alias.nested.v=2', 's.nested.v'],
    ['let s=$state([{v:1}]);const one=s.find(i=>i.v===1);one.v=2', 's[0].v'],
    ['let s=$state([{v:1}]);const copy=[...s];copy[0].v=2', 's[0].v'],
  ]) {
    const result = transform(program('component', setup, output), { strictGuarantee: false })
    assert.deepEqual(await render(result.code, []), ['2'], setup)
  }
  // A local alias of a callback prop is the callback, not its accessor.
  const calls = `import {render} from 'fict';let root;const calls=[];
    function Child({cb}){const direct=cb;let again=direct;direct('a');again('b');return <i/>}
    export function mount(host){root=host;return render(()=><Child cb={v=>calls.push(v)}/>,host)}
    export function observe(){return calls.join()}`
  const result = transform(calls, { strictGuarantee: false })
  assert.deepEqual(await render(result.code, []), ['a,b'])
})

test('replacing component props with a copy is rejected, forwarding them is not', async () => {
  const source = write => `import {$state,mergeProps,render} from 'fict';
    let root;let apply=()=>{};export const update=s=>apply(s);
    function Tag(props){${write};return <p>{props.size}{props.n}</p>}
    function App(){let n=$state(1);apply=s=>{n=s.n};return <Tag n={n}/>}
    export function mount(host){root=host;return render(()=><App/>,host)}
    export function observe(){return root.textContent}`
  for (const copy of ['props={size:"md",...props}', 'props=Object.assign({size:"md"},props)']) {
    const result = transform(source(copy))
    assert.ok(
      errors(result).some(d => d.code === 'FICT-R006' && d.message.includes('component props')),
      `${copy} ${JSON.stringify(result.diagnostics)}`,
    )
  }
  for (const forward of [
    'props=mergeProps({size:"md"},props)',
    'const merged=mergeProps({size:"md"},props);props=merged',
  ]) {
    const result = transform(source(forward))
    assert.deepEqual(errors(result), [], forward)
    assert.deepEqual(await render(result.code, [{ n: 2 }]), ['md1', 'md2'], forward)
  }
  const early = source('const first=props.n;props={size:"md",...props}').replace(
    '{props.size}{props.n}',
    '{first}',
  )
  const result = transform(early)
  assert.deepEqual(errors(result), [])
  assert.deepEqual(await render(result.code, [{ n: 2 }]), ['1', '2'])
})

test('a reassigned hook local is returned as a value when strict guarantees are off', async () => {
  for (const setup of [
    'let p=n*60;p=Math.min(p,100)',
    'let p;p=n*60',
    'let p=1;({p}={p:n*60})',
    'let p=1;try{p=n*60}catch{p=0}',
    'let p=n*60;const reset=()=>{p=0}',
  ])
    for (const [returned, read] of [
      ['p', 'const p=useP()'],
      ['{p}', 'const {p}=useP()'],
      ['[p]', 'const [p]=useP()'],
    ]) {
      const source = `import {$state,render} from 'fict';let root;
        function useP(){let n=$state(1);${setup};return ${returned}}
        function App(){${read};return <p>{p}</p>}
        export function mount(host){root=host;return render(()=><App/>,host)}
        export function observe(){return root.textContent}`
      const label = `${setup} => ${returned}`
      assert.ok(
        errors(transform(source)).some(d => d.code === 'FICT-R006'),
        label,
      )
      const fallback = transform(source, { strictGuarantee: false })
      assert.ok(
        fallback.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'warning'),
        label,
      )
      assert.deepEqual(await render(fallback.code, []), ['60'], label)
    }
})
