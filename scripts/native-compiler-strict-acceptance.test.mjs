import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

// Production builds always use strict guarantees. They must accept code whose output stays live,
// and they must reject code that keeps showing an old value. Every accepted program here runs
// before and after an update, and every rejected one is shown to be stale without the check.
const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

function transform(code, options = {}) {
  return native.transformSync({
    filename: '/acceptance.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error').map(d => d.code)
const hints = result => result.diagnostics.filter(d => d.severity === 'info').map(d => d.code)

/** Code that the compiler cannot see: it runs, keeps or forwards what it receives. */
const lib = `const call=f=>f();const kept=[];const keep=v=>{kept.push(v);return v};
  globalThis.lib={call,keep,format:v=>'$'+v,first:(a,f)=>f(a[0]),box:v=>({v}),group:(a,f)=>a.map(f).join('+')};`

const moduleOf = (
  declarations,
  setup,
  view,
) => `import {$state,$memo,$effect,onDestroy,onMount,untrack,render} from 'fict';
  let root;let bump;export const update=()=>bump();${lib}${declarations}
  function App(){let n=$state(1);bump=()=>{n++};${setup};return <p>{${view}}</p>}
  export function mount(host){root=host;return render(()=><App/>,host)}
  export function observe(){return root.textContent}`

async function run(code) {
  const steps = [
    { kind: 'record', label: 'before' },
    { kind: 'call', exportName: 'update' },
    { kind: 'record', label: 'after' },
  ]
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  return (await executeDomCommonJs(code, scenario)).map(row => row.value)
}

async function assertLive([declarations, setup, view, before, after], ...codes) {
  for (const fineGrainedDom of [true, false]) {
    const label = `fineGrainedDom=${fineGrainedDom}: ${declarations} ${setup} => ${view}`
    const result = transform(moduleOf(declarations, setup, view), { fineGrainedDom })
    assert.deepEqual(errors(result), [], `${label} ${JSON.stringify(result.diagnostics)}`)
    for (const code of codes) assert.ok(hints(result).includes(code), `${label} lacks ${code}`)
    assert.deepEqual(await run(result.code), [before, after], label)
  }
}

async function assertStale(code, [declarations, setup, view, before, after]) {
  const label = `${declarations} ${setup} => ${view}`
  const source = moduleOf(declarations, setup, view)
  const strict = transform(source)
  assert.ok(errors(strict).includes(code), `${label} ${JSON.stringify(strict.diagnostics)}`)
  assert.ok(!strict.code, label)
  const shown = await run(transform(source, { strictGuarantee: false }).code)
  assert.equal(shown[0], before, label)
  assert.notEqual(shown[1], after, `${label} is not stale`)
}

/** The strict error codes of a module that is only compiled. */
const verdict = (code, options) =>
  errors(
    transform(
      `import {$state,$memo,$effect,$async,untrack,onDestroy,onMount} from 'fict';
       import {fetchName,groupBy,Chart,save,subscribe} from './other';${code}`,
      options,
    ),
  )

test('passing reactive values to other code never blocks the build', async () => {
  const price = view => `const Price=props=><b>{${view}}</b>;`
  const row = 'let row=$state({v:1});bump=()=>{row={v:2}}'
  for (const [code, ...program] of [
    ['FICT-R002', price('lib.format(props.price)'), '', '<Price price={n}/>', '$1', '$2'],
    [
      'FICT-R002',
      'const Price=({price})=>{const label=lib.format(price);return <b title={label}>{label}</b>};',
      '',
      '<Price price={n}/>',
      '$1',
      '$2',
    ],
    ['FICT-S002', '', row, 'lib.first([row],r=>r.v)+lib.keep(row).v', '2', '4'],
    ['FICT-R005', '', '', 'lib.group([1,2],x=>x*n)', '1+2', '2+4'],
    ['FICT-R005', '', 'lib.keep(()=>n)', 'n', '1', '2'],
    [
      'FICT-J003',
      'const Button=({children,...rest})=><button {...rest}>{children}</button>;',
      '',
      '<Button title={String(n)}>{n}</Button>',
      '1',
      '2',
    ],
  ])
    await assertLive(program, code)
  // A string or a number is a copy, so there is nothing to explain.
  for (const program of [
    ['', '', 'lib.format(n)', '$1', '$2'],
    ['', 'const double=n*2;const label=lib.format(double)', 'label', '$2', '$4'],
    ['', '$effect(()=>{localStorage.setItem("acceptance",n)})', 'n', '1', '2'],
    ['', 'let text=$state(" a ");bump=()=>{text=" b "}', 'text.trim()', 'a', 'b'],
  ]) {
    await assertLive(program)
    assert.deepEqual(transform(moduleOf(...program)).diagnostics, [], program[2])
  }
})

test('hints become errors only when the configuration names their code', () => {
  const code =
    "import {$state} from 'fict';import {keep} from './other';\
    export function A(){let row=$state({v:1});return <p onClick={()=>{row={v:2}}}>{keep(row)}</p>}"
  const severities = options => transform(code, options).diagnostics.map(d => [d.code, d.severity])
  const [hint, error] = [[['FICT-S002', 'info']], [['FICT-S002', 'error']]]
  for (const strictGuarantee of [true, false]) {
    assert.deepEqual(severities({ strictGuarantee }), hint)
    assert.deepEqual(severities({ strictGuarantee, warningsAsErrors: true }), hint)
    assert.deepEqual(severities({ strictGuarantee, warningsAsErrors: ['FICT-M'] }), hint)
    assert.deepEqual(severities({ strictGuarantee, warningsAsErrors: ['FICT-S002'] }), error)
    assert.deepEqual(
      severities({ strictGuarantee, warningLevels: { 'FICT-S002': 'error' } }),
      error,
    )
  }
})

test('reading a dynamic key stays live, writing one is an error', async () => {
  for (const program of [
    ['', 'let o=$state({a:1,b:5});let k=$state("a");bump=()=>{k="b"}', 'o[k]', '1', '5'],
    [
      '',
      'let o=$state({a:1,b:5});let k=$state("a");const v=o[k]*2;bump=()=>{k="b"}',
      'v',
      '2',
      '10',
    ],
  ])
    await assertLive(program)
  for (const [code, handler] of [
    ['FICT-H', 'm[k]=2;k="b"'],
    ['FICT-M', 'm[k](1);k="pop"'],
  ]) {
    const component = `export function A(p){let m=$state(p.m);let k=$state("push");
      return <p onClick={()=>{${handler}}}>{m.length}</p>}`
    assert.ok(verdict(component).includes(code), handler)
  }
  // A handler may fill the object that it creates.
  for (const handler of [
    'const next={...m};next[k]=2;m=next',
    'const next={};next[k]=m[k];m=next',
  ]) {
    const component = `export function A(p){let m=$state(p.m);let k=$state("a");
      return <p onClick={()=>{${handler};k="b"}}>{m.a}</p>}`
    assert.deepEqual(verdict(component), [], handler)
  }
})

test('the locals of a handler are ordinary variables', () => {
  const component = handler =>
    `export function A(){let n=$state(1);let rows=$state([{v:1}]);return <p onClick={()=>{${handler}}}>{n}{rows.length}</p>}`
  for (const handler of [
    'let next=n;next+=1;n=next',
    'let list=rows;list=list.filter(row=>row.v);rows=list',
    'let {length}=rows;length++;n=length',
  ])
    assert.deepEqual(verdict(component(handler)), [], handler)
  // In setup, such a write is lost.
  assert.deepEqual(
    verdict('export function A(){let n=$state(1);const m=n;m=2;return <p>{m}</p>}'),
    ['FICT-R-ALIAS-WRITE'],
  )
})

test('read-only method names are hints on receivers of unknown type, all others stay errors', () => {
  const component = (handler, view) =>
    `export function A(p){let rows=$state(p.rows);return <p onClick={()=>{${handler}}}>{${view}}</p>}`
  for (const [handler, view] of [
    ['rows=save(rows)', 'rows.map(r=>r+1).join()'],
    ['rows=rows.filter(r=>r.id)', 'rows.trim()'],
    ['const next=new Set(rows);next.add(1);rows=next', 'rows.has(1)'],
    ['rows=[]', 'rows.toLocaleDateString()'],
    ['rows=[]', 'rows.slice().sort().join()'],
  ])
    assert.deepEqual(verdict(component(handler, view)), [], view)
  for (const [handler, view, declarations = ''] of [
    ['rows.push(1)', 'rows.length'],
    ['rows.refresh()', 'rows.length'],
    ['rows.slice()[0].done=true', 'rows.length'],
    ['rows=[]', 'rows.map(r=>r)', 'Array.prototype.map=save;'],
    // A class of this file may return its own storage from a method with a built-in name.
    [
      'const copy=rows.slice();copy.push(2)',
      'rows.length',
      'class Rows{items=[1];slice(){return this.items}}export const rows=new Rows();',
    ],
  ])
    assert.ok(verdict(declarations + component(handler, view)).includes('FICT-M'), handler + view)
  // The copy that such a method makes itself is new.
  assert.deepEqual(
    verdict(
      'class Rows{items=[1];slice(){return this.items.slice()}}export const rows=new Rows();' +
        component('const copy=rows.slice();copy.push(2);rows=copy', 'rows.length'),
    ),
    [],
  )
})

test('state, its elements and derived containers may not be changed in place', () => {
  const component = (setup, handler) =>
    `function add(list){list.push({v:2})}function same(x){return x}function more(list){return [...list,{v:2}]}
     function tap(x,f){f(x);return x}function each(list,f){for(const x of list)f(x)}
     function edit(list,f){const draft=[...list];f(draft);return draft}
     export function A(p){let rows=$state(p.rows);${setup};
      return <p onClick={()=>{${handler}}}>{rows.length}{typeof open}</p>}`
  for (const [handler, setup = ''] of [
    ['add(rows)'],
    ['same(rows).push({v:2})'],
    ['Object.assign(rows[0],{v:2})'],
    ['Array.prototype.push.call(rows,{v:2})'],
    ['push.call(rows,{v:2})', 'const push=Array.prototype.push'],
    ['append.apply(rows,[{v:2}])', 'const push=Array.prototype.push;const append=push'],
    ['append.call(rows,{v:2})', 'const {push:append}=Array.prototype'],
    ['push.call(rows,{v:2})', 'const key="push";const push=Array.prototype[key]'],
    ['const push=Array.prototype.push;const add=push.bind(rows);add({v:2})'],
    ['Reflect.apply(Array.prototype.push,rows,[{v:2}])'],
    ['apply(reverse,rows,[])', 'const apply=Reflect.apply;const reverse=Array.prototype.reverse'],
    ['Reflect.apply(push,open,[{v:2}])', 'const push=Array.prototype.push;const open=[...rows]'],
    ['rows.at(0).push(1)'],
    ['rows.find(row=>row.v).v=2'],
    ['rows.filter(Boolean).at(-1).refresh()'],
    ['for(const row of rows.slice())row.v=2'],
    ['for(const {tags} of rows.filter(Boolean))tags.v=2'],
    ['rows.slice().forEach(row=>{row.v=2})'],
    ['tap(rows,list=>{list.push({v:2})})'],
    ['each(rows,row=>{row.v=2})'],
    ['edit(rows,draft=>{draft[0].v=2})'],
    ['open.push({v:2})', 'const open=[...rows]'],
    ['open.push({v:2})', 'const open=$memo(()=>rows.filter(Boolean))'],
    ['open.sort()', 'const open=$memo(()=>rows)'],
  ])
    assert.ok(verdict(component(setup, handler)).includes('FICT-M'), `${setup} ${handler}`)
  for (const [handler, setup = ''] of [
    ['rows=more(rows)'],
    ['rows=edit(rows,draft=>{draft.push({v:2})})'],
    ['rows=rows.slice().sort()'],
    ['const next=rows.slice();next.push({v:2});rows=next'],
    ['const next=rows.slice();push.call(next,{v:2});rows=next', 'const push=Array.prototype.push'],
    ['slice.call(rows)', 'const slice=Array.prototype.slice'],
    ['Reflect.apply(Array.prototype.slice,rows,[])'],
    ['Reflect.apply(Array.prototype.push,rows,[1])', 'const Reflect={apply(){}}'],
    ['push.call(rows,1)', 'const Array={prototype:{push(){}}};const push=Array.prototype.push'],
    ['push.call(rows,1)', 'let push=Array.prototype.push;push=Array.prototype.slice'],
    ['const next=rows.map(row=>({...row}));next[0].v=2;rows=next'],
    ['const next=rows.map(row=>({...row}));for(const row of next)row.v=2;rows=next'],
    ['const next=structuredClone(rows);next[0].v=2;rows=next'],
    ['rows=open.slice().sort()', 'const open=$memo(()=>rows.filter(Boolean))'],
    // What another file returns is its own object.
    ['groupBy(rows).set("a",1)'],
  ])
    assert.deepEqual(verdict(component(setup, handler)), [], `${setup} ${handler}`)
})

test('borrowed collection methods target the explicit receiver even when returning a value', () => {
  for (const [init, method, args] of [
    ['new Set()', 'Set.prototype.add', '2'],
    ['new Map()', 'Map.prototype.set', '"x",2'],
    ['new Date()', 'Date.prototype.setFullYear', '1998'],
    ['new DataView(new ArrayBuffer(4))', 'DataView.prototype.setInt32', '0,2'],
  ]) {
    for (const call of [`write.call(value,${args})`, `Reflect.apply(write,value,[${args}])`]) {
      const source = `export function A(){let value=$state(${init});const write=${method};
        return <button onClick={()=>${call}}>{String(value)}</button>}`
      assert.ok(verdict(source).includes('FICT-M'), method + call)
    }
  }
})

test('a new container does not make the state elements in it new', () => {
  const component = handler =>
    `function last(node){return node.next?last(node.next):node}
     let pick=x=>x;pick=x=>x;
     class Box{constructor(item){this.item=item}change(){this.item.v=2}}
     export function A(p){let rows=$state(p.rows);return <p onClick={()=>{${handler}}}>{rows.length}</p>}`
  for (const handler of [
    'const next=[...rows];next[0].v=2;rows=next',
    'const next=rows.filter(Boolean);next.find(row=>row.v).v=2;rows=next',
    'const next={...rows[0]};next.tags.push(1);rows=[next]',
    'const byId=new Map(rows.map(row=>[row.v,row]));byId.get(1).v=2;rows=[...byId.values()]',
    'const byId=rows.reduce((all,row)=>{all[row.v]=row;return all},{});byId[1].v=2',
    'const byId=Object.fromEntries(rows.map(row=>[row.v,row]));byId[1].v=2',
    'const box={first:rows[0]};const {first}=box;first.v=2',
    'last(rows[0]).v=2',
    'pick(rows)[0].v=2',
    'new Box(rows[0]).change()',
  ])
    assert.ok(verdict(component(handler)).includes('FICT-M'), handler)
  for (const handler of [
    'const next=[...rows];next[0]={...next[0],v:2};rows=next',
    'const next=[...rows];next[0]={...next[0]};next[0].v=2;rows=next',
    'const next=[];for(const row of rows)next.push({...row});next[0].v=2;rows=next',
    'const next=rows.map(row=>({...row,tags:[...row.tags]}));next[0].tags.push(1);rows=next',
    'const byId=rows.reduce((all,row)=>{(all[row.v]??=[]).push(row);return all},{});rows=byId[1]',
    'const next=new Map(rows.map(row=>[row.v,{...row}]));next.get(1).v=2;rows=[...next.values()]',
    'const next=[...rows];const [first]=next.splice(0,1);next.push(first);rows=next',
  ])
    assert.deepEqual(verdict(component(handler)), [], handler)
})

test('memos report the side effects that the file shows and nothing else', () => {
  const memo = (declarations, body) =>
    `${declarations}export function A(){let rows=$state([{v:1}]);let n=$state(1);const m=$memo(()=>${body});
      return <p onClick={()=>{n++;rows=[]}}>{String(m)}</p>}`
  for (const [declarations, body] of [
    ['', 'groupBy(rows,row=>row.v*n)'],
    ['', 'new Chart(()=>n)'],
    ['', '{const copy=rows.map(row=>row.v);copy.sort((a,b)=>b-a);return copy}'],
    ['', '{const groups={};for(const row of rows)(groups[row.v]??=[]).push(row);return groups}'],
    ['', '{const seen=new Map();for(const row of rows)seen.set(row.v,n);return seen}'],
    ['', 'rows.reduce((all,row)=>{all[row.v]=row;return all},{})'],
    ['', '{if(!rows.length)throw new Error("empty");return rows[0].v}'],
    ['function top(list){const copy=[...list];copy.reverse();return copy}', 'top(rows)'],
    [
      'function edit(list,f){const draft=[...list];f(draft);return draft}',
      'edit(rows,draft=>{draft.push(n)})',
    ],
    [
      'function each(list,f){for(const x of list)f(x)}',
      '{const out=[];each(rows,row=>{out.push(row.v*n)});return out}',
    ],
  ])
    assert.deepEqual(verdict(memo(declarations, body)), [], body)
  for (const [declarations, body] of [
    ['', '{n++;return 1}'],
    ['', '{rows.push({v:2});return rows.length}'],
    ['', '{const list=[...rows];list[0].v=2;return list}'],
    ['', '{console.log(n);return n}'],
    ['', '{document.title=String(n);return n}'],
    ['const log=[];', '{log.push(n);return n}'],
    ['let hits=0;', '{hits+=n;return n}'],
    ['let hits=0;function count(){hits++}', '{count();return n}'],
    [
      'const log=[];function each(list,f){for(const x of list)f(x)}',
      '{each(rows,row=>{log.push(row)});return n}',
    ],
    ['let hits=0;const tool={f(){}};tool.f.bind=()=>hits++;', '{tool.f.bind(null);return n}'],
  ])
    assert.ok(verdict(memo(declarations, body)).includes('FICT-M003'), body)
})

test('effects and memos may not read state only after they stopped tracking', () => {
  const effect = body =>
    `export function A({id,q}){let m=$state('');$effect(${body});return <p>{m}</p>}`
  for (const body of [
    'async()=>{await fetchName(id);m=q}',
    'async()=>{const all=await fetchName(id);m=all.filter(x=>x===q)}',
    '()=>{const t=setTimeout(()=>{m=q},300);return()=>clearTimeout(t)}',
    '()=>{fetchName(id).then(name=>{m=name+q})}',
    '()=>{queueMicrotask(()=>{m=q})}',
  ])
    assert.ok(verdict(effect(body)).includes('FICT-R005'), body)
  for (const body of [
    'async()=>{const wanted=q;const all=await fetchName(id);m=all.filter(x=>x===wanted)}',
    'async()=>{await fetchName(id);m=untrack(()=>q)}',
    '()=>{q;const t=setTimeout(()=>{m=q},300);return()=>clearTimeout(t)}',
    '()=>{const f=()=>{m=q};addEventListener("focus",f);return()=>removeEventListener("focus",f)}',
    '()=>{const t=setInterval(()=>{m=q},300);return()=>clearInterval(t)}',
  ])
    assert.deepEqual(verdict(effect(body)), [], body)
  // A selector compares its keys again when the source function changes.
  const selector = compare =>
    `import {createSelector} from 'fict';export function A({id,q}){
      const chosen=createSelector(()=>id,${compare});return <p>{chosen(1)?'y':'n'}</p>}`
  assert.deepEqual(verdict(selector('(key,value)=>key===value+q')), ['FICT-R005'])
  assert.deepEqual(verdict(selector('(key,value)=>key===value+id')), [])
  const callback =
    'export function A({onClose}){$effect(()=>{const t=setTimeout(()=>onClose(),9);return()=>clearTimeout(t)});return <p/>}'
  assert.deepEqual(verdict(callback), [])
})

test('tracking follows synchronous helper calls and stops at deferred callbacks and await', () => {
  const effect = body => `export function A(){
    let n=$state(1), label=$state(0)
    const get=()=>n, twice=()=>get()*2
    const reader={get value(){return n}, read(){return get()}}
    $effect(${body.includes('await') ? 'async ' : ''}()=>{${body}})
    return <button onClick={()=>n++}>{label}</button>
  }`
  for (const body of [
    'Promise.resolve().then(()=>{label=get()})',
    'queueMicrotask(()=>{label=twice()})',
    'setTimeout(()=>{label=reader.read()},1)',
    'queueMicrotask(()=>{label=reader.value})',
    'const never=()=>get();queueMicrotask(()=>{label=get()})',
    'untrack(()=>get());queueMicrotask(()=>{label=get()})',
    '[].forEach(()=>get());queueMicrotask(()=>{label=get()})',
    'await 0;label=get()',
    'await 0;label=twice()',
    'await 0;label=reader.value',
    'const read=async()=>{await 0;label=get()};void read()',
  ])
    assert.ok(verdict(effect(body)).includes('FICT-R005'), body)
  for (const body of [
    'void get();Promise.resolve().then(()=>{label=get()})',
    'void n;queueMicrotask(()=>{label=get()})',
    '(()=>get())();queueMicrotask(()=>{label=get()})',
    '[1].forEach(()=>get());queueMicrotask(()=>{label=get()})',
    '[1].map(get);queueMicrotask(()=>{label=n})',
    'const call=f=>f();call(get);queueMicrotask(()=>{label=n})',
    'void reader.value;setTimeout(()=>{label=twice()},1)',
    'const before=get();await 0;label=before',
    'void get();await 0;label=twice()',
    'await 0;label=untrack(get)',
    'const read=async()=>{void get();await 0;label=get()};void read()',
  ])
    assert.deepEqual(verdict(effect(body)), [], body)
  const named = `export function A(){
    let n=$state(1),label=$state(0)
    const get=()=>n
    const schedule=()=>{Promise.resolve().then(()=>{label=get()})}
    $effect(schedule)
    return <button onClick={()=>n++}>{label}</button>
  }`
  assert.ok(verdict(named).includes('FICT-R005'))
  assert.deepEqual(verdict(named.replace('Promise.resolve()', 'void get();Promise.resolve()')), [])
})

test('setup may not keep a value that other code read from state', async () => {
  for (const row of [
    ['', 'const v=lib.call(()=>n)', 'v', '1', '2'],
    ['', 'const {v}=lib.box(lib.call(()=>n))', 'v', '1', '2'],
    ['', 'const o={};Object.defineProperty(o,"v",{get:()=>n});const v=o.v', 'v', '1', '2'],
    [
      'const View=p=>{if(lib.call(()=>p.x>1))return <b>on</b>;return <b>off</b>};',
      '',
      '<View x={n}/>',
      'off',
      'on',
    ],
  ])
    await assertStale('FICT-R006', row)
  for (const row of [
    // The diagnostic recommends these forms.
    ['', 'const v=$memo(()=>lib.call(()=>n))', 'v', '1', '2'],
    ['', '', 'lib.call(()=>n)', '1', '2'],
    ['', 'const v=untrack(()=>lib.call(()=>n))', 'v', '1', '1'],
    ['', 'const v=lib.format(n)', 'v', '$1', '$2'],
    ['', '', 'lib.keep({get:()=>n}).get()', '1', '2'],
  ])
    await assertLive(row)
})

test('hooks may not answer with a value that setup read once', async () => {
  const use = body => `function useValue(get){${body}}`
  for (const [body, view] of [
    ['const v=get();return {get v(){return v}}', 'h.v'],
    ['const v=get();return {read:()=>v}', 'h.read()'],
    ['const read=get;const v=read();return {get v(){return v}}', 'h.v'],
    ['let v=0;v=get();return {get v(){return v}}', 'h.v'],
    ['const o={v:0};o.v=get();return o', 'h.v'],
    ['const o={v:0};o.v=get();return {...o}', 'h.v'],
    ['const list=[];list.push(get());return {list}', 'h.list.join()'],
  ])
    await assertStale('FICT-R006', [use(body), 'const h=useValue(()=>n)', view, '1', '2'])
  for (const [body, view, after = '2'] of [
    ['return {get v(){return get()}}', 'h.v'],
    ['const v=$memo(()=>get());return {get v(){return v}}', 'h.v'],
    ['const o={get v(){return get()}};return {...o,w:1}', 'h.w', '1'],
    ['const v=untrack(()=>get());return {get v(){return v}}', 'h.v', '1'],
    // The hook itself changes the local later.
    ['let last=1;return {read(){last=get();return last}}', 'h.read()'],
  ])
    await assertLive([use(body), 'const h=useValue(()=>n)', view, '1', after])
})

test('setup may not keep what a function of a hook result read from a received getter', async () => {
  const useTotal = 'function useTotal(get){return {total:()=>get()*2,get value(){return get()*2}}}'
  const nested = `${useTotal}function useOuter(get){const h=useTotal(get);return {total:()=>h.total()}}`
  for (const [declarations, setup, view] of [
    [useTotal, 'const h=useTotal(()=>n)', 'h.total()'],
    [useTotal, 'const h=useTotal(()=>n)', 'h.value'],
    [useTotal, 'const {total}=useTotal(()=>n)', 'total()'],
    [useTotal, 'const h=useTotal(()=>n);const shown=$memo(()=>h.total())', 'shown'],
    [nested, 'const {total}=useOuter(()=>n)', 'total()'],
    [
      'function useTotal(get){const total=$memo(()=>get()*2);return {total}}',
      'const {total}=useTotal(()=>n);const shown=total+0',
      'shown',
    ],
  ])
    await assertLive([declarations, setup, view, '2', '4'])
  for (const [declarations, setup] of [
    [useTotal, 'const h=useTotal(()=>n);const shown=h.total()'],
    [useTotal, 'const h=useTotal(()=>n);const shown=h.value+0'],
    [useTotal, 'const {total}=useTotal(()=>n);const shown=total()'],
    [useTotal, 'const {value:shown}=useTotal(()=>n)'],
    [nested, 'const {total}=useOuter(()=>n);const shown=total()'],
  ])
    await assertStale('FICT-R006', [declarations, setup, 'shown', '2', '4'])
})

test('a factory in the same file may keep a getter, but not what it answered', async () => {
  for (const factory of [
    'const make=get=>()=>get()*2',
    'const make=get=>{const double=()=>get()*2;return double}',
    'function make(...gets){return ()=>gets.map(get=>get()*2).join()}',
    'const make=get=>()=>{let sum=0;[1,2].forEach(()=>{sum+=get()});return sum}',
    'const make=get=>()=>Math.max(get()*2,0)',
    'const wrap=f=>()=>f();const make=get=>wrap(()=>get()*2)',
  ])
    await assertLive([`${factory};`, 'const shown=make(()=>n)', 'shown()', '2', '4'])
  for (const factory of [
    // The answer of the first call stays.
    'const make=get=>{let kept;return ()=>kept??=get()*2}',
    'const make=get=>{let kept;return ()=>{if(!kept){const next=get()*2;kept=next}return kept}}',
    'const make=get=>{let kept;const set=v=>{kept=v};return ()=>{if(!kept)set(get()*2);return kept}}',
    'const make=get=>{const kept=new Map();return ()=>{if(!kept.has(0))kept.set(0,get()*2);return kept.get(0)}}',
    // The factory runs the function itself.
    'const make=get=>{const first=lib.call(get)*2;return ()=>first}',
    'const make=get=>{get=get??(()=>0);const first=get()*2;return ()=>first}',
  ])
    await assertStale('FICT-R006', [`${factory};`, 'const shown=make(()=>n)', 'shown()', '2', '4'])
  // Each call is judged by the functions that it passes.
  const sum = 'const sum=(list,f)=>list.reduce((total,v)=>total+f(v),0);'
  await assertLive([
    sum,
    'const a=sum([1,2],v=>v);const b=sum([1,2],v=>v*n)',
    'a+":"+b',
    '3:3',
    '3:6',
  ])
})

test('callbacks that only act leave the result of the call alone', async () => {
  const listen = 'lib.listen=f=>()=>{};lib.debounce=f=>()=>f();lib.each=(a,f)=>{a.forEach(f)};'
  for (const callback of ['()=>{lib.keep(n)}', 'async()=>{await 0;lib.keep(n)}'])
    await assertLive([
      `${listen}function useStop(){let n=$state(1);bump=()=>{n++};const stop=lib.listen(${callback});return {n,stop}}`,
      'const {n:value,stop}=useStop()',
      '<b onClick={stop}>{value}</b>',
      '1',
      '2',
    ])
  // `debounce` returns a function, whatever its callback answers.
  await assertLive([
    `${listen}function useSave(){let n=$state(1);bump=()=>{n++};const save=lib.debounce(()=>lib.keep(n));return {n,save}}`,
    'const {n:value,save}=useSave()',
    '<b onClick={save}>{value}</b>',
    '1',
    '2',
  ])
  // A callback can also write the state into what it receives.
  for (const [setup, view] of [
    ['const rows=[{v:0}];lib.each(rows,row=>{row.v=n})', 'rows[0].v'],
    ['const rows=[{v:0}];lib.each(rows,row=>{const same=row;same.v=n})', 'rows[0].v'],
    ['const rows={a:{v:0}};lib.each(Object.values(rows),({v},i,all)=>{all[i].v=n})', 'rows.a.v'],
  ])
    await assertStale('FICT-R006', [listen, setup, view, '1', '2'])
  await assertStale('FICT-R006', [
    'lib.produce=(base,f)=>{const draft={...base};f(draft);return draft};',
    'const next=lib.produce({v:0},draft=>{draft.v=n})',
    'next.v',
    '1',
    '2',
  ])
})

test('a helper in the same file may register, delay or cache a callback', async () => {
  const use = body =>
    `${body}function useIt(){let n=$state(1);bump=()=>{n++};const kept=it(()=>lib.keep(n));return {n,kept}}`
  for (const helper of [
    'const all=new Set();const it=f=>{all.add(f);return ()=>all.delete(f)};',
    'const all=new Map();let id=0;const it=f=>{all.set(++id,f);return id};',
    'const all=[];const it=f=>{all.push(f);return "added"};',
    'const all=[];const it=f=>{all.push(()=>f());return all.length};',
    'const it=f=>setTimeout(f);',
    'const it=f=>{const id=setTimeout(f);return ()=>clearTimeout(id)};',
    'globalThis.ResizeObserver??=class{observe(){}disconnect(){}};const it=f=>{const seen=new ResizeObserver(f);return ()=>seen.disconnect()};',
  ])
    await assertLive([
      use(helper),
      'const {n:value,kept}=useIt()',
      '<b onClick={()=>lib.keep(kept)}>{value}</b>',
      '1',
      '2',
    ])
  // A helper that only computes something answers with a derived value.
  for (const [helper, setup, before, after] of [
    ['const sum=(l,f)=>l.reduce((s,v)=>s+f(v),0);', 'const v=sum([1,2],x=>x*n)', '3', '6'],
    [
      'const each=(o,f)=>{const r={};for(const k in o)r[k]=f(o[k]);return r};',
      'const v=each({a:1},x=>x*n).a',
      '1',
      '2',
    ],
    [
      'const by=(l,f)=>[...l].sort((a,b)=>f(a)-f(b));',
      'const v=by([1,2],x=>n>1?-x:x).join()',
      '1,2',
      '2,1',
    ],
    [
      'const group=(l,f)=>{const r={};for(const x of l)(r[f(x)]??=[]).push(x);return r};',
      'const v=Object.keys(group([1,2],x=>x*n)).join()',
      '1,2',
      '2,4',
    ],
    [
      'const collect=(l,f)=>{const out=[];const add=v=>{out.push(v)};l.forEach(x=>add(f(x)));return out};',
      'const v=collect([1,2],x=>x*n).join()',
      '1,2',
      '2,4',
    ],
    [
      'const produce=(base,f)=>{const draft={...base};f(draft);return draft};',
      'const base={v:0};const v=produce(base,draft=>{draft.v=n}).v',
      '1',
      '2',
    ],
    // The key follows the state, so the helper runs again.
    [
      'const all=new Map();const cached=(k,f)=>{if(!all.has(k))all.set(k,f());return all.get(k)};',
      'const v=cached(n,()=>n*2)',
      '2',
      '4',
    ],
  ])
    await assertLive([helper, setup, 'v', before, after])
  // The call registers the function where setup makes it, even if nothing shows its result.
  await assertLive([
    'const all=[];const watch=f=>{all.push(f);return ()=>{all.length=0}};',
    'const stop=watch(()=>n)',
    '<b onClick={stop} title={String(n)}>{all.length}</b>',
    '1',
    '1',
  ])
})

test('setup may not keep what a callback left behind through a helper of the same file', async () => {
  const each = 'const each=(list,f)=>{for(const v of list)f(v)};'
  const twice = 'const run=f=>f();const twice=f=>{run(f);run(()=>f())};'
  const last = 'let last=0;const save=f=>{last=f();return last};'
  const cached =
    'const all=new Map();const cached=(k,f)=>{if(!all.has(k))all.set(k,f());return all.get(k)};'
  for (const [declarations, setup, view, before, after] of [
    // The callback changes a plain container or local that is shown.
    [each, 'const out=[];each([1,2],v=>{out.push(v*n)})', 'out.join()', '1,2', '2,4'],
    [each, 'let sum=0;each([1,2],v=>{sum+=v*n})', 'sum', '3', '6'],
    [twice, 'const box={v:0};twice(()=>{box.v=n})', 'box.v', '1', '2'],
    [`${each}const out=[];`, 'each([1],v=>{out[0]=v*n})', 'out[0]', '1', '2'],
    [
      'const fill=(target,list,f)=>{for(const v of list)target.push(f(v));return target};',
      'const out=[];const v=fill(out,[1,2],x=>x*n).join()',
      'v',
      '1,2',
      '2,4',
    ],
    // The helper keeps the answer, or answers only once.
    [last, 'const v=save(()=>n*2)', 'v', '2', '4'],
    [cached, 'const v=cached("a",()=>n*2)', 'v', '2', '4'],
    // Setup runs a function that the helper has stored.
    [
      'const all=[];const add=f=>{all[0]=f};',
      'add(()=>n*2);const v=all.map(f=>f()).join()',
      'v',
      '2',
      '4',
    ],
    ['const all=[];const add=f=>{all[0]=()=>f()};', 'add(()=>n*2);const v=all[0]()', 'v', '2', '4'],
    ['const box={f:()=>0};const add=f=>{box.f=f};', 'add(()=>n*2);const v=box.f()', 'v', '2', '4'],
    // A later statement replaces what the function has read.
    [
      '',
      'const box={get:()=>n*2,read(){return this.get()}};const v=box.read();box.get=()=>0',
      'v',
      '2',
      '4',
    ],
  ])
    await assertStale('FICT-R006', [declarations, setup, view, before, after])
})

test('a helper may be called with plain and with reactive arguments', async () => {
  const pick = 'const pick=(l,f)=>{const o=[];for(const r of l)if(f(r))o.push(r);return o};'
  const by = 'const by=(l,k)=>{const o={};for(const r of l)(o[k(r)]??=[]).push(r);return o};'
  const build = 'const build=l=>{const o={all:[]};for(const x of l)o.all.push(x);return o};'
  const map = 'const map=(l,f)=>{const o=[];l.forEach(x=>{o.push(f(x))});return o.reverse()};'
  const sum = 'const sum=(l,f)=>{let t=0;for(const x of l)t+=f(x);return t};'
  const list = 'const list=(l,o)=>{const {to}={to:x=>x,...o};return l.map(x=>to(x)).join()};'
  for (const row of [
    [
      pick,
      'const all=pick([1,2,3],r=>r>1);const some=pick(all,r=>r>n)',
      'all.join()+"|"+some.join()',
      '2,3|2,3',
      '2,3|3',
    ],
    [
      by,
      'const plain=by([1,2],r=>r%2);const live=by([1,2,3],r=>r>n)',
      'Object.keys(plain).join()+"|"+live.true.length',
      '0,1|2',
      '0,1|1',
    ],
    [
      build,
      'const plain=build([3]);const live=build([1,2].map(x=>x*n))',
      'plain.all.join()+"|"+live.all.join()',
      '3|1,2',
      '3|2,4',
    ],
    [
      map,
      'const plain=map([1,2],x=>x+1);const live=map([1,2],x=>x+n);const again=map(plain,x=>x)',
      '[plain,live,again].join("|")',
      '3,2|3,2|2,3',
      '3,2|4,3|2,3',
    ],
    [
      sum,
      'const plain=sum([1,2],x=>x);const live=sum([1,2],x=>x*n)',
      'plain+"|"+live',
      '3|3',
      '3|6',
    ],
    [
      list,
      'const plain=list([1]);const live=list([1],{to:x=>x+n})',
      'plain+"|"+live',
      '1|2',
      '1|3',
    ],
    // The helper answers with a function, and another local function calls it.
    [
      'const make=read=>{if(read()>5)lib.keep(0);return ()=>read()*2};',
      'const get=make(()=>n);const call=()=>get();const v=call()+1',
      'v',
      '3',
      '5',
    ],
  ])
    await assertLive(row)
})

test('setup may not read back what an object, a class or another name keeps', async () => {
  const body = 'add(f){this.l.push(f)}SEP all(){return this.l.map(f=>f()).join()}'
  const members = body.replace('SEP', ',')
  const methods = body.replace('SEP', '')
  const read = 'reg.add(()=>n*2);const v=reg.all()'
  const box = 'const box={v:0,set(x){this.v=x},read(){return this.v},get now(){return this.v}};'
  for (const row of [
    // Setup runs once what it has stored before.
    [`const reg={l:[],${members}};`, read, 'v', '2', '4'],
    [`const reg={l:[],${members.replaceAll('this', 'reg')}};`, read, 'v', '2', '4'],
    [`const make=()=>({l:[],${members}});const reg=make();`, read, 'v', '2', '4'],
    [`class Reg{l=[];${methods}}const reg=new Reg();`, read, 'v', '2', '4'],
    [
      `class Reg{static l=[];${methods.replace('add', 'static add').replace('all', 'static all')}}const reg=Reg;`,
      read,
      'v',
      '2',
      '4',
    ],
    [
      `class Reg{l=[];${methods.replace('push(f)', 'push(g)').replace('{this', '{const g=f;this')}}const reg=new Reg();`,
      read,
      'v',
      '2',
      '4',
    ],
    // Methods and getters read the value through `this`.
    [box, 'box.set(n)', 'box.read()', '1', '2'],
    [box, 'box.set(n)', 'box.now', '1', '2'],
    // The container is new, but setup keeps it under another name.
    [
      'const fill=(rows,l)=>{for(const row of rows){const own=row.own=[];for(const x of l)own.push(x)}};',
      'const rows=[{own:[]}];fill(rows,[n])',
      'rows[0].own.join()',
      '1',
      '2',
    ],
    [
      '',
      'let out=[];const fill=l=>{const own=out=[];for(const x of l)own.push(x)};fill([n])',
      'out.join()',
      '1',
      '2',
    ],
    // The options reach the helper through a spread.
    [
      'const index=(l,{key,to})=>{const o={};for(const x of l)o[key(x)]=to(x);return o[2]};',
      'const base={key:x=>x,to:x=>x*n};const v=index([1],{...base,key:x=>x+1})',
      'v',
      '1',
      '2',
    ],
  ])
    await assertStale('FICT-R006', row)
  // Listeners only act, so there is nothing to keep up to date.
  await assertLive([
    'const bus={l:[],on(f){this.l.push(f)},emit(){this.l.forEach(f=>f())}};',
    'bus.on(()=>{lib.keep(n)});bus.emit()',
    'n',
    '1',
    '2',
  ])
})

test('a derived declaration that only cleanup code reads never runs', async () => {
  const app = (setup, view = '<p/>') =>
    `export function App({delay,id,url}){${setup};return ${view}}`
  const timer = 'const timer=setInterval(()=>save(),delay)'
  const socket = 'const socket=new WebSocket(url)'
  for (const code of [
    app(`${timer};onDestroy(()=>clearInterval(timer))`),
    app(`${timer};$effect(()=>()=>clearInterval(timer))`),
    app(`${timer};onMount(()=>()=>clearInterval(timer))`),
    app(`${timer};const own={timer};onDestroy(()=>clearInterval(own.timer))`),
    app('const stop=subscribe(id);onDestroy(stop)'),
    app('const stop=subscribe(id);onDestroy(()=>{stop()})'),
    app('const stop=subscribe(id)'),
    app(socket, '<button onClick={()=>socket.send("x")}/>'),
  ])
    assert.deepEqual(verdict(code), ['FICT-M003'], code)
  for (const code of [
    // Setup, an effect or the view runs the initializer.
    app(`${timer};save(timer);onDestroy(()=>clearInterval(timer))`),
    app(`${socket};socket.onmessage=()=>save();onDestroy(()=>socket.close())`),
    app('$effect(()=>{const timer=setInterval(()=>save(),delay);return ()=>clearInterval(timer)})'),
    app('const stop=subscribe(untrack(()=>id));onDestroy(stop)'),
    // A handler computes the value that it needs.
    app('const row=groupBy(id)', '<button onClick={()=>save(row)}/>'),
    app('const key="row:"+id;onDestroy(()=>{save(key)})'),
    app('const key=id.trim();onDestroy(()=>localStorage.removeItem(key))'),
    app('const unused=id*2'),
  ])
    assert.deepEqual(verdict(code), [], code)
  // Without the check the timer does not start, but the cleanup code would release it.
  const source = `import {$state,onDestroy,render} from 'fict';let log=[];
    const start=ms=>{log.push('start '+ms);return ()=>{log.push('stop')}};
    function Clock({ms}){SETUP;return <p>{ms}</p>}
    let stop;export function mount(host){stop=render(()=><Clock ms={5}/>,host);return ()=>{}}
    export function unmount(){stop()}
    export function observe(){return log.join()}`
  const started = async setup => {
    const { code } = transform(source.replace('SETUP', setup), { strictGuarantee: false })
    const steps = [
      { kind: 'record', label: 'mounted' },
      { kind: 'call', exportName: 'unmount' },
      { kind: 'record', label: 'removed' },
    ]
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps,
    })
    return trace.map(row => row.value)
  }
  assert.deepEqual(await started('const end=start(ms);onDestroy(()=>end())'), ['', 'start 5,stop'])
  assert.deepEqual(await started('const label="ms:"+ms;onDestroy(()=>{log.push(label)})'), [
    '',
    'ms:5',
  ])
})

test('a one-time value cannot decide what a statement assigns', async () => {
  for (const setup of [
    'const first=lib.call(()=>n);let size="one";if(first>1)size="many"',
    'const {v}=lib.call(()=>({v:n}));let size="one";if(v>1)size="many"',
    'const {v}=lib.call(()=>({v:n}));const size=v>1?"many":"one"',
  ])
    await assertStale('FICT-R006', ['', setup, 'size', 'one', 'many'])
})

test('a statement that only assigns locals runs again for JSX, closures and effects', async () => {
  for (const row of [
    ['', 'let label="one";if(n>1)label="many"', 'label', 'one', 'many'],
    ['', 'let label="one";if(n>1){const next=n*2;label="x"+next}', 'label', 'one', 'x4'],
    [
      '',
      'let label;if(n>1){label="many"}else if(n===1){label="one"}else{label="none"}',
      'label',
      'one',
      'many',
    ],
    [
      '',
      'let label="";switch(n){case 1:label="one";break;default:label="many"}',
      'label',
      'one',
      'many',
    ],
    ['', 'let total=0;for(let i=1;i<=n;i++)total+=i', 'total', '1', '3'],
    ['', 'let total=0;for(const x of [1,2,3]){if(x>n)break;total+=x}', 'total', '1', '3'],
    ['', 'let i=0;while(i<n)i++', 'i', '1', '2'],
    [
      '',
      'let v=0;outer:for(let i=0;i<=n;i++){for(let j=0;j<=n;j++){if(j>i)continue outer;v+=j}}',
      'v',
      '1',
      '4',
    ],
    ['', 'let v="";pick:switch(n){case 1:v="one";break pick;default:v="many"}', 'v', 'one', 'many'],
    ['', 'let v="many";pick:if(n<3){if(n>1)break pick;v="one"}', 'v', 'one', 'many'],
    [
      'function usePairs(get){let v=0;outer:for(const i of [1,2]){if(i>get())break outer;v+=i}return {v:()=>v}}',
      'const h=usePairs(()=>n)',
      'h.v()',
      '1',
      '3',
    ],
    ['', 'const limit=()=>n;let i=0;while(i<limit())i++', 'i', '1', '2'],
    ['', 'const add=x=>x+n;let v=add(3);if(v>3)v++', 'v', '5', '6'],
    [
      'const View=p=>{if(p.x>5)return null;let label="one";if(p.x>1)label="many";return <b>{label}</b>};',
      '',
      '<View x={n}/>',
      'one',
      'many',
    ],
    ['', 'let a=0,b=0;if(n>1){a=n;b=n*2}', '<i title={a}>{b}</i>', '0', '4'],
    ['', 'let label="one";if(n>1)label="many";const read=()=>label', 'read()', 'one', 'many'],
    [
      '',
      'let seen=$state("");let label="one";if(n>1)label="many";$effect(()=>{seen=label})',
      'seen',
      'one',
      'many',
    ],
    [
      'const View=p=>{let label="one";if(p.x>1)label="many";return <b>{label}</b>};',
      '',
      '<View x={n}/>',
      'one',
      'many',
    ],
    [
      'function useLabel(get){let label="one";if(get()>1)label="many";return {get label(){return label}}}',
      'const h=useLabel(()=>n)',
      'h.label',
      'one',
      'many',
    ],
    [
      'function useSum(get){let sum=0;for(let i=1;i<=get();i++)sum+=i;return {sum:()=>sum}}',
      'const h=useSum(()=>n)',
      'h.sum()',
      '1',
      '3',
    ],
  ])
    await assertLive(row)
  const label = 'let label="one";if(n>1)label="many";'
  for (const program of [
    ['', `${label}const text=$memo(()=>label+"!")`, 'text', 'one!', 'many!'],
    ['', `${label}$effect(()=>{document.title=label})`, 'label', 'one', 'many'],
  ]) {
    await assertLive(program)
    // The callback has a reactive dependency.
    assert.deepEqual(transform(moduleOf(...program)).diagnostics, [], program[1])
  }
})

test('components update when such a statement assigns only constants', async () => {
  const card = 'const Card=props=><b>{props.head}{props.children}</b>;'
  const setups = [
    "let v='one';if(n>1)v='many'",
    "let v;if(n>1)v='many';else v='one'",
    "let v;switch(n){case 1:v='one';break;default:v='many'}",
    "let v='';for(let i=0;i<n;i++)v=i?'many':'one'",
    "let v;try{v=n>1?'many':'one'}catch{v='none'}",
  ]
  const views = [
    '<Card head={v}/>',
    '<Card>{v}</Card>',
    '<Card {...{head:v}}/>',
    '<Card head={`${v}`}/>',
  ]
  for (const setup of setups)
    for (const view of views) await assertLive([card, setup, view, 'one', 'many'])
})

test('a loop follows the functions that its head calls', async () => {
  const seen = 'const seen=()=>[1,2,3].slice(0,n);'
  for (const program of [
    ['', `${seen}let v=0;for(const x of seen())v+=x`, 'v', '1', '3'],
    ['', "const end=()=>n;let v='';for(let i=0;i<end();i++)v+=i", 'v', '0', '01'],
    ['', "const end=()=>n;let v='',i=0;while(i<end()){v+=i;i++}", 'v', '0', '01'],
    ['', "const seen=()=>n>1?{b:1}:{a:1};let v='';for(const x in seen())v+=x", 'v', 'a', 'b'],
    ['', 'const fixed=()=>[1,2];let v=0;for(const x of fixed())v+=x;const k=v', 'k*n', '3', '6'],
  ])
    await assertLive(program)
  for (const program of [
    ['', `${seen}const rows=[];for(const x of seen())rows.push(<i>{x}</i>)`, 'rows', '1', '12'],
    ['', `${seen}let v=0;for(const x of seen())v+=x;const k=v`, 'k', '1', '3'],
    ['', "const end=()=>n;let v='';for(let i=0;i<end();i++)v+=i;const k=v", 'k', '0', '01'],
    ['', "const end=()=>n;let v='',i=0;do{v+=i;i++}while(i<end());const k=v", 'k', '0', '01'],
  ])
    await assertStale('FICT-R006', program)
})

test('cleanup code and listeners may read what such a statement assigned', async () => {
  const size = 'let size="one";if(n>1)size="many"'
  for (const use of [
    'onDestroy(()=>{lib.keep(size)})',
    'onMount(()=>{lib.keep(size)})',
    'onMount(()=>()=>{lib.keep(size)})',
    '$effect(()=>()=>{lib.keep(size)})',
    'const stop=()=>{lib.keep(size)};$effect(()=>stop)',
    'const save=()=>{lib.keep(size)};window.addEventListener("focus",save);onDestroy(()=>window.removeEventListener("focus",save))',
    'const timer=setInterval(()=>{lib.keep(size)},1e6);onDestroy(()=>clearInterval(timer))',
  ])
    await assertLive(['', `${size};${use}`, 'size', 'one', 'many'])
  for (const use of ['setTimeout(()=>save(size))', 'Promise.resolve().then(()=>save(size))'])
    assert.deepEqual(
      verdict(
        `export function App(){let n=$state(1);${size};$effect(()=>{${use}});return <p onClick={()=>n++}/>}`,
      ),
      ['FICT-R006'],
      use,
    )
})

test('a statement that does more, or whose locals setup reads, is rejected', async () => {
  for (const row of [
    ['', 'let label="one";if(n>1)label="many";const text=label+"!"', 'text', 'one!', 'many!'],
    ['', 'let a=0;if(n>1)a=5;let b="small";if(a>3)b="big"', 'b', 'small', 'big'],
    ['', 'const seen=[];if(n>1)seen.push("many")', 'seen.join()', '', 'many'],
    ['', 'let total=0;[1,2].forEach(x=>{total+=x*n})', 'total', '3', '6'],
    ['', 'var label="one";if(n>1)label="many"', 'label', 'one', 'many'],
    ['', 'let label="one";n>1&&(label="many")', 'label', 'one', 'many'],
    ['', 'let v;pick:{if(n>1){v="many";break pick}v="one"}', 'v', 'one', 'many'],
    [
      '',
      'function total(){return n*2}const t=total();let label="";label=t+"!"',
      'label',
      '2!',
      '4!',
    ],
    [
      'function useTotal(){const c=$state(1);bump=()=>{c(2)};return {total:()=>c*2}}',
      'const {total}=useTotal();const t=total()',
      't',
      '2',
      '4',
    ],
  ])
    await assertStale('FICT-R006', row)
})

test('a statement runs again when the state decides which error it handles', async () => {
  const text = 'let text=$state("1");bump=()=>{text="{"};'
  const parse = 'let v;try{v=JSON.parse(text)}catch{v="bad"}'
  for (const row of [
    ['', text + parse, 'v', '1', 'bad'],
    [
      '',
      'let v="";try{if(n>1)throw new Error("x"+n);v="ok"}catch(e){v=e.message}',
      'v',
      'ok',
      'x2',
    ],
    ['', 'let v="",w=0;try{v="a"+n}finally{w=n}', 'v+w', 'a11', 'a22'],
    ['', 'let v="";if(n>1){try{v=JSON.parse("{")}catch{v="bad"}}', 'v', '', 'bad'],
    ['', 'let v=0;for(let i=1;i<=n;i++){try{v+=i}catch{v=-1}}', 'v', '1', '3'],
    // The condition never changes, but the value that it selects does.
    ['', 'let v="a";if(lib)v="b"+n', 'v', 'b1', 'b2'],
  ])
    await assertLive(row)
  for (const row of [
    ['', text + parse + ';const shown=v+"!"', 'shown', '1!', 'bad!'],
    ['', 'let v="a";if(lib)v="b"+n;const shown=v+"!"', 'shown', 'b1!', 'b2!'],
  ])
    await assertStale('FICT-R006', row)
  // This handler does more than assign locals, so nothing runs it when `text` changes.
  const logs = 'let v="ok";try{JSON.parse(text)}catch{v="bad";save(text)}'
  assert.deepEqual(verdict(`export function A(p){const text=p.text;${logs};return <p>{v}</p>}`), [
    'FICT-R006',
  ])
})

test('a function that setup calls once cannot choose or repeat a change of a local', async () => {
  for (const row of [
    ['', 'let label="one";const pick=()=>{if(n>1)label="many"};pick()', 'label', 'one', 'many'],
    [
      '',
      'let label="one";const pick=()=>{if(n<2)return;label="many"};pick()',
      'label',
      'one',
      'many',
    ],
    ['', 'let hits=0;[1,2].forEach(x=>{if(x<=n)hits++})', 'hits', '1', '2'],
    ['', 'const o={v:0,f(){if(n>1)this.v=5}};o.f()', 'o.v', '0', '5'],
    // The call reads state, so it runs again and continues with what the first run left.
    ['', 'let hits=0;const track=x=>{hits++};track(n)', 'hits+":"+n', '1:1', '1:2'],
    ['', 'const o={hits:0,track(x){this.hits++}};o.track(n)', 'o.hits+":"+n', '1:1', '1:2'],
    [
      '',
      'const seen=[];const track=x=>{const one=1;seen.push(one)};track(n)',
      'seen.length+":"+n',
      '1:1',
      '1:2',
    ],
  ])
    await assertStale('FICT-R006', row)
  for (const row of [
    [
      '',
      'const pick=()=>{let label="one";if(n>1)label="many";return label}',
      'pick()',
      'one',
      'many',
    ],
    ['', 'let hits=0;const track=x=>{hits=0;hits+=2};track(n)', 'hits+":"+n', '2:1', '2:2'],
    ['', 'let hits=0;const track=x=>{hits++};track(untrack(()=>n))', 'hits+":"+n', '1:1', '1:2'],
    ['', 'let hits=0;const track=x=>{hits++};track(n)', 'n', '1', '2'],
    // A helper that only edits one local container runs once.
    ['', 'const seen=[];const track=x=>{seen.push(1)};track(n)', 'seen.length+":"+n', '1:1', '1:2'],
    [
      '',
      'const seen=new Set();const track=x=>{seen.add(1)};track(n)',
      'seen.size+":"+n',
      '1:1',
      '1:2',
    ],
  ])
    await assertLive(row)
})

test('a statement that runs again may not undo a change that setup makes after it', async () => {
  const keep = 'const track=x=>{const seven=7;'
  for (const row of [
    [
      '',
      'let v=0;const track=x=>{v=7};track(n);v=2;const read=()=>v',
      'read()+":"+n',
      '2:1',
      '2:2',
    ],
    ['', `const s=new Set();${keep}s.add(seven)};track(n);s.clear()`, 's.size+":"+n', '0:1', '0:2'],
    [
      '',
      `const o={v:0};${keep}Object.assign(o,{v:seven})};track(n);o.v=2`,
      'o.v+":"+n',
      '2:1',
      '2:2',
    ],
    ['', 'const o={v:0};o.v=n;o.v=9', 'JSON.stringify(o)+n', '{"v":9}1', '{"v":9}2'],
  ])
    await assertStale('FICT-R006', row)
  for (const row of [
    ['', 'let v=0;const track=x=>{v=7};track(n);v=2', 'v+":"+n', '2:1', '2:2'],
    ['', 'let v=0;const track=x=>{v=7};v=2;track(n)', 'v+":"+n', '7:1', '7:2'],
    ['', 'const o={v:0};const track=x=>{o.v=7};track(n);o.v=2', 'o.v+":"+n', '2:1', '2:2'],
    ['', 'const o={v:0};o.v=n;o.v=9', 'o.v+":"+n', '9:1', '9:2'],
  ])
    await assertLive(row)
})

test('a local loses its reactive initial value when setup replaces it', async () => {
  for (const row of [['', 'let v=Math.max(n+1,2);v=4;if(v>3)v=v*2+n', 'v', '9', '10']])
    await assertStale('FICT-R006', row)
  for (const row of [
    ['', 'let v=Math.max(n+1,2);v=4;if(v>3)v=9', 'v+":"+n', '9:1', '9:2'],
    ['', 'let v=Math.max(n+1,2);v=2;const w=v+n', 'w', '3', '4'],
    ['', 'let v=Math.max(n+1,2);v=2;let w=0;for(let i=0;i<v;i++)w+=n', 'w', '2', '4'],
  ])
    await assertLive(row)
})

test('an object that setup fills with a reactive value goes stale as a whole', async () => {
  const view = 'const View=p=><b>{p.o.v}</b>;const Pair=p=><b>{p.v}</b>;'
  const fill = 'const o={v:0,w:7};o.v=n'
  for (const [setup, output, before = '1', after = '2'] of [
    [fill, '<View o={o}/>'],
    [fill, '<Pair {...o}/>'],
    [fill, 'JSON.stringify(o)', '{"v":1,"w":7}', '{"v":2,"w":7}'],
    [fill + ';const m={...o}', '<View o={m}/>'],
    [fill + ';const m=$memo(()=>Object.values(o).join())', 'm', '1,7', '2,7'],
  ])
    await assertStale('FICT-R006', [view, setup, output, before, after])
  for (const [setup, output, before = '1', after = '2'] of [
    ['const o={v:n,w:7}', '<View o={o}/>'],
    [fill, 'o.w+n', '8', '9'],
    [fill + ';const m={...o,v:5}', '<View o={m}/>', '5', '5'],
    ['const o={v:0};o.v=untrack(()=>n)', '<View o={o}/>', '1', '1'],
    [fill, '<button onClick={()=>lib.keep(o)}>{n}</button>'],
  ])
    await assertLive([view, setup, output, before, after])
})

test('setup may collect JSX and single values in arrays that keep their size', async () => {
  for (const row of [
    [
      'const Star=p=><i>{p.on?"*":"-"}</i>;',
      'const stars=[];for(let i=0;i<3;i++)stars.push(<Star on={i<n}/>)',
      'stars',
      '*--',
      '**-',
    ],
    ['', 'const cells=[];for(const x of [1,2])cells.push(<i>{x*n}</i>)', 'cells', '12', '24'],
    ['', 'const rows=[];rows.push(n);rows.push(3)', 'rows.length+n', '3', '4'],
  ])
    await assertLive(row)
  await assertStale('FICT-R006', ['', 'const rows=[];rows.push(n)', 'rows.join()', '1', '2'])
})

test('a portal needs a target that stays the same, in both of its signatures', () => {
  const portal = body =>
    verdict(`import {createPortal,createElement} from 'fict/internal';
      export function A(){let n=$state(1);let host=$state(document.body);
        ${body};return <p onClick={()=>{n++;host=document.head}}>{n}</p>}`)
  assert.deepEqual(portal('createPortal(document.body,()=><b>{n}</b>,createElement)'), [])
  assert.deepEqual(portal('createPortal(<b>{n}</b>,document.body)'), [])
  assert.deepEqual(portal('createPortal(host,()=><b>{n}</b>,createElement)'), ['FICT-S002'])
  assert.deepEqual(portal('createPortal(<b>{n}</b>,host)'), ['FICT-S002'])
})

test('type facts of the bundler prove primitive receivers', () => {
  const head = "import {$state} from 'fict';import {next} from './other';"
  const component =
    head + "export function A(){let t=$state('');return <b onClick={()=>{t=next()}}>"
  const code = component + '{t.shout()}</b>}'
  const spans = [[component.length + 1, component.length + 2]]
  // `shout` is no built-in name, so only the type tells that it cannot change the state.
  assert.deepEqual(errors(transform(code)), ['FICT-M'])
  assert.deepEqual(transform(code, { primitiveValueSpans: spans }).diagnostics, [])
  // A span that names no expression of the module proves nothing.
  assert.deepEqual(errors(transform(code, { primitiveValueSpans: [[0, 6]] })), ['FICT-M'])
})

test('the examples of the cookbook stay live', async () => {
  const cookbook = readFileSync(
    new URL('../docs/strict-guarantee-cookbook.md', import.meta.url),
    'utf8',
  )
  const external = 'const externalFormat=v=>`#${typeof v==="function"?v():v}`;'
  for (const [name, component, action, expected] of [
    ['live-helper', 'LiveExample', 'root.querySelector("button").click()', ['#1', '#2']],
    ['closure-helper', 'ClosureExample', 'root.querySelector("button").click()', ['#1', '#2']],
    ['hook-getter', 'HookExample', 'root.querySelector("button").click()', ['2', '4']],
    [
      'native-rest',
      'RestExample',
      `const input=root.querySelector("input");input.value="Bo";
       input.dispatchEvent(new root.ownerDocument.defaultView.Event("input",{bubbles:true}))`,
      ['Name:Ada', 'Name:Bo!'],
    ],
  ]) {
    const example = cookbook.match(
      new RegExp(
        `<!-- strict-example: ${name} -->\\s*\`\`\`tsx\\n([\\s\\S]*?)\\n\`\`\`\\s*<!-- /strict`,
      ),
    )?.[1]
    assert.ok(example, `missing cookbook example ${name}`)
    const module = example
      .replace(/^import .* from 'external'$/m, external)
      // The suffix shows that the input receives the new state.
      .replace('event.target.value', 'event.target.value+"!"')
    const result = transform(`${module}
      import {render} from 'fict';
      let root;export const update=()=>{${action}};
      export function mount(host){root=host;return render(()=><${component}/>,host)}
      export function observe(){
        const input=root.querySelector("input");
        return input?root.textContent+":"+input.value:root.textContent
      }`)
    assert.deepEqual(errors(result), [], `${name} ${JSON.stringify(result.diagnostics)}`)
    assert.deepEqual(await run(result.code), expected, name)
  }
})
