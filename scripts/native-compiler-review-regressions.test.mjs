import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'
import { executeCommonJsAsync } from './lib/compiler-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const nativePath = require.resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
)
const native = require(nativePath)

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
  const source = `import {$state,$effect,$memo,$async,render,untrack} from 'fict';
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

test('C35 transparent macro expressions retain direct placement', async () => {
  for (const init of [
    '($state(0))',
    '$state(0) as number',
    '$state(0) satisfies number',
    '$state(0)!',
  ]) {
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=' +
              init +
              '; const v=($async(()=>n+1)); ($effect(()=>{void n})); return <button onClick={()=>n++}>{v}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['1', '2'],
      )
  }
  assert.ok(
    transform(
      'import {$state} from "fict"; export function App(){const n=String($state(0));return <i>{n}</i>}',
    ).diagnostics.some(d => d.code === 'FICT-PLACEMENT-STATE-TARGET'),
  )
})

test('C35 wrapped effects run with the same write policy as direct effects', async () => {
  for (const [open, close] of [
    ['', ''],
    ['(', ')'],
  ]) {
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            declarations: 'const out={current:-1};',
            body:
              'let n=$state(0);' +
              open +
              '$effect(()=>{out.current=n})' +
              close +
              ';return <button onClick={()=>n++}>{n}</button>',
            observe: 'out.current',
            steps: [record, click, record],
          },
          fine,
        ),
        [0, 1],
      )
    const result = transform(
      'import {$state,$effect} from "fict";function App(){let n=$state(0);let seen=n;' +
        open +
        '$effect(()=>{seen=n})' +
        close +
        ';return <i>{n}</i>}',
    )
    assert.deepEqual(
      result.diagnostics.map(d => d.code),
      ['FICT-R-ALIAS-WRITE'],
    )
    // A module local that only stores the value is not an alias declared from state.
    const stored = transform(
      'import {$state,$effect} from "fict";let seen;function App(){let n=$state(0);' +
        open +
        '$effect(()=>{seen=n})' +
        close +
        ';return <i>{n}</i>}',
    )
    assert.deepEqual(
      stored.diagnostics.map(d => d.code),
      [],
    )
  }
})

test('C04 boolean shorthand matches explicit booleans on string-valued attributes', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'return <div><i aria-hidden data-selected draggable/><b aria-hidden={true}/><input disabled/></div>',
          observe:
            '[root.querySelector("i").getAttribute("aria-hidden"),root.querySelector("i").dataset.selected,root.querySelector("i").draggable,root.querySelector("b").getAttribute("aria-hidden"),root.querySelector("input").disabled]',
        },
        fine,
      ),
      [['true', 'true', true, 'true', true]],
    )
})

test('C24 HTML aliases use the reflected attribute names', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'let n=$state(0);return <div><button onClick={()=>n++}/><meta httpEquiv={n?"second":"first"}/><form acceptCharset="UTF-8"/></div>',
          observe:
            '[root.querySelector("meta").getAttribute("http-equiv"),root.querySelector("form").getAttribute("accept-charset")]',
          steps: [record, click, record],
        },
        fine,
      ),
      [
        ['first', 'UTF-8'],
        ['second', 'UTF-8'],
      ],
    )
})

test('C03 nested row collections retain their own map method', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: `let rows=$state([{id:1,group:{map(cb){return [cb(7)]}}}]);
    return <div>{rows.map(row=><li key={row.id}>{row.group.map(v=><i key={v}>{v}</i>)}</li>)}</div>`,
        },
        fine,
      ),
      ['7'],
    )
})

test('C03 nested Array rows keep their DOM through immutable row updates', async () => {
  const declarations = `import {$store} from 'fict';
    let first;
    export function mark(){first=root.querySelector('input[data-k="a"]');first.value='draft'}`
  const observe = `(()=>{const now=root.querySelector('input[data-k="a"]');return [root.querySelectorAll('input').length,now===first,now.value].join()})()`
  for (const body of [
    `let groups=$state<{id:number;items:string[]}[]>([{id:1,items:['a','b']}]);
    return <main><button onClick={()=>groups=[{id:1,items:['a','b','c']}]}>x</button><ul>{groups.map(g=><li key={g.id}>{g.items.map(i=><input key={i} data-k={i}/>)}</li>)}</ul></main>`,
    `const store=$store({groups:[{id:1,items:[{id:'a'},{id:'b'}]}]});
    return <main><button onClick={()=>store.groups[0].items.push({id:'c'})}>x</button><ul>{store.groups.map(g=><li key={g.id}>{g.items.map(i=><input key={i.id} data-k={i.id}/>)}</li>)}</ul></main>`,
    `let rows=$state([{id:1,cells:[{id:'a'},{id:'b'}]}]);
    return <main><button onClick={()=>rows=rows.map(r=>({...r,cells:[...r.cells,{id:'c'}]}))}>x</button><table><tbody>{rows.map(r=><tr key={r.id}>{r.cells.map(c=><td key={c.id}><input data-k={c.id}/></td>)}</tr>)}</tbody></table></main>`,
  ])
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            declarations,
            body,
            observe,
            steps: [{ kind: 'call', exportName: 'mark' }, click, record],
          },
          fine,
        ),
        ['3,true,draft'],
      )
})

test('C03 nested row receivers dispatch to their own map at runtime', async () => {
  const declarations = `const custom=vals=>({map(fn){return vals.map(v=>fn(v*10))}});
    class Doubling extends Array{map(fn){return Array.from(this,v=>fn(v*2))}}
    const own=Object.assign([1,2],{map(fn){return [fn(9)]}});`
  const shapes = `const rows=$state([{id:1,g:Doubling.from([1,2])},{id:2,g:own},{id:3,g:{map(fn){return [fn(1),'sep',fn(2)]}}}]);
    return <div>{rows.map(r=><p key={r.id}>{r.g.map((v,i)=><i key={v}>{String(i)}:{v}</i>)}</p>)}</div>`
  const switching = `let rows=$state([{id:1,g:custom([1,2])}]);
    return <main><button id="n" onClick={()=>rows=[{id:1,g:[5,6]}]}>n</button><button id="c" onClick={()=>rows=[{id:1,g:custom([3])}]}>c</button><ul>{rows.map(r=><li key={r.id}>{r.g.map(v=><i key={v}>{v}</i>)}</li>)}</ul></main>`
  const toggle = selector => ({ kind: 'click', selector })
  for (const fine of [true, false]) {
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: shapes,
          observe: `Array.from(root.querySelectorAll('p'),p=>p.textContent).join('/')`,
        },
        fine,
      ),
      ['undefined:2undefined:4/undefined:9/undefined:1sepundefined:2'],
    )
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: switching,
          observe: `root.querySelector('ul').textContent+':'+root.querySelectorAll('i').length`,
          steps: [record, toggle('#n'), record, toggle('#c'), record, toggle('#n'), record],
        },
        fine,
      ),
      ['1020:2', '56:2', '30:1', '56:2'],
    )
  }
})

test('C33 keyed callback locals observe immutable row replacements', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'let firstRow;',
          observe:
            '[root.textContent, (firstRow??=root.querySelector("i")) === [...root.querySelectorAll("i")].find(el=>el.textContent.startsWith("A")||el.textContent.startsWith("D"))]',
          body: `let rows=$state([{id:1,x:'A'},{id:2,x:'B'}]);return <div><button onClick={()=>rows=[{id:2,x:'C'},{id:1,x:'D'}]}/>{rows.map((r,i)=>{const v=r.x;return <i key={r.id}>{v}:{i}</i>})}</div>`,
          steps: [record, click, record],
        },
        fine,
      ),
      [
        ['A:0B:1', true],
        ['C:0D:1', true],
      ],
    )
})

test('C34 component props observe the current keyed row index', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'function Item({r,i}){return <i>{r.x}:{i}</i>}',
          body: `let rows=$state([{id:1,x:'A'},{id:2,x:'B'}]);return <div><button onClick={()=>rows=[{id:2,x:'C'},{id:1,x:'D'}]}/>{rows.map((r,i)=><Item key={r.id} r={r} i={i}/>)}</div>`,
          steps: [record, click, record],
        },
        fine,
      ),
      ['A:0B:1', 'C:0D:1'],
    )
})

test('C07 controlled multiple selects apply replacement arrays to every matching option', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: `let v=$state(['a','c']);return <div><select value={v} multiple><option value="a">A</option><option value="b">B</option><option value="c">C</option></select><button onClick={()=>v=['b']}/></div>`,
          observe: 'Array.from(root.querySelector("select").selectedOptions,o=>o.value)',
          steps: [record, click, record],
        },
        fine,
      ),
      [['a', 'c'], ['b']],
    )
})

test('C08 default select values initialize options, preserve user choices and support reset', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: `return <form><select defaultValue="b"><option value="a">A</option><option value="b">B</option></select><button type="button" onClick={()=>{root.querySelector('select').value='a'}}/><input type="reset"/></form>`,
          observe: 'root.querySelector("select").value',
          steps: [record, click, record, { kind: 'click', selector: 'input' }, record],
        },
        fine,
      ),
      ['b', 'a', 'b'],
    )
})

test('C31 component function length preserves the first default parameter', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations:
            'function Child({v}={},x){return <i>{v}</i>} function Peer({v},x){return <i>{v}</i>}',
          body: 'return <div>{Child.length}:{Peer.length}</div>',
        },
        fine,
      ),
      ['0:2'],
    )
})

test('C29 direct nullish props throw without reading unused defaults', async () => {
  const declarations =
    'let calls=0;function Child({v=++calls}){return <i>ok</i>} function check(v){try{Child(v);return false}catch(e){return e instanceof TypeError}}'
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: 'return <div><Child/>{String(check(null))}:{String(check(undefined))}:{calls}</div>',
        },
        fine,
      ),
      ['oktrue:true:0'],
    )
})

test('C30 a defaulted getter is read once per access', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations:
            'let calls=0; const props={get v(){return ++calls}}; function Child({v=55}){return <i>{v}</i>}',
          body: 'return Child(props)',
        },
        fine,
      ),
      ['1'],
    )
})

test('C23 object-valued hook accessors support subsequent member projections', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'function useData(){const a=$state({rows:[{n:2}]});return a}',
          body: 'const a=useData();return <i>{a.rows[0].n}</i>',
        },
        fine,
      ),
      ['2'],
    )
})

test('C19 returning loops follow the public strict and migration control-flow policy', () => {
  const src = 'export function Child({n}){while(n===0)return <i>A</i>;return <b>B</b>}'
  for (const fineGrainedDom of [true, false])
    for (const strictGuarantee of [true, false]) {
      const r = transform(src, { fineGrainedDom, strictGuarantee })
      assert.ok(r.diagnostics.some(d => d.code === 'FICT-R006'))
      assert.equal(Boolean(r.code), !strictGuarantee)
      assert.ok(!r.diagnostics.some(d => d.code === 'FICT-OXC-EMIT-CONDITIONAL-RETURN'))
    }
})

test('C02 nested defaults read the current signal in inline events and component helpers', async () => {
  for (const fine of [true, false])
    for (const clickBody of [
      '[undefined].forEach((x=n)=>{n=x+1})',
      '(function({x=n}={}){n=x+1})()',
      'helper()',
    ]) {
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=$state(0);function helper(x=n){n=x+1}return <button onClick={()=>{' +
              clickBody +
              '}}>{n}</button>',
            steps: [record, click, record, click, record],
          },
          fine,
        ),
        ['0', '1', '2'],
      )
    }
})

test('C09 asserted signal assignment and update targets retain write semantics', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'let n=$state<number|undefined>(0);return <button onClick={()=>{n! = 3; (n as number) += 2; n!++}}>{n}</button>',
          steps: [record, click, record],
        },
        fine,
      ),
      ['0', '6'],
    )
})

function loadCommonJs(result, imports = {}) {
  assert.ok(result.code, JSON.stringify(result.diagnostics))
  const module = { exports: {} }
  Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    result.code,
  )(
    module.exports,
    id => (Object.hasOwn(imports, id) ? imports[id] : require(id)),
    module,
    import.meta.filename,
    import.meta.dirname,
  )
  return module.exports
}

test('C10 CommonJS expression and anonymous default getters resolve the declared binding', () => {
  for (const [src, expected] of [
    ['export default 42', 42],
    ['const __vite_ssr_export_default__=3;export default __vite_ssr_export_default__', 3],
    ['export default function(){return 7}', 7],
    ['export default class {static result=9}', 9],
  ]) {
    const value = loadCommonJs(transform(src, {}, { filename: 'test.cts' })).default
    assert.equal(typeof value === 'function' ? (value.result ?? value()) : value, expected)
  }
})

test('C11 JSX in a CommonJS script executes through module.exports', () => {
  const r = transform(
    'module.exports=function App(){return <i/>}',
    { fineGrainedDom: false },
    { filename: 'app.jsx' },
  )
  const App = loadCommonJs(r, { 'fict/internal': require('../packages/runtime/dist/internal.cjs') })
  assert.equal(App().type, 'i')
})

test('C13 imported template tags are unbound and namespace tags keep their receiver', () => {
  const dep = loadCommonJs(transform('export function tag(){return this===undefined}'))
  const src =
    'import {tag} from "dep";import * as ns from "dep"; export const values=[tag(),tag`x`,ns.tag`x`]'
  assert.deepEqual(loadCommonJs(transform(src), { dep }).values, [true, true, false])
})

test('C14 CommonJS emission preserves module this, arrow captures and method receivers', () => {
  const mod = loadCommonJs(
    transform('export const a=this,b=(()=>this)();export class C{ x=this;method(){return this} }'),
  )
  assert.equal(mod.a, undefined)
  assert.equal(mod.b, undefined)
  const c = new mod.C()
  assert.equal(c.x, c)
  assert.equal(c.method(), c)
})

test('C05 later native attributes keep ownership across updates', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'let n=$state(0);return <button title={n} title="last" class={n?"active":"idle"} className="base" onClick={()=>n++}/>',
          observe: '[root.firstChild.title,root.firstChild.className]',
          steps: [record, click, record],
        },
        fine,
      ),
      [
        ['last', 'base'],
        ['last', 'base'],
      ],
    )
})

test('C26 migration-mode children follow explicit and spread source order', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'return <div><i children="A" {...{children:"B"}}/><i children="C" {...{}}/><i {...{children:"X"}} children="Y"/></div>',
          options: { strictGuarantee: false },
        },
        fine,
      ),
      ['BCY'],
    )
})

test('C06 component arguments share reactive props across lexical arrows', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'function Child(p){return <i>{arguments[0].value}:{p.value}</i>}',
          body: 'let n=$state(0);return <div><button onClick={()=>n++}/><Child value={n}/></div>',
          steps: [record, click, record],
        },
        fine,
      ),
      ['0:0', '1:1'],
    )
})

function upstream(request, metadata, resolvedId = request) {
  return { request, resolvedId, fingerprint: resolvedId, status: 'resolved', metadata }
}
test('C32 module metadata describes actual snapshots and preserves manual accessor aliases', () => {
  const a = transform(
    'import {createSignal} from "fict/advanced";export const n=createSignal(2),alias=n',
  )
  const b = transform(
    'import {n} from "a";export const v=n, next=n+1;export {n}',
    {},
    { metadata: [upstream('a', a.moduleMetadata)] },
  )
  assert.equal(a.moduleMetadata.exports.alias, 'signal')
  assert.deepEqual(b.moduleMetadata.exports, { n: 'signal' })
  const aModule = loadCommonJs(a, {
    'fict/advanced': require('../packages/runtime/dist/advanced.cjs'),
  })
  const bModule = loadCommonJs(b, { a: aModule })
  const consumer = transform(
    'import {v,next} from "b";export const sum=v+next',
    {},
    { metadata: [upstream('b', b.moduleMetadata)] },
  )
  assert.equal(loadCommonJs(consumer, { b: bModule }).sum, 5)
})

test('C01 direct and destructured iteration targets write signals and preserve shadowing', async () => {
  for (const fine of [true, false])
    for (const [loop, last] of [
      ['for(n of [3,4]){}', 4],
      ['for(n in {x:1,y:2}){}', 'y'],
      ['for([n] of [[3],[4]]){}', 4],
      ['for({x:n} of [{x:5}]){}', 5],
    ]) {
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=$state(0);return <button onClick={()=>{' +
              loop +
              '; for(let n of [9]){void n}}}>{n}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['0', String(last)],
      )
    }
})

test('C25 a conditional choosing fresh arrays can use built-in map in strict mode', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body: 'let g=$state(false);return <button onClick={()=>g=!g}>{(g?[1]:[2]).map(x=><i key={x}>{x}</i>)}</button>',
          steps: [record, click, record],
        },
        fine,
      ),
      ['2', '1'],
    )
})

test('C12 CommonJS stars omit ambiguous exports and retain diamonds and explicit overrides', () => {
  const make = (src, deps = {}) => loadCommonJs(transform(src), deps)
  const a = make('export let x=1;export function inc(){x++}'),
    b = make('export const x=1')
  const alias = make('export {x} from "a"', { a })
  const star = (left, right) => make('export * from "left";export * from "right"', { left, right })
  const same = star(a, alias),
    amb = star(a, b)
  a.inc()
  assert.equal(same.x, 2)
  assert.ok(!('x' in amb))
  assert.ok(!('x' in star(amb, a)))
  const commonjs = { x: 3 }
  const fromRaw = source => make(source, { a: commonjs })
  assert.equal(star(fromRaw('export * from "a"'), fromRaw('export {x} from "a"')).x, 3)
  assert.equal(make('export * from "a";export * from "b";export {x} from "a"', { a, b }).x, 2)
})

test('C15 CommonJS exposes Node file locations and reports the ESM resolver boundary', () => {
  const r = loadCommonJs(
    transform('export const f=import.meta.filename,d=import.meta.dirname,u=import.meta.url'),
  )
  assert.deepEqual([r.f, r.d, r.u], [import.meta.filename, import.meta.dirname, import.meta.url])
  const unsupported = transform('export const entry=import.meta.resolve("package")')
  assert.ok(!unsupported.code)
  assert.ok(unsupported.diagnostics.some(d => d.code === 'FICT-CJS-IMPORT-META-RESOLVE'))
  const alias = loadCommonJs(transform('const m=import.meta;export const resolver=m["res"+"olve"]'))
  assert.throws(() => alias.resolver('./x'), /FICT-CJS-IMPORT-META-RESOLVE/)
})

test('C18 object and class getter reads in JSX observe captured state', async () => {
  for (const fine of [true, false])
    for (const reader of [
      'const r={get v(){return n}}',
      'class R{get v(){return n}};const r=new R()',
    ])
      assert.deepEqual(
        await renderCase(
          {
            body: 'let n=$state(0);' + reader + ';return <button onClick={()=>n++}>{r.v}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['0', '1'],
      )
})

test('C28 prop defaults retain parameter scope and initialize later defaults', async () => {
  for (const fine of [true, false])
    for (const shadow of ['const fallback=99', 'var fallback=99', 'function fallback(){return 99}'])
      assert.deepEqual(
        await renderCase(
          {
            declarations:
              'const fallback=7; function Child({v=fallback}, second=v){' +
              shadow +
              ';return <i>{v}/{typeof fallback==="function"?fallback():fallback}/{second}</i>}',
            body: 'return <Child/>',
          },
          fine,
        ),
        ['7/99/7'],
      )
})

test('C28 moved trailing defaults initialize overlapping body var bindings', async () => {
  for (const fine of [true, false]) {
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'function Child({v}, x=v){var x; return <i>{x}</i>}',
          body: 'return <Child v={7}/>',
        },
        fine,
      ),
      ['7'],
    )
  }
})

test('C20 metadata star resolution distinguishes a diamond from two independent equal bindings', () => {
  const provider = transform(
    'import {createSignal} from "fict/advanced";export const n=createSignal(2)',
  ).moduleMetadata
  const barrel = (source, metadata) => transform(source, {}, { metadata }).moduleMetadata
  const left = barrel('export * from "a"', [upstream('a', provider)]),
    right = barrel('export {n} from "alias"', [upstream('alias', provider, 'a')])
  const join = (a, b) =>
    barrel('export * from "l";export * from "r"', [upstream('l', a), upstream('r', b)])
  assert.equal(join(left, right).exports.n, 'signal')
  assert.equal(join(left, provider).exports.n, undefined)
  const again = barrel('export * from "a";export * from "a"', [upstream('a', provider)])
  assert.equal(again.exports.n, 'signal')
})

test('C21 immutable namespace aliases, destructured members, static keys and exported aliases preserve values', () => {
  const a = transform('import {createSignal} from "fict/advanced";export const n=createSignal(2)')
  const dep = loadCommonJs(a, { 'fict/advanced': require('../packages/runtime/dist/advanced.cjs') })
  const b = transform(
    'import * as ns from "a";const bag=ns,k="n";const {n:v}=bag;export {bag};export function run(){return [bag.n+1,v+1,ns[k]+1]}',
    {},
    { metadata: [upstream('a', a.moduleMetadata)] },
  )
  const out = loadCommonJs(b, { a: dep })
  assert.deepEqual(out.run(), [3, 3, 3])
  dep.n(3)
  assert.deepEqual(out.run(), [4, 4, 4])
  const c = transform(
    'import {bag} from "b";export const n=bag.n+1',
    {},
    { metadata: [upstream('b', b.moduleMetadata)] },
  )
  assert.equal(loadCommonJs(c, { b: out }).n, 4)
})

test('C16 reads executed inside synchronous callbacks, local functions and accessors invalidate derived values', async () => {
  for (const [setup, init, before, after] of [
    ['', '[1,2].filter(x=>x>n).length', '2', '1'],
    ['', '[1,2].map(x=>x+n).join(",")', '1,2', '2,3'],
    ['', '[1,2].reduce((sum,x)=>sum+x+n,0)', '3', '5'],
    ['const read=()=>n;', 'read()', '0', '1'],
    ['const obj={current(){return n},get value(){return n}};', 'obj.current()+obj.value', '0', '2'],
    ['function get(){return ()=>n}', 'get()()', '0', '1'],
  ]) {
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=$state(0);' +
              setup +
              'const total=' +
              init +
              ';return <button onClick={()=>n++}>{total}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        [before, after],
      )
  }
})

test('C17 direct control observes reads in local predicates and diagnoses effectful replay', async () => {
  for (const [setup, control] of [
    ['const read=()=>n;', 'if(read()===0)return <i>A</i>;return <b>B</b>'],
    ['const read=()=>n;', 'switch(read()){case 0:return <i>A</i>;default:return <b>B</b>}'],
    ['const obj={get value(){return n}};', 'if(obj.value===0)return <i>A</i>;return <b>B</b>'],
  ])
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            declarations: 'function Child({n}){' + setup + control + '}',
            body: 'let n=$state(0);return <div><button onClick={()=>n++}/><Child n={n}/></div>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['A', 'B'],
      )
  const rejected = transform(
    'function Child({n}){const read=()=>{log();return n};if(read())return <i/>;return <b/>}',
  )
  assert.ok(
    rejected.diagnostics.some(d => d.code === 'FICT-R006'),
    JSON.stringify(rejected.diagnostics),
  )
})

test('retained keyed components read the current memoized row local and index', async () => {
  for (const fine of [true, false]) {
    const result = await renderCase(
      {
        declarations: 'let first;function Item({label,i}){return <i>{label}:{i}</i>}',
        body: `let rows=$state([{id:1,x:'A'},{id:2,x:'B'}]);
        return <div><button onClick={()=>{rows=[{id:2,x:'C'},{id:1,x:'D'}]}}/>
          {rows.map((r,i)=>{const label=r.x;return <Item key={r.id} label={label} i={i}/>})}</div>`,
        observe:
          '[root.textContent, (first??=root.querySelector("i")) === [...root.querySelectorAll("i")].find(el=>/^[AD]/.test(el.textContent))]',
        steps: [record, click, record],
      },
      fine,
    )
    assert.deepEqual(result, [
      ['A:0B:1', true],
      ['C:0D:1', true],
    ])
  }
})

test('unproven store fields and memo results dispatch to the receiver map', async () => {
  const declarations = `import {$store} from 'fict';
    function collection(v){return {value:v,map(fn){return [fn(this.value)]}}}`
  const strict = transform(`import {$state} from 'fict';${declarations};
    function App(){let items=$state(collection(7));return <div>{items.map(x=><i key={x}>{x}</i>)}</div>}`)
  // The name is read-only in every built-in type, so an unknown receiver only gets a hint.
  assert.deepEqual(
    strict.diagnostics.map(d => [d.code, d.severity]),
    [['FICT-M', 'info']],
  )
  for (const [setup, receiver] of [
    ['const state=$store({items:collection(7)})', 'state.items'],
    ['const items=$memo(()=>collection(7))', 'items'],
    ['let items=$state(collection(7))', 'items'],
  ]) {
    for (const fine of [true, false]) {
      assert.deepEqual(
        await renderCase(
          {
            declarations,
            body: setup + ';return <div>{' + receiver + '.map(x=><i key={x}>{x}</i>)}</div>',
          },
          fine,
        ),
        ['7'],
      )
    }
  }
})

test('SVG title and style serialize live children as DOM nodes on the server', () => {
  const dependencies = {
    'fict/internal': require('../packages/runtime/dist/internal.cjs'),
    '@fictjs/ssr': require('../packages/ssr/dist/index.node.cjs'),
  }
  for (const fineGrainedDom of [true, false]) {
    const result = transform(
      `import {$state} from 'fict';import {renderToString} from '@fictjs/ssr';
      function App(){let n=$state(2);return <svg><title>{n}</title><style>{n}</style></svg>}
      export const html=()=>renderToString(()=> <App/>)`,
      { fineGrainedDom },
    )
    const html = loadCommonJs(result, dependencies).html()
    assert.doesNotMatch(html, /&lt;!----&gt;/)
    for (const tag of ['title', 'style'])
      assert.match(html.replace(/<!--[\s\S]*?-->/g, ''), new RegExp('<' + tag + '>2</' + tag + '>'))
  }
})

test('named and aliased resource arguments in hooks track store parameters', async () => {
  for (const fine of [true, false]) {
    for (const source of ['model', 'owner']) {
      const declarations = `import {$store} from 'fict';import {resource} from 'fict/plus';
        const seen=[];let reads=0;const config={get token(){return ++reads}};
        const api=resource({fetch:async(_,arg)=>{seen.push([arg.id,arg.initial,arg.token]);return arg.id}});
        function useEntry(model){const alias=model,owner=alias;const initial=owner.id;
          const input={id:${source}.id,initial,token:config.token};const args=input;return api.read(args)}`
      assert.deepEqual(
        await renderCase(
          {
            declarations,
            body: `const m=$store({id:'A'});const r=useEntry(m);
              return <button onClick={()=>{m.id='B'}}>{m.id}:{r.data}</button>`,
            observe: '[root.textContent,[...seen],reads]',
            steps: [record, click, record],
          },
          fine,
        ),
        [
          ['A:A', [['A', 'A', 1]], 1],
          [
            'B:B',
            [
              ['A', 'A', 1],
              ['B', 'A', 1],
            ],
            1,
          ],
        ],
      )
    }
  }
})

test('computed resource keys retain adjacent ordinary field snapshots', async () => {
  const declarations = `import {resource} from 'fict/plus';
    let reads=0;const config={get token(){return ++reads}};
    const api=resource({fetch:async(_,args)=>args.id+':'+args.token});`
  for (const fine of [true, false]) {
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: `let id=$state('A');const args={id:id+'!',token:config.token};
        const r=api.read(args);return <button onClick={()=>{id='B'}}>{r.data}</button>`,
          steps: [record, click, record],
        },
        fine,
      ),
      ['A!:1', 'B!:1'],
    )
  }
})

test('synchronous predicates observe object rows and default parameters at invocation', async () => {
  for (const fine of [true, false]) {
    for (const predicate of ['r=>r.x<n', '({x})=>x<n']) {
      const body = `let n=$state(0);const rows=[{x:0},{x:1}];const total=rows.filter(${predicate}).length;
        return <button onClick={()=>n++}>{n}:{total}</button>`
      assert.deepEqual(await renderCase({ body, steps: [record, click, record] }, fine), [
        '0:0',
        '1:1',
      ])
    }
    const declarations =
      'function Child({n}){const read=(a=n,b=a)=>b;if(read(undefined)===0)return <i>A</i>;return <b>B</b>}'
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: 'let n=$state(0);return <div><button onClick={()=>n++}/><Child n={n}/></div>',
          steps: [record, click, record],
        },
        fine,
      ),
      ['A', 'B'],
    )
  }
})

test('callback reads stay live for repeated row shapes and unseeded reductions', async () => {
  const values = Array.from({ length: 80 }, (_, index) => index)
  for (const [rows, expression, before, after] of [
    [values, 'rows.filter(x=>x<n).length', 0, 1],
    [values.map(x => ({ x })), 'rows.filter(r=>r.x<n).length', 0, 1],
    [[{}, { x: 0 }], 'rows.filter(r=>(r.x??2)<n).length', 0, 1],
    [[{ x: 0 }, { x: 1 }], 'rows.reduce((a,r)=>({x:a.x+r.x+n})).x', 1, 2],
    [[{ x: 1 }, { x: 3 }], 'rows.reduceRight((a,r)=>({x:a.x-r.x+n})).x', 2, 3],
  ]) {
    for (const fine of [true, false]) {
      const body =
        'let n=$state(0);const rows=' +
        JSON.stringify(rows) +
        ';const total=' +
        expression +
        ';return <button onClick={()=>n++}>{n}:{total}</button>'
      assert.deepEqual(await renderCase({ body, steps: [record, click, record] }, fine), [
        '0:' + before,
        '1:' + after,
      ])
    }
  }
})

test('named namespaces retain their selected metadata through aliases and destructuring', () => {
  const a = transform('import {createSignal} from "fict/advanced";export const n=createSignal(2)')
  const provider = loadCommonJs(a, {
    'fict/advanced': require('../packages/runtime/dist/advanced.cjs'),
  })
  const b = transform(
    'export * as ctx from "a";export const n=90',
    {},
    { metadata: [upstream('a', a.moduleMetadata)] },
  )
  const barrel = loadCommonJs(b, { a: provider })
  const c = transform(
    'import {ctx} from "b";const alias=ctx;const {n:count}=alias;export {alias};export const run=()=>[alias.n+1,count+1]',
    {},
    { metadata: [upstream('b', b.moduleMetadata)] },
  )
  const consumer = loadCommonJs(c, { b: barrel })
  assert.deepEqual(consumer.run(), [3, 3])
  provider.n(5)
  assert.deepEqual(consumer.run(), [6, 6])
  assert.equal(c.moduleMetadata.namespaces.alias.exports.n, 'signal')
  const projected = transform(
    'import * as m from "b";const ctx=m.ctx;const {n}=m["ctx"];const snapshot=m.ctx.n;export {ctx,snapshot};export const run=()=>[ctx.n+1,n+1,snapshot+1]',
    {},
    { metadata: [upstream('b', b.moduleMetadata)] },
  )
  const live = loadCommonJs(projected, { b: barrel })
  assert.deepEqual(live.run(), [6, 6, 6])
  provider.n(8)
  assert.deepEqual(live.run(), [9, 9, 6])
  assert.equal(projected.moduleMetadata.namespaces.ctx.exports.n, 'signal')
  assert.equal(projected.moduleMetadata.exports.snapshot, undefined)
})

test('default expressions publish the representation of their evaluated value', () => {
  const runtime = {
    'fict/advanced': require('../packages/runtime/dist/advanced.cjs'),
    'fict/internal': require('../packages/runtime/dist/internal.cjs'),
  }
  const a = transform('import {createSignal} from "fict/advanced";export const n=createSignal(2)')
  const provider = loadCommonJs(a, runtime)
  for (const expression of ['n', '(n)', 'n as number']) {
    const b = transform(
      'import {n} from "a";export default ' + expression,
      {},
      { metadata: [upstream('a', a.moduleMetadata)] },
    )
    assert.equal(b.moduleMetadata.exports.default, undefined)
    const entry = transform(
      'import n from "b";export const run=()=>n+1',
      {},
      { metadata: [upstream('b', b.moduleMetadata)] },
    )
    assert.equal(loadCommonJs(entry, { b: loadCommonJs(b, { a: provider }) }).run(), 3)
  }
  const manual = transform(
    'import {createSignal} from "fict/advanced";const n=createSignal(2);export default (n)',
  )
  assert.equal(manual.moduleMetadata.exports.default, 'signal')
  assert.equal(loadCommonJs(manual, runtime).default(), 2)
  const named = transform(
    'import {n} from "a";export {n as default}',
    {},
    { metadata: [upstream('a', a.moduleMetadata)] },
  )
  assert.equal(named.moduleMetadata.exports.default, 'signal')
})

test('synchronous callbacks invalidate derived values and branches through every captured reactive binding', async () => {
  const total = (init, extra = '') =>
    `let n=$state(0);${extra}const total=${init};return <button onClick={()=>n++}>{total}</button>`
  const cases = [
    // Callback shapes beyond the modeled reductions.
    [total('[{k:0,t:"a"},{k:1,t:"b"}].find(r=>r.k===n)?.t'), ['a', 'b']],
    [total('rows.find(r=>r.k===n)?.t', 'const rows=[{k:0,t:"a"},{k:1,t:"b"}];'), ['a', 'b']],
    [total('["a","b"].map((x,i)=>i===n?x.toUpperCase():x).join("")'), ['Ab', 'aB']],
    [total('[3,1,2].toSorted((a,b)=>(a-b)*(n?-1:1)).join("")'), ['123', '321']],
    [total('[3,1,2].sort((a,b)=>(a-b)*(n?-1:1)).join("")'), ['123', '321']],
    [total('Array.from([1,2],x=>x*(n+1)).join(",")'), ['1,2', '2,4']],
    [total('String([1,2].every(x=>x<=n+1))'), ['false', 'true']],
    [total('[1,2,3].findLast(x=>x<=n+1)'), ['1', '2']],
    [total('"a-b".replace(/[ab]/g,m=>m+n)'), ['a0-b0', 'a1-b1']],
    [total('[1].map(f)[0]', 'const f=x=>x+n;'), ['1', '2']],
    [total('Math.max(...[0].map(x=>x+n))'), ['0', '1']],
    // Derived values, explicit memos and hook results captured by a callback.
    [total('[1,2,3].filter(x=>x>d).length', 'const d=n*2;'), ['3', '1']],
    [total('[1,2,3].filter(x=>x>d).length', 'const d=$memo(()=>n*2);'), ['3', '1']],
    // Branch tests read through the same callbacks.
    [
      'let n=$state(0);const d=n+1;if([2].some(x=>x===d))return <button onClick={()=>n++}>yes</button>;return <button onClick={()=>n++}>no</button>',
      ['no', 'yes'],
    ],
    [
      'let n=$state(0);if([{k:1,ok:true}].find(r=>r.k===n)?.ok)return <button onClick={()=>n++}>yes</button>;return <button onClick={()=>n++}>no</button>',
      ['no', 'yes'],
    ],
    [
      'let n=$state(0);const d=n;switch([0,1].findIndex(x=>x===d)){case 0:return <button onClick={()=>n++}>zero</button>;default:return <button onClick={()=>n++}>other</button>}',
      ['zero', 'other'],
    ],
  ]
  const hook = [
    'function useN(){let n=$state(0);return {n,inc:()=>n+=2}}',
    'const h=useN();const total=[1,2,3].filter(x=>x>h.n).length;return <button onClick={h.inc}>{total}</button>',
    ['3', '1'],
  ]
  for (const fine of [true, false]) {
    for (const [body, expected] of cases)
      assert.deepEqual(
        await renderCase({ body, steps: [record, click, record] }, fine),
        expected,
        body,
      )
    assert.deepEqual(
      await renderCase(
        { declarations: hook[0], body: hook[1], steps: [record, click, record] },
        fine,
      ),
      hook[2],
    )
  }
})

test('synchronous callback fallback leaves setup calls, generators and created callbacks alone', async () => {
  const declarations = 'let made=0;function createApi(get){made++;return {read:()=>get()}}'
  for (const fine of [true, false]) {
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: 'let n=$state(1);const api=createApi(()=>n);return <button onClick={()=>n++}>{made}:{api.read()}</button>',
          steps: [record, click, record],
          options: { strictGuarantee: false },
        },
        fine,
      ),
      ['1:1', '1:2'],
    )
    assert.deepEqual(
      await renderCase(
        {
          body: 'let n=$state(1);function* g(){yield n}const it=g();const v=it.next().value;return <button onClick={()=>n++}>{v}</button>',
          steps: [record, click, record],
          options: { strictGuarantee: false },
        },
        fine,
      ),
      ['1', '1'],
    )
  }
})

test('memo callbacks on array literals are certified like callbacks on state arrays', async () => {
  for (const [init, expected] of [
    ['[1,2,3].filter(x=>x>n).length', ['2', '1']],
    ['[1,2].map(x=>x*n).join(",")', ['1,2', '2,4']],
    ['[{k:1,t:"a"},{k:2,t:"b"}].find(r=>r.k===n)?.t', ['a', 'b']],
  ])
    for (const fine of [true, false])
      assert.deepEqual(
        await renderCase(
          {
            body: `let n=$state(1);const v=$memo(()=>${init});return <button onClick={()=>n++}>{v}</button>`,
            steps: [record, click, record],
          },
          fine,
        ),
        expected,
        init,
      )
  const effectful = transform(
    'import {$state,$memo} from "fict";function App(){let n=$state(1);const v=$memo(()=>[1,2].map(x=>{console.log(x);return x*n}));return <i>{v}</i>}',
  )
  assert.ok(
    effectful.diagnostics.some(d => d.code === 'FICT-M003'),
    JSON.stringify(effectful.diagnostics),
  )
})

test('portals render reactive content from the component that creates them', async () => {
  const declarations =
    "import {createPortal} from 'fict';const layer=document.createElement('aside');document.body.append(layer);"
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: 'let n=$state(1);createPortal(()=><i>{n * 2}</i>,layer);return <button onClick={()=>n++}>{n}</button>',
          observe: 'root.textContent+"|"+layer.textContent',
          steps: [record, click, record],
        },
        fine,
      ),
      ['1|2', '2|4'],
    )
  const reactiveTarget = transform(
    "import {$state,createPortal} from 'fict';function App(){let target=$state(document.body);createPortal(()=><i/>,target);return <p/>}",
  )
  assert.ok(
    reactiveTarget.diagnostics.some(d => d.code === 'FICT-S002' && d.severity === 'error'),
    JSON.stringify(reactiveTarget.diagnostics),
  )
  const deferred = transform(
    "import {$state,createPortal} from 'fict';function App(){let n=$state(1);createPortal(async()=>{await 0;return <i>{n}</i>},document.body);return <p/>}",
  )
  // TypeScript rejects an async render callback. The compiler points at the callback.
  assert.deepEqual([...new Set(deferred.diagnostics.map(d => d.code + ':' + d.severity))].sort(), [
    'FICT-R002:info',
    'FICT-R005:info',
  ])
})

test('primitive coercions, Math and console read state without a snapshot escape', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'let runs=0;',
          body: 'let n=$state(1);const label=String(n)+":"+Math.max(n,2)+":"+parseInt(String(n*3));$effect(()=>{console.debug(n);runs+=Boolean(n)?1:0});return <button onClick={()=>n++}>{label}</button>',
          observe: 'root.textContent+"|"+runs',
          steps: [record, click, record],
        },
        fine,
      ),
      ['1:2:3|1', '2:2:6|2'],
    )
  for (const [label, code] of [
    [
      'local callee',
      'function report(value){}function App(){let n=$state({v:1});report(n);return <p/>}',
    ],
    [
      'shadowed global',
      "import {format as String} from './format';function App(){let n=$state({v:1});String(n);return <p/>}",
    ],
    [
      'console alias',
      'const log=console.log;function App(){let n=$state({v:1});log(n);return <p/>}',
    ],
  ]) {
    // An object state is not a copy: every function except the intact read-only globals gets a hint.
    const result = transform(`import {$state} from 'fict';${code}`)
    assert.deepEqual(
      result.diagnostics.map(d => [d.code, d.severity]),
      [['FICT-S002', 'info']],
      label,
    )
    assert.ok(result.code, label)
  }
})

test('same-module hooks read state getters through owned accessors', async () => {
  const declarations =
    'const log=[];' +
    'function useDouble(get){return {get value(){return get()*2}}}' +
    'const useTriple=get=>()=>get()*3;' +
    'function useQuad(get){const double=useDouble(get);const quad=$memo(()=>double.value+get()*2);$effect(()=>{log.push(get())});return quad}'
  for (const fine of [true, false]) {
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body: 'let n=$state(1);const d=useDouble(()=>n);const t=useTriple(function(){return n});const q=useQuad(()=>n);return <button onClick={()=>n++}>{d.value}:{t()}:{q()}</button>',
          observe: 'root.textContent+"|"+log.join(",")',
          steps: [record, click, record],
        },
        fine,
      ),
      ['2:3:4|1', '4:6:8|1,2'],
    )
    const result = transform(
      `import {$state,$effect,$memo} from 'fict';${declarations};function App(){let n=$state(1);return <p>{useQuad(()=>n)()}</p>}`,
      { fineGrainedDom: fine },
    )
    assert.deepEqual(
      result.diagnostics.map(d => d.code),
      [],
    )
  }
  for (const [label, hook, argument, expected = 'FICT-R005:info'] of [
    [
      'module storage',
      'let saved;function useHook(get){saved=get;return {get v(){return get()}}}',
      '()=>n',
    ],
    [
      'timer',
      'function useHook(get){setTimeout(()=>get(),0);return {get v(){return get()}}}',
      '()=>n',
    ],
    [
      'setup snapshot',
      'function useHook(get){const v=get();return {get v(){return v}}}',
      '()=>n',
      'FICT-R006:error',
    ],
    ['async getter', 'function useHook(get){return {get v(){return get()}}}', 'async()=>n'],
    [
      'unknown forward',
      'function useInner(get){return {get v(){return get()}}}function useHook(get){queueMicrotask(get);return useInner(get)}',
      '()=>n',
    ],
    [
      'retained result',
      'const registry=[];function useHook(get){const o={get v(){return get()}};registry.push(o);return o}',
      '()=>n',
    ],
  ]) {
    const result = transform(
      `import {$state} from 'fict';${hook};function App(){let n=$state(1);const d=useHook(${argument});return <p onClick={()=>n++}>{d.v}</p>}`,
    )
    assert.ok(
      result.diagnostics.some(d => d.code + ':' + d.severity === expected),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
    assert.equal(Boolean(result.code), expected.endsWith('info'), label)
  }
})

test('mutable locals that store reactive reads fail closed when reactive consumers read them', async () => {
  const rejected = [
    ['assignment', 'let n=$state(1);let t=0;t=n*2;return <p>{t}</p>'],
    [
      'loop accumulation that setup reads',
      'let n=$state(1);let t=0;for(const x of [1,2])t+=x*n;const d=t+1;return <p>{d}</p>',
    ],
    [
      'forEach accumulation',
      'let xs=$state([1,2]);let t=0;xs.forEach(x=>{t+=x});return <p>{t}</p>',
    ],
    ['local closure', 'let n=$state(1);let t=0;const add=()=>{t+=n};add();return <p>{t}</p>'],
    ['attribute', 'let n=$state(1);let t=0;t=n*2;return <p title={String(t)}/>'],
    ['derived const', 'let n=$state(1);let t=0;t=n*2;const d=t+1;return <p>{d}</p>'],
    ['memo', 'let n=$state(1);let t=0;t=n*2;const m=$memo(()=>t+1);return <p>{m()}</p>'],
    ['effect write', 'let n=$state(1);let prev=0;$effect(()=>{prev=n});return <p>{prev}</p>'],
    [
      'initializer update',
      'const xs=$state([1,2]);let count=xs.length;count++;return <p>{count}</p>',
    ],
  ]
  for (const [label, body] of rejected) {
    const result = transform(`import {$state,$memo,$effect} from 'fict';function App(){${body}}`)
    assert.ok(
      result.diagnostics.some(
        d =>
          d.code === 'FICT-R006' && d.severity === 'error' && d.message.startsWith('Mutable local'),
      ),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
  for (const [label, hook] of [
    ['returned local', 'return t'],
    ['returned object', 'return {t}'],
    ['returned array', 'return [t]'],
  ]) {
    const result = transform(
      `import {$state} from 'fict';function useT(){let n=$state(1);let t=0;t=n*2;${hook}}function App(){const v=useT();return <p>{String(v)}</p>}`,
    )
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
  // The branch runs again for JSX, but not for a declaration that reads the local after it.
  const branch = transform(
    `import {$state} from 'fict';function App(){let n=$state(1);let t='a';if(n>1)t='b'+n;const u=t+'!';return <p>{u}</p>}`,
  )
  assert.equal(
    branch.diagnostics.filter(d => d.code === 'FICT-R006').length,
    1,
    JSON.stringify(branch.diagnostics),
  )

  const declarations =
    'function useCounter(start){let n=$state(start);return {get n(){return n},inc:()=>n++}}' +
    'function useCache(){let n=$state(1);let cache=0;const read=()=>{cache=n*2;return cache};return {get v(){return read()},inc:()=>n++}}' +
    'function useText(){let n=$state(1);let t=0;t=n*2;return String(t)}'
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          declarations,
          body:
            'let n=$state(1);' +
            'let snap=0;snap=untrack(()=>n)*2;' +
            'let sum=0;for(const x of [1,2])sum+=x;' +
            'let seen=0;seen=n;Math.max(seen,0);' +
            'let counter=useCounter(10);const other=useCounter(20);counter=other;' +
            'let y=n*2;y=5;' +
            "let t='a';if(n>1)t='b'+n;" +
            'const cache=useCache();const text=useText();' +
            'return <button onClick={()=>{n++;counter.inc();cache.inc();seen}}>{snap}:{sum+n}:{counter.n}:{y}:{t}:{cache.v}:{text}</button>',
          observe: 'root.textContent',
          steps: [record, click, record],
          options: {},
        },
        fine,
      ),
      ['2:4:20:5:a:2:2', '2:5:21:5:b2:4:2'],
    )
})

test('mutable snapshots follow destructured bindings and synchronous reader calls', async () => {
  const sources = [
    'let {total}={total:0}; total=n*2',
    'var [total]=[0]; total=n*2',
    'let {row:[total]}={row:[0]}; total=n*2',
    'let total=0; const read=()=>n; total=read()*2',
    'let total=0; function read(){return n} const alias=read; total=alias()*2',
    'let total=0; function read(v=n){return v} total=read()',
    'let total=0; const read=()=>n; const value=read(); total=value',
    'let total=0; total=untrack(n*2)',
  ]
  for (const setup of sources) {
    const source = `import {$state} from 'fict'; import {identity as untrack} from './ordinary';
      function App(){let n=$state(1);${setup};return <button onClick={()=>n++}>{n}:{total}</button>}`
    for (const fineGrainedDom of [true, false]) {
      for (const strictGuarantee of [true, false]) {
        const result = transform(source, { fineGrainedDom, strictGuarantee })
        const diagnostic = result.diagnostics.find(
          d => d.code === 'FICT-R006' && d.message.includes('`total`'),
        )
        assert.equal(diagnostic?.severity, strictGuarantee ? 'error' : 'warning', setup)
        assert.equal(Boolean(result.code), !strictGuarantee, setup)
      }
    }
  }
  for (const fine of [true, false]) {
    for (const [binding, expected] of [
      ['{total=n}={}', true],
      ['{total, other}={total:2, other:n}', false],
    ]) {
      const result = transform(
        `import {$state} from 'fict';function App(){let n=$state(1);let ${binding};total++;return <p>{total}</p>}`,
        { fineGrainedDom: fine },
      )
      assert.equal(
        result.diagnostics.some(d => d.code === 'FICT-R006'),
        expected,
        binding,
      )
    }
    const trace = await renderCase(
      {
        declarations: "import {untrack as snapshot} from 'fict'; import * as F from 'fict';",
        body:
          'let n=$state(1); let {total}={total:2}; total++;' +
          'const read=()=>n; let initial=0; initial=snapshot(read);' +
          'let saved=0; saved=F.untrack(()=>n*2); const doubled=n*2;' +
          'return <button onClick={()=>n++}>{total}:{initial}:{saved}:{doubled}</button>',
        steps: [record, click, record],
      },
      fine,
    )
    assert.deepEqual(trace, ['3:1:2:2', '3:1:2:4'])
  }
})

test('ordinary locals may store state from closures without becoming read-only aliases', async () => {
  for (const fine of [true, false])
    assert.deepEqual(
      await renderCase(
        {
          body:
            'let n=$state(1);let last=0;let timer=null;' +
            'const remember=()=>{last=n};' +
            'return <button onClick={event=>{remember();timer=n;event.currentTarget.title=String(last)+":"+String(timer);n++}}>{n}</button>',
          observe: 'root.textContent+"|"+root.querySelector("button").title',
          steps: [record, click, record, click, record],
        },
        fine,
      ),
      ['1|', '2|1:1', '3|2:2'],
    )
  for (const [label, code, expected] of [
    [
      'declared alias',
      'let n=$state(1);let a=n;return <button onClick={()=>{a=2}}>x</button>',
      'FICT-R-ALIAS-WRITE',
    ],
    [
      'stored array mutation',
      'let n=$state([1]);let t=null;return <button onClick={()=>{t=n;t.push(2)}}>x</button>',
      'FICT-M',
    ],
    [
      'stored object mutation',
      'let n=$state({a:1});let t=null;return <button onClick={()=>{t=n;t.a=2}}>x</button>',
      'FICT-M',
    ],
  ]) {
    const result = transform(`import {$state} from 'fict';function App(){${code}}`)
    assert.ok(
      result.diagnostics.some(d => d.code === expected && d.severity === 'error'),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
})

test('memos may update bindings they declare in loops', async () => {
  const body =
    'let items=$state([1,2]);' +
    'const total=$memo(()=>{let sum=0;for(const item of items)sum+=item;return sum});' +
    'const doubled=$memo(()=>{const out=[];for(let i=0;i<items.length;i++)out.push(items[i]*2);return out});' +
    'const counts=$memo(()=>{const acc={odd:0,even:0};for(const item of items){if(item%2)acc.odd++;else acc.even++}return acc});' +
    'return <button onClick={()=>items=[...items,3]}>{total}|{doubled.join(",")}|{counts.odd}:{counts.even}</button>'
  for (const fine of [true, false]) {
    assert.deepEqual(
      transform(`import {$state,$memo} from 'fict';function App(){${body}}`, {
        fineGrainedDom: fine,
      }).diagnostics.map(d => d.code),
      [],
    )
    assert.deepEqual(await renderCase({ body, steps: [record, click, record] }, fine), [
      '3|2,4|1:1',
      '6|2,4,6|2:1',
    ])
  }
  for (const [label, code] of [
    // Outer bindings, state and nested values of a local container are not the memo's own.
    [
      'outer counter',
      'let hits=0;function App(){let n=$state(1);const t=$memo(()=>{hits++;return n});return <p>{t}</p>}',
    ],
    [
      'outer array',
      'const log=[];function App(){let n=$state(1);const t=$memo(()=>{log.push(n);return n});return <p>{t}</p>}',
    ],
    [
      'state write',
      'function App(){let n=$state(1);let c=$state(0);const t=$memo(()=>{c=n;return c});return <p>{t}</p>}',
    ],
    [
      'nested element write',
      'function App(){let rows=$state([{a:1}]);const t=$memo(()=>{const out=[];for(const row of rows)out.push(row);out[0].a=2;return out.length});return <p>{t}</p>}',
    ],
    [
      'rebound local',
      'function App(){let rows=$state([1]);const t=$memo(()=>{let out=[];out=rows;out.push(1);return out.length});return <p>{t}</p>}',
    ],
  ]) {
    const result = transform(`import {$state,$memo} from 'fict';${code}`)
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-M003' && d.severity === 'error'),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
})

test('memo array methods inspect eager callbacks and local writes require data properties', async () => {
  const bad = [
    'const xs=[2,1]; xs.sort((a,b)=>{hits++;return a-b})',
    'const xs=[2,1]; xs.toSorted((a,b)=>{hits++;return a-b})',
    'const xs=[2,1]; xs["sort"](compare)',
    'const xs=[2,1]; const alias=compare; xs.toSorted(alias)',
    'const xs=[2,1]; xs.sort((a,b)=>bump(a-b))',
    'const xs=[2,1]; xs.sort((a,b,c=hits++)=>a-b)',
    'const xs=[2,1]; xs.forEach(()=>{hits++})',
    'const xs=[2,1]; xs.sort=compare; xs.sort()',
    'const xs=[2,1]; const run=()=>xs.sort(compare); run()',
    'const xs=[2,1]; xs["sort"]=compare; xs.sort()',
    'const fake={push(){hits++}}; fake.push(n)',
    'const acc={set value(v){hits+=v}}; acc.value=n',
    'const acc={__proto__:{set value(v){hits+=v}}}; acc.value=n',
    'external.sort((a,b)=>a-b)',
  ]
  for (const setup of bad) {
    const source = `import {$state,$memo} from 'fict';import {unknownComparator,comparators} from './ordinary';
      let hits=0;const external=[2,1];function compare(a,b){hits++;return a-b}function bump(v){hits++;return v}
      function App(){let n=$state(1);const total=$memo(()=>{${setup};return n});return <p>{total}</p>}`
    for (const fineGrainedDom of [true, false]) {
      for (const strictGuarantee of [true, false]) {
        const result = transform(source, { fineGrainedDom, strictGuarantee })
        const diagnostic = result.diagnostics.find(d => d.code === 'FICT-M003')
        assert.equal(diagnostic?.severity, strictGuarantee ? 'error' : 'warning', setup)
        assert.equal(Boolean(result.code), !strictGuarantee, setup)
      }
    }
  }
  // Nothing shows that a comparator from another file has a side effect.
  for (const setup of [
    'const xs=[2,1]; xs.toSorted(unknownComparator)',
    'const xs=[2,1]; xs.sort(...comparators)',
  ]) {
    const result =
      transform(`import {$state,$memo} from 'fict';import {unknownComparator,comparators} from './ordinary';
      function App(){let n=$state(1);const total=$memo(()=>{${setup};return n});return <p>{total}</p>}`)
    assert.deepEqual(result.diagnostics, [], setup)
  }
  for (const fine of [true, false]) {
    const named = transform(
      `import {$state,$memo} from 'fict';let hits=0;
       function App(){let n=$state(1);
         const compute=()=>{const xs=[n,2];xs.sort((a,b)=>{hits++;return a-b});return xs[0]};
         const total=$memo(compute);return <p>{total}</p>}`,
      { fineGrainedDom: fine },
    )
    assert.ok(named.diagnostics.some(d => d.code === 'FICT-M003' && d.severity === 'error'))
    assert.ok(!named.code)
    const mixed =
      'let n=$state(1);const result=$memo(()=>{const out=[];out.push(n);out[0]++;' +
      'for(let i=1;i<3;i++)out[i]=i;out.sort((a,b)=>a-b);return {out}});' +
      'return <button onClick={()=>n++}>{result.out.join(",")}</button>'
    assert.deepEqual(await renderCase({ body: mixed, steps: [record, click, record] }, fine), [
      '1,2,2',
      '1,2,3',
    ])
    const body =
      'let n=$state(1);const total=$memo(()=>{const xs=[n,2];const alias=order;' +
      'const sorted=xs.toSorted(alias);xs["sort"]((a,b)=>b-a);const copy=[...xs];copy.sort();' +
      'const acc={value:0,set unused(v){throw Error()}};acc.value=sorted[0];return acc.value+":"+xs[0]+":"+copy[0]});' +
      'return <button onClick={()=>n+=2}>{total}</button>'
    assert.deepEqual(
      await renderCase(
        {
          declarations: 'function order(a,b){let d=0;d+=a-b;return d}',
          body,
          steps: [record, click, record],
        },
        fine,
      ),
      ['1:2:1', '2:3:2'],
    )
  }
})

test('string concatenation and numeric arithmetic keep the state receiver family', async () => {
  const body =
    "let text=$state('ab');let count=$state(1.25);" +
    "return <button onClick={()=>{text+='/';text=text+count;count*=2;count=count-0.5}}>" +
    '{text.padStart(6,"_")}|{text.toUpperCase()}|{count.toFixed(1)}</button>'
  for (const fine of [true, false]) {
    assert.deepEqual(
      transform(`import {$state} from 'fict';function App(){${body}}`, {
        fineGrainedDom: fine,
      }).diagnostics.map(d => d.code),
      [],
    )
    assert.deepEqual(await renderCase({ body, steps: [record, click, record] }, fine), [
      '____ab|AB|1.3',
      'ab/1.25|AB/1.25|2.0',
    ])
  }
  for (const [label, code] of [
    // A number plus an unknown value may become a string.
    [
      'number plus unknown',
      'let n=$state(1);return <p onClick={()=>{n+=next()}}>{n.toFixed(1)}</p>',
    ],
    [
      'string minus number',
      "let q=$state('ab');return <p onClick={()=>{q=q-1}}>{q.padStart(3)}</p>",
    ],
    [
      'array concatenation',
      "let xs=$state([1]);return <p onClick={()=>{xs=xs+''}}>{xs.map(x=>x).length}</p>",
    ],
  ]) {
    const result = transform(
      `import {$state} from 'fict';import {next} from 'external';function App(){${code}}`,
    )
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-M' && d.severity === 'info'),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
    assert.ok(result.code, label)
  }
})

test('dynamic keys on a container a callback creates are not FICT-H', async () => {
  const body =
    "let words=$state(['a','b','a']);let log=$state('');" +
    'const counts=$memo(()=>{const acc={};for(const w of words)acc[w]=(acc[w]??0)+1;' +
    'const total=[];for(let i=0;i<words.length;i++){const w=words[i];total[i]=acc[w]}return [acc,total]});' +
    "return <button onClick={()=>{const seen={};for(const w of words){seen[w]=(seen[w]??0)+1}words=[...words,'b'];log=JSON.stringify(seen)}}>" +
    '{JSON.stringify(counts[0])}|{counts[1].join()}|{log}</button>'
  for (const fine of [true, false]) {
    assert.deepEqual(
      transform(`import {$state,$memo} from 'fict';function App(){${body}}`, {
        fineGrainedDom: fine,
      }).diagnostics.map(d => d.code),
      [],
    )
    assert.deepEqual(await renderCase({ body, steps: [record, click, record] }, fine), [
      '{"a":2,"b":1}|2,1,2|',
      '{"a":2,"b":2}|2,2,2,2|{"a":2,"b":1}',
    ])
  }
  for (const [label, code, severity = 'error'] of [
    // A local alias of state is the state value, not a fresh container. Reading it stays live.
    [
      'alias of state',
      "let o=$state({a:1});let k=$state('a');const t=$memo(()=>{const m=o;return m[k]});return <p>{t}</p>",
      'info',
    ],
    // A computed key on a value read out of the container is still checked.
    [
      'state inside the container',
      "let o=$state({a:{b:1}});let k=$state('a');let j=$state('b');const t=$memo(()=>{const m={o};return m.o[k][j]});return <p>{t}</p>",
      'info',
    ],
    // A rebound binding may hold state after the loop.
    [
      'rebound let',
      "let xs=$state(['a']);const t=$memo(()=>{let acc={};for(const x of xs)acc[x]=1;acc=xs;return acc[0]});return <p>{t}</p>",
    ],
    // Component bodies may lower their bindings into accessors.
    [
      'component body',
      "let xs=$state(['a']);let k=$state('a');const acc={};acc[k]=xs.length;return <p>{acc[k]}</p>",
    ],
  ]) {
    const result = transform(`import {$state,$memo} from 'fict';function App(){${code}}`)
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-H' && d.severity === severity),
      `${label}: ${JSON.stringify(result.diagnostics)}`,
    )
    assert.equal(Boolean(result.code), severity === 'info', label)
  }
})

async function assertLiveDouble(setup, declarations = '') {
  for (const fine of [true, false]) {
    const body =
      'let n=$state(1);' + setup + ';return <button onClick={()=>n++}>{n}:{total}</button>'
    assert.deepEqual(
      await renderCase({ body, declarations, steps: [record, click, record, click, record] }, fine),
      ['1:2', '2:4', '3:6'],
      setup,
    )
  }
}

test('synchronous calls retain captured state through immutable function aliases', async () => {
  for (const setup of [
    'const read=()=>n;const alias=read;const total=alias()*2',
    'const read=()=>n*2;const a=read;const b=a;const total=b()',
    'const read=()=>n;const total=read.call(null)*2',
    'const read=()=>n;const total=read.apply(null,[])*2',
    'const read=()=>n;const bound=read.bind(null);const total=bound()*2',
    'const read=()=>n;const total=(0,read)()*2',
    'const read=()=>n;const total=(true?read:read)()*2',
  ])
    await assertLiveDouble(setup)
})

test('destructured results inherit synchronous iterator dependencies', async () => {
  for (const setup of [
    'const [total]=[0].map(()=>n*2)',
    'const [,total]=[1,2].map(x=>x*n)',
    'const {0:total}=[2].map(x=>n*x)',
    'const [{total}]=[0].map(()=>({total:n*2}))',
    'const [total]=Array.from([0],()=>n*2)',
    'const [total]=[2,4,6].filter(x=>x>=n*2)',
    'const read=()=>n;const [total]=[0].map(()=>read()*2)',
  ])
    await assertLiveDouble(setup)
})

function assertStrictDiagnostic(body, code, declarations = '') {
  const source = `import {$state,$memo,$effect,untrack} from 'fict';${declarations}
    function App(){let n=$state(1);${body};return <button onClick={()=>n++}>{n}:{total}</button>}`
  for (const fineGrainedDom of [true, false]) {
    for (const strictGuarantee of [true, false]) {
      const result = transform(source, { fineGrainedDom, strictGuarantee })
      const diagnostic = result.diagnostics.find(d => d.code === code)
      assert.equal(diagnostic?.severity, strictGuarantee ? 'error' : 'warning', body)
      assert.equal(Boolean(result.code), !strictGuarantee, body)
    }
  }
}

// Strict builds keep the program and explain the code in a hint.
function assertStrictHint(body, code, declarations = '') {
  const source = `import {$state,$memo,$effect,untrack} from 'fict';${declarations}
    function App(){let n=$state(1);${body};return <button onClick={()=>n++}>{n}:{total}</button>}`
  for (const fineGrainedDom of [true, false]) {
    const result = transform(source, { fineGrainedDom })
    const reported = result.diagnostics.filter(d => d.code === code)
    assert.ok(reported.length > 0, body)
    assert.ok(
      reported.every(d => d.severity === 'info' && d.guaranteeClass === 'advisory'),
      JSON.stringify(reported),
    )
    assert.ok(result.code, body)
  }
}

test('mutable snapshots track scalar calls, transfers, invoked readers and assignment patterns', async () => {
  for (const setup of [
    'const v=Math.max(0,n*2);let total=0;total=v',
    'const v=String(n*2);let total=0;total=v',
    'const double=x=>x*2;const v=double(n);let total=0;total=v',
    'let t=0;t=n*2;let total=0;total=t',
    'let t=0;t=n*2;let copy=t;const total=copy',
    'let t=0;t=n*2;const total=t;t=0',
    'let t=0;t=n*2;const read=()=>t;const total=read()',
    'let t=0;t=n*2;function read(){return t}const total=read()',
    'let t=0;t=n*2;const read=()=>t;const total=$memo(read)',
    'let t=0;t=n*2;const total=(()=>t)()',
    'let total=0;({total=n*2}={})',
    'let total=0;({value:total=n*2}={})',
    'let total=0;[total=n*2]=[]',
    'let total=0;({[n]:total}={1:2,2:4})',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')

  for (const setup of [
    'let t=0;t=n+0;t=1;const total=n*2',
    'let t=0;t=n+0;let copy=0;copy=t;copy=1;const total=copy*n*2',
    'let t=0;t=n+0;const read=()=>t;const saved=untrack(read);const total=saved*n*2',
    'let t=0;t=n+0;const read=()=>t;const total=n*2',
  ])
    await assertLiveDouble(setup)
})

test('memo purity checks eager callbacks on aliased, outer and reactive arrays', async () => {
  for (const body of [
    'const xs=[1];const ys=xs;ys.forEach(()=>hits++);return n',
    'const xs=[n];const ys=xs;return ys.map(x=>{hits++;return x*2})[0]',
    'const xs=Array.of(1);xs.forEach(()=>hits++);return n',
    'outer.forEach(()=>hits++);return n',
    'return values.map(x=>{hits++;return x*n})[0]',
    'return state.filter(()=>{hits++;return true})[0]*n',
    'const copy=state;copy.forEach(()=>hits++);return n',
    'return outer.reduce((a,x)=>{hits++;return a+x},n)',
  ])
    assertStrictDiagnostic(
      'const values=[1];const state=$state([1]);const total=$memo(()=>{' + body + '})',
      'FICT-M003',
      'let hits=0;const outer=[1];',
    )
  for (const setup of [
    'const total=$memo(()=>{const xs=[n];const ys=xs;return ys.map(x=>x*2)[0]})',
    'const xs=$state([2]);const total=$memo(()=>xs.map(x=>x*n)[0])',
    'const values=[1];const total=$memo(()=>{let sum=0;values.forEach(x=>sum+=x*n);return sum*2})',
  ])
    await assertLiveDouble(setup)
})

test('memo purity follows executed getters and local methods but not lazy functions', async () => {
  for (const body of [
    'const box={get value(){hits++;return n}};return box.value',
    'return ({get two(){hits++;return n*2}}).two',
    'const box={get value(){hits++;return 2}};const alias=box;return n*alias["value"]',
    'const box={twice(v){hits++;return v*2}};return box.twice(n)',
    'const box={bump:()=>hits++};box.bump();return n',
    'const bump=()=>hits++;const box={bump};box.bump();return n',
    'function bump(){hits++}bump.call(null);return n',
    'const bump=()=>hits++;bump.apply(null,[]);return n',
    'const box={get value(){hits++;return n}};const {value}=box;return value',
  ])
    assertStrictDiagnostic('const total=$memo(()=>{' + body + '})', 'FICT-M003', 'let hits=0;')
  for (const setup of [
    'const total=$memo(()=>{const box={get value(){throw Error()}};return n*2})',
    'const total=$memo(()=>{const box={get value(){return n}};return box.value*2})',
    'const total=$memo(()=>{const box={run(){throw Error()},twice(v){return v*2}};return box.twice(n)})',
  ])
    await assertLiveDouble(setup)
})

test('memo purity rejects builtin writes to external arrays and objects', async () => {
  for (const statement of [
    'xs.fill(n)',
    'xs.copyWithin(0,1)',
    'xs["fill"](0)',
    'Object.assign(counter,{hits:counter.hits+1})',
    'Object.defineProperty(counter,"hits",{value:1})',
    'Object.defineProperties(counter,{hits:{value:1}})',
    'Object.freeze(counter)',
    'Object.seal(counter)',
    'Object.preventExtensions(counter)',
    'Reflect.defineProperty(counter,"hits",{value:1})',
    'Reflect.deleteProperty(counter,"hits")',
    'Reflect.set({},"hits",2,counter)',
    'const mutate=Object.assign;mutate(counter,{hits:1})',
    'const box={set x(v){counter.hits=v}};Object.assign(box,{x:1})',
  ])
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + statement + ';return n*2})',
      'FICT-M003',
      'const xs=[0,1,2],counter={hits:0};',
    )
  for (const setup of [
    'const total=$memo(()=>{const xs=[1,2];xs.fill(n);return xs[0]*2})',
    'const total=$memo(()=>{const xs=[1,n];xs.copyWithin(0,1);return xs[0]*2})',
    'const total=$memo(()=>{const obj={};Object.assign(obj,{factor:2});return n*obj.factor})',
    'const total=$memo(()=>Object.assign({},{factor:2}).factor*n)',
  ])
    await assertLiveDouble(setup)
})

test('only invoked callback arguments and reachable parameter defaults contribute reads or writes', async () => {
  for (const setup of [
    'function read(v=n){return v}let total=0;total=read(42)',
    'const read=(v=n)=>v;const f=read;let total=0;total=f(42)',
    'const read=()=>n;let total=0;total=[1].map(()=>42,read)[0]',
    'const read=()=>n;let total=0;total=Array.from([1],()=>42,read)[0]',
    'let hits=0;function read(v=hits++){return v}const total=$memo(()=>read(42))',
  ]) {
    for (const fine of [true, false]) {
      const trace = await renderCase(
        {
          body:
            'let n=$state(1);' + setup + ';return <button onClick={()=>n++}>{n}:{total}</button>',
          steps: [record, click, record],
        },
        fine,
      )
      assert.deepEqual(trace, ['1:42', '2:42'], setup)
    }
  }
  await assertLiveDouble(
    'let hits=0;function read(x=hits++){return x}const total=$memo(()=>read(n)*2)',
  )
  for (const arg of ['', 'undefined', 'void 0', '...[]']) {
    assertStrictDiagnostic(
      'function read(v=n){return v}let total=0;total=read(' + arg + ')',
      'FICT-R006',
    )
    assertStrictDiagnostic(
      'function read(v=hits++){return v}const total=$memo(()=>read(' + arg + ')+n)',
      'FICT-M003',
      'let hits=0;',
    )
  }
  assertStrictDiagnostic('const read=(v=n)=>v;let total=0;total=read(42)+read()', 'FICT-R006')
  assertStrictDiagnostic(
    'let hits=0;function read(v=hits++){return v}const total=$memo(()=>read(42)+read())',
    'FICT-M003',
  )
  assertStrictDiagnostic('let total=0;total=Array.from([0],()=>n*2)[0]', 'FICT-R006')
  assertStrictDiagnostic('let total=0;total=[0]["map"](()=>n*2)[0]', 'FICT-R006')
})

test('memo purity resolves local methods before classifying array method names', async () => {
  for (const setup of [
    'const box={map(v){return v*2}};return box.map(n)',
    'const box={map(f){return f(n)}};return box.map(v=>v*2)',
    'const box={map(v){return v*2}};const alias=box;return alias["map"](n)',
    'const box={push(v){return v*2}};return box.push(n)',
    'const box={filter(v){return v*2}};return box.filter(n)',
  ])
    await assertLiveDouble('const total=$memo(()=>{' + setup + '})')
  for (const setup of [
    'const box={map(v){hits++;return v}};return box.map(n)',
    'const box={map(f){return f(n)}};return box.map(v=>{hits++;return v*2})',
    'const box={map(v){hits++;return v}};const f=box.map;return f(n)',
    'const box={map(v){hits++;return v}};const {map}=box;return map(n)',
    'const box={push(){hits++}};box.push();return n',
    'const box={map(v){return v}};box.map=()=>hits++;return box.map(n)',
  ])
    assertStrictDiagnostic('const total=$memo(()=>{' + setup + '})', 'FICT-M003', 'let hits=0;')
})

test('a read-only low-level state accessor permits a source-ordered local copy', async () => {
  for (const fine of [true, false]) {
    const trace = await renderCase(
      {
        body: 'const a=$state(1);let value=a();const original=value;value=2;return <span>{original}:{value}</span>',
      },
      fine,
    )
    assert.deepEqual(trace, ['1:2'])
  }
  for (const setup of [
    'let value=n();const total=value;value=2',
    'const a=$state(1);let value=a();const total=value;value=2;a(3)',
    'const a=$state(()=>n);let value=a();const total=value;value=2',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
})

test('mutable snapshots include reads inside invoked literal members', async () => {
  for (const setup of [
    'let total=0;const box={read(){return n}};total=box.read()*2',
    'let total=0;const box={get value(){return n}};total=box.value*2',
    'let total=0;const box={get value(){return n}};const alias=box;total=alias["value"]*2',
    'let total=0;const a=[()=>n];total=a[0]()*2',
    'let total=0;const box={read(){return n}};const {read}=box;total=read()*2',
    'let total=0;const box={get v(){return n||box.v}};total=box.v*2',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')

  for (const setup of [
    'let t=0;const box={get v(){return n},x:2};t=box.x;const total=t*n',
    'let t=0;const box={read(){return n}};t=untrack(()=>box.read());const total=t*n*2',
  ])
    await assertLiveDouble(setup)
})

test('mutable snapshot consumers distinguish invoked callbacks and selected getters', async () => {
  for (const setup of [
    'const total=[1].map(()=>t)[0]',
    'const read=()=>t;const total=Array.from([1],read)[0]',
    'const bag={get v(){return t}};const total=bag.v',
    'const bag={get v(){return t}};const alias=bag;const total=alias["v"]',
    'const bag={get v(){return t}};const {v:total}=bag',
    'const bag={read(){return t}};const total=bag.read()',
  ])
    assertStrictDiagnostic('let t=0;t=n*2;' + setup, 'FICT-R006')
  for (const setup of [
    'const bag={get v(){return t},other:2};const total=bag.other*n',
    'const bag={get v(){return t},other(){return 2}};const total=bag.other()*n',
    'const total=[1].map(()=>n*2,()=>t)[0]',
    'const bag={read(){return t}};const saved=bag.read;const total=n*2',
  ])
    await assertLiveDouble('let t=0;t=n*2;' + setup)
})

test('deferred snapshot reads use the value at invocation time', async () => {
  for (const setup of [
    'let t=0;const read=()=>t;t=n*2;t=2;const total=read()*n',
    'let t=2;function read(){return t}const v=read();t=n*2;const total=v*n',
    'let t=0;t=n*2;const read=()=>t;const alias=read;t=2;const total=alias()*n',
    'let t=0;const box={get v(){return t}};t=n*2;t=2;const total=box.v*n',
    'let t=0;t=n*2;const read=()=>t;t=2;const total=[1].map(read)[0]*n',
  ])
    await assertLiveDouble(setup)
  for (const setup of [
    'let t=0;const read=()=>t;t=n*2;const total=read();t=2',
    'let t=0;function read(){return t}t=n*2;const total=read()',
    'let t=0;t=n*2;const box={read(){return t}};const total=box.read.call(null)',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
})

test('mutable destructuring follows only the selected value and reachable defaults', async () => {
  for (const setup of [
    'let t=0;({t=n*2}={t:2})',
    'let t=0;({a:{v:t=n*2}}={a:{v:2}})',
    'let t=0;[t=n*2]=[2]',
    'let t=0;({t}={t:2,other:n})',
    'let t=0;[t]=[2,n]',
    'let v=0;v=n*2;const {t}={t:2,other:v}',
    'let v=0;v=n*2;const [,t]=[v,2]',
  ])
    await assertLiveDouble(setup + ';const total=t*n')
  for (const setup of [
    'let total=0;({total=n*2}={total:undefined})',
    'let total=0;({x:[total=n*2]}={x:[]})',
    'let total=0;({total=2}={total:n*2})',
    'let total=0;[total]=[n*2,2]',
    'let total=0;({[n]:total=2}={1:2,2:4})',
    'let v=0;v=n*2;const {total}={total:v,other:2}',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
})

test('unreachable destructuring defaults do not make local scalars read-only aliases', async () => {
  for (const setup of [
    'let {t=n*2}={t:1};t++',
    'let [t=n*2]=[1];t++',
    'let {a:{v:t=n*2}}={a:{v:1}};t++',
    'let {t=n*2}={t:null};t=2',
  ])
    await assertLiveDouble(setup + ';const total=t*n')
  for (const setup of [
    'let {t=n*2}={};t++',
    'let [t=n*2]=[undefined];t++',
    'let {t=n*2}={t:n};t++',
  ]) {
    const result = transform(
      "import {$state} from 'fict';function App(){let n=$state(1);" +
        setup +
        ';return <button onClick={()=>n++}>{t}</button>}',
    )
    assert.ok(
      result.diagnostics.some(d => ['FICT-R006', 'FICT-R-ALIAS-WRITE'].includes(d.code)),
      setup,
    )
    assert.ok(!result.code)
  }
})

test('accessors on immutable object aliases retain their reactive reads', async () => {
  for (const setup of [
    'const box={get v(){return n}};const alias=box;const total=alias.v*2',
    'const box={get v(){return n}};const alias=box;const a=alias;const total=a["v"]*2',
    'const box={nested:{get v(){return n}}};const alias=box;const total=alias.nested.v*2',
  ])
    await assertLiveDouble(setup)
})

test('destructuring a getter observes its body at projection time', async () => {
  for (const setup of [
    'const {total}={get total(){return n*2}}',
    'const obj={get v(){return n*2}};const {v:total}=obj',
    'const obj={get v(){return n*2}};const alias=obj;const {v:total}=alias',
    'const {nested:{total}}={nested:{get total(){return n*2}}}',
    'const [{total}]=[{get total(){return n*2}}]',
    'const {data:{total}}={get data(){return {total:n*2}}}',
  ])
    await assertLiveDouble(setup)
  for (const setup of [
    'let total=0;const obj={get v(){return n*2}};({v:total}=obj)',
    'const obj={get v(){return n*2}};let {v:total}=obj;total+=0',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
  await assertLiveDouble('let t=0;({t}={get v(){return n},t:2});const total=t*n')
})

test('object copying observes enumerable getters and rejects hidden memo writes', async () => {
  for (const setup of [
    'const b={...src};const total=b.v*2',
    'const {...b}=src;const total=b.v*2',
    'const total=Object.values(src)[0]*2',
    'const total=Object.entries(src)[0][1]*2',
  ])
    await assertLiveDouble('const src={get v(){return n}};' + setup)
  for (const setup of [
    'const b={...src};return b.v*n',
    'const {...b}=src;return b.v*n',
    'const b=Object.assign({},src);return b.v*n',
    'const assign=Object.assign;const b=assign({},src);return b.v*n',
    'const {box:{v}}={box:src};return v*n',
  ])
    assertStrictDiagnostic(
      'const total=$memo(()=>{const src={get v(){hits++;return 2}};' + setup + '})',
      'FICT-M003',
      'let hits=0;',
    )
  for (const setup of [
    'const b={...src};return b.v*n',
    'const {...b}=src;return b.v*n',
    'const b=Object.assign({},src);return b.v*n',
  ])
    await assertLiveDouble('const total=$memo(()=>{const src={get v(){return 2}};' + setup + '})')
})

test('accessor lookup resolves constant keys and paired setters inside memos', async () => {
  for (const setup of [
    'const src={get v(){hits++;return 2}};const k="v";return src[k]*n',
    'const src={get v(){hits++;return 2},set v(x){}};return src.v*n',
    'const src={get v(){hits++;return 2},set v(x){}};const {v}=src;return v*n',
    'const src={run(){hits++;return 2}};const k="run";return src[k]()*n',
  ])
    assertStrictDiagnostic('const total=$memo(()=>{' + setup + '})', 'FICT-M003', 'let hits=0;')
  await assertLiveDouble(
    'const total=$memo(()=>{const src={get v(){throw Error()},other:2};const k="other";return src[k]*n})',
  )
  await assertLiveDouble('const src={get v(){return n},set v(x){}};const total=src.v*2')
})

test('Reflect.get invokes the selected getter for reactive reads and memo checks', async () => {
  for (const call of ['Reflect.get(src,"v")', 'get(src,key)']) {
    const prefix = 'const get=Reflect.get;const key="v";'
    await assertLiveDouble(prefix + 'const src={get v(){return n}};const total=' + call + '*2')
    assertStrictDiagnostic(
      prefix + 'const src={get v(){return n}};let total=0;total=' + call + '*2',
      'FICT-R006',
    )
    assertStrictDiagnostic(
      'const total=$memo(()=>{' +
        prefix +
        'const src={get v(){hits++;return 2}};return ' +
        call +
        '*n})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  await assertLiveDouble(
    'const total=$memo(()=>{const src={get other(){throw Error()},v:2};return Reflect.get(src,"v")*n})',
  )
})

test('stored functions returned by local factories keep their captures without replaying setup', async () => {
  for (const setup of [
    'const make=()=>()=>n;const read=make();const total=read()*2',
    'function make(){return ()=>n}const read=make();const total=read()*2',
    'function make(k){return ()=>n*k}const read=make(2);const total=read()',
    'const make=()=>{const read=()=>n;return read};const read=make();const total=read()*2',
  ])
    await assertLiveDouble(setup)
  for (const fine of [true, false]) {
    const trace = await renderCase(
      {
        declarations: 'let hits=0;',
        body: 'let n=$state(1);const make=()=>{hits++;return ()=>n};const read=make();const total=read()*2;return <button onClick={()=>n++}>{n}:{total}:{hits}</button>',
        steps: [record, click, record, click, record],
      },
      fine,
    )
    assert.deepEqual(trace, ['1:2:1', '2:4:1', '3:6:1'])
  }
  assertStrictDiagnostic(
    'const total=$memo(()=>{const make=()=>()=>hits++;const fn=make();fn();return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
  await assertLiveDouble(
    'const total=$memo(()=>{const make=()=>()=>{throw Error()};const lazy=make();return n*2})',
  )
})

test('memo checks bound helpers only when invoked and honors bound arguments', async () => {
  for (const setup of [
    'const cb=()=>hits++;const bound=cb.bind(null);bound()',
    'const cb=(x=hits++)=>x;const bound=cb.bind(null);bound()',
    'const cb=(x=hits++)=>x;const bound=cb.bind(null,undefined);bound(2)',
    'const run=fn=>fn();const bound=run.bind(null,()=>hits++);bound()',
  ])
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + setup + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  for (const setup of [
    'const cb=()=>{throw Error()};const bound=cb.bind(null);return n*2',
    'const cb=(x=fail())=>x;const bound=cb.bind(null,2);return bound()*n',
    'const cb=(x=fail())=>x;const bound=cb.bind(null);return bound(2)*n',
  ])
    await assertLiveDouble('const total=$memo(()=>{function fail(){throw Error()}' + setup + '})')
  await assertLiveDouble(
    'const read=(x=n)=>x;const bound=read.bind(null,2);let t=0;t=bound();const total=t*n',
  )
  assertStrictDiagnostic(
    'const read=(x=n)=>x;const bound=read.bind(null);let total=0;total=bound()*2',
    'FICT-R006',
  )
})

test('array mutators through memo-local aliases retain receiver and callback checks', async () => {
  for (const setup of [
    'const xs=[1];const a=xs;a.fill(n);return a[0]*2',
    'const xs=[n,0];const a=xs;const b=a;b.sort((x,y)=>x-y);return b[1]*2',
    'const xs=[];const a=xs;a.push(n);return xs[0]*2',
    'const xs=[1];const a=xs;const b=xs;b.fill(n);return a[0]*2',
  ])
    await assertLiveDouble('const total=$memo(()=>{' + setup + '})')
  for (const setup of [
    'const a=outside;a.fill(n);return a[0]*2',
    'const xs=[n,0];const a=xs;a.sort(()=>{hits++;return 0});return a[0]*2',
    'const xs=[n,0];const a=xs;xs.sort=()=>hits++;a.sort();return a[0]*2',
  ])
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + setup + '})',
      'FICT-M003',
      'let hits=0;const outside=[1];',
    )
})

test('a derived accessor call stays live while untrack captures one setup value', async () => {
  for (const fine of [true, false]) {
    const trace = await renderCase(
      {
        body: 'let count=$state(1);const live=count();const snap=untrack(()=>count);const read=()=>snap;return <button onClick={()=>count++}>{count}:{live}:{read()}</button>',
        steps: [record, click, record, click, record],
      },
      fine,
    )
    assert.deepEqual(trace, ['1:1:1', '2:2:1', '3:3:1'])
  }
})

test('nested assignment getters remain visible when the object also escapes', async () => {
  for (const setup of [
    'const obj={nested:{get v(){return n*2}}};({nested:{v:total}}=obj)',
    'const obj=[{get v(){return n*2}}];[{v:total}]=obj',
    'const obj={nested:{get v(){return n*2}}};const alias=obj;({nested:{v:total}}=alias)',
  ])
    assertStrictDiagnostic('let total=0;' + setup, 'FICT-R006')
  await assertLiveDouble(
    'let t=0;const obj={nested:{get v(){return n},other:2}};({nested:{other:t}}=obj);const total=t*n',
  )
})

test('memo calls resolve stored conditional, logical and sequence function values', async () => {
  for (const choice of [
    'n>0?write:clean',
    'write||clean',
    'write??clean',
    'clean&&write',
    '(0,write)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{const write=()=>hits++;const clean=()=>2;const read=' +
        choice +
        ';read();return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const choice of [
    'n>0?clean:other',
    'clean||bad',
    'clean??bad',
    'bad&&clean',
    '(bad,clean)',
  ]) {
    await assertLiveDouble(
      'const total=$memo(()=>{const clean=()=>n*2;const other=()=>n*2;const bad=()=>{throw Error()};const read=' +
        choice +
        ';return read()})',
    )
  }
  assertStrictDiagnostic(
    'const write=()=>hits++;const selected=n>0?write:()=>2;const total=$memo(selected)',
    'FICT-M003',
    'let hits=0;',
  )
})

test('call and apply pass actual arguments to callback and default checks', async () => {
  for (const call of [
    'cb.call(null,2)',
    'cb.apply(null,[2])',
    'fn.call(null)',
    'fn.apply(null,[])',
  ]) {
    await assertLiveDouble(
      'const total=$memo(()=>{const cb=(x=fail())=>x;function fail(){throw Error()}const fn=cb.bind(null,2);return ' +
        call +
        '*n})',
    )
    await assertLiveDouble(
      'const cb=(x=n)=>x;const fn=cb.bind(null,2);let t=0;t=' + call + ';const total=t*n',
    )
  }
  for (const call of [
    'cb.call(null)',
    'cb.apply(null,[])',
    'cb.apply(null,[undefined])',
    'cb.call(null,undefined)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{const cb=(x=hits++)=>x;return ' + call + '*n})',
      'FICT-M003',
      'let hits=0;',
    )
    assertStrictDiagnostic('const cb=(x=n)=>x;let total=0;total=' + call + '*2', 'FICT-R006')
  }
  for (const call of ['run.call(null,()=>hits++)', 'run.apply(null,[()=>hits++])'])
    assertStrictDiagnostic(
      'const total=$memo(()=>{const run=fn=>fn();' + call + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  await assertLiveDouble(
    'const total=$memo(()=>{const box={call(x=fail()){return x}};function fail(){throw Error()};return box.call(2)*n})',
  )
})

test('a literal state used only as a pattern default has no live writer', async () => {
  for (const pattern of ['[t=fixed]=[]', '({t=fixed}={})', '({v:t=fixed}={})']) {
    await assertLiveDouble('let fixed=$state(2);let t;' + pattern + ';const total=t*n')
    assertStrictDiagnostic('let total;' + pattern.replace('t=fixed', 'total=n'), 'FICT-R006')
  }
})

test('shadowed builtin methods cannot use a local method purity proof', async () => {
  for (const [decl, call] of [
    ['const Math={max(a,b){return a+b}};', 'Math.max(n,n)'],
    ['const Math={max(a,b){return a+b}};', 'Math["max"](n,n)'],
    ['const JSON={stringify(v){return v}};', 'JSON.stringify(n)'],
  ])
    assertStrictDiagnostic('const total=$memo(()=>' + call + ')', 'FICT-M003', decl)
  await assertLiveDouble('const total=$memo(()=>Math.max(n,0)*2)')
  await assertLiveDouble(
    'const total=$memo(()=>{const box={max(a,b){return a+b}};return box.max(n,n)})',
  )
})

test('memo callbacks follow forwarded parameters, aliases and captured arguments', async () => {
  for (const body of [
    'const run=fn=>{const f=fn;f()};run(()=>hits++)',
    'const run=fn=>fn();const f=fn=>run(fn);f(()=>hits++)',
    'const run=fn=>fn();const f=fn=>run(fn);f(()=>hits++);f(()=>0)',
    'const run=fn=>{const f=()=>fn();f()};run(()=>hits++)',
    'const run=fn=>fn();const f=fn=>run(()=>fn());f(()=>hits++)',
    'const run=fn=>fn();const f=fn=>run.bind(null,fn)();f(()=>hits++)',
    'const box={map(fn){const f=fn;return f(n)}};box.map(v=>hits++)',
    'const run=f=>f();const box={map(fn){return run(fn)}};box.map(v=>hits++)',
    'const pass=fn=>fn();const run=fn=>{const f=fn;pass(f)};run.call(null,()=>hits++)',
    'const pass=fn=>fn();const run=fn=>{const f=fn;pass(f)};run.apply(null,[()=>hits++])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=fn=>0;const f=fn=>run(fn);f(()=>hits++)',
    'const run=fn=>{const f=fn;return f};run(()=>hits++)',
    'const run=fn=>{const f=()=>fn();return f};run(()=>hits++)',
    'const run=fn=>fn();const f=fn=>run(fn);f(()=>1)',
    'const run=fn=>fn();const f=fn=>run(()=>fn());f(()=>1)',
    'const box={map(fn){const f=fn;return f(n)}};box.map(v=>v)',
    'const run=(f,k)=>k?run(f,k-1):f();run(()=>1,2)',
    'const run=(f,k)=>k?run(f,k-1):f();run(()=>1,0);const ignore=fn=>()=>fn();ignore(()=>hits++)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('invoking a default callback inspects its captures only when the default can run', async () => {
  for (const call of [
    'run()',
    'run(undefined)',
    'run(void 0)',
    'run.call(null)',
    'run.apply(null,[])',
    'run.bind(null)()',
    'run(...[])',
  ]) {
    assertStrictDiagnostic('const run=(fn=()=>n*2)=>fn();let total=0;total=' + call, 'FICT-R006')
    assertStrictDiagnostic(
      'const total=$memo(()=>{const run=(fn=()=>hits++)=>fn();' + call + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(fn=()=>n*2)=>{const f=fn;return f()};',
    'const pass=f=>f();const run=(fn=()=>n*2)=>pass(fn);',
    'const run=(fn=()=>n*2)=>fn.call(null);',
    'const run=(fn=()=>n*2)=>[1].map(fn)[0];',
    'const run=(fn=()=>n*2)=>fn.apply(null,[]);',
    'const double=()=>n*2;const run=(fn=double)=>fn();',
  ]) {
    assertStrictDiagnostic(body + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(body + 'const total=run()')
  }
  for (const call of [
    'run(()=>1)',
    'run.call(null,()=>1)',
    'run.apply(null,[()=>1])',
    'run.bind(null,()=>1)()',
  ]) {
    await assertLiveDouble('const run=(fn=()=>n*2)=>fn();let t=0;t=' + call + ';const total=t*2*n')
    await assertLiveDouble(
      'let hits=0;const total=$memo(()=>{const run=(fn=()=>hits++)=>fn();' +
        call +
        ';return n*2+hits})',
    )
  }
  await assertLiveDouble(
    'let hits=0;const total=$memo(()=>{const run=(fn=()=>hits++)=>1;run();return n*2+hits})',
  )
  await assertLiveDouble('const run=(fn=()=>n)=>2;let t=0;t=run();const total=t*n')
})

test('invoked closures can reach a factory parameter before the factory body is scanned', async () => {
  assertStrictDiagnostic('const run=(fn=()=>n*2)=>()=>fn();let total=0;total=run()()', 'FICT-R006')
  assertStrictDiagnostic(
    'const total=$memo(()=>{const run=(fn=()=>hits++)=>()=>fn();run()();return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
  await assertLiveDouble(
    'let hits=0;const total=$memo(()=>{const run=(fn=()=>hits++)=>()=>fn();run();return n*2+hits})',
  )
})

test('reachable callback defaults distinguish supplied and missing forwarded arguments', async () => {
  const prefix = 'const run=(fn=()=>hits++)=>fn();const pass=x=>run(x);'
  for (const calls of [
    'pass(()=>1)',
    'pass(()=>1);pass(()=>2)',
    'pass.call(null,()=>1)',
    'pass.apply(null,[()=>1])',
  ]) {
    await assertLiveDouble(
      'let hits=0;const total=$memo(()=>{' + prefix + calls + ';return n*2+hits})',
    )
  }
  for (const calls of [
    'pass()',
    'pass(()=>1);pass()',
    'pass(undefined);pass(()=>1)',
    'pass(()=>1);pass(void 0)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + prefix + calls + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  await assertLiveDouble(
    'const run=(fn=()=>n)=>fn();const pass=x=>run(x);let t=0;t=pass(()=>2);const total=t*n',
  )
  assertStrictDiagnostic(
    'const run=(fn=()=>n)=>fn();const pass=x=>run(x);let total=0;total=pass(()=>2)+pass()',
    'FICT-R006',
  )
})

test('repeated eager calls with the same supplied callback retain its implementation', async () => {
  await assertLiveDouble(
    'const total=$memo(()=>{const run=f=>{[1].map(f);return [2].map(f)[0]};return n*run(v=>v)})',
  )
})

test('only invoked methods and read accessors on helper arguments affect memo purity', async () => {
  for (const body of [
    'const run=obj=>obj.map(()=>hits++);const pass=x=>run(x);pass([1]);pass({map(){}})',
    'const run=obj=>obj.map(()=>hits++);const pass=x=>run(x);pass({map(){}});pass([1])',
    'const run=obj=>obj.map(()=>hits++);const box={map(){}};box.map=f=>f(1);run(box)',
    'const run=obj=>obj.write();run({write(){hits++}})',
    'const run=obj=>obj.write();const box={write(){hits++}};run(box)',
    'const run=obj=>{const o=obj;return o.write()};run({write(){hits++}})',
    'const run=obj=>obj.value;run({get value(){return hits++}})',
    'const run=obj=>obj.value;const box={get value(){return hits++}};run(box)',
    'const run=obj=>obj.m.value;run({m:{get value(){return hits++}}})',
    'const run=obj=>obj.m.write();run({m:{write(){hits++}}})',
    'const run=obj=>obj.value;const pass=x=>run(x);pass({get value(){return hits++}});pass({value:1})',
    'const run=obj=>obj.value;const pass=x=>run(x);pass({value:1});pass({get value(){return hits++}})',
    'const run=obj=>obj.write();const pass=x=>run(x);pass({write(){hits++}});pass({write(){}})',
    'const run=obj=>obj.write();const pass=x=>run(x);pass({write(){}});pass({write(){hits++}})',
    'const run=(obj={get x(){return hits++}})=>obj.x;run()',
    'const run=x=>x[0]();run([()=>hits++])',
    'const run=x=>[1].map(x.f);run({f(){hits++}})',
    'const run=x=>x.map(()=>1);run({map(){hits++}})',
    'const run=x=>{const f=x.write;f()};run({write(){hits++}})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=obj=>obj.value;run({value:2,get other(){return hits++}})',
    'const run=obj=>obj.read();run({read(){return 1},write(){hits++}})',
    'const run=obj=>obj.write;run({write(){hits++}})',
    'const run=obj=>obj.value;const pass=x=>run(x);pass({value:1});pass({value:2})',
    'const run=obj=>obj.value;const ignore=()=>0;run({value:1});ignore({get value(){return hits++}})',
    'const run=x=>[1].map(x.f);run({f(v){return v}})',
    'const run=x=>x.map(()=>1);run({map(){return 1}})',
    'const run=x=>x.map(2);run({map(v){return v}})',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('reactive reads in selected methods and getters of default receivers affect snapshots', async () => {
  for (const setup of [
    'const run=(obj={get x(){return n*2}})=>obj.x;',
    'const run=(obj={read(){return n*2}})=>obj.read();',
  ]) {
    assertStrictDiagnostic(setup + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(setup + 'const total=run()')
    await assertLiveDouble(setup + 'let t=0;t=run({x:2,read(){return 2}});const total=t*n')
  }
})

test('helper parameter patterns inspect selected getters, invoked fields and reachable defaults', async () => {
  for (const body of [
    'const run=({value})=>value;run({get value(){return hits++}})',
    'const run=({a:{value}})=>value;run({a:{get value(){return hits++}}})',
    'const run=({write})=>write();run({write(){hits++}})',
    'const run=([fn])=>fn();run([()=>hits++])',
    'const run=obj=>{const {write}=obj;write()};run({write(){hits++}})',
    'const run=obj=>{const {value}=obj;return value};run({get value(){return hits++}})',
    'const run=({value}={get value(){return hits++}})=>value;run()',
    'const run=({value})=>value;const box={get value(){return hits++}};run(box)',
    'const run=({write})=>write();const box={write(){hits++}};run(box)',
    'const run=({write=()=>hits++})=>write();run({})',
    'const run=({x=hits++})=>x;run({})',
    'const run=({a:{b}})=>b;const pass=x=>run(x);pass({a:{get b(){return hits++}}});pass({a:{b:0}})',
    'const run=obj=>{const {a:{value}}=obj;return value};run({a:{get value(){return hits++}}})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=({write})=>0;run({write(){hits++}})',
    'const run=({value})=>value;run({value:1,get other(){return hits++}})',
    'const run=({value}={get value(){return hits++}})=>value;run({value:2})',
    'const run=({x=hits++})=>x;run({x:2})',
    'const run=({write=()=>hits++})=>write();run({write:()=>1})',
    'const run=({write=()=>hits++})=>2;run({})',
    'const run=([f])=>0;run([()=>hits++])',
    'const run=({a:{value}})=>value;run({a:{value:2,get other(){return hits++}}})',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('destructured defaults in a called helper track only the selected reactive input', async () => {
  for (const body of [
    'const run=({value}={get value(){return n*2}})=>value;',
    'const run=({read}={read(){return n*2}})=>read();',
    'const run=({value=n*2}={})=>value;',
    'const run=({read=()=>n*2}={})=>read();',
    'const run=(obj={get value(){return n*2}})=>{const {value}=obj;return value};',
  ]) {
    assertStrictDiagnostic(body + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(body + 'let t=0;t=run({value:2,read(){return 2}});const total=t*n')
    await assertLiveDouble(body + 'const total=run()')
  }
})

test('nested, empty and computed patterns preserve getter and default evaluation', async () => {
  for (const body of [
    'const run=({x=hits++})=>x;const pass=obj=>run(obj);pass({});pass({x:2})',
    'const run=({x=hits++})=>x;const pass=obj=>run(obj);pass({x:2});pass({})',
    'const run=obj=>{const {f=()=>hits++}=obj;return f()};run({})',
    'const run=({x:{y}={get y(){return hits++}}})=>y;run({})',
    'const run=({x:{write}={write(){hits++}}})=>write();run({})',
    'const run=({p:{x}})=>x;run({get p(){hits++;return {x:2}}})',
    'const run=({a: {}})=>2;run({get a(){hits++;return {}}})',
    'const key="a";const run=({[key]:x})=>x;run({get a(){return hits++}})',
    'const run=({a,...r})=>r.value;run({get value(){return hits++}})',
    'const run=([f=()=>hits++])=>f();run([])',
    'const run=([f=()=>hits++])=>f();run([undefined])',
    'const run=({f})=>f();const pass=obj=>run(obj);pass({f:()=>hits++});pass({f:()=>1})',
    'const run=({f})=>()=>f();run({f:()=>hits++})()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=({value=()=>hits++})=>value();run({value:()=>1})',
    'const run=({x=hits++})=>x;const o={x:2};run(o)',
    'const run=({f=()=>hits++})=>f();const o={f:()=>1};run(o)',
    'const run=({x=hits++})=>x;const pass=obj=>run(obj);pass({x:2})',
    'const run=obj=>{const {x=hits++}=obj;return x};run({x:2})',
    'const run=({x:{y}={get y(){return hits++}}})=>y;run({x:{y:2}})',
    'const key="a";const run=({[key]:x})=>x;run({get b(){return hits++},a:1})',
    'const run=([f=()=>hits++])=>f();run([()=>1])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('pattern defaults are not ruled out by a literal field overwritten before projection', async () => {
  for (const body of [
    'const run=({x=hits++})=>x;const o={x:2};o.x=undefined;run(o)',
    'const run=({x=hits++})=>x;const o={x:2};Object.assign(o,{x:undefined});run(o)',
    'const run=([x=hits++])=>x;const o=[2];o[0]=undefined;run(o)',
    'const run=({x=hits++})=>x;const o={x:2};o.x=void 0;run(o)',
    'const run=({x=hits++})=>x;const o={x:2};o.x=undefined;const {x=hits++}=o',
    'const run=({x=hits++})=>x;const o={x:2};run(o);Object.assign(o,{x:undefined});run(o)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=({x=hits++})=>x;const o={x:2};const alias=o;run(alias)',
    'const o={x:2};const {x=hits++}=o',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('memo calls check the method that reaches a read after literal slot replacement', async () => {
  for (const body of [
    'const box={read(){return 1}};box.read=()=>hits++;box.read()',
    'const box={};box.read=()=>hits++;box.read()',
    'const box={read(){return 1}};Object.assign(box,{read(){hits++}});box.read()',
    'const box={read(){return 1}};const run=()=>box.read();box.read=()=>hits++;run()',
    'const box={read(){return 1}};box.read=()=>hits++;const {read}=box;read()',
    'const box={read(){return 1}};box.read=()=>hits++;const f=box.read;f()',
    'const box={read(){return 1}};box["read"]=()=>hits++;box.read()',
    'const box=[()=>1];box[0]=()=>hits++;box[0]()',
    'const box={read(){return 1}};const run=()=>{box.read=()=>hits++};run();box.read()',
    'const box={read(){return 1}};if(n) box.read=()=>hits++;box.read()',
    'const run=obj=>obj.map(x=>x);const box={map(f){return f(1)}};box.map=()=>hits++;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};box.write=()=>hits++;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};Object.assign(box,{write(){hits++}});run(box)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const box={read(){hits++}};box.read=()=>1;box.read()',
    'const box={read(){return 1}};const f=box.read;box.read=()=>hits++;f()',
    'const box={read(){return 1}};const run=()=>{box.read=()=>hits++};box.read()',
    'const box={read(){return 1}};box.read=()=>hits++;box.read=()=>2;box.read()',
    'const run=obj=>obj.write();const box={write(){return 1}};run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};run(box);box.write=()=>hits++',
    'const run=obj=>obj.write();const box={write(){return 1}};box.unused=()=>hits++;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};const write=box.write;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};const f=()=>box.write=()=>hits++;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};box.write=()=>2;run(box)',
    'const run=obj=>obj.write();const box={write(){return 1}};run.call(null,box)',
    'const run=obj=>obj.write();const box={write(){return 1}};run.apply(null,[box])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('replaced local methods expose their current reactive reads', async () => {
  for (const body of [
    'const box={read(){return 1}};box.read=()=>n*2;',
    'const box={};box.read=()=>n*2;',
    'const box={read(){return 1}};box["read"]=()=>n*2;',
  ]) {
    assertStrictDiagnostic(body + 'let total=0;total=box.read()', 'FICT-R006')
    await assertLiveDouble(body + 'const total=box.read()')
  }
  await assertLiveDouble(
    'const box={read(){return n*2}};box.read=()=>2;let t=0;t=box.read();const total=t*n',
  )
  assertStrictDiagnostic(
    'const box={read(){return 1}};box.read=()=>hits++;const total=$memo(()=>{box.read();return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
})

test('slot writes respect deferred invocation order, aliases and unrelated fields', async () => {
  for (const body of [
    'const box={read(){return 1}};const run=()=>box.read();run();box.read=()=>hits++;run()',
    'const box={read(){return 1}};function run(){return box.read()}box.read=()=>hits++;run()',
    'const box={read(){return 1}};function assign(){box.read=()=>hits++}assign();box.read()',
    'const box={read(){return 1}};function assign(){box.read=()=>hits++}assign();box.read=()=>1;assign();box.read()',
    'const box={read(){hits++}};if(n>1)box.read=()=>2;box.read()',
    'const box={read(){return 1}};const alias=box;box.read=()=>hits++;alias.read()',
    'const box={read(){return 1}};const k="read";box[k]=()=>hits++;box.read()',
    'const box={read(){return 1}};box.read=()=>hits++;const {read}=box;read()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const box={read(){return 1}};function assign(){box.read=()=>hits++}box.read()',
    'const box={read(){return 1}};const run=()=>box.read();run();box.read=()=>hits++',
    'const box={read(){return 1}};box.other=()=>hits++;box.read()',
    'const box={read(){return 1}};const f=box.read;Object.assign(box,{read(){hits++}});f()',
    'const run=({x=hits++})=>x;const o={x:2};o.other=undefined;run(o)',
    'const run=({x=hits++})=>x;const o={x:2};run(o);o.x=undefined',
    'const run=({x=hits++})=>x;const o={x:2};run(o);run(o)',
    'const run=({x=hits++})=>x;const o={x:2};o.x=3;run(o)',
    'const run=({x=hits++})=>x;const o={x:2};o.x=3;const {x=hits++}=o',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('memo invokes functions returned by getters only when the selected value is called', async () => {
  for (const body of [
    'const box={get f(){return ()=>hits++}};box.f()',
    'const box={get f(){return ()=>hits++}};const f=box.f;f()',
    'const box={get f(){return ()=>hits++}};const {f}=box;f()',
    'const box={get f(){const g=()=>hits++;return g}};box.f()',
    'const box={get f(){return ()=>hits++}};box["f"].call(null)',
    'const box={get f(){return ()=>hits++}};[1].map(box.f)',
    'const run=({f})=>f();run({get f(){return ()=>hits++}})',
    'const run=x=>x.f();run({get f(){return ()=>hits++}})',
    'const run=x=>x.f();const pass=o=>run(o);pass({get f(){return ()=>hits++}});pass({f(){}})',
    'const box={get f(){return ()=>hits++}};const copy={...box};copy.f()',
    'const box={get f(){return ()=>hits++}};Reflect.get(box,"f")()',
    'const box={get f(){return ()=>hits++}};const f=Reflect.get(box,"f");f()',
    'const box={get f(){return ()=>hits++}};const f=box.f.bind(null);f()',
    'const box={get f(){return ()=>hits++}};box.f.apply(null,[])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const box={get f(){return ()=>hits++}};box.f',
    'const box={get f(){return ()=>hits++}};const f=box.f',
    'const box={get f(){return ()=>hits++}};const {f}=box',
    'const run=({f})=>1;run({get f(){return ()=>hits++}})',
    'const run=x=>x.f;run({get f(){return ()=>hits++}})',
    'const box={get f(){return ()=>1}};box.f()',
    'const box={get f(){return ()=>hits++}};const f=box.f.bind(null)',
    'const box={get f(){return ()=>hits++}};const copy={...box}',
    'const box={get f(){return ()=>hits++}};Reflect.get(box,"f")',
    'const box={get f(){return v=>v*2}};[1].map(box.f)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('calls through getter results retain reactive reads after selection', async () => {
  const box = 'const box={get f(){return ()=>n*2}};'
  for (const [select, call] of [
    ['', 'box.f()'],
    ['const f=box.f;', 'f()'],
    ['const {f}=box;', 'f()'],
  ]) {
    assertStrictDiagnostic(box + select + 'let total=0;total=' + call, 'FICT-R006')
    await assertLiveDouble(box + select + 'const total=' + call)
  }
})

test('getter results flow through branches, optional selection and bound aliases', async () => {
  for (const body of [
    'const box={get f(){if(n)return ()=>hits++;return ()=>0}};const f=box.f;f()',
    'const box={get f(){return ()=>hits++},set f(v){}};const f=box.f;f()',
    'const box={get f(){return (g)=>g()}};const f=box.f.bind(null,()=>hits++);f()',
    'const box={get f(){return ()=>hits++}};const f=Reflect.get(box,"f");const g=f.bind(null);g()',
    'const box={get x(){return {f:()=>hits++}}};const f=box.x.f;f()',
    'const box={get f(){return ()=>hits++}};const f=box?.f;f()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const box={get f(){return ()=>hits++},f:()=>1};box.f()',
    'const box={f:()=>hits++,get f(){return ()=>1}};box.f()',
    'const box={get f(){return ()=>1},set f(v){hits++}};const f=box.f;f()',
    'const box={get f(){return ()=>hits++}};const {f}=box;f.bind(null)',
    'const box={get f(){return ()=>1}};const {f=()=>hits++}=box;f()',
    'const box={get f(){return v=>v}};[1].map(box.f.bind(null))',
    'const box={get f(){return ()=>hits++}};const copy={...box};copy.f',
    'const box={get f(){function other(){return ()=>hits++}if(n)return ()=>1;return ()=>2}};box.f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('copying and reflecting helper arguments runs only the relevant getters', async () => {
  for (const body of [
    'const run=x=>({...x});run({get value(){return hits++}})',
    'const run=x=>Reflect.get(x,"value");run({get value(){return hits++}})',
    'const run=x=>Object.assign({},x);run({get value(){return hits++}})',
    'const run=x=>{const {...copy}=x};run({get value(){return hits++}})',
    'const run=({...copy})=>0;run({get value(){return hits++}})',
    'const run=x=>({...x});const pass=x=>run(x);pass({value:1});pass({get value(){return hits++}})',
    'const run=x=>({...x});const pass=x=>run(x);pass({get value(){return hits++}});pass({value:1})',
    'const run=x=>Reflect.get(x,"value");const pass=x=>run(x);pass({value:1});pass({get value(){return hits++}})',
    'const run=x=>Reflect.get(x,"value");const pass=x=>run(x);pass({get value(){return hits++}});pass({value:1})',
    'const run=x=>({...x.child});run({child:{get value(){return hits++}}})',
    'const run=x=>Reflect.get(x.child,"value");run({child:{get value(){return hits++}}})',
    'const run=x=>{const read=Reflect.get;return read(x,"value")};run({get value(){return hits++}})',
    'const run=x=>{const y=x;return {...y}};run({get value(){return hits++}})',
    'const run=x=>{const key="value";return Reflect.get(x,key)};run({get value(){return hits++}})',
    'const box={get value(){return hits++}};const x={child:box};const copy={...x.child}',
    'const box={get value(){return hits++}};const x={child:box};const { ...copy }=x.child',
    'const run=x=>{const id=Object.assign;id({},x)};run({get value(){return hits++}})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=x=>({...x});run({f(){hits++}})',
    'const run=x=>Reflect.get(x,"other");run({get value(){return hits++},other:1})',
    'const run=x=>({...x});run({get value(){return ()=>hits++}})',
    'const run=x=>Object.assign({},x);run({f(){hits++}})',
    'const run=x=>Reflect.get(x,"value");run({get value(){return ()=>hits++}})',
    'const run=x=>Object.keys(x);run({get value(){return hits++}})',
    'const run=x=>Reflect.get(x.child,"other");run({child:{get value(){return hits++}}})',
    'const run=x=>({...x.child});run({child:{get value(){return 1}},get parent(){return hits++}})',
    'const run=x=>Reflect.get(x,"value");run({value:1});run({get other(){return hits++}})',
    'const Reflect={get(){return 1}};const run=x=>Reflect.get(x,"value");run({get value(){return hits++}})',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('copy and reflection helpers capture reads from actual default objects', async () => {
  for (const expression of [
    '({...x}).v',
    'Reflect.get(x,"v")',
    'Object.assign({},x).v',
    'Object.values(x)[0]',
    'Object.entries(x)[0][1]',
  ]) {
    const run = 'const run=(x={get v(){return n*2}})=>' + expression + ';'
    assertStrictDiagnostic(run + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(run + 'const total=run()')
    await assertLiveDouble(run + 'let t=0;t=run({v:2});const total=t*n')
  }
})

test('calls selected after copying or reflecting an object inspect the stored implementation', async () => {
  for (const body of [
    'const run=x=>{const f=Reflect.get(x,"f");f()};run({get f(){return ()=>hits++}})',
    'const run=x=>{const y={...x};y.f()};run({get f(){return ()=>hits++}})',
    'const run=x=>{const y={...x};y.f()};run({f(){hits++}})',
    'const run=x=>{const f=Reflect.get(x,"f");f()};run({f(){hits++}})',
    'const run=x=>{const y=Object.assign({},x);y.f()};run({get f(){return ()=>hits++}})',
    'const run=x=>{const y=Object.assign({},x);y.f()};run({f(){hits++}})',
    'const x={f(){hits++}};const y=Object.assign({},x);y.f()',
    'const x={get f(){return ()=>hits++}};const y=Object.assign({},x);y.f()',
    'const x={f(){hits++}};const f=Reflect.get(x,"f");f()',
    'const run=x=>{const y={...x};const f=y.f;f()};run({f(){hits++}})',
    'const run=x=>{const {f}={...x};f()};run({f(){hits++}})',
    'const run=x=>{const {f}=Object.assign({},x);f()};run({f(){hits++}})',
    'const run=x=>{const y={...x};const {f}=y;f()};run({f(){hits++}})',
    'const run=x=>{const f=Reflect.get(x,"f");f()};const pass=x=>run(x);pass({f(){hits++}});pass({f(){}})',
    'const run=x=>{const y={...x};y.f()};const pass=x=>run(x);pass({f(){hits++}});pass({f(){}})',
    'const run=x=>{const y=Object.assign({},x);y.f()};const pass=x=>run(x);pass({f(){hits++}});pass({f(){}})',
    'const run=x=>{const y={...x};y.f()};run({get f(){if(hits===0)return ()=>hits++;return ()=>0}})',
    'const run=x=>x.f();run({get f(){if(hits===0)return ()=>hits++;return ()=>0}})',
    'const run=x=>{const f=Reflect.get(x,"f");f()};run({get f(){if(hits===0)return ()=>hits++;return ()=>0}})',
    'const run=x=>{const y={...x.child};y.f()};run({child:{f(){hits++}}})',
    'const run=x=>{const f=Reflect.get(x.child,"f");f()};run({child:{f(){hits++}}})',
    'const run=x=>{const y=Object.assign({},x.child);y.f()};run({child:{f(){hits++}}})',
    'const run=x=>{const y={...x};const z={...y};z.f()};run({f(){hits++}})',
    'const run=x=>{const y={...x};const z=Object.assign({},y);z.f()};run({f(){hits++}})',
    'const run=x=>{const f=Reflect.get(x,"f");const b=f.bind(null);b()};run({f(){hits++}})',
    'const x={f(){}};x.f=()=>hits++;const y={...x};y.f()',
    'const x={f(){}};x.f=()=>hits++;const f=Reflect.get(x,"f");f()',
    'const x={f(){}};x.f=()=>hits++;const y=Object.assign({},x);y.f()',
    'const x={f(){}};const y={...x};y.f=()=>hits++;y.f()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=x=>{const f=Reflect.get(x,"f");f()};run({f(){return 1},get other(){return hits++}})',
    'const run=x=>{const y={...x};y.f()};run({f(){return 1},other(){hits++}})',
    'const run=x=>{const y=Object.assign({},x);y.f()};run({f(){return 1},other(){hits++}})',
    'const run=x=>{const y={...x};[1].map(y.f)};run({f(){return 1},other(){hits++}})',
    'const run=x=>{const y={...x};return y.f};run({f(){hits++}})',
    'const run=x=>{const f=Reflect.get(x,"f");return f};run({f(){hits++}})',
    'const run=x=>{const y={...x};y.f()};run({get f(){return ()=>1}})',
    'const run=x=>{const f=Reflect.get(x,"f");f()};run({get f(){return ()=>1}})',
    'const x={f(){hits++}};x.f=()=>1;const y={...x};y.f()',
    'const x={f(){hits++}};x.f=()=>1;const f=Reflect.get(x,"f");f()',
    'const x={f(){hits++}};x.f=()=>1;const y=Object.assign({},x);y.f()',
    'const x={f(){}};const y={...x};x.f=()=>hits++;y.f()',
    'const x={f(){}};const y=Object.assign({},x);x.f=()=>hits++;y.f()',
    'const x={f(){}};const f=Reflect.get(x,"f");x.f=()=>hits++;f()',
    'const x={f(){hits++}};const y={...x};y.f=()=>1;y.f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('calls through copied and reflected functions retain their captured reads', async () => {
  for (const body of [
    'const y={...x};return y.f()',
    'const y=Object.assign({},x);return y.f()',
    'const f=Reflect.get(x,"f");return f()',
  ])
    for (const source of ['{f(){return n*2}}', '{get f(){return ()=>n*2}}']) {
      const run = 'const run=(x=' + source + ')=>{' + body + '};'
      assertStrictDiagnostic(run + 'let total=0;total=run()', 'FICT-R006')
      await assertLiveDouble(run + 'const total=run()')
    }
})

test('methods on merged objects honor later fields and earlier sources with missing keys', async () => {
  for (const body of [
    'const x={f(){hits++}};const y={...x,b:1};y.f()',
    'const x={get f(){return ()=>hits++}};const y={b:1,...x};y.f()',
    'const x={f(){hits++}};const y=Object.assign({},x,{b:1});y.f()',
    'const x={f(){hits++}};const y=Object.assign({b:1},x);y.f()',
    'const x={f(){hits++}};const y={...x,...{b:1}};y.f()',
    'const x={f(){hits++}};const extra={b:1};const y={...x,...extra};y.f()',
    'const x={f(){hits++}};const extra={b:1};const y=Object.assign({},x,extra);y.f()',
    'const x={f(){hits++}};const y={f(){},...x};y.f()',
    'const x={f(){hits++}};const y=Object.assign({f(){}},x);y.f()',
    'const run=x=>{const y={...x,b:1};y.f()};run({f(){hits++}})',
    'const run=x=>{const y={b:1,...x};const {f}=y;f()};run({f(){hits++}})',
    'const run=x=>{const y=Object.assign({},x,{b:1});const f=Reflect.get(y,"f");f()};run({f(){hits++}})',
    'const x={b:1};const y={f(){hits++},...x};y.f()',
    'const x={b:1};const y=Object.assign({f(){hits++}},x);y.f()',
    'const run=x=>{const y={f(){hits++},...x};y.f()};run({b:1})',
    'const run=x=>{const y=Object.assign({f(){hits++}},x);y.f()};run({b:1})',
    'const run=x=>{const y={...x,b:1};const z={...y,c:2};z.f()};run({get f(){return ()=>hits++}})',
    'const x={f(){hits++}};const extra={b:1};const y={...x,...extra};const f=y.f;f()',
    'const x={get f(){hits++;return ()=>1}};const y={...x,f(){}};y.f()',
    'const x={get f(){hits++;return ()=>1}};const y=Object.assign({},x,{f(){}});y.f()',
    'const x={f(){}};const o={};o.f=()=>hits++;const y=Object.assign({},x,o);y.f()',
    'const x={f(){}};const o={};o.f=()=>hits++;const y={...x,...o};y.f()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const x={f(){hits++}};const y={...x,f(){return 1}};y.f()',
    'const x={f(){hits++}};const y=Object.assign({},x,{f(){return 1}});y.f()',
    'const x={f(){hits++}};const y={...x,...{f(){return 1}}};y.f()',
    'const x={f(){}};const y={f(){hits++},...x};y.f()',
    'const run=x=>{const y={f(){hits++},...x};y.f()};run({f(){}})',
    'const run=x=>{const y=Object.assign({f(){hits++}},x);y.f()};run({f(){}})',
    'const run=x=>{const y={...x,b:1};y.f()};run({f(){},b(){hits++}})',
    'const run=x=>{const y={...x,f(){}};y.f()};run({f(){hits++}})',
    'const run=x=>{const y=Object.assign({},x,{f(){}});y.f()};run({f(){hits++}})',
    'const x={f(){hits++}};const y={...x,b:1};const f=y.f',
    'const x={f(){hits++}};const extra={f(){}};const y={...x,...extra};y.f()',
    'const x={f(){hits++}};const extra={f(){}};const y=Object.assign({},x,extra);y.f()',
    'const x={f(){hits++}};const o={};o.f=()=>1;const y={...x,...o};y.f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('unrelated merged fields preserve method dependencies', async () => {
  for (const copy of [
    '{...x,b:1}',
    '{b:1,...x}',
    'Object.assign({},x,{b:1})',
    'Object.assign({b:1},x)',
    '{...x,...{b:1}}',
  ]) {
    const run = 'const run=(x={f(){return n*2}})=>{const y=' + copy + ';return y.f()};'
    assertStrictDiagnostic(run + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(run + 'const total=run()')
    await assertLiveDouble(run + 'let t=0;t=run({f(){return 2}});const total=t*n')
  }
})

test('prove selected callbacks on single-use methods without invoking a bound function', async () => {
  for (const body of [
    'const x={f(){hits++}};const y={...x};[1].map(y.f)',
    'const x={f(){hits++}};const y={...x};y.f.call(null)',
    'const x={f(){hits++}};const y=Object.assign({},x);y.f.apply(null,[])',
    'const run=x=>x.f.bind(null)();run({f(){hits++}})',
    'const run=x=>x.f.bind(null)();run({get f(){return ()=>hits++}})',
    'const x={f(){}};const y={...x};y.f=()=>hits++;[1].map(y.f)',
    'const x={f(){}};const a=x;a.f=()=>hits++;[1].map(x.f)',
    'const x={f(){}};const a=x;a.f=()=>hits++;const b=x.f.bind(null);b()',
    'const x={f(){}};const a=x;a.f=()=>hits++;x.f.call(null)',
    'const run=x=>{const b=x.f.bind(null);return b()};run({f(){}});run({f(){hits++}})',
    'const x={get f(){hits++;return ()=>1}};const y={...x};y.f.bind(null)',
    'const run=x=>{const y={...x};return y.f.bind(null)()};run({f(){hits++}})',
    'const x={f(){hits++}};const {...y}=x;[1].map(y.f)',
    'const x={f(){}};x.f.bind=()=>hits++;x.f.bind(null)',
    'const run=x=>x.f.bind(null);run({f:{bind(){hits++}}})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const x={f(){return 2}};const y=x;[1].map(y.f)',
    'const x={f(){return 2}};const y={...x};[1].map(y.f)',
    'const x={f(){return 2}};const y=Object.assign({},x);y.f.call(null)',
    'const x={f(){return 2}};const {...y}=x;y.f.apply(null,[])',
    'const run=x=>x.f.bind(null)();run({f(){return 2}})',
    'const run=x=>x.f.bind(null)();run({get f(){return ()=>2}})',
    'const x={f(){return 2}};const y={...x};const f=y.f.bind(null);f()',
    'const x={f(){return 2}};const y={...x,b:1};const f=y.f.bind(null);f()',
    'const x={f(){return 2}};const y={...x};y.f.apply(null,[])',
    'const run=x=>{const y={...x};return y.f.bind(null)};run({f(){hits++}})',
    'const run=x=>x.f.bind(null);run({f(){hits++}});run({f(){}})',
    'const run=x=>x.f.bind(null);const pass=y=>run(y);pass({f(){hits++}});pass({f(){}})',
    'const run=x=>x.f.bind(null);const pass=y=>run(y);pass({f(){}});pass({f(){hits++}})',
    'const x={f(){return 2}};const {...y}=x;[1].map(y.f)',
    'const x={f(){return 2}};const {...y}=x;const f=y.f.bind(null);f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('memo checks member reads on the actual receiver of a method or getter', async () => {
  for (const body of [
    'const x={get v(){return hits++},read(){return this.v}};x.read()',
    'const x={write(){hits++},read(){this.write()}};x.read()',
    'const x={get v(){return hits++},get read(){return this.v}};x.read',
    'const x={write(){hits++},get read(){return this.write()}};x.read',
    'const x={get v(){return hits++},read(){return this["v"]}};x.read()',
    'const x={get v(){return hits++},read(){const y=this;return y.v}};x.read()',
    'const x={get v(){return hits++},read(){const {v}=this;return v}};x.read()',
    'const x={get v(){return hits++},read(){const f=()=>this.v;return f()}};x.read()',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read;f.call(x)',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read;f.apply(x,[])',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind(x);f()',
    'const run=x=>x.read();run({get v(){return hits++},read(){return this.v}})',
    'const x={get v(){return hits++},read(){return this.v}};const y=x;y.read()',
    'const x={get v(){return hits++},read(){return this.v}};const e={x};e.x.read()',
    'const x={get v(){return hits++},read(){return this.v}};x["read"]()',
    'const x={get v(){return hits++},read(){return this.v}};Reflect.get(x,"read").call(x)',
    'const x={get v(){return hits++},read(){return this.v}};x.read?.()',
    'const x={get v(){return hits++},read(){return this.v}};const f=()=>x.read();f()',
    'const x={get v(){return hits++},read(){return this.v}};const read=x.read;const y={read,get v(){return hits++}};y.read()',
    'const box={read(){return this.v}};const x={get v(){return hits++}};box.read.call(x)',
    'const box={get read(){return this.v}};const x={get v(){return hits++}};Reflect.get(box,"read",x)',
    'function read(){return this.v};const x={read,get v(){return hits++}};x.read()',
    'const x={get v(){return hits++},read(){return Reflect.get(this,"v")}};x.read()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const x={get v(){return hits++},read(){return this.a},a:1};x.read()',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind(x)',
    'const x={get v(){return hits++},read(){return this.v}};x.read.call({v:1})',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind({v:1});f()',
    'const x={get v(){return hits++},read(){return this.v}};const y={read:x.read,v:1};y.read()',
    'const x={get v(){return hits++},read(){const f=()=>this.v;return 1}};x.read()',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:2};const f=x.read;f.call(y)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:2};const f=x.read;f.apply(y,[])',
    'const x={get v(){return 2},read(){return this.v}};x.read()',
    'const x={get v(){return hits++},get read(){return this.v}};Reflect.get(x,"read",{v:1})',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1,read:x.read};y.read()',
    'const x={get v(){return hits++},read(){return ()=>this.v}};x.read()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('receiver getters and sibling methods keep reactive reads live', async () => {
  for (const [def, read] of [
    ['get v(){return n*2},read(){return this.v}', 'x.read()'],
    ['read(){return this.inner()},inner(){return n*2}', 'x.read()'],
    ['get v(){return n*2},get read(){return this.v}', 'x.read'],
    ['get v(){return n*2},read(){const y=this;return y.v}', 'x.read()'],
  ]) {
    const decl = 'const x={' + def + '};'
    assertStrictDiagnostic(decl + 'let total=0;total=' + read, 'FICT-R006')
    await assertLiveDouble(decl + 'const total=' + read)
  }
})

test('receiver flow covers destructuring, delayed getters and repeated method calls', async () => {
  for (const body of [
    'const x={get v(){return hits++},get read(){return this.v}};const {read}=x',
    'const x={get v(){return hits++},get read(){return this.v}};const run=({read})=>0;run(x)',
    'const x={get v(){return hits++},get read(){return this.v}};const run=y=>y.read;run(x)',
    'const x={get v(){return hits++},get read(){return this.v}};const run=y=>y.read;const pass=o=>run(o);pass(x);pass({read:1})',
    'const x={get v(){return hits++},get read(){return this.v}};const run=y=>y.read;const pass=o=>run(o);pass({read:1});pass(x)',
    'const x={get v(){return hits++},read(){return this.v}};const run=y=>y.read();const pass=o=>run(o);pass(x);pass({read(){}})',
    'const x={get v(){return hits++},read(){return this.v}};const run=y=>y.read();const pass=o=>run(o);pass({read(){}});pass(x)',
    'const read=function(){return this.v};const x={get v(){return hits++},read};const y={v:1,read};y.read();x.read()',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1,read:x.read};const run=o=>o.read();run(x);run(y)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1,read:x.read};const run=o=>o.read();run(y);run(x)',
    'const x={get v(){return hits++},read(){return this.v}};const f=()=>x.read.call(x);[1].map(f)',
    'const x={get v(){return hits++},read(){return this.v}};const alias=x;const f=alias.read;f.call(x)',
    'const x={get v(){return hits++},read(){return this.v},get run(){return this.read()}};x.run',
    'const x={get v(){return hits++},read(){return this.v},get run(){return this.read}};x.run()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};const f=()=>x.read.call(y);[1].map(f)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};const alias=x;const f=alias.read;f.call(y)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1,read:x.read};const run=o=>o.read();run(y)',
    'const x={get v(){return hits++},read(){return this.v},get run(){return this.read}};x.run',
    'const x={get v(){return hits++},mak(){return ()=>this.v}};const f=x.mak()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('stored factory results preserve the first receiver binding across nested calls', async () => {
  for (const body of [
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind(x);make()()',
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind(x);const f=make();f()',
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind(x);const f=make();f.call({v:1})',
    'const make=()=>((f)=>f()).bind(null,()=>hits++);const f=make();f()',
    'const run=f=>f();const make=()=>run.bind(null,()=>hits++);make()()',
    'const f=(x=hits++)=>x;const make=()=>f.bind(null,undefined);const g=make();g()',
    'const make=()=>{const fn=(f)=>f();return fn.bind(null,()=>hits++)};const g=make();g()',
    'const x={get v(){return hits++},read(){return this.v}};const make=o=>x.read.bind(o);const f=make(x);f()',
    'const x={get v(){return hits++},read(){return this.v}};const make=o=>o.read.bind(o);const f=make(x);f()',
    'const x={get v(){return hits++},read(){return this.v}};const get=x=>x.read;const fn=get(x);fn.call(x)',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind(x);const g=f.bind({v:1});g()',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind(x);f.apply({v:1},[])',
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind(x);const newFn=()=>make();const f=newFn();f()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const f=(x=hits++)=>x;const make=()=>f.bind(null,1);const g=make();g()',
    'const f=(x=hits++)=>x;const make=()=>f.bind(null,1);const g=make();g(undefined)',
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind({v:1});const f=make();f()',
    'const x={get v(){return hits++},read(){return this.v}};const make=()=>x.read.bind({v:1});const f=make();f.call(x)',
    'const run=f=>f();const make=()=>run.bind(null,()=>1);const f=make();f(()=>hits++)',
    'const x={get v(){return hits++},read(){return this.v}};const make=o=>x.read.bind(o);const f=make({v:1});f()',
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind({v:1});const g=f.bind(x);g()',
    'const x={get v(){return hits++},read(){return this.v}};const g=x.read.bind(x);const h=x.read.bind(x)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};const fn=x.read.bind(y).bind(x);fn()',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};x.read.bind(y).call(x)',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};x.read.bind(y).bind(x)()',
    'const x={get v(){return hits++},read(){return this.v}};const y={v:1};const b=x.read.bind(y);const f=b.bind(x);f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('bound arguments survive aliases, object fields, forwarded callbacks and array calls', async () => {
  for (const body of [
    'const x={get v(){return hits++},read(){return this.v}};const f=x.read.bind(x);[1].map(f)',
    'const x={get v(){return hits++}};const f=function(){return this.v};[1].map(f.bind(x))',
    'const x={get v(){return hits++}};const f=function(){return this.v};const b=f.bind(x);[1].map(b,{v:1})',
    'const x={get v(){return hits++}};const box={read(){return this.v}};const f=box.read.bind(x);[1].map(f)',
    'const f=g=>g();[1].map(f.bind(null,()=>hits++))',
    'const f=g=>g();const b=f.bind(null,()=>hits++);[1].map(b)',
    'const f=g=>g();const make=()=>f.bind(null,()=>hits++);[1].map(make())',
    'const f=g=>g();const make=()=>f.bind(null,()=>hits++);const b=make();[1].map(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);[1,2].sort(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);[1,2].reduce(b,0)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const run=cb=>[1].map(cb);run(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const run=cb=>cb();run(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const run=cb=>cb.call(null);run(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const run=cb=>cb.apply(null,[]);run(b)',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const run=({fn})=>fn();run({fn:b})',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const o={f:b};o.f()',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const o={get f(){return b}};o.f()',
    'const f=g=>g();const b=f.bind(null,()=>hits++);const o={f:b};const {f:write}=o;write()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const x={get v(){return hits++}};function read(){return this.v};[1].map(read.bind({v:1}),x)',
    'const x={get v(){return hits++}};const box={read(){return this.v}};const f=box.read.bind({v:1});[1].map(f,x)',
    'const f=(a=hits++)=>a;const b=f.bind(null,1);[1].map(b)',
    'const f=(a=hits++)=>a;const b=f.bind(null,1);const run=cb=>cb();run(b)',
    'const f=g=>g();const b=f.bind(null,()=>1);const run=cb=>cb(()=>hits++);run(b)',
    'const f=g=>g();const b=f.bind(null,()=>1);const o={f:b};o.f(()=>hits++)',
    'const f=g=>g();const b=f.bind(null,()=>1);const o={get f(){return b}};o.f(()=>hits++)',
    'const f=g=>g();const b=f.bind(null,()=>1);const o={f:b};const {f:write}=o;write(()=>hits++)',
    'const f=(a=hits++)=>a;const b=f.bind(null,1);[1,2].sort(b)',
    'const f=(a=hits++)=>a;const b=f.bind(null,1);[1,2].reduce(b,0)',
    'const f=(a=hits++)=>a;const make=()=>f.bind(null,1);const b=make();[1].map(b)',
    'const f=(a=hits++)=>a;const b=f.bind(null,1);const run=cb=>[1].map(cb);run(b)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('bound callback paths distinguish multiple bindings at a shared invocation', async () => {
  for (const body of [
    'const work=(g,h)=>g()+h();const f=work.bind(null,()=>1);const run=cb=>cb.bind(null,()=>hits++)();run(f)',
    'const f=g=>g();const run=cb=>cb();run(f.bind(null,()=>1));run(f.bind(null,()=>hits++))',
    'const f=g=>g();const run=cb=>cb();run(f.bind(null,()=>hits++));run(f.bind(null,()=>1))',
    'const f=g=>g();const run=cb=>cb();const pass=fn=>run(fn);pass(f.bind(null,()=>hits++));pass(f.bind(null,()=>1))',
    'const f=g=>g();const run=cb=>cb();const pass=fn=>run(fn);pass(f.bind(null,()=>1));pass(f.bind(null,()=>hits++))',
    'const work=(g,h)=>h();const first=work.bind(null,()=>1);const next=first.bind(null,()=>hits++);next()',
    'const f=g=>g();const o={f:f.bind(null,()=>hits++)};const c={...o};c.f()',
    'const f=g=>g();const o={f:f.bind(null,()=>hits++)};const cb=Reflect.get(o,"f");cb()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const work=(g,h)=>g();const f=work.bind(null,()=>1);const run=cb=>cb.bind(null,()=>hits++)();run(f)',
    'const f=g=>g();const run=cb=>cb();run(f.bind(null,()=>1));run(f.bind(null,()=>1))',
    'const f=g=>g();const run=cb=>cb();const pass=fn=>run(fn);pass(f.bind(null,()=>1));pass(f.bind(null,()=>1))',
    'const work=(g,h)=>g();const first=work.bind(null,()=>1);const next=first.bind(null,()=>hits++);next()',
    'const f=g=>g();const o={f:f.bind(null,()=>1)};const c={...o};c.f(()=>hits++)',
    'const f=g=>g();const o={f:f.bind(null,()=>1)};const cb=Reflect.get(o,"f");cb(()=>hits++)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('iteration callbacks respect explicit receivers, prior binding and reduction seeds', async () => {
  const setup = 'const x={get v(){return hits++}};function read(){return this.v};'
  for (const method of [
    'map',
    'filter',
    'flatMap',
    'forEach',
    'some',
    'every',
    'find',
    'findIndex',
    'findLast',
    'findLastIndex',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + setup + '[1].' + method + '(read,x);return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
    await assertLiveDouble(
      'let hits=0;const total=$memo(()=>{' +
        setup +
        '[1].' +
        method +
        '(read.bind({v:1}),x);return n*2+hits})',
    )
  }
  for (const method of ['reduce', 'reduceRight']) {
    await assertLiveDouble(
      'let hits=0;const total=$memo(()=>{const x={get v(){return hits++}};function read(){return this?.v};[1].' +
        method +
        '(read,x);return n*2+hits})',
    )
  }
  for (const body of [
    'const x={get v(){return hits++}};const box={read(){return this.v}};[1].map(box.read,x)',
    'const f=function(){return this.v};const run=x=>[1].map(f,x);run({get v(){return hits++}})',
    'const f=function(){return this.v};const run=(cb,x)=>[1].map(cb,x);const pass=(cb,x)=>run(cb,x);pass(f,{get v(){return hits++}});pass(f,{v:1})',
    'const f=function(){return this.v};const run=(cb,x)=>[1].map(cb,x);const pass=(cb,x)=>run(cb,x);pass(f,{v:1});pass(f,{get v(){return hits++}})',
  ])
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
})

test('callback receivers contribute reads to derivations and snapshot checks', async () => {
  for (const run of [
    'const run=(x={get v(){return n*2}})=>[1].map(function(){return this.v},x)[0];',
    'const run=(x={get v(){return n*2}})=>{function read(){return this.v};return [1].map(read,x)[0]};',
    'const run=(x={get v(){return n*2}})=>Array.from([1],function(){return this.v},x)[0];',
  ]) {
    assertStrictDiagnostic(run + 'let total=0;total=run()', 'FICT-R006')
    await assertLiveDouble(run + 'const total=run()')
    await assertLiveDouble(run + 'let t=0;t=run({v:2});const total=t*n')
  }
})

test('local self receivers on synchronous scalar readers do not escape their owner', async () => {
  for (const decl of [
    'const x={get v(){return n*2},read(){return this.v}};',
    'const x={read(){return n*2}};',
    'const x={get v(){return n*2},read(){return this["v"]}};',
  ]) {
    for (const call of [
      'x.read.call(x)',
      'x.read.apply(x,[])',
      'x.read.bind(x)()',
      '(x.read.bind(x))()',
      'x["read"].call(x)',
      'x.read["apply"](x,[])',
      'cb()',
    ]) {
      const setup = decl + (call === 'cb()' ? 'const cb=x.read.bind(x);' : '')
      await assertLiveDouble(setup + 'const total=' + call)
      for (const fineGrainedDom of [true, false]) {
        const result = transform(
          'import {$state} from "fict";export function App(){let n=$state(1);' +
            setup +
            'let total=0;total=' +
            call +
            ';return <button onClick={()=>n++}>{total}</button>}',
          { fineGrainedDom },
        )
        assert.deepEqual(
          result.diagnostics.map(d => d.code),
          ['FICT-R006'],
        )
      }
    }
  }
})

test('receiver escape checks retain unknown, replaced, retained and async calls', () => {
  for (const setup of [
    'const x={read(){return n*2}};const f=x.read.bind(x);setTimeout(f);const total=n*2',
    'const x={read(){return n*2}};const f=x.read.bind(x);consume(f);const total=n*2',
    'const x={read(){return n*2}};consume(x.read.bind(x));const total=n*2',
    'const x={read(){return n*2}};x.read.call=consume;const total=x.read.call(x)',
    'const x={read(){return n*2}};const y=x;const total=x.read.call(x)',
    'const x={read(){return n*2}};const y=x.read;const total=y.call(x)',
    'const x={read(){return n*2}};const y={read(){return 1}};const total=y.read.call(x)',
    'const x={read(){return n*2}};Function.prototype.call=consume;const total=x.read.call(x)',
    'const x={read(){return n*2}};Function.prototype.bind=consume;const total=x.read.bind(x)()',
    'const x={read(){return n*2}};const f=x.read.bind(x);const total=(()=>f())()',
    'const x={read(){return n*2}};const f=x.read.bind(x);consume(f);const total=f()',
    'const x={read(){return n*2}};const f=x.read.bind(x);const total=n*2',
    'const x={read(){return this},get v(){return n*2}};const total=x.read.call(x).v',
    'const x={read(){consume(this);return n*2}};const total=x.read.call(x)',
    'const x={read(){return consume(this)},get v(){return n*2}};const total=x.read.call(x)',
    'const x={read(){return this.v},get v(){consume(this);return n*2}};const total=x.read.call(x)',
    'const x={read(){return this.v},get v(){return this},get value(){return n*2}};const total=x.read.call(x).value',
    'const x={async read(){return n*2}};x.read.call(x);const total=n*2',
    'const x={*read(){yield n*2}};x.read.call(x);const total=n*2',
    'const x={get read(){return consume},get v(){return n*2}};const total=x.read.call(x)',
    'const x={read:consume,get v(){return n*2}};const total=x.read.call(x)',
    'const x={read(){return n*2}};x.read=consume;const total=x.read.call(x)',
  ]) {
    const result = transform(
      'import {$state} from "fict";function consume(){return 2} export function App(){let n=$state(1);' +
        setup +
        ';return <button onClick={()=>n++}>{total}</button>}',
    )
    const codes = result.diagnostics.map(d => d.code)
    assert.ok(codes.includes('FICT-R002') && codes.includes('FICT-R005'), setup)
  }
})

test('array iterators supply invoked element functions and real callback arguments', async () => {
  for (const [setup, expr] of [
    ['', '[()=>n*2].map(f=>f())[0]'],
    ['const xs=[()=>n*2];', 'xs.map(fn=>fn())[0]'],
    ['', '[{run(){return n*2}}].map(obj=>obj.run())[0]'],
    ['', '[{get value(){return n*2}}].map(obj=>obj.value)[0]'],
    ['', '[{run(){return n*2}}].map(({run})=>run())[0]'],
    ['const call=fn=>fn();', '[()=>n*2].map(call)[0]'],
    ['', '[()=>1,()=>n*2].map(f=>f())[1]'],
    ['const call=(x,fn)=>fn();', '[()=>n*2].map(call.bind(null,5))[0]'],
    ['', '[()=>n*2].map((v,i,all)=>all[0]())[0]'],
    ['', '[1].reduce(a=>a(),()=>n*2)'],
    ['', '[()=>n*2].reduce((_,v)=>v(),1)'],
    ['', '[()=>n*2,0].reduce(a=>a())'],
    ['', '[0,()=>n*2].reduceRight(a=>a())'],
    ['', '[()=>n*2].flatMap(f=>f())[0]'],
    ['', 'Array.from([()=>n*2],f=>f())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
  for (const body of [
    '[()=>hits++].map(f=>f())[0]',
    'const xs=[()=>hits++];xs.map(fn=>fn())[0]',
    '[{run(){return hits++}}].map(obj=>obj.run())[0]',
    '[{get value(){return hits++}}].map(obj=>obj.value)[0]',
    '[{run(){return hits++}}].map(({run})=>run())[0]',
    'const call=fn=>fn();[()=>hits++].map(call)[0]',
    '[()=>1,()=>hits++].map(f=>f())[1]',
    'const call=(x,fn)=>fn();[()=>hits++].map(call.bind(null,5))[0]',
    '[()=>hits++].map((v,i,all)=>all[0]())[0]',
    'const run=xs=>xs.map(f=>f());run([()=>hits++]);run([()=>1])',
    'const run=xs=>xs.map(f=>f());const pass=x=>run(x);pass([()=>hits++]);pass([()=>1])',
    'const run=xs=>xs.map(f=>f());const pass=x=>run(x);pass([()=>1]);pass([()=>hits++])',
    'const run=xs=>xs.map(f=>f());run([()=>hits++])[0]',
    '[1].reduce(a=>a(),()=>hits++)',
    '[()=>hits++].reduce((_,v)=>v(),1)',
    '[()=>hits++,0].reduce(a=>a())',
    '[0,()=>hits++].reduceRight(a=>a())',
    '[()=>hits++].flatMap(f=>f())[0]',
    '[()=>hits++].forEach(f=>f())',
    '[()=>hits++,()=>1].sort((f,g)=>f()-g())',
    '[()=>1,()=>hits++].filter(f=>f())',
    '[()=>hits++].some(f=>f())',
    '[{get value(){return hits++}}].every(({value})=>value)',
    '[undefined].map((x=hits++)=>x)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    '[()=>hits++].map(f=>1)',
    '[()=>hits++].forEach(f=>()=>f())',
    '[1].map((v=hits++,i=hits++,xs=hits++)=>v+i+xs.length)',
    '[()=>1,()=>2].map(f=>f())',
    '[()=>1].map((v,i,xs)=>xs[0]())',
    '[()=>1,()=>hits++].reduce(first=>first())',
    '[()=>hits++,()=>1].reduceRight(first=>first())',
    '[1].reduce((seed=hits++,v=hits++)=>v,2)',
    '[()=>hits++].map(((bound)=>bound()).bind(null,()=>1))',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('spread and apply calls retain positional arguments, holes and forwarded callbacks', async () => {
  for (const [setup, expr] of [
    ['const run=(f=()=>n*2)=>f();', 'run(...[])'],
    ['const run=(x=n*2)=>x;', 'run(...[,])'],
    ['const run=(x=n*2)=>x;', 'run.apply(null,[,])'],
    ['', '[...[()=>n*2]].map(fn=>fn())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
  for (const body of [
    'const run=f=>f();const args=[()=>hits++];run.apply(null,args)',
    'const run=f=>f();run(...[()=>hits++])',
    'const run=f=>f();const args=[()=>hits++];run(...args)',
    'const run=(x,f)=>f();run(...[1],()=>hits++)',
    'const run=f=>f();run.bind(null,...[()=>hits++])()',
    'const run=f=>f();run.call(...[null,()=>hits++])',
    'const run=(x,f)=>f();run.apply(null,[,()=>hits++])',
    'const run=f=>f();const next=args=>run(...args);next([()=>hits++])',
    'const run=f=>f();const next=args=>run.apply(null,args);next([()=>hits++])',
    'const run=(a,b)=>b();const args=[()=>hits++];run(...[...args,...args])',
    'const run=f=>f();run(...[...[()=>hits++]])',
    'const run=f=>f();const next=x=>run(...x);next([()=>hits++]);next([()=>1])',
    'const run=(f=hits++)=>f;run(...[,])',
    'const run=(f=hits++)=>f;run.apply(null,[,])',
    'const run=f=>f();run.apply(...[null,[()=>hits++]])',
    'const run=(a,f)=>f();run.bind(null,...[1])(...[()=>hits++])',
    'const read=function(){return this.a};read.call(...[{get a(){return hits++}}])',
    '[...[()=>hits++]].map(f=>f())',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(x=hits++)=>x;run(...[1])',
    'const run=(x=hits++)=>x;const args=[1];run.apply(null,args)',
    'const run=f=>f();run(...[()=>1,()=>hits++])',
    'const run=(x,f)=>f();run(...[()=>hits++],()=>1)',
    'const run=f=>f();run.bind(null,...[()=>1])(()=>hits++)',
    'const run=f=>f();run.apply(null,[()=>1,()=>hits++])',
    'const run=(x,f=hits++)=>f;run.apply(null,[,1])',
    'const run=(x,f)=>f();const args=[()=>hits++,()=>1];run(...args)',
    'const run=x=>1;run(...[()=>hits++])',
    'const run=f=>f();const next=x=>run(...x);next([()=>1]);next([()=>2])',
    'const run=(x=hits++)=>x;run.call(...[null,1])',
    'const run=(x=hits++)=>x;run.bind(...[null,1])()',
    'const run=(x=hits++)=>x;run(...[],1)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('a local receiver written after an invocation preserves setup evaluation order', async () => {
  for (const [expression, write, expected] of [
    ['box.run()', 'box.last=3', [5, 3]],
    ['box.read()', 'box.last=3', [5, 3]],
    ['box.read()', 'Object.assign(box,{last:3})', [5, 3]],
    ['box.read()', 'Reflect.set(box,"last",3)', [5, 3]],
    ['box.read()', 'box.run=()=>88', [1, 0]],
    ['Reflect.get(box,"read")()', 'Reflect.set(box,"write",3)', [1, 3]],
    ['Reflect.get(box,"read")()', 'Object.assign(alias,{write:3})', [1, 3]],
    ['Reflect.get(alias,"read")()', 'Object.assign(box,{write:3})', [1, 3]],
    ['box.read()', 'box.write=3', [1, 3]],
    ['box.run()', 'box.run=()=>88', [1, 0]],
    ['Reflect.get(box,"run")()', 'box.run=()=>88', [1, 0]],
    ['box.get()*2', 'box.run=()=>88', [2, 0]],
    ['Reflect.get(box,"read")()', 'void box.last', [5, 0]],
    ['Reflect.get(box,"read")()', 'const change=()=>Reflect.set(box,"write",3)', [5, 0]],
  ]) {
    const code =
      "import {$state} from 'fict';export function Scenario(){let n=$state(1);" +
      'const run=()=>n;const box={run,get read(){return this.run},get(){return this.run()},last:0,set write(v){this.last=v}};' +
      'const alias=box;const first=' +
      expression +
      ';' +
      write +
      ';const before=[first,box.last];n=5;return before}'
    // Only a write that the call could observe turns its result into a one-time value.
    const codes = expected[0] === 5 ? [] : ['FICT-R006']
    for (const strictGuarantee of [false, true]) {
      const result = transform(code, { strictGuarantee })
      assert.deepEqual(
        result.diagnostics.map(d => d.code),
        codes,
        code,
      )
      if (strictGuarantee && codes.length) {
        assert.ok(!result.code, code)
        continue
      }
      assert.deepEqual(
        await executeCommonJsAsync(result.code, { exportName: 'Scenario', arguments: [] }),
        expected,
        code,
      )
    }
  }
  await assertLiveDouble(
    'const box={run:()=>n*2,get read(){return this.run}};const total=Reflect.get(box,"read")()',
  )
})

test('array consumers use the slot assignments reaching the call', async () => {
  for (const [setup, expr] of [
    ['const xs=[()=>1];xs[0]=()=>n*2;', 'xs.map(fn=>fn())[0]'],
    ['const xs=[];xs[0]=()=>n*2;', 'xs.map(fn=>fn())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
  for (const body of [
    'const xs=[()=>1];xs[0]=()=>hits++;xs.map(f=>f())',
    'const xs=[()=>1];const ys=xs;ys[0]=()=>hits++;xs.map(f=>f())',
    'const xs=[()=>hits++];xs.map(f=>f());xs[0]=()=>1',
    'const xs=[];xs[0]=()=>hits++;xs.forEach(f=>f())',
    'const xs=[];xs[3]=()=>hits++;xs.forEach(f=>f())',
    'const xs=[()=>1];xs[0]=()=>hits++;xs[0]()',
    'const run=f=>f();const xs=[()=>1];xs[0]=()=>hits++;run(...xs)',
    'const xs=[()=>1];if(n)xs[0]=()=>hits++;xs.map(f=>f())',
    'const xs=[()=>hits++];if(n)xs[0]=()=>1;xs.map(f=>f())',
    'const xs=[()=>1];const alias=xs;alias[0]=()=>hits++;xs[0]()',
    'const xs=[()=>1];xs[0]=()=>hits++;const [fn]=xs;fn()',
    'const xs=[()=>1];xs[0]=()=>hits++;const run=f=>f();run.apply(null,xs)',
    'const xs=[()=>1];xs[0]=()=>hits++;const ys=xs;ys.map(f=>f())',
    'const xs=[()=>1];xs[0]=()=>hits++;const run=arr=>arr.map(f=>f());run(xs)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const xs=[()=>hits++];xs[0]=()=>1;xs.map(f=>f())',
    'const xs=[()=>1];xs.map(f=>f());xs[0]=()=>hits++',
    'const xs=[()=>hits++];xs[0]=()=>1;xs[0]()',
    'const run=f=>f();const xs=[()=>hits++];xs[0]=()=>1;run(...xs)',
    'const xs=[()=>1];xs[0]=()=>hits++;xs.map(f=>1)',
    'const xs=[()=>hits++];xs[0]=()=>1;const [f]=xs;f()',
    'const xs=[()=>hits++];xs[0]=()=>1;const run=f=>f();run.apply(null,xs)',
    'const xs=[()=>1];xs[0]=()=>hits++;xs[0]=()=>1;xs.map(f=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('array iterators and calls observe functions inserted by local array methods', async () => {
  for (const [setup, expr] of [
    ['const xs=[];xs.push({f:()=>n*2});', 'xs.map(f=>f.f())[0]'],
    ['const xs=[{f:()=>1}];xs.unshift({f:()=>n*2});', 'xs.map(f=>f.f())[0]'],
    ['const xs=[{f:()=>1}];xs.splice(0,1,{f:()=>n*2});', 'xs.map(f=>f.f())[0]'],
    ['const xs=[{f:()=>1}];xs.fill({f:()=>n*2});', 'xs.map(f=>f.f())[0]'],
    ['const xs=[];const ys=xs;ys.push({f:()=>n*2});', 'xs.map(f=>f.f())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
  for (const [setup, expr] of [
    ['const xs=[];xs.push(()=>n*2);', 'xs.map(f=>f())[0]'],
    ['const xs=[()=>1];xs.unshift(()=>n*2);', 'xs.map(f=>f())[0]'],
    ['const xs=[()=>1];xs.splice(0,1,()=>n*2);', 'xs.map(f=>f())[0]'],
    ['const xs=[()=>1];xs.fill(()=>n*2);', 'xs.map(f=>f())[0]'],
    ['const xs=[];const ys=xs;ys.push(()=>n*2);', 'xs.map(f=>f())[0]'],
  ]) {
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
  for (const body of [
    'const xs=[];xs.push(()=>hits++);xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.unshift(()=>hits++);xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.splice(0,1,()=>hits++);xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.fill(()=>hits++);xs.map(f=>f())[0]',
    'const xs=[];const ys=xs;ys.push(()=>hits++);xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.push(()=>hits++);xs.forEach(f=>f())',
    'const xs=[];xs.push({get v(){return hits++}});xs.map(x=>x.v)',
    'const xs=[()=>1];xs.unshift(()=>hits++);const [f]=xs;f()',
    'const xs=[];xs.push(()=>hits++);const run=f=>f();run(...xs)',
    'const xs=[()=>1];xs.unshift(()=>hits++);const run=f=>f();run.apply(null,xs)',
    'const xs=[()=>1];if(n)xs.push(()=>hits++);xs.map(f=>f())',
    'const xs=[()=>1];xs.splice(0,0,()=>hits++);xs.map(f=>f())',
    'const xs=[];xs.push(...[()=>hits++]);xs.map(f=>f())',
    'const xs=[()=>1,()=>hits++];xs.copyWithin(0,1);const run=f=>f();run(...xs)',
    'const xs=[()=>1,()=>hits++];xs.reverse();const run=f=>f();run(...xs)',
    'const xs=[()=>1,()=>hits++];xs.copyWithin(0,-1);const run=f=>f();run(...xs)',
    'const xs=[];xs[4294967294]=()=>hits++;xs.map(f=>f())',
    'const xs=[];xs.push(()=>hits++);xs[0]()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const xs=[];xs.push(()=>hits++);xs.map(f=>1)',
    'const xs=[];xs.push(()=>hits++);xs.pop();xs.map(f=>f())',
    'const xs=[()=>hits++];xs.shift();xs.map(f=>f())',
    'const xs=[()=>hits++];xs.fill(()=>1);xs.map(f=>f())',
    'const xs=[()=>hits++];xs.splice(0,1,()=>1);xs.map(f=>f())',
    'const xs=[()=>1];xs.map(f=>f());xs.push(()=>hits++)',
    'const xs=[()=>1];xs.push(()=>hits++);const run=f=>f();run(...xs)',
    'const xs=[()=>hits++];xs.unshift(()=>1);const run=f=>f();run(...xs)',
    'const xs=[];xs.push(()=>1);xs.map(f=>f())',
    'const xs=[()=>hits++,()=>1];xs.copyWithin(0,1);xs.map(f=>f())',
    'const xs=[()=>hits++,()=>1];xs.reverse();const run=f=>f();run(...xs)',
    'const xs=[];xs.push(...[()=>1]);xs.map(f=>f())',
    'const xs=[()=>hits++];xs.fill();xs.map(f=>f?.())',
    'const xs=[];xs.push(()=>hits++);xs[0]=()=>1;xs.map(f=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('rest binding slots preserve invoked arguments, patterns and defaults', async () => {
  for (const body of [
    'const run=(...args)=>args[0]();run(()=>hits++)',
    'const run=(x,...args)=>args[1]();run(0,()=>1,()=>hits++)',
    'const run=(...args)=>{const a=args;a[0]()};run(()=>hits++)',
    'const run=(...args)=>{const [fn]=args;fn()};run(()=>hits++)',
    'const run=(...args)=>{const {0:fn}=args;fn()};run(()=>hits++)',
    'const run=(...[fn])=>fn();run(()=>hits++)',
    'const run=(...[,fn])=>fn();run(1,()=>hits++)',
    'const run=(...args)=>args[0].f();run({f(){return hits++}})',
    'const run=(...args)=>args[0].value;run({get value(){return hits++}})',
    'const run=(...[{f}])=>f();run({f(){return hits++}})',
    'const f=fn=>fn();const run=(...args)=>f(...args);run(()=>hits++)',
    'const f=fn=>fn();const run=(...args)=>f.apply(null,args);run(()=>hits++)',
    'const run=(...args)=>args[0]();const pass=cb=>run(cb);pass(()=>hits++)',
    'const run=(...args)=>{const [fn]=args;fn()};run(()=>hits++);run(()=>1)',
    'const run=(...args)=>args[0]();run.bind(null,()=>hits++)()',
    'const run=([,...args])=>args[0]();run([1,()=>hits++])',
    'const run=([,...args])=>{const [fn]=args;fn()};run([1,()=>hits++])',
    'const [,...args]=[1,()=>hits++];args[0]()',
    'const [,...args]=[1,()=>hits++];const [f]=args;f()',
    'const run=(x,...[a,...args])=>args[0]();run(0,1,()=>hits++)',
    'const run=(...args)=>args.map(fn=>fn());run(()=>1,()=>hits++)',
    '[()=>hits++].map((...args)=>args[0]())',
    'const f=g=>g();const run=(...args)=>f(...args);run(()=>hits++);run(()=>1)',
    'const f=g=>g();const run=(...args)=>f(...args);run(()=>1);run(()=>hits++)',
    'const run=(...[x,...[fn=()=>hits++]])=>fn();run(1)',
    'const run=(...args)=>args.forEach(f=>f());run(()=>hits++);run(()=>1)',
    'const run=([,...args])=>args[0]();const xs=[0,()=>1];xs[1]=()=>hits++;run(xs)',
    'const run=(...args)=>args[1]();const pass=(...a)=>run(...a);pass(1,()=>hits++)',
    'const run=(...[f=()=>hits++])=>f();run()',
    'const run=(...[,f=()=>hits++])=>f();run(0)',
    'const run=(...args)=>args[0]();run(()=>hits++);run(()=>1)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(...args)=>args[0]();run(()=>1)',
    'const run=(x,...args)=>args[1]();run(0,()=>1,()=>1)',
    'const run=(...args)=>{const a=args;a[0]()};run(()=>1)',
    'const run=(...args)=>{const [fn]=args;fn()};run(()=>1)',
    'const run=(...args)=>{const {0:fn}=args;fn()};run(()=>1)',
    'const run=(...[fn])=>fn();run(()=>1)',
    'const run=(...[,fn])=>fn();run(1,()=>1)',
    'const run=(...args)=>args[0].f();run({f(){return 1}})',
    'const run=(...args)=>args[0].value;run({get value(){return 1}})',
    'const run=(...[{f}])=>f();run({f(){return 1}})',
    'const f=fn=>fn();const run=(...args)=>f(...args);run(()=>1)',
    'const f=fn=>fn();const run=(...args)=>f.apply(null,args);run(()=>1)',
    'const run=(...args)=>args[0]();const pass=cb=>run(cb);pass(()=>1)',
    'const run=(...args)=>{const [fn]=args;fn()};run(()=>1);run(()=>1)',
    'const run=(...args)=>args[0]();run.bind(null,()=>1)()',
    'const run=([,...args])=>args[0]();run([1,()=>1])',
    'const run=([,...args])=>{const [fn]=args;fn()};run([1,()=>1])',
    'const [,...args]=[1,()=>1];args[0]()',
    'const [,...args]=[1,()=>1];const [f]=args;f()',
    'const run=(x,...[a,...args])=>args[0]();run(0,1,()=>1)',
    'const run=(...args)=>args.map(fn=>fn());run(()=>1,()=>1)',
    '[()=>1].map((...args)=>args[0]())',
    'const run=(...args)=>args[1]();run(()=>hits++,()=>1)',
    'const run=(...args)=>{const [fn=()=>hits++]=args;fn()};run(()=>1)',
    'const run=(...args)=>args[1]();const pass=(...a)=>run(...a);pass(1,()=>1)',
    'const run=(...[f=()=>hits++])=>f();run(()=>1)',
    'const run=(x,...rest)=>rest[0]();run(()=>hits++,()=>1)',
    'const run=(...args)=>0;run(()=>hits++)',
    'const run=([f,...others])=>others[0]();run([()=>hits++,()=>1])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('forwarded spreads retain their lengths, trailing arguments and receiver slots', async () => {
  for (const body of [
    'const run=(x,f)=>f();const next=(x,y)=>run(...x,...y);next([1],[()=>hits++])',
    'const run=f=>f();const next=(x,y)=>run(...x,...y);next([],[()=>hits++])',
    'const run=(a,b,f)=>f();const next=(x,y)=>run(...x,...y,()=>hits++);next([1],[2])',
    'const next=x=>[...x].map(fn=>fn());next([()=>hits++])',
    'const fn=f=>f();const next=x=>fn.apply(null,[...x]);next([()=>hits++])',
    'const fn=f=>f();const next=x=>fn.apply(null,x);next([()=>hits++])',
    'const run=(a,b)=>b();const next=(...x)=>run(...x,()=>hits++);next(1)',
    'const next=x=>fn.apply(...x);const fn=f=>f();next([null,[()=>hits++]])',
    'const run=f=>f();const next=(...x)=>run(...x,()=>hits++);next()',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);next([1])',
    'const run=f=>f();const next=x=>run(...[...x]);next([()=>hits++])',
    'const run=f=>f();const next=x=>run(...[...x]);next([()=>hits++]);next([()=>1])',
    'const run=f=>f();const next=x=>run(...[...x]);next([()=>1]);next([()=>hits++])',
    'const run=function(){return this.v};const next=x=>run.bind(...x)();next([{get v(){return hits++}}])',
    'const run=function(){return this.v};const next=x=>run.call(...x);next([{get v(){return hits++}}])',
    'const run=f=>f();const next=x=>run.apply(...x);next([null,[()=>hits++]])',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);next([0]);next([1,()=>1])',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);next([1,()=>1]);next([0])',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);const pass=y=>next(y);pass([1])',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);const pass=y=>next(y);pass([1]);pass([2,()=>1])',
    'const run=f=>f();const next=x=>run(...x,()=>hits++);next([])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(x,f)=>f();const next=(x,y)=>run(...x,...y);next([1],[()=>1])',
    'const run=f=>f();const next=(x,y)=>run(...x,...y);next([()=>1],[()=>hits++])',
    'const next=x=>[...x].map(fn=>fn());next([()=>1])',
    'const run=(a,b)=>b();const next=x=>run(...x,()=>hits++);next([1,()=>1])',
    'const run=f=>f();const next=x=>run(...[...x]);next([()=>1])',
    'const run=f=>f();const next=x=>run(...x,()=>hits++);next([()=>1])',
    'const run=function(){return this.v};const next=x=>run.bind(...x)();next([{v:1},{get v(){return hits++}}])',
    'const run=(x=hits++)=>x;const next=args=>run(...args,1);next([])',
    'const run=(x=hits++)=>x;const next=args=>run(...[...args]);next([1])',
    'const run=f=>f();const next=x=>run.apply(...x);next([null,[()=>1]])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('isolated local arrays can collect and synchronously call readers', async () => {
  for (const body of [
    'const xs=[];xs.push(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.unshift(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.splice(0,1,()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[()=>1];xs.fill(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];const ys=xs;ys.push(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];const alias=xs;alias["push"](()=>n*2);const total=alias["map"](fn=>fn())[0]',
    'const xs=[];xs.push(()=>n*2);const a=xs;const total=a.map(fn=>fn())[0]',
  ]) {
    await assertLiveDouble(body)
    const snapshot = body.replace('const total=', 'let total=0;total=')
    assertStrictDiagnostic(snapshot, 'FICT-R006')
    const output = transform(
      "import {$state} from 'fict';function App(){let n=$state(1);" +
        snapshot +
        ';return <div>{total}</div>}',
    )
    assert.deepEqual([...new Set(output.diagnostics.map(d => d.code))], ['FICT-R006'], body)
  }
})

test('local reader arrays retain escape checks for other consumers and replaced methods', async () => {
  // Other code may keep the reader. The local reads around it still update.
  for (const body of [
    'const xs=[];xs.push(()=>n*2);consume(xs);const total=xs.map(f=>f())[0]',
    'const xs=[];const a=xs;xs.push(()=>n*2);consume(a);const total=xs.map(f=>f())[0]',
    'const xs=[];xs.push(()=>n*2);xs.map((f,i,a)=>consume(a));const total=n*2',
    'const xs=[];xs.push(()=>n*2);const total=xs.filter(f=>f())[0]()',
    'const xs=[];xs.push(()=>n*2);const total=(()=>xs.map(f=>f())[0])()',
    'const xs=[];xs.push(()=>n*2);const total=xs.map(f=>{consume(f);return f()})[0]',
    'const xs=[];xs.push(()=>n*2);const cb=xs[0];const total=xs.map(f=>f())[0]',
    'const xs=[];xs.push(()=>n*2);const ext={xs};const total=xs.map(f=>f())[0]',
    'const xs=[];xs.push(()=>n*2);const total=xs.map(function(f){save(arguments);return f()})[0]',
  ]) {
    assertStrictHint(body, 'FICT-R002')
    assertStrictHint(body, 'FICT-R005')
    await assertLiveDouble(body, 'globalThis.consume=()=>{};globalThis.save=()=>{};')
  }
  // The compiler cannot follow which functions run, so it only explains the escape.
  for (const body of [
    'const xs=[];xs.push=consume;xs.push(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];xs.map=consume;xs.push(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];Array.prototype.push=consume;xs.push(()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];Array.prototype.map=consume;xs.push(()=>n*2);const total=xs.map(f=>f())[0]',
  ]) {
    assertStrictHint(body, 'FICT-R002')
    assertStrictHint(body, 'FICT-R005')
  }
  // Setup runs the reader once and keeps its result.
  for (const body of [
    'const xs=[];xs.push(()=>n*2);const total=xs.map(f=>consume(f))[0]',
    'const xs=[];xs.push(()=>n*2);const total=xs.map(f=>f)[0]()',
    'const xs=[];xs.push(()=>n*2);const total=xs.map(async f=>f())[0]',
    'const xs=[];xs.push(async ()=>n*2);const total=xs.map(f=>f())[0]',
    'const xs=[];consume(xs.fill(()=>n*2));const total=xs.map(f=>f())[0]',
  ])
    assertStrictDiagnostic(body, 'FICT-R006')
})

test('reduction inputs include reads from the previous result', async () => {
  for (const [setup, expr] of [
    ['', '[1,2].reduce(a=>a(),()=>()=>n*2)'],
    ['', '[1,,2].reduceRight(a=>a(),()=>()=>n*2)'],
    ['', '[1,2,3].reduce(a=>a(),()=>()=>()=>n*2)'],
    ['', '[()=>()=>n*2,0,1].reduce(a=>a())'],
    ['', '[0,1,()=>()=>n*2].reduceRight(a=>a())'],
    ['const step=a=>a();', '[1,2].reduce(step,()=>()=>n*2)'],
    ['', '[0,1].reduce(a=>a.next(),{next(){return {next(){return n*2}}}})'],
    ['', '[0,1].reduce(a=>a.next,{get next(){return {get next(){return n*2}}}})'],
    ['', '[0,1].reduce((a=()=>n*2)=>a(),()=>undefined)'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('reduction inputs only invoke returned values reached by another step', async () => {
  for (const body of [
    '[1,2].reduce(a=>a(),()=>()=>hits++)',
    '[1,,2].reduceRight(a=>a(),()=>()=>hits++)',
    '[1,2,3].reduce(a=>a(),()=>()=>()=>hits++)',
    '[()=>()=>hits++,0,1].reduce(a=>a())',
    '[0,1,()=>()=>hits++].reduceRight(a=>a())',
    '[()=>hits++,()=>1].reduce((a,x)=>{a();return x},()=>0)',
    '[()=>1,()=>hits++].reduceRight((a,x)=>{a();return x},()=>0)',
    '[()=>0,()=>hits++,()=>1].reduce((a,x)=>{a();return x})',
    '[0,1].reduce(a=>{a();return ()=>hits++},()=>0)',
    'const step=a=>a();[1,2].reduce(step,()=>()=>hits++)',
    'function step(a){return a()}[1,2].reduce(step,()=>()=>hits++)',
    'const step=(_,a)=>a();[1,2].reduce(step.bind(null,0),()=>()=>hits++)',
    'const run=xs=>xs.reduce(a=>a(),()=>()=>hits++);run([0,1])',
    'const run=(xs,init)=>xs.reduce(a=>a(),init);run([0,1],()=>()=>hits++)',
    'const run=xs=>xs.reduce((a,x)=>{a();return x},()=>0);run([()=>hits++,()=>1])',
    '[0,1].reduce(a=>a.next(),{next(){return {next(){hits++}}}})',
    '[0,1].reduce(a=>a.next,{get next(){return {get next(){hits++}}}})',
    '[0,1].reduce((a=()=>hits++)=>a(),()=>undefined)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    '[1].reduce(a=>a(),()=>()=>hits++)',
    '[,2].reduceRight(a=>a(),()=>()=>hits++)',
    '[1,2].reduce(a=>a(),()=>()=>()=>hits++)',
    '[()=>()=>hits++,0].reduce(a=>a())',
    '[0,()=>()=>hits++].reduceRight(a=>a())',
    '[()=>0,()=>hits++].reduce((a,x)=>{a();return x},()=>0)',
    '[()=>hits++,()=>0].reduceRight((a,x)=>{a();return x},()=>0)',
    '[()=>0,()=>hits++].reduce((a,x)=>{a();return x})',
    '[1].reduce(a=>{a();return ()=>hits++},()=>0)',
    '[1,2].reduce(a=>a,()=>hits++)',
    '[0,1].reduce((a,x)=>x,()=>hits++)',
    '[0].reduce((a=()=>hits++)=>a(),()=>undefined)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('reduction inputs retain forwarded arrays and seeds across call order', async () => {
  for (const body of [
    '[0,1].reduce(({f})=>f(),{f(){return {f(){hits++}}}})',
    'const run=xs=>xs.reduce(a=>a(),()=>()=>hits++);run([0,1]);run([1])',
    'const run=xs=>xs.reduce(a=>a(),()=>()=>hits++);run([0]);run([1,2])',
    'const run=(seed)=>[1,2].reduce(a=>a(),seed);run(()=>()=>hits++);run(()=>()=>1)',
    'const run=(seed)=>[1,2].reduce(a=>a(),seed);run(()=>()=>1);run(()=>()=>hits++)',
    '[1,2].reduce(a=>a.call(null),()=>()=>hits++)',
    '[1,2].reduce(a=>a.apply(null,[]),()=>()=>hits++)',
    '[1,2].reduce((a=()=>hits++)=>{a()},()=>0)',
    '[1,2].reduce((a=()=>()=>hits++)=>a(),undefined)',
    '[1,2].reduce((...args)=>args[0](),()=>()=>hits++)',
    'const run=f=>f();[1,2].reduce(a=>run(a),()=>()=>hits++)',
    '[1,2].reduce((a=hits++)=>{},1)',
    '[1,2].reduce((a=hits++)=>a(),()=>{})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(xs,seed)=>xs.reduce(a=>a(),seed);run([1],()=>()=>hits++);run([1,2],()=>()=>1)',
    'const run=(xs,seed)=>xs.reduce(a=>a(),seed);run([1,2],()=>()=>1);run([1],()=>()=>hits++)',
    '[0].reduce(({f})=>f(),{f(){return {f(){hits++}}}})',
    '[1].reduce(a=>a.call(null),()=>()=>hits++)',
    '[1].reduce((a=()=>hits++)=>{a()},()=>0)',
    '[1].reduce((a=hits++)=>{},1)',
    '[1].reduce((a=hits++)=>a(),()=>{})',
    '[1,2].reduce((a=hits++)=>a+1,0)',
    '[1].reduce((...args)=>args[0](),()=>()=>hits++)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('repeated array spreads preserve positions and the number of reduction steps', async () => {
  for (const body of [
    'const a=[1];[...a,...a].reduce(a=>a(),()=>()=>hits++)',
    'const a=[1,2,3];[...a,...a].reduce(a=>a(),()=>()=>()=>()=>()=>()=>hits++)',
    'const a=[()=>0,()=>hits++,()=>0];const use=(...x)=>x[4]();use(...[...a,...a])',
    'const a=[1,2,3];const use=(...x)=>x[6]();use(...[...a,...a],()=>hits++)',
    'const a=[1,2,3];const b=[...a,...a];const fn=(...x)=>x[6]();fn.apply(null,[...b,()=>hits++])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[1];[...a,...a].reduce(a=>a(),()=>()=>()=>hits++)',
    'const a=[1];const use=(...x)=>x[2]();use(...[...a,...a],()=>0,()=>hits++)',
    'const a=[()=>0,()=>0,()=>hits++];const use=(...x)=>x[4]();use(...[...a,...a])',
    'const a=[1,2,3];const use=(...x)=>x[6]();use(...[...a,...a],()=>0,()=>hits++)',
    'const a=[1,2,3];const b=[...a,...a];const fn=(...x)=>x[6]();fn.apply(null,[...b,()=>0,()=>hits++])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('recursive walks keep unrelated helpers and sibling storage independent', () => {
  const helpers = Array.from({ length: 7 }, (_, i) => `function f${i}(x){return x} f${i}(0);`).join(
    '',
  )
  for (const walk of [
    'function walk(n){if(n){n.value=0;walk(n.left);walk(n.right)}} walk(input);',
    'function walk(n){if(n){sink.kept=n.data;step(n.left);step(n.right)}} function step(n){walk(n)} walk(input);',
    'function walk(){if(this){keep(this.data);walk.call(this.left);walk.call(this.right)}} walk.call(input);',
  ]) {
    const code = 'export function run(input,sink){' + walk + helpers + '}'
    assert.deepEqual(native.analyzeSync({ filename: 'walk.ts', code }).diagnostics, [])
    const result = transform(code)
    assert.ok(result.code, JSON.stringify(result.diagnostics))
  }
  for (const [key, escapes] of [
    ['data', true],
    ['other', false],
  ]) {
    const code = `import {$state} from 'fict';
    function App(sink){
      const count=$state(0);
      const values=[];
      function walk(n){ if(n){sink.kept=n.data;walk(n.left);walk(n.right)} }
      const leaf={${key}:values};const tree={left:{right:{left:{right:leaf}}}};walk(tree);
      values.run=()=>count;
      return count;
    }`
    const { diagnostics } = native.analyzeSync({ filename: 'walk.ts', code })
    assert.equal(
      diagnostics.some(d => d.code === 'FICT-R005' && d.line === 7),
      escapes,
      JSON.stringify(diagnostics),
    )
  }
})

test('exponential projections across distinct calls stop before partial code is emitted', () => {
  for (const effect of ['n.value=0', 'sink.value=n.value', 'keep(n.value)']) {
    let setup = 'function b0(n){' + effect + '}'
    for (let i = 1; i <= 12; i++) {
      setup += `function b${i}(n){b${i - 1}(n.left);b${i - 1}(n.right)}`
    }
    const code = 'export function outer(input, sink){' + setup + 'b12(input)}'
    for (const strictGuarantee of [true, false]) {
      const result = transform(code, { strictGuarantee })
      assert.ok(!result.code)
      assert.ok(
        result.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET' && d.severity === 'error'),
        JSON.stringify(result.diagnostics),
      )
    }
  }
})

test('returning the result of another local call bounds repeated alternatives', () => {
  const chain = (depth, inline) => {
    let setup = 'function h0(value){return value}'
    for (let i = 1; i <= depth; i++) {
      setup += `function h${i}(x){return flag?h${i - 1}(x.left):h${i - 1}(x.right)}`
    }
    return (
      setup +
      (inline
        ? `function use(x) { sink(x) } use(h${depth}(tree))`
        : `const node=h${depth}(tree); export {node}`)
    )
  }
  for (const inline of [true, false]) {
    assert.ok(transform(chain(6, inline)).code)
    for (const strictGuarantee of [true, false]) {
      const result = transform(chain(12, inline), { strictGuarantee })
      assert.ok(!result.code)
      assert.ok(
        result.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET' && d.severity === 'error'),
        JSON.stringify(result.diagnostics),
      )
    }
  }
})

test('local return values passed to another call preserve only the referenced fields', () => {
  for (const [action, callback] of [
    ['n.data.forEach = null', 'values.forEach(() => count)'],
    ['unknown(n.data)', 'values.forEach(() => count)'],
    ['sink.kept = n.data', 'values.run = () => count'],
  ]) {
    for (const [call, escapes] of [
      ['const node = get(); walk(node)', true],
      ['walk(get())', true],
      ['const replace = x => {x = {data: []}; return x}; walk(replace(tree))', false],
      ['walk((x => {x = {data: []}; return x})(tree))', false],
      ['walk((x => {const ref = {data: x}; return ref})(values))', true],
      ['const replace = x => {x = {data: values}; return x}; walk(replace({}))', true],
      ['const maybe = x => {if(flag) return x; x = {}; return x}; walk(maybe(tree))', true],
      ['const drop = x => {if(false) return x; return {}}; walk(drop(tree))', false],
      ['walk(id(get()))', true],
      ['walk(get?.())', true],
      ['walk((flag ? get : () => null)())', true],
      ['walk((function () { return {data: values} })())', true],
      ['walk(id.apply(null, [tree]))', true],
      ['walk(id.call(null, tree))', true],
      ['const first = obj => obj.child; walk(first({child: {data: values}}))', true],
      ['const first = obj => obj.child; walk(first({other: {data: values}}))', false],
      ['walk(id({ data: values }))', true],
      ['walk((() => ({ data: values }))())', true],
      ['const wrap = x => ({ data: x }); walk(wrap(values))', true],
      ['const first = obj => obj.child; walk(first({child: tree}))', true],
      ['const second = (x,y) => y; walk(second(tree, {data: []}))', false],
      ['walk({ other: get() })', false],
      ['const wrap = x => ({ other: x }); walk(wrap(values))', false],
    ]) {
      const code = `import { $state } from 'fict';
        function App(sink) {
          const count = $state(0), values = [];
          const tree = { data: values }, get = () => tree, id = x => x;
          function walk(n) { if (n) { ${action} } }
          ${call};
          ${callback};
          return count;
        }`
      const { diagnostics } = native.analyzeSync({ filename: 'returned.ts', code })
      assert.equal(
        diagnostics.some(d => d.code === 'FICT-R005' && d.line === 7),
        escapes,
        JSON.stringify({ action, call, diagnostics }),
      )
    }
  }
  // Even one call per level can double the number of returned fields.
  const nested = depth => `const pair = x => ({left:x,right:x});function use(x) { sink(x.left) }
     use(${'pair('.repeat(depth)}values${')'.repeat(depth)})`
  assert.ok(transform(nested(4)).code)
  const result = transform(nested(13))
  assert.ok(!result.code)
  assert.ok(
    result.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET' && d.severity === 'error'),
    JSON.stringify(result.diagnostics),
  )
})

test('local methods named call, apply and bind receive ordinary arguments', () => {
  for (const name of ['call', 'apply', 'bind']) {
    for (const [body, escapes] of [
      [`const obj={${name}(x){x.data.forEach=null}};obj.${name}(tree, [])`, true],
      [`const obj={${name}:x=>x};walk(obj.${name}(tree, []))`, true],
      [`const obj={data:values,${name}(){this.data.forEach=null}};obj.${name}()`, true],
      [`class Target{${name}(x){x.data.forEach=null}}const t=new Target(); t.${name}(tree)`, true],
      [`const obj={${name}(x){x.data.forEach=null}};obj.${name}({data:[]}, tree)`, false],
      [`const obj={${name}:x=>x};walk(obj.${name}({data:[]}, tree))`, false],
      [
        `walk.${name}(null, ${name === 'apply' ? '[tree]' : 'tree'})${name === 'bind' ? '()' : ''}`,
        true,
      ],
    ]) {
      const code = `import {$state} from 'fict';
        function App(){
          const count=$state(0), values=[], tree={data:values}
          function walk(x){x.data.forEach=null}
          ${body};
          values.forEach(()=>count)
          return count
        }`
      const { diagnostics } = native.analyzeSync({ filename: 'ordinary-method.ts', code })
      assert.equal(
        diagnostics.some(d => d.code === 'FICT-R005' && d.line === 6),
        escapes,
        JSON.stringify({ body, diagnostics }),
      )
    }
  }
})

test('replacing a local alias keeps old references distinct from a fresh literal', () => {
  for (const [effect, callback] of [
    ['node.data.forEach=null', 'values.forEach(()=>count)'],
    ['unknown(node.data)', 'values.forEach(()=>count)'],
    ['sink.kept=node.data', 'values.run=()=>count'],
  ]) {
    for (const [body, escapes] of [
      ['let n=tree;n={data:[]};visit(n)', false],
      ['let n=tree;const other={data:[]};n=other;visit(n)', false],
      ['let n=tree;visit(n);n={data:[]}', true],
      ['let n=tree;const previous=n;n={data:[]};visit(previous)', true],
      ['let n=tree;n={data:n.data};visit(n)', true],
      ['let n=tree;n={...n};visit(n)', true],
      ['let n=tree;n={data:[]};n.data=values;visit(n)', true],
      ['let n=tree;if(flag)n={data:[]};visit(n)', true],
      ['let n=values;n=[];visit({data:n})', false],
      ['let n=values;const previous=n;n=[];visit({data:previous})', true],
    ]) {
      const code = `import {$state} from 'fict'
        function App(sink,flag){
          const count=$state(0),values=[],tree={data:values}
          function visit(node){${effect}}
          ${body};
          ${callback};
          return count
        }`
      const { diagnostics } = native.analyzeSync({ filename: 'replacement.ts', code })
      assert.equal(
        diagnostics.some(d => d.code === 'FICT-R005' && d.line === 6),
        escapes,
        JSON.stringify({ body, effect, diagnostics }),
      )
    }
  }
})

test('omitted and undefined parameters propagate effects through the selected default', () => {
  for (const [effect, callback] of [
    ['n.data.forEach=null', 'values.forEach(()=>count)'],
    ['unknown(n.data)', 'values.forEach(()=>count)'],
    ['sink.kept=n.data', 'values.run=()=>count'],
  ]) {
    for (const [params, body, escapes] of [
      ['n=tree', 'visit()', true],
      ['n=tree', 'visit(undefined)', true],
      ['n=tree', 'visit(void 0)', true],
      ['n=tree', 'visit.apply(null,[,])', true],
      ['n=tree', 'visit.call(null)', true],
      ['n=tree', 'visit(...[undefined])', true],
      ['n=tree', 'visit(flag ? undefined : {})', true],
      ['n=tree', 'visit(false ? undefined : {})', false],
      ['n=tree', 'visit(null)', false],
      ['n=tree', 'visit(0)', false],
      ['n=tree', 'visit({})', false],
      ['n=tree', 'const undefined={data:[]};visit(undefined)', false],
      ['n=tree', 'const call=visit.bind(null,{data:[]});call()', false],
      ['n=tree', 'void visit', false],
      ['{n}={n:tree}', 'visit()', true],
      ['[n]=[tree]', 'visit()', true],
      ['first,n=first', 'visit(tree)', true],
      ['first,n=first', 'visit(tree,{});visit({})', false],
      ['first=tree,second=first,n=second', 'visit()', true],
      ['first,n={data:first}', 'visit(values)', true],
      ['first,n=first.child', 'visit({child:tree})', true],
      ['n=current', 'current={data:[]};visit()', false],
      ['n=current', 'visit();current={data:[]}', true],
      ['n', 'const get=(x=tree)=>x;visit(get())', true],
    ]) {
      const code = `import {$state} from 'fict'
        function App(sink,flag){
          const count=$state(0),values=[],tree={data:values}
          let current=tree
          function visit(${params}){if(n){${effect}}}
          ${body};
          ${callback};
          return count
        }`
      const { diagnostics } = native.analyzeSync({ filename: 'defaults.ts', code })
      assert.equal(
        diagnostics.some(d => d.code === 'FICT-R005' && d.line === 7),
        escapes,
        JSON.stringify({ params, body, effect, diagnostics }),
      )
    }
  }
})

test('default arguments stop before emitting exponentially many nested field paths', () => {
  const source = (depth, branch) => {
    let params = 'x0=tree'
    for (let i = 1; i <= depth; i++) {
      const input = 'x' + (i - 1)
      params += ',x' + i + '=' + (branch ? `{left:${input},right:${input}}` : input)
    }
    return `const tree={data:[]};function visit(${params}){other(x${depth}.data)}visit()`
  }
  assert.ok(transform(source(96, false)).code)
  assert.ok(transform(source(4, true)).code)
  for (const strictGuarantee of [true, false]) {
    const result = transform(source(18, true), { strictGuarantee })
    assert.ok(!result.code)
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET' && d.severity === 'error'),
      JSON.stringify(result.diagnostics),
    )
  }
})

test('defaults inside destructured parameters follow the supplied fields at each call', () => {
  for (const [effect, callback] of [
    ['n.data.forEach=null', 'values.forEach(()=>count)'],
    ['unknown(n.data)', 'values.forEach(()=>count)'],
    ['sink.kept=n.data', 'values.run=()=>count'],
  ]) {
    for (const [params, body, escapes] of [
      ['{n=tree}', 'visit({})', true],
      ['{n=tree}', 'visit({n:undefined})', true],
      ['{n=tree}', 'visit({n:null})', false],
      ['{n=tree}', 'visit({n:{data:[]}})', false],
      ['{n=tree}', 'visit({n:{data:[]},...{n:undefined}})', true],
      ['{n=tree}', 'visit({...{n:undefined},n:{data:[]}})', false],
      ['[n=tree]', 'visit([])', true],
      ['[n=tree]', 'visit([undefined])', true],
      ['[n=tree]', 'visit([,tree])', true],
      ['[n=tree]', 'visit([... [{data:[]}]])', false],
      ['[a,...[n=tree]]', 'visit([1])', true],
      ['...[n=tree]', 'visit()', true],
      ['{inner:{n=tree}}', 'visit({inner:{}})', true],
      ['{inner:{n=tree}}', 'visit({inner:{n:{data:[]}}})', false],
      ['{n=tree}={n:{data:[]}}', 'visit()', false],
      ['{n=tree}={n:{data:[]}}', 'visit({})', true],
      ['{child:n=tree}', 'visit({})', true],
      ['{child:{n}={n:tree}}', 'visit({})', true],
      ['x,{n=x}', 'visit(tree,{})', true],
      ['x,{n=x}', 'visit(tree,{n:{data:[]}});visit({data:[]},{})', false],
      ['{n=tree}', 'visit.call(null,{})', true],
      ['{n=tree}', 'visit.apply(null,[{}])', true],
      ['{n=tree}', 'const arg={n:{}};delete arg.n;visit(arg)', true],
      ['{n=tree}', 'const arg={};arg.n={data:[]};visit(arg)', false],
      ['{n=tree}', 'const x={n:{data:[]}};visit(x);x.n=undefined', false],
      ['{n=tree}', 'const x={n:undefined};visit(x);x.n={data:[]}', true],
      ['{n=tree}', 'const x={n:{data:[]}};visit(x);delete x.n', false],
      ['{n=tree}', 'const x={n:{data:[]}};visit({...x})', false],
      ['{n=tree}', 'const x={};visit({...x})', true],
      ['{n=tree}', 'const a=undefined;visit({n:a})', true],
      ['{n=tree}', 'const a=undefined;visit({n:a,n:{data:[]}})', false],
      ['{n=tree}', 'visit({n:tree,n:{data:[]}})', false],
      ['{n=tree}', 'visit({n:flag?undefined:{data:[]}})', true],
      ['{n=tree}', 'visit(flag?{}:{n:{data:[]}})', true],
      ['{inner:{n=tree}}', 'const child={n:{data:[]}};visit({inner:child})', false],
      ['{inner:{n=tree}}', 'const child={};visit({inner:child})', true],
      ['{inner:{n=tree}}', 'const arg={inner:{}};visit(arg)', true],
      ['{inner:{n=tree}}', 'const arg={inner:{n:{data:[]}}};visit(arg)', false],
      ['{n=tree}', 'const x=[{}];visit(...x)', true],
      ['{n=tree}', 'const run=visit.bind(null,{});run()', true],
      ['{n=tree}', 'const arg={get n(){return undefined}};visit(arg)', true],
      ['{n=tree}', 'visit({get n(){return undefined}})', true],
      ['{n=tree}', 'const arg=Object.create({n:{data:[]}});visit(arg)', false],
      ['{n=tree}', 'const x=flag?{n:{data:[]}}:{};visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)delete x.n;visit(x)', true],
      ['{n=tree}', 'const x={};if(flag)x.n={data:[]};visit(x)', true],
      ['{n=tree}', 'const x={n:undefined};if(flag)x.n={data:[]};visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};visit(x);if(flag)x.n=undefined', false],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)Reflect.deleteProperty(x,"n");visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)delete x.n;x.n={data:[]};visit(x)', false],
      ['{n=tree}', 'const x={n:void 0};visit(x);x.n={data:[]}', true],
      ['{n=tree}', 'const x={n:{data:[]}};visit(x);x.n=void 0', false],
      ['{n=tree}', 'visit({n:(0,undefined)})', true],
      ['{n=tree}', 'visit(false?{}:{n:{data:[]}})', false],
      ['{n=tree}', 'visit({n:false?undefined:{data:[]}})', false],
      ['{n=tree}', 'const x={n:{data:[]}};visit({n:undefined,...x})', false],
      ['{n=tree}', 'const x={n:undefined};visit({n:{data:[]},...x})', true],
      ['{n=tree}', 'const child={n:{data:[]}};const x=[child];visit(...x)', false],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)x.n={data:[]};visit(x)', false],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)x.n=undefined;visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};if(flag)x.n=void 0;visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};const y=x;if(flag)delete y.n;visit(x)', true],
      ['{n=tree}', 'const x={n:{data:[]}};Object.freeze(x);if(flag)delete x.n;visit(x)', false],
      ['{n=tree}', 'const x={n:{data:[]}};visit({n:x.n})', false],
      ['{n=tree}', 'const x={};visit({n:x.n})', true],
      ['{n=tree}', 'const arg=Object.create({n:undefined});visit(arg)', true],
      ['{n=tree}', 'const arg=Object.create({n:{data:[]}});visit({...arg})', true],
      ['{n=tree}', 'const x={n:{data:[]}};const y={...x};visit(y)', false],
      ['{n=tree}', 'const x={n:{data:[]}};visit([x][0])', false],
      ['{n=tree}', 'void visit', false],
      ['n', 'function get({n=tree}){return n}visit(get({}))', true],
      ['n', 'function get({n=tree}){return n}visit(get({n:{data:[]}}))', false],
    ]) {
      const code = `import {$state} from 'fict'
        function App(sink,flag){
          const count=$state(0),values=[],tree={data:values}
          let current=tree
          function visit(${params}){if(n){${effect}}}
          ${body};
          ${callback};
          return count
        }`
      const { diagnostics } = native.analyzeSync({ filename: 'destructured-defaults.ts', code })
      assert.equal(
        diagnostics.some(d => d.code === 'FICT-R005' && d.line === 7),
        escapes,
        JSON.stringify({ params, body, effect, diagnostics }),
      )
    }
  }
})

test('storage analysis bounds repeated spread projections before copying callable aliases', () => {
  const chain = (value, depth) => {
    let setup = 'const a0=[' + value + '];'
    for (let i = 1; i <= depth; i++)
      setup += 'const a' + i + '=[...a' + (i - 1) + ',...a' + (i - 1) + '];'
    return setup
  }
  for (const body of [
    chain('()=>hits++', 70) + 'a70.forEach(f=>f())',
    'const fn=()=>hits++;' + chain('fn', 70) + 'a70.forEach(f=>f())',
    'const a=[];a.length=5000;const b=[...a,...a]',
  ]) {
    for (const strictGuarantee of [true, false]) {
      const result = transform(
        "import {$memo} from 'fict';let hits=0;function App(){const total=$memo(()=>{" +
          body +
          ';return 1});return <p>{total}</p>}',
        { strictGuarantee },
      )
      assert.ok(!result.code)
      assert.ok(
        result.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET' && d.severity === 'error'),
        JSON.stringify(result.diagnostics),
      )
    }
  }
  assertStrictDiagnostic(
    'const total=$memo(()=>{' + chain('()=>hits++', 5) + 'a5.forEach(f=>f());return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
  const reset = chain('1', 18).replace('const a2=', 'a1.length=0;const a2=')
  assert.ok(transform('export function size(){' + reset + 'return a18.length}').code)
})

test('JSON analysis skips unoccupied slots without dropping indexed getters or toJSON hooks', () => {
  for (const body of [
    'const a=[];a.length=50000;return JSON.stringify(a)',
    'const a=[];a.length=50000;return JSON.stringify({value:1},a)',
    'const a=[{toJSON(){return 1}}];a.length=50000;return JSON.stringify(a)',
  ]) {
    const result = transform('export function encode(){' + body + '}')
    assert.ok(result.code, JSON.stringify(result.diagnostics))
  }
  for (const body of [
    'const a=[{toJSON(){values.forEach=null;return 1}}];a.length=5000;JSON.stringify(a)',
    'const a=[];Object.defineProperty(a,"0",{get(){values.forEach=null;return 1}});a.length=5000;JSON.stringify(a)',
    'const a=[];Object.defineProperty(a,"0",{get(){values.forEach=null;return "key"}});a.length=5000;JSON.stringify({key:1},a)',
  ]) {
    assertStrictHint(
      'const values=[];' + body + ';values.forEach(()=>n);const total=n*2',
      'FICT-R005',
    )
  }
  const open = transform(
    'export function encode(){const a=[];Object.setPrototypeOf(a,{get 0(){return 1}});a.length=5000;return JSON.stringify(a)}',
  )
  assert.ok(!open.code)
  assert.ok(open.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET'))
})

test('JSON analysis reuses only completed shared paths without serialization hooks', async () => {
  const graph = (value, depth) => {
    let setup = 'const v0={' + value + '};'
    for (let i = 1; i <= depth; i++)
      setup += 'const v' + i + '=[v' + (i - 1) + ',v' + (i - 1) + '];'
    return setup + 'JSON.stringify(v' + depth + ');'
  }
  for (const body of [graph('item:1', 24), 'const a=[];a[0]=a;JSON.stringify(a);']) {
    const result = transform('export function encode(){' + body + '}')
    assert.ok(result.code, JSON.stringify(result.diagnostics))
  }
  for (const hook of ['get item(){return ++hits}', 'toJSON(){return ++hits}']) {
    const result = transform(
      'export function Scenario(){let hits=0;' + graph(hook, 4) + 'return hits}',
    )
    assert.ok(result.code, JSON.stringify(result.diagnostics))
    assert.equal(
      await executeCommonJsAsync(result.code, { exportName: 'Scenario', arguments: [] }),
      16,
    )
  }
  const large = transform('export function encode(){' + graph('get item(){return 1}', 15) + '}')
  assert.ok(!large.code)
  assert.ok(large.diagnostics.some(d => d.code === 'FICT-PASS-BUDGET'))
})

test('skip only iterator callbacks known to have no visits', async () => {
  for (const body of [
    '[1].map(()=>hits++)',
    '[,1].forEach(()=>hits++)',
    '[,].find(()=>hits++)',
    '[,].findIndex(()=>hits++)',
    '[,,].findLast(()=>hits++)',
    '[...[,]].map(()=>hits++)',
    '[0,1].reduce(()=>hits++)',
    '[0].reduceRight(()=>hits++,0)',
    '[1,2].sort(()=>hits++)',
    'const a=[];a.push(1);a.map(()=>hits++)',
    'const a=[];a[3]=1;a.forEach(()=>hits++)',
    'const a=[];a.splice(0,0,1);a.map(()=>hits++)',
    'const a=[];const b=a;b.push(1);a.map(()=>hits++)',
    'const a=[];a.map=(fn)=>fn();a.map(()=>hits++)',
    'const run=xs=>xs.map(()=>hits++);run([1]);run([])',
    '[].map((hits++,()=>1))',
    '[].reduce(()=>1,hits++)',
    '[].map(()=>0,hits++)',
    'const run=xs=>xs.map(()=>hits++);run([]);run([1])',
    'const run=xs=>{xs.push(1);xs.map(()=>hits++)};run([])',
    'const a=[];const run=xs=>xs.map(()=>hits++);a.push(1);run(a)',
    'const x=[1];[...x].forEach(()=>hits++)',
    'const x=[];x[0]=1;[...x].map(()=>hits++)',
    'const items=[,];items.findLastIndex(()=>hits++)',
    '[,1].reduceRight(()=>hits++,1)',
    '[,1,2].reduceRight(()=>hits++)',
    '[undefined,1,2].sort(()=>hits++)',
    'const a=[];Object.defineProperty(a,"0",{value:1});a.map(()=>hits++)',
    'const a=[];const callback=()=>hits++;callback();a.map(callback)',
    'const run=xs=>xs.map(()=>hits++);const outer=a=>run(a);outer([1]);outer([])',
    'const run=xs=>xs.map(()=>hits++);const outer=a=>run(a);outer([]);outer([1])',
    'const a=[];const run=xs=>xs.map(()=>hits++);run(a);a.push(1);run(a)',
    'const arr=[];const use=(cb)=>{arr.push(0);return cb};arr.map(use(()=>hits++))',
    'const cb=()=>hits++;const run=xs=>xs.map(cb);run([1]);run([])',
    '({map(cb){cb()}}).map(()=>hits++)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    '[].map(()=>hits++)',
    '[,].map(()=>hits++)',
    '[,,].forEach(()=>hits++)',
    '[].some(()=>hits++)',
    '[].every(()=>hits++)',
    '[].filter(()=>hits++)',
    '[].find(()=>hits++)',
    '[].findLast(()=>hits++)',
    '[].flatMap(()=>hits++)',
    '[].reduce(a=>a(),()=>hits++)',
    '[()=>hits++].reduce(a=>a())',
    '[,()=>hits++,].reduceRight(a=>a())',
    '[,].reduce(()=>hits++,0)',
    '[].reduceRight(()=>hits++,1)',
    '[1].sort(()=>hits++)',
    '[,1].sort(()=>hits++)',
    '[undefined,1].sort(()=>hits++)',
    'const a=[];a.map(()=>hits++)',
    'const a=[,,];const b=a;b.forEach(()=>hits++)',
    'const a=[];[...a].map(()=>hits++)',
    'const run=xs=>xs.map(()=>hits++);run([])',
    'const x=[];[...x].map(()=>hits++)',
    'const run=xs=>xs.map(()=>hits++);run([]);run([,])',
    'const f=()=>hits++;[].map(f)',
    '[].reduceRight((a=hits++)=>a,undefined)',
    '[,,].map((a=hits++)=>a)',
    'const a=[];const b=a;b.map(()=>hits++)',
    '[1].reduce(a=>{hits++;return a})',
    'const run=xs=>xs.map(()=>hits++);const outer=a=>run(a);outer([]);outer([])',
    'const cb=async ()=>hits++;[].map(cb)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('skip only unreachable callback reads in mutable snapshots', async () => {
  for (const [setup, value] of [
    ['let total=0;total=[].map(()=>n).length', 0],
    ['let total=0;total=[,].map(()=>n).length', 1],
    ['let total=0;total=[].reduce(()=>n,0)', 0],
    ['let total=0;total=[0].reduceRight(()=>n)', 0],
    ['let total=0;total=[0].sort(()=>n)[0]', 0],
    ['let total=0;[].forEach(()=>{total=n})', 0],
    ['let total=0;const a=[];a.forEach(()=>{total=n})', 0],
    ['let total=0;const a=[];const b=a;total=b.map(()=>n).length', 0],
    ['let x=0;x=n*2;const total=[].map(()=>x).length', 0],
    ['let x=0;x=n*2;const total=[,].map(()=>x).length', 1],
    ['let x=0;x=n*2;const total=[].reduce(()=>x,0)', 0],
    ['let x=0;x=n*2;const total=[0].reduceRight(()=>x)', 0],
    ['let total=0;const run=()=>{total=n};[].forEach(run)', 0],
    ['let total=0;([].forEach)(()=>{total=n})', 0],
    ['let total=0;function run(){total=n} [].forEach(run)', 0],
  ]) {
    for (const fine of [true, false]) {
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=$state(1);' + setup + ';return <button onClick={()=>n++}>{n}:{total}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['1:' + value, '2:' + value],
        setup,
      )
    }
  }
  for (const setup of [
    'let total=0;total=[1].map(()=>n).length',
    'let total=0;total=[,].find(()=>n)',
    'let total=0;total=[1].reduce(()=>n,0)',
    'let total=0;total=[0,1].reduceRight(()=>n)',
    'let total=0;total=[0,1].sort(()=>n)[0]',
    'let total=0;[1].forEach(()=>{total=n})',
    'let total=0;const a=[];a.push(1);a.forEach(()=>{total=n})',
    'let total=0;const a=[];const b=a;a[0]=1;total=b.map(()=>n).length',
    'let x=0;x=n*2;const total=[1].map(()=>x)[0]',
    'let x=0;x=n*2;const total=[,].find(()=>x)',
    'let x=0;x=n*2;const total=[0].reduce(()=>x,0)',
    'let x=0;x=n*2;const total=[0,1].reduceRight(()=>x)',
    'let total=0;const run=()=>{total=n};[1].forEach(run)',
    'let total=0;[].map(()=>n, total=n)',
    'let total=0;function run(){total=n} [].forEach(run);run()',
    'let total=0;const run=()=>{total=n};[].forEach(run);[1].forEach(run)',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
})

test('array edits start with the expanded initializer', async () => {
  for (const body of [
    'const a=[...[()=>hits++]];a.reverse();a.map(f=>f())',
    'const a=[...[()=>hits++]];a.unshift(()=>0);a.map(f=>f())',
    'const a=[...[()=>hits++,()=>0]];a.pop();a.map(f=>f())',
    'const a=[...[()=>hits++,()=>0]];a.push(()=>0);a.map(f=>f())',
    'const a=[...[()=>0,()=>hits++],()=>0];a.reverse();a[1]()',
    'const xs=[()=>hits++,()=>1];const a=[...xs,...xs];a.splice(0,2);a.map(f=>f())',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[...[()=>1,()=>hits++]];a.fill(()=>1);a.map(f=>f())',
    'const a=[...[()=>0,()=>hits++]];a.pop();a.map(f=>f())',
    'const a=[...[()=>0],()=>hits++];a.pop();a.map(f=>f())',
    'const a=[...[()=>hits++,()=>1]];a.shift();a.map(f=>f())',
    'const a=[...[()=>1],()=>hits++];a.unshift(()=>1);a[1]()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('array readers follow edited spread initializers', async () => {
  for (const [setup, expr] of [
    ['const a=[...[()=>n*2]];a.reverse();', 'a.map(f=>f())[0]'],
    ['const a=[...[()=>1,()=>n*2]];a.shift();', 'a.map(f=>f())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('spread arguments use the length after removals and skip holes when reducing', async () => {
  for (const body of [
    'const a=[()=>0,()=>hits++];a.pop();const f=(x,y=()=>hits++)=>y();f(...a)',
    'const a=[()=>0,()=>hits++];a.pop();const f=(x,y)=>y();f(...a,()=>hits++)',
    'const a=[1];a.shift();const run=(x=hits++)=>x;run(...a)',
    'const a=[1];a.shift();const run=(x)=>x();run(...a,()=>hits++)',
    'const a=[1];a.pop();const run=(x=hits++)=>x;run.apply(null,a)',
    'const a=[1];a.pop();const run=(x=hits++)=>x;run(...a)',
    'const a=[0,1];a.splice(0,2);const run=(f=()=>hits++)=>f();run(...a)',
    'const a=[1];a.pop();const run=f=>f();run.bind(null,...a)(()=>hits++)',
    'const a=[()=>hits++,()=>1];a.pop();a.push(()=>1);a.reduce((f,g)=>f())',
    'const a=[,()=>hits++];a.reverse();a.reverse();a.push(()=>0);a.reduce((f)=>f())',
    'const a=[1];a.pop();const [x=hits++]=a',
    'const a=[1];a.pop();const run=([x=hits++])=>x;run(a)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[1];a.pop();const run=(x=hits++)=>x;run(...a,1)',
    'const a=[()=>1,()=>hits++];a.pop();const run=(x,y)=>y();run(...a,()=>0)',
    'const a=[()=>hits++,()=>1];a.shift();const run=f=>f();run.apply(null,a)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('removed arguments expose reactive parameter defaults', async () => {
  for (const [setup, expr] of [
    ['const a=[1];a.shift();const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];a.pop();const run=(x=n*2)=>x;', 'run.apply(null,a)'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('assigning array length truncates old callbacks and extends with holes', async () => {
  for (const body of [
    'const a=[];a.length=2;a.fill(()=>hits++);a.map(f=>f())',
    'const a=[];a.length=2;a.find((x=hits++)=>x)',
    'const a=[()=>hits++,()=>0];a.length=1;a.reverse();a.map(f=>f())',
    'const a=[1];a.length=0;const run=(x=hits++)=>x;run(...a)',
    'const a=[()=>1];const b=a;b.length=0;a.push(()=>hits++);a[0]()',
    'const a=[];a.length=2;const run=(x,y,f)=>f();run(...a,()=>hits++)',
    'const a=[()=>hits++,()=>1];a.length=1;a.reverse();a[0]()',
    'const a=[()=>hits++];if(n>1)a.length=0;a.map(f=>f())',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[()=>hits++];a.length=0;a.map(f=>f())',
    'const a=[()=>hits++];a.length=0;a.push(()=>0);a.map(f=>f())',
    'const a=[()=>hits++];a.length=0;a.push(()=>0);a[0]()',
    'const a=[()=>0,()=>hits++];const size=1;a["length"]=size;a.map(f=>f())',
    'const a=[()=>hits++];a.length=0;a.length=1;a.map(f=>f())',
    'const a=[()=>hits++];a.length=0;a.length=1;a.find((x=0)=>x)',
    'const a=[];a.length=3;a.map((x=hits++)=>x)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('array length changes expose defaults and allow isolated readers', async () => {
  for (const [setup, expr] of [
    ['const a=[1];a.length=0;const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[()=>1];a.length=0;a.push(()=>n*2);', 'a.map(f=>f())[0]'],
    ['const a=[];a.length=1;a.fill(()=>n*2);', 'a.map(f=>f())[0]'],
    ['const a=[];const b=a;b["length"]=1;a.fill(()=>n*2);', 'a.map(f=>f())[0]'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('memo writes through local aliases retain data member and setter checks', async () => {
  for (const body of [
    'const a=[];const b=a;b[0]=()=>hits++;a[0]()',
    'const a=[];const b=a;b[0]=()=>hits++;a.map(f=>f())',
    'const a=[];const b=a;b[hits++]=1',
    'const a=[1];const b=a;b[0]=hits++',
    'const a={set x(v){hits+=v}};const b=a;b.x=1',
    'const a={__proto__:{set x(v){hits+=v}}};const b=a;b.x=1',
    'const a={};const b=a;b.__proto__={}',
    'const a={};const b=a;b.read=()=>hits++;a.read()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[()=>hits++];const b=a;b.length=0;a.length=1;a.map(f=>f())',
    'const a=[];const b=a;b[0]=1;b[0]++',
    'const a=[()=>hits++];const b=a;const c=b;c[0]=()=>0;a.map(f=>f())',
    'const a=[()=>1];const b=a;b[0]=()=>hits++;a[0]=()=>1;a.map(f=>f())',
    'const a={x:1};const b=a;b.x++;b.x=n',
    'const a={x:1,set y(v){hits+=v}};const b=a;const c=b;c.x=2',
    'const a={};const b=a;b.f=()=>hits++;b.f=()=>1;a.f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('a local alias never makes an outer write memo local', () => {
  for (const body of [
    'const b=outside;b[0]=n',
    'const b=box;const c=b;c.x=n',
    'const a=[];let b=a;b=outside;b.length=0',
    'const a={child:outside};const b=a.child;b[0]++',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'const outside=[1];const box={x:1};',
    )
  }
})

test('fill materializes the covered holes in edited arrays', async () => {
  for (const body of [
    'const a=[,,,];a.fill(()=>hits++);a.shift();a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++);a[0]=()=>0;a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++);a.copyWithin(0,1);a.map(f=>f())',
    'const a=[,];a.fill();a.map((x=hits++)=>x)',
    'const a=[,];a.splice(0,1,...[,]);a.map((x=hits++)=>x)',
    'const a=[,,];a.fill(()=>hits++);a.pop();a.map(f=>f())',
    'const a=[,,];a.fill(()=>hits++);const run=(x,y)=>y();run(...a)',
    'const a=[,,,];a.fill(()=>hits++,-2);a.shift();a.shift();a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++,1,3);a.splice(0,2);a.map(f=>f())',
    'const a=[,];a.fill(()=>hits++,-0);a.map(f=>f())',
    'const a=[,];a.fill(()=>hits++,-0.5);a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++);a.reduce((f,g)=>g())',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[,,,];a.fill(()=>hits++,1,2);a.shift();a.shift();a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++,2,1);a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++);a.fill(()=>1,0,3);a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++,-2);a.splice(1);a.map(f=>f())',
    'const a=[,,,];a.fill(()=>hits++);a.length=0;a.map(f=>f())',
    'const a=[,,,];a.fill(()=>1);a.find((x=hits++)=>x)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('sparse fill readers survive later shifts, writes and spread calls', async () => {
  for (const [setup, expr] of [
    ['const a=[,,,];a.fill({f:()=>n*2});a.shift();', 'a.map(x=>x.f())[0]'],
    ['const a=[,];a.fill();', 'a.map((x=n*2)=>x)[0]'],
    ['const a=[,,,];a.fill({f:()=>n*2});a[0]={f:()=>1};', 'a.map(x=>x.f())[1]'],
    ['const a=[,,];a.fill({f:()=>n*2});const run=(x,y)=>y.f();', 'run(...a)'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('conditional array edits include callable values at their possible positions', async () => {
  for (const body of [
    'const a=[()=>0,()=>hits++];if(n>0)a.reverse();a[0]()',
    'const a=[()=>0,()=>hits++];if(n>0)a.shift();a[0]()',
    'const a=[()=>0];if(n>0)a.unshift(()=>hits++);a[0]()',
    'const a=[()=>0];if(n>0)a.splice(0,1,()=>hits++);a[0]()',
    'const a=[()=>0,()=>hits++];if(n>0)a.copyWithin(0,1);a[0]()',
    'const a=[];if(n>0)a.push(()=>hits++);a.map(f=>f())',
    'const a=[()=>hits++,()=>0];if(n>1)a.reverse();a[0]()',
    'const a=[()=>0,()=>hits++];if(n>1)a.shift();const f=x=>x();f(...a)',
    'const a=[()=>0,()=>hits++];if(n>1)a.splice(0,1);const [f]=a;f()',
    'const a=[()=>hits++,()=>0];if(n>1)a.unshift(()=>0);a[1]()',
    'const a=[()=>0,()=>hits++];if(n>1)a.copyWithin(0,1);if(n>1)a.copyWithin(0,0);a[0]()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[()=>0,()=>hits++,()=>0];if(n>1)a.reverse();a[0]()',
    'const a=[()=>0,()=>0,()=>hits++];if(n>1)a.shift();a[0]()',
    'const a=[()=>0,()=>0];if(n>1)a.splice(1,0,()=>hits++);a[0]()',
    'const a=[()=>0,()=>hits++];if(n>1)a.reverse();a[0]=()=>0;a[0]()',
    'const a=[()=>0,()=>0];if(n>1)a.copyWithin(0,1);a[0]()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('conditional array movements expose possible reactive reads', async () => {
  for (const [setup, expr] of [
    ['const a=[()=>1,()=>n*2];if(true)a.reverse();', 'a[0]()'],
    ['const a=[()=>1,()=>n*2];if(true)a.shift();', 'a[0]()'],
    ['const a=[()=>1,()=>n*2];if(true)a.splice(0,1);', 'a[0]()'],
    ['const a=[()=>1,()=>n*2];if(true)a.copyWithin(0,1);', 'a[0]()'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('repeated conditional array copies retain a bounded set of possible callbacks', () => {
  const body = 'const a=[()=>hits++,()=>0];' + 'if(n>1)a.copyWithin(0,0);'.repeat(40)
  assertStrictDiagnostic(
    'const total=$memo(()=>{' + body + 'a[0]();return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
})

test('array spreads copy callbacks as of the spread expression', async () => {
  for (const body of [
    'const a=[()=>hits++];const b=[...a];a[0]=()=>0;b.map(f=>f())',
    'const a=[()=>0];a[0]=()=>hits++;const b=[...a];b.map(f=>f())',
    'const a=[()=>0];a[0]=()=>hits++;const b=[];b.push(...a);b.map(f=>f())',
    'const a=[()=>1];a[0]=()=>hits++;a.push(...a);a[1]()',
    'const a=[()=>0];a.push(()=>hits++);const b=[...a];b.map(f=>f())',
    'const a=[()=>0];a.push(()=>hits++);const b=[...a];b.reverse();b.map(f=>f())',
    'const a=[()=>0];a[0]=()=>hits++;const b=[...a];a[0]=()=>0;b.map(f=>f())',
    'const a=[()=>0];a[0]=()=>hits++;const b=[...a];const c=[...b];c.map(f=>f())',
    'const a=[()=>0];if(n>1)a[0]=()=>hits++;const b=[...a];b.map(f=>f())',
    'const a=[()=>0];a.shift();const run=f=>f();run(...[...a,()=>hits++])',
    'const a=[()=>0];a[0]=()=>hits++;const b=[];b.splice(0,0,...a);b[0]()',
    'const a=[()=>0];a[0]=()=>hits++;const b=[];b.unshift(...a);b.map(f=>f())',
    'const a=[];const alias=a;a.push(()=>hits++);const b=[...alias,...alias];b.shift();b.map(f=>f())',
    'const a=[()=>0];const b=[...a];a[0]=()=>hits++;const c=[...b,...a];c.map(f=>f())',
    'const a=[()=>0];a[0]=()=>hits++;const b=[];b.push(...a);a[0]=()=>0;b.map(f=>f())',
    'const a=[,];a.push(1);const b=[...a];b.reverse();b.map((x=hits++)=>x)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[()=>hits++];a[0]=()=>0;const b=[...a];b.map(f=>f())',
    'const a=[()=>hits++];a[0]=()=>0;a.push(...a);a[1]()',
    'const a=[()=>hits++];a.pop();const b=[...a];b.map(f=>f())',
    'const a=[()=>hits++];a[0]=()=>1;const b=[];b.push(...a);b.map(f=>f())',
    'const a=[()=>0];const b=[...a];a[0]=()=>hits++;b.map(f=>f())',
    'const a=[()=>hits++];a[0]=()=>1;const b=[...a];a[0]=()=>hits++;b.map(f=>f())',
    'const a=[()=>hits++];a.shift();const b=[...a,...a];b.push(()=>0);b.map(f=>f())',
    'const a=[()=>1];a.push(()=>hits++);const b=[...a];b.pop();b.map(f=>f())',
    'const a=[()=>1];const b=[];b.push(...a);a[0]=()=>hits++;b.map(f=>f())',
    'const a=[()=>hits++];a[0]=()=>0;const b=[...a];const c=[...b];c.map(f=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('copied reader arrays retain the values available at copy time', async () => {
  for (const [setup, expr] of [
    ['const a=[()=>1];a[0]=()=>n*2;const b=[...a];', 'b.map(f=>f())[0]'],
    ['const a=[()=>1];a[0]=()=>n*2;const b=[...a];a[0]=()=>1;', 'b.map(f=>f())[0]'],
    ['const a=[()=>1];a[0]=()=>n*2;const b=[...a];const c=[...b];', 'c.map(f=>f())[0]'],
    ['const a=[];a.push({f:()=>n*2});const b=[...a];b.reverse();', 'b.map(x=>x.f())[0]'],
    ['const a=[1];a.pop();const b=[];b.push(...a);const run=(x=n*2)=>x;', 'run(...b)'],
    ['const a=[1];a.pop();const b=[1];b.splice(0,1,...a);const run=(x=n*2)=>x;', 'run(...b)'],
    ['const a=[1];a[0]=()=>n*2;const b=[...a];', 'b[0]()'],
    ['const a=[];a[5500]=()=>n*2;const b=[...a];', 'b[5500]()'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('spreading an array does not transfer ownership to a retaining function', async () => {
  for (const body of [
    'const a=[];a[0]={f:()=>n*2};consume(...a);const total=n*2',
    'const a=[()=>n*2];const b=[...a];consume(...b);const total=n*2',
  ]) {
    assertStrictHint(body, 'FICT-R002')
    assertStrictHint(body, 'FICT-R005')
    await assertLiveDouble(body, 'globalThis.consume=()=>{};')
  }
})

test('edited array copies keep distant slots and reuse pre-call values', () => {
  for (const body of [
    'const a=[];a[4294967294]=()=>hits++;const b=[...a];b[4294967294]()',
    'const a=[()=>0];const alias=a;a[0]=()=>hits++;' +
      'a.push(...alias);'.repeat(14) +
      'a.map(f=>f())',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
})

test('static spread positions select only invoked callbacks', async () => {
  for (const body of [
    'const a=[...[()=>hits++]];a[0]()',
    'const a=[...[1,2],()=>hits++];a[2]()',
    'const a=[...[()=>hits++]];const [f]=a;f()',
    'const a=[...[()=>hits++]];const f=a[0];f()',
    'const a=[...[()=>hits++]];Reflect.get(a,"0")()',
    'const inner=[()=>hits++];const a=[...inner,...inner];a[1]()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[...[()=>0]];a[0]()',
    '[...[()=>0]][0]()',
    'const a=[...[1,2],()=>1];a[2]()',
    'const a=[...[()=>0,()=>hits++]];a[0]()',
    'const inner=[()=>0];const a=[...inner,...inner];a[1]()',
    'const a=[...[()=>0,()=>hits++]];const [f]=a;f()',
    'const a=[...[()=>0]];Reflect.get(a,"0")()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('indexed and destructured spread readers keep their dependencies', async () => {
  for (const [setup, expr] of [
    ['const a=[...[()=>n*2]];', 'a[0]()'],
    ['', '[...[()=>n*2]][0]()'],
    ['const a=[...[1,2],()=>n*2];', 'a[2]()'],
    ['const a=[...[()=>n*2]];const [f]=a;', 'f()'],
    ['const a=[...[()=>n*2]];const f=a[0];', 'f()'],
    ['const inner=[()=>n*2];const a=[...inner,...inner];', 'a[1]()'],
    ['const a=[...[()=>n*2]];', 'Reflect.get(a,"0")()'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('nested methods and getters use their updated receiver', async () => {
  for (const body of [
    'const a=[];a.push({f:()=>hits++});a[0].f()',
    'const a=[{f:()=>1}];a[0]={f:()=>hits++};a[0].f()',
    'const a={x:{f:()=>1}};a.x={f:()=>hits++};a.x.f()',
    'const a=[{x:1}];a[0]={get x(){return hits++}};a[0].x',
    'const a={v:{x:1}};a.v={get x(){return hits++}};a.v.x',
    'const a=[];a.push({get x(){return hits++}});const first=a[0];first.x',
    'const a={v:{f:()=>1}};a.v={f:()=>hits++};const first=a.v;first.f()',
    'const a=[...[{get v(){return hits++}}]];a[0].v',
    'const a=[];a[0]={get x(){return hits++}};const b=[...a];b[0].x',
    'const a=[{x:0}];if(n>1)a[0]={get x(){return hits++}};a[0].x',
    'const a=[{get x(){return hits++}}];if(n>1)a[0]={x:0};a[0].x',
    'const a=[{x:0}];a[0]={get x(){return hits++}};Reflect.get(a[0],"x")',
    'const a=[{x:0}];a[0]={get x(){return hits++}};const b={...a[0]}',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[];a.push({f:()=>1});a[0].f()',
    'const a=[{f:()=>hits++}];a[0]={f:()=>1};a[0].f()',
    'const a={x:{f:()=>hits++}};a.x={f:()=>1};a.x.f()',
    'const a=[{get x(){return hits++}}];a[0]={x:1};a[0].x',
    'const a={v:{get x(){return hits++}}};a.v={x:1};a.v.x',
    'const a=[{x:1}];a[0].x',
    'const a=[{f:()=>1}];a[0].f()',
    'const a=[{get x(){return hits++}}];a[0]={x:1};const first=a[0];first.x',
    'const a=[{x:0}];a[0]={get x(){return hits++}};a[0]={x:2};a[0].x',
    'const a=[{x:0}];const b=a[0];a[0]={get x(){return hits++}};b.x',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('nested calls and getter reads follow replaced containers', async () => {
  for (const [setup, expr] of [
    ['const a=[];a.push({f:()=>n*2});', 'a[0].f()'],
    ['const a=[];a.push({f:()=>n*2});const b=[...a];', 'b[0].f()'],
    ['const a=[];a.push({f:()=>n*2});const b=[...a];const first=b[0];', 'first.f()'],
    ['const a=[{f:()=>1}];a[0]={f:()=>n*2};', 'a[0].f()'],
    ['const a={v:{f:()=>1}};a.v={f:()=>n*2};', 'a.v.f()'],
    ['const a={v:{f:()=>1}};a.v={f:()=>n*2};const b=a.v;', 'b.f()'],
    ['const a=[{x:0}];a[0]={get x(){return n*2}};', 'a[0].x'],
    ['const a={v:{x:1}};a.v={get x(){return n*2}};', 'a.v.x'],
    ['const a=[];a.push({get x(){return n*2}});const first=a[0];', 'first.x'],
    ['const a=[...[{get x(){return n*2}}]];', 'a[0].x'],
    ['const a=[...[{f:()=>n*2}]];', 'a[0].f()'],
    ['const a=[];a[0]={get x(){return n*2}};const b=[...a];', 'Reflect.get(b[0],"x")'],
    ['const a=[{f:()=>1}];if(true)a[0]={f:()=>n*2};', 'a[0].f()'],
    ['const a=[{f:()=>1}];a[0]={f:()=>n*2};const b=a[0];a[0]={f:()=>1};', 'b.f()'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('parent property writes cannot stand in for a nested alias', async () => {
  for (const body of [
    'const a={x:{f:()=>hits++},f:()=>0};const b=a.x;a.f=()=>1;b.f()',
    'const a=[{f:()=>1}];const b=a[0];b.f=()=>hits++;a[0].f()',
    'const a=[{f:()=>1}];a[0].f=()=>hits++;a[0].f()',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a={x:{f:()=>1},f:()=>0};const b=a.x;a.f=()=>hits++;b.f()',
    'const a={x:{f:()=>1}};const b=a.x;a.x=()=>hits++;b.f()',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('nested method writes follow the identity of their object', async () => {
  for (const [setup, expr] of [
    ['const a=[{f:()=>1}];a[0].f=()=>n*2;', 'a[0].f()'],
    ['const a={x:{f:()=>1}};a.x.f=()=>n*2;', 'a.x.f()'],
    ['const a={x:{f:()=>1}};const b=a.x;b.f=()=>n*2;', 'a.x.f()'],
    ['const a=[{f:()=>1}];const b=a[0];b.f=()=>n*2;', 'b.f()'],
    ['const a=[{f:()=>1}];const b=a[0];b.f=()=>n*2;', 'a[0].f()'],
    ['const a=[{f:()=>1}];a[0].f=()=>n*2;const b=a[0];', 'b.f()'],
    ['const a={f:()=>0,x:{f:()=>n*2}};const b=a.x;a.f=()=>1;', 'b.f()'],
    ['const a={f:()=>0,x:{f:()=>n*2}};a.f=()=>1;const b=a.x;', 'b.f()'],
    ['const a={v:{f:()=>1}};a.v={f:()=>0};a.v.f=()=>n*2;', 'a.v.f()'],
    ['const a=[{g:{f:()=>1}}];a[0].g.f=()=>n*2;', 'a[0].g.f()'],
    ['const a=[{g:{f:()=>1}}];a[0]={g:{f:()=>n*2}};', 'a[0].g.f()'],
    ['const a={x:{f:()=>n*2}};const b=a.x;a.x={f:()=>0};a.x.f=()=>1;', 'b.f()'],
    ['const a=[{f:()=>n*2}];const b=a[0];a[0]={f:()=>0};a[0].f=()=>1;', 'b.f()'],
    ['const a=[{f:()=>1}];a[0].f=()=>n*2;const b=[...a];', 'b[0].f()'],
    ['const a=[];a.push({f:()=>1});a[0].f=()=>n*2;', 'a[0].f()'],
    ['const a={x:{f:()=>1}};const b=a.x;const c=b;c.f=()=>n*2;', 'a.x.f()'],
    ['const a=[{f:()=>1}];if(true)a[0].f=()=>n*2;', 'a[0].f()'],
    ['const a={x:{f:()=>1}};a.x["f"]=()=>n*2;const alias=a.x;', 'alias.f()'],
    ['const a=[{f:()=>1}];const b=[...a];a[0].f=()=>n*2;', 'b[0].f()'],
    ['const a=[{f:()=>1},{f:()=>1}];a[0].f=()=>n*2;a.reverse();', 'a[1].f()'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('conditional spread widths preserve defaults and following arguments', async () => {
  for (const body of [
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;run(...a)',
    'const a=[];if(n>1)a.push(1);const run=(x=hits++)=>x;run(...a)',
    'const a=[()=>0];if(n>1)a.shift();const run=x=>x();run(...a,()=>hits++)',
    'const a=[1];if(n>1)a.length=0;const run=(x=hits++)=>x;run.apply(null,a)',
    'const a=[1];if(n>1)a.splice(0,1);const run=(x=hits++)=>x;run.bind(null,...a)()',
    'const a=[];if(n>1)a[0]=1;const run=(x=hits++)=>x;run(...a)',
    'const a=[1,2];if(n>1)a.pop();const run=(a,b=hits++)=>a;run(...a)',
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;run.call(null,...a)',
    'const a=[()=>0,()=>0];if(n>1)a.pop();if(n>2)a.pop();const run=(x=()=>0,y=()=>0)=>y();run(...a,()=>hits++)',
    'const a=[];if(n>1)a.push(()=>1);if(n>2)a.push(()=>1);const run=(x=()=>0,y=()=>0)=>y();run(...a,()=>hits++)',
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;const pass=b=>run(...b);pass(a)',
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;const b=[...a];run(...b)',
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;run(...[...a])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[1];if(n>1)a.pop();const run=(x=hits++)=>x;run(...a,1)',
    'const a=[1,2];if(n>1)a.pop();const run=(x=hits++)=>x;run(...a)',
    'const a=[1];if(n>1)a.push(1);const run=(x=hits++)=>x;run(...a)',
    'const a=[1];if(n>1)a.pop();a.length=1;a[0]=1;const run=(x=hits++)=>x;run(...a)',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('conditional removal exposes live defaults in spread and apply', async () => {
  for (const [setup, expr] of [
    ['const a=[1];if(true)a.pop();const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];if(true)a.length=0;const run=(x=n*2)=>x;', 'run.apply(null,a)'],
    ['const a=[1];if(true)a.shift();const run=(x=n*2)=>x;', 'run.bind(null,...a)()'],
    ['const a=[];if(false)a.push(1);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];if(true)a.pop();const run=(x=n*2)=>x;const pass=b=>run(...b);', 'pass(a)'],
    ['const a=[1];if(true)a.pop();const run=(x=n*2)=>x;const b=[...a];', 'run(...b)'],
    ['const a=[1];if(true)a.pop();const run=(x=n*2)=>x;', 'run(...[...a])'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('assigning local array data respects source order and keeps getter and receiver checks', async () => {
  for (const body of [
    'const a=[()=>0];Object.assign(a,{0:()=>hits++});a.map(f=>f())',
    'const a=[()=>0];Object.assign(a,[()=>hits++]);a.map(f=>f())',
    'const a=[()=>0];Object.assign(a,{0:()=>hits++});a[0]()',
    'const a=[()=>0];Object.assign(a,{1:()=>hits++});a.shift();a.map(f=>f())',
    'const a=[()=>0];Object.assign(a,{0:()=>hits++});const b=[...a];b.map(f=>f())',
    'const a=[1];Object.assign(a,{length:0});const run=(v=hits++)=>v;run(...a)',
    'const a={f:()=>0};const b=a;Object.assign(b,{f:()=>hits++});a.f()',
    'const a=[()=>0];const b=a;Object.assign(b,{0:()=>hits++});a.map(f=>f())',
    'const a=[()=>0];Object.assign(a,[()=>hits++]);const b=[...a];b.map(f=>f())',
    'const a=[()=>0];Object.assign(a,{0:()=>1},{0:()=>hits++});const b=[...a];b.map(f=>f())',
    'const a=[];Object.assign(a,{map:()=>hits++});a.map(()=>0)',
    'const a=[];Object.assign(a,{get 0(){return hits++}})',
    'const a={set x(v){hits+=v}};const b=a;Object.assign(b,{x:1})',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[()=>hits++];Object.assign(a,{0:()=>1});a.map(f=>f())',
    'const a=[()=>hits++];Object.assign(a,[()=>1]);a.map(f=>f())',
    'const a=[()=>hits++];Object.assign(a,{0:()=>1});a[0]()',
    'const a=[()=>hits++];Object.assign(a,{length:0});a.map(f=>f())',
    'const a=[()=>hits++];Object.assign(a,{0:()=>1});a.shift();a.map(f=>f())',
    'const a={f:()=>hits++};const b=a;Object.assign(b,{f:()=>1});a.f()',
    'const a=[()=>hits++];const b=a;Object.assign(b,{0:()=>1});a.map(f=>f())',
    'const a={x:1};const b=a;Object.assign(b,{x:2})',
    'const a=[];const b=a;Object.assign(b,{0:2})',
    'const a=[()=>hits++];Object.assign(a,{0:()=>hits++},{0:()=>1});const b=[...a];b.map(f=>f())',
    'const a=[()=>hits++];const src={0:()=>1};Object.assign(a,src);a.map(f=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('Object.assign updates array length before reactive default reads', async () => {
  for (const [setup, expr] of [
    ['const a=[1];Object.assign(a,{length:0});const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1,2];Object.assign(a,{length:1});const run=(x,y=n*2)=>y;', 'run.apply(null,a)'],
    ['const a=[1];const b=a;Object.assign(b,{length:0});const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];Object.assign(a,{length:0,0:2});const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];const copy=Object.assign;copy(a,{length:0});const run=(x=n*2)=>x;', 'run(...a)'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('array assign proofs reject untracked writes and prototype changes', async () => {
  for (const body of [
    'const a={};const key="__proto__";Object.assign(a,{[key]:{set f(v){hits++}}});a.f=1',
    'const a={};Object.assign(a,{["__"+"proto__"]:{set f(v){hits++}}});a.f=1',
    'const a={};const o={["__proto__"]:{set f(v){hits++}}};Object.assign(a,{...o});a.f=1',
    'const a={};const o={child:{["__proto__"]:{set f(v){hits++}}}};Object.assign(a,o.child);a.f=1',
    'const run=o=>{const a={};Object.assign(a,o);a.f=1};run({["__proto__"]:{set f(v){hits++}}})',
    'const a=[];Object.assign(a,{length:{valueOf(){hits++;return 0}}})',
    'const a=[];const b=a;Object.assign(b,{["__proto__"]:{set f(v){hits++}}});a.f=1',
    'const a=[];const x=Object.assign(a,{0:1});x.map=()=>hits++;a.map(()=>1)',
    'const a=[];const src={0:()=>1};src[0]=()=>hits++;Object.assign(a,src);const b=[...a];b.map(f=>f())',
    'const a=[];Object.assign(a,{get 0(){return ()=>hits++}});const b=[...a];b.map(f=>f())',
    'const a=[];Object.assign(a,{0:()=>0});a.map=()=>hits++;a.map(f=>f())',
    'const a={};const b=a;Object.assign(b,{["__proto__"]:{set f(v){hits++}}});a.f=1',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a={};const k="factor";Object.assign(a,{[k]:2})',
    'const a={};Object.assign(a,{__proto__:{set f(v){hits++}}});a.f=1',
    'const a=[];Object.assign(a,{get 0(){return ()=>1}});a.map(f=>f())',
    'const a=[()=>hits++];Object.assign(a,{length:0,0:()=>hits++});a.map(f=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('reflective memo writes cannot install hidden callbacks or coerce arbitrary keys', async () => {
  for (const body of [
    'const a=[];Object.setPrototypeOf(a,{set x(v){hits++}});a.x=1',
    'const a={};Object.defineProperty(a,"x",{set(v){hits+=v}});a.x=1',
    'const a={};Object.defineProperty(a,"x",{get(){return hits++}});a.x',
    'const a=[];Object.defineProperty(a,"0",{set(v){hits+=v}});a[0]=1',
    'const a=[];Object.defineProperty(a,"0",{get(){return hits++}});a.map(x=>x)',
    'const a={};Object.defineProperty(a,"f",{value:()=>hits++});a.f()',
    'const a={f:()=>1};Reflect.set(a,"f",()=>hits++);a.f()',
    'const a=[()=>1];Reflect.set(a,"0",()=>hits++);const b=[...a];b.map(f=>f())',
    'const a={};const define=Object.defineProperty;define(a,"f",{value:()=>hits++});a.f()',
    'const a={};Object.defineProperties(a,{x:{get(){return hits++}}});a.x',
    'const a={};Reflect.defineProperty(a,"x",{get(){return hits++}});a.x',
    'const a={};Reflect.setPrototypeOf(a,{get x(){return hits++}});a.x',
    'const a={};Reflect.set(a,"__proto__",{set x(v){hits++}});a.x=1',
    'const a={};Reflect.set(a,{toString(){hits++;return "x"}},1)',
    'const a={};Reflect.deleteProperty(a,{toString(){hits++;return "x"}})',
    'const a={};Object.defineProperty(a,"x",{get value(){return hits++}})',
    'const a={};Object.defineProperties(a,{get x(){hits++;return {value:1}}})',
    'const a={};Object.defineProperty(a,"x",{value:{f:()=>hits++}});a.x.f()',
    'const a={};const d={get(){return hits++}};Object.defineProperty(a,"x",d);a.x',
    'const a=[1];Reflect.set(a,"length",0);const run=(x=hits++)=>x;run(...a)',
    'const a=[1];Object.defineProperty(a,"length",{value:0});const run=(x=hits++)=>x;run(...a)',
    'const a=[1];Reflect.deleteProperty(a,0);const run=(x=hits++)=>x;run(...a)',
    'const a={x:1};Reflect.deleteProperty(a,"x");const run=({x=hits++})=>x;run(a)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a={};const value=1;const key="x";Reflect.set(a,key,value)',
    'const a={};const d={value:2};Object.defineProperty(a,"x",d)',
    'const a={};const k="x";const v=1;Object.defineProperty(a,k,{value:v})',
    'const a={};Object.defineProperty(a,"x",{value:2})',
    'const a={};Object.defineProperties(a,{x:{value:1,enumerable:true},y:{writable:true,value:2}});Object.freeze(a)',
    'const a={};Reflect.defineProperty(a,"x",{configurable:true,value:null})',
    'const a={};const define=Object.defineProperty;define(a,"x",{value:1})',
    'const a={};Reflect.set(a,"x",1)',
    'const a={};Object.setPrototypeOf(a,null);a.x=1',
    'const a=[];Object.preventExtensions(a);Object.seal(a)',
    'const a={x:1};Reflect.deleteProperty(a,"x")',
    'const a={};const Object={defineProperty(){return 1}};Object.defineProperty(a,"x",{get(){return hits++}})',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('array edits skip unreachable snapshot reads only on isolated receivers', async () => {
  for (const [setup, value] of [
    ['const a=[1];a.pop();let total=0;total=a.map(()=>n).length', 0],
    ['const a=[1,2];a.shift();let total=0;total=a.reduce(()=>n)', 2],
    ['const a=[1];a.length=0;let total=0;total=a.find(()=>n)??0', 0],
    ['const a=[1,2];a.splice(0,1);let total=0;total=a.reduceRight(()=>n)', 2],
    ['const a=[];a.length=4;let total=0;total=a.map(()=>n).length', 4],
    ['const a=[1];a.pop();let total=0;total=[...a].map(()=>n).length', 0],
    ['let total=0;const a=[1];a.pop();a.forEach(()=>{total=n})', 0],
  ]) {
    for (const fine of [true, false]) {
      assert.deepEqual(
        await renderCase(
          {
            body:
              'let n=$state(1);' + setup + ';return <button onClick={()=>n++}>{n}:{total}</button>',
            steps: [record, click, record],
          },
          fine,
        ),
        ['1:' + value, '2:' + value],
        setup,
      )
    }
  }
  for (const setup of [
    'const a=[1,2];a.pop();let total=0;total=a.map(()=>n).length',
    'const a=[1];a.shift();a.push(1);let total=0;total=a.map(()=>n).length',
    'const a=[];a.length=4;let total=0;total=a.find(()=>n)??0',
    'const a=[];a.length=4;let total=0;total=[...a].map(()=>n).length',
  ])
    assertStrictDiagnostic(setup, 'FICT-R006')
})

test('array edits skip unreachable calls only on isolated receivers', async () => {
  for (const body of [
    'const a=[1,2];a.pop();a.map(()=>hits++)',
    'const a=[];a.push(1);a.forEach(()=>hits++)',
    'const a=[];a.unshift(1);a.find(()=>hits++)',
    'const a=[,];a.fill(1);a.forEach(()=>hits++)',
    'const a=[];a[4]=1;a.some(()=>hits++)',
    'const a=[1];a.length=2;a.find(()=>hits++)',
    'const a=[1];a.splice(0,1,2);a.map(()=>hits++)',
    'const a=[1];a.splice(0,0,2);a.reduce(()=>hits++)',
    'const a=[1,2];a.pop();a.reduce(()=>hits++,0)',
    'const a=[1];if(n<0)a.pop();a.map(()=>hits++)',
    'const a=[1];const b=a;a.pop();b.push(1);a.map(()=>hits++)',
    'const a=[];a.map=fn=>fn(1);a.map(()=>hits++)',
    'const a=[1];const r=()=>a.map(()=>hits++);r();a.pop()',
    'const a=[1];a.pop();const b=[1,2];a.push(...b);a.shift();a.map(()=>hits++)',
    'const a=[];a.length=1;[...a].map(()=>hits++)',
    'const a=[1];a.pop();a.map((hits++,()=>1))',
    'const a=[1];a.pop();a.map(()=>0,hits++)',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const a=[1];a.pop();a.map(()=>hits++)',
    'const a=[1,2];a.shift();a.reduce(()=>hits++)',
    'const a=[1,2];a.shift();a.reduceRight(()=>hits++)',
    'const a=[1];a.length=0;a.find(()=>hits++)',
    'const a=[1];a.shift();a.filter(()=>hits++)',
    'const a=[];a.push(1);a.pop();a.forEach(()=>hits++)',
    'const a=[];a.unshift(1);a.shift();a.every(()=>hits++)',
    'const a=[1];a.splice(0,1);a.some(()=>hits++)',
    'const a=[1,2];a.splice(0,1);a.sort(()=>hits++)',
    'const a=[];a.length=4;a.map(()=>hits++)',
    'const a=[1];a.pop();[...a].map(()=>hits++)',
    'const a=[1];a.pop();const run=xs=>xs.map(()=>hits++);run(a)',
    'const a=[];a[1]=2;a.shift();a.reduceRight(()=>hits++)',
    'const a=[()=>0,()=>hits++];a.splice(1,1);a.reduce((f)=>f())',
    'const a=[()=>1,()=>hits++];a.shift();a.reduce((f)=>f())',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('local descriptor and prototype callbacks retain the reactive escape check', async () => {
  for (const setup of [
    'const d={};d.get=()=>n*2;const a={};Object.defineProperty(a,"x",d);const total=a.x',
    'const d={};const e=d;e.get=()=>n*2;const a={};Object.defineProperty(a,"x",d);const total=a.x',
    'const d={};const e=d;d.get=()=>n*2;const a={};Object.defineProperty(a,"x",e);const total=a.x',
    'const d={};const e=d;d.f=()=>n*2;const a={};Object.defineProperty(a,"x",{value:e});const total=a.x.f()',
    'const d={};const e=d;d.f=()=>n*2;const a={};const q={value:e};Object.defineProperty(a,"x",q);const total=a.x.f()',
    'const d={get x(){return n*2}};const a={};Object.defineProperty(a,"f",{value:d});const total=a.f.x',
    'const d={get:()=>n*2};const e=d;const a={};Object.defineProperty(a,"x",e);const total=a.x',
    'const d={get(){return n*2}};const a={};const f=Object.defineProperty;f(a,"x",d);const total=a.x',
    'const a={};const b={x:{get(){return n*2}}};Object.defineProperties(a,b);const total=a.x',
    'const a={};const b={x:{value:()=>n*2}};Object.defineProperties(a,b);const total=a.x()',
    'const d={};d.f=()=>n*2;const a={};Object.defineProperty(a,"x",{value:d});const total=a.x.f()',
    'const a={};Object.defineProperty(a,"x",{get(){return n*2}});const total=a.x',
    'const a={};const define=Object.defineProperty;define(a,"x",{get(){return n*2}});const total=a.x',
    'const a={};Reflect.defineProperty(a,"x",{get(){return n*2}});const total=a.x',
    'const a={};Object.defineProperties(a,{x:{get(){return n*2}}});const total=a.x',
    'const a={f:()=>1};Object.defineProperty(a,"f",{value:()=>n*2});const total=a.f()',
    'const a={f:()=>1};const f=()=>n*2;Object.defineProperty(a,"f",{value:f});const total=a.f()',
    'const a={};const d={get(){return n*2}};Object.defineProperty(a,"x",d);const total=a.x',
    'const a={};Object.defineProperty(a,"x",{get:()=>n*2});const total=a.x',
    'const a=Object.create(null,{x:{get(){return n*2}}});const total=a.x',
    'const a=Object.create({get x(){return n*2}});const total=a.x',
    'const p={get x(){return n*2}};const a=Object.create(p);const total=a.x',
    'const a={};const b=Object.defineProperty(a,"x",{get(){return n*2}});const total=b.x',
    'const a=[1];Object.defineProperty(a,0,{get(){return n*2}});const total=a[0]',
    'const a={};Object.defineProperty(a,"x",{value:{get f(){return n*2}}});const total=a.x.f',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{get:()=>1});const total=n*2',
    'const a={};const d={value:()=>n*2};d.value=()=>2;Object.defineProperty(a,"x",d);const total=n*a.x()',
    'const a={};Object.defineProperty(a,"f",{value:()=>2});const total=a.f()*n',
    'const a={};Reflect.defineProperty(a,"x",{get(){return 2}});const total=a.x*n',
    'const a=Object.create({get x(){return 2}});const total=a.x*n',
    'const a=Object.create(null,{x:{value:n*2}});const total=a.x',
    'const a=Object.create({x:n*2});const total=a.x',
    'const a={get y(){return n*2}};Object.defineProperty(a,"x",{value:1});const total=a.y',
    'const a={};const b={};Object.defineProperty(a,"f",{value:b,writable:true});a.f={};b.run=()=>n*2;const total=b.run()',
    'const a={};const b={};Object.defineProperties(a,{f:{value:b,writable:true}});a.f={};b.run=()=>n*2;const total=b.run()',
    'const b={};const a=Object.create({f:b});b.run=()=>n*2;const total=b.run()',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('plain local member writes cannot silently snapshot a reactive read', async () => {
  for (const setup of [
    'const a={};a.x=n;const total=a.x*2',
    'const a={};const v=n*2;a.x=v;const total=a.x',
    'const a={};const v=$memo(()=>n*2);a.x=v;const total=a.x',
    'const a={};const b=a;const c=b;a.x=n*2;const total=c.x',
    'const a={child:{}};a.child={};a.child.x=n*2;const total=a.child.x',
    'const a={child:{}};const c=a.child;c.x=n*2;const total=a.child.x',
    'const a={};a["x"]=n*2;const total=a.x',
    'const a={};a.x=n*2;const v=a.x;const total=v',
    'const a={};a.x=n*2;const [x]=[a.x];const total=x',
    'const a={x:0};a.x||=n*2;const total=a.x',
    'const a={};a.x=n*2;const total=a.x',
    'const a={};const b=a;b.x=n*2;const total=a.x',
    'const a={inner:{}};a.inner.x=n*2;const total=a.inner.x',
    'const a=[];a[0]=n*2;const total=a[0]',
    'const a=[];a.length=n*2;const total=a.length',
    'const a={x:0};a.x+=n*2;const total=a.x',
    'const a={};const read=()=>n*2;a.x=read();const total=a.x',
    'const a={};a.x=n*2;const read=()=>a.x;const total=read()',
    'const a={};a.x=n*2;const {x}=a;const total=x',
    'const a={};a.inner={x:n*2};const total=a.inner.x',
    'const a={};a.x=n*2;let total=0;total=a.x',
    'const a={};a.x=n*2;const total=$memo(()=>a.x)',
    'const a={};const key="x";a[key]=n*2;const total=a.x',
    'const a={};a.x=n*2;const b=a;const total=b.x',
    'const a={};a.x=n*2;const total=a.x;a.x=0',
    'const a={};a.x=n*2;const b=a.x;const total=b',
    'const a=[];a[0]=n*2;const [total]=a',
    'const a={};a.x=n*2;const {x:total}=a',
    'const a={};a.x=n*2;const total=Reflect.get(a,"x")',
    'const a={};a.x=n*2;const total=a?.x',
    'const a={};a.x=n*2;const total=a["x"]',
    'const a={};a.x=n*2;const total=(()=>a.x)()',
    'const a={};a.x=untrack(()=>1)+n;const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;const e=()=>a.x;const total=n*2',
    'const a={};const total=n*2;a.x=n*2',
    'const a={};const mk=()=>()=>n*2;a.x=mk();const total=a.x()',
    'const a={set x(v){void v},get x(){return n*2}};a.x=n*2;const total=a.x',
    'const a={x:2};a.y=n*2;const total=a.x*n',
    'const a={x:2};a.y=n*2;const {x}=a;const total=x*n',
    'const a={x:2};a.y=n*2;const total=Reflect.get(a,"x")*n',
    'const a=[2];a[1]=n*2;const total=a[0]*n',
    'const a={};a.x=()=>n*2;const total=a.x()',
    'const a=[];a[0]=()=>n*2;const total=a[0]()',
    'const a={};a.x=untrack(()=>n*2);const total=a.x*n',
    'const a={};a.x=n*2;a.x=2;const v=a.x;const total=v*n',
    'const a={x:2};const v=a.x;a.x=n*2;const total=v*n',
    'const a={};a.x=n*2;void a.x;const total=n*2',
    'const a={};const event=()=>a.x;a.x=n*2;const total=n*2',
    'const a={};a.x=n*2;const v=untrack(()=>a.x);const total=v*n',
    'const a={};a.x=n*2;const other={x:2};const total=other.x*n',
    'const a={x:2};const update=()=>{a.x=n*2};const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('JSX property snapshots are independent of event-only reads and untrack', () => {
  for (const [read, stale] of [
    ['<output>{a.x}</output>', true],
    ['<output title={a.x}/>', true],
    ['<output onClick={()=>a.x}>{n}</output>', false],
    ['<output>{untrack(()=>a.x)}</output>', false],
    ['<output>{a.y}</output>', false],
  ]) {
    for (const fineGrainedDom of [true, false]) {
      const result = transform(
        "import {$state,untrack} from 'fict';function App(){let n=$state(1);const a={y:2};a.x=n*2;return " +
          read +
          '}',
        { fineGrainedDom },
      )
      assert.equal(
        result.diagnostics.some(d => d.code === 'FICT-R006'),
        stale,
        read,
      )
      assert.equal(Boolean(result.code), !stale, read)
    }
  }
})

test('descriptor values accept explicit primitive snapshots without hiding live closures', async () => {
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:untrack(()=>()=>n*2)});const total=a.x()',
    'const a={};Object.defineProperty(a,"x",{value:{f:()=>n*2,s:untrack(()=>n)}});const total=a.x.f()',
    'const a={};Reflect.defineProperty(a,"x",{get:()=>n*2});const total=a.x',
    'const a=Object.create({read:()=>n*2,s:untrack(()=>n)});const total=a.read()',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:untrack(()=>n*2)});const total=a.x*n',
    'const a={};Reflect.defineProperty(a,"x",{value:untrack(()=>n*2)});const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:untrack(()=>n*2)}});const total=a.x*n',
    'const a=Object.create({x:untrack(()=>n*2)});const total=a.x*n',
    'const a={};const v=untrack(()=>n*2);Object.defineProperty(a,"x",{value:v});const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('reflective writes to plain local properties follow the actual data and receiver', async () => {
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:n*2,writable:true});const total=a.x',
    'const a={};const d={value:n*2};Object.defineProperty(a,"x",d);const total=a.x',
    'const a={};const d={value:n*2};Object.defineProperty(a,"x",d);const total=a.x+n',
    'const a={};const d={value:2};d.value=n*2;Object.defineProperty(a,"x",d);const total=a.x',
    'const a={};const d={value:n*2};const b=Object.defineProperty(a,"x",d);const total=b.x',
    'const a={};Object.defineProperties(a,{x:{value:n*2},y:{value:1}});const total=a.x',
    'const a={};const b=Object.defineProperty(a,"x",{value:n*2});const total=b.x',
    'const a={};Reflect.defineProperty(a,"x",{value:n*2});const total=a.x',
    'const a={};const d={value:n*2};Reflect.defineProperty(a,"x",d);const total=a.x',
    'const a={};Reflect.set(a,"x",n*2);const total=a.x',
    'const a={};const b={};Reflect.set(b,"x",n*2,a);const total=a.x',
    'const a={};const f=Reflect.set;f(a,"x",n*2);const total=a.x',
    'const a={};const f=Object.defineProperty;f(a,"x",{value:n*2,configurable:true});const total=a.x',
    'const a={};const b=a;Object.defineProperty(b,"x",{value:n*2});const total=a.x',
    'const a={};const b=a;Reflect.set(b,"x",n*2);let total=0;total=a.x',
    'const a={};const d={x:{value:n*2}};Object.defineProperties(a,d);const total=a.x',
    'const a=[];Reflect.set(a,0,n*2);const total=a[0]',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true});const total=a.x',
    'const a={};const b=Object.defineProperty(a,"x",{value:n*2,configurable:true});const total=b.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:untrack(()=>n*2)});const total=a.x*n',
    'const a={};Reflect.set(a,"x",n*2);const total=n*2',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true});const total=n*2',
    'const a={};Reflect.defineProperty(a,"x",{value:untrack(()=>n*2)});const total=a.x*n',
    'const a={x:2};Reflect.set(a,"y",n*2);const total=a.x*n',
    'const a={};Object.defineProperty(a,"x",{value:2});const total=a.x*n',
    'const a={x:2};const Reflect={set(a,k,v){return v}};Reflect.set(a,"x",n*2);const total=a.x*n',
    'const a={};const v=untrack(()=>n*2);Reflect.set(a,"x",v);const total=a.x*n',
    'const a={};const b={};Reflect.set(a,"x",n*2,b);const total=(a.x??2)*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,configurable:true},y:{value:2}});const total=a.y*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('reactive property definitions must tolerate repeated setup effects', async () => {
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:n*2});const total=n*2',
    'const a={};const d={value:n*2};Object.defineProperty(a,"x",d);const total=n*2',
    'const a={};Object.defineProperties(a,{x:{value:n*2},y:{value:1}});const total=n*2',
    'const a={};const b=a;Object.defineProperty(b,"x",{value:n*2});const total=n*2',
    'const a={};const define=Object.defineProperty;define(a,"x",{value:n*2});const total=n*2',
    'const a={};Object.defineProperty(a,"x",{configurable:false,writable:false,value:n*2});const total=n*2',
    'const a={x:0};Object.defineProperty(a,"x",{configurable:false,writable:false,value:n*2});const total=n*2',
    'const a=[];Object.defineProperty(a,0,{value:n*2});const total=n*2',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperty(a,"x",{value:n*2,writable:true});const total=n*2',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true});const total=n*2',
    'const a={};Object.defineProperties(a,{x:{value:n*2,configurable:true}});const total=n*2',
    'const a={x:0};Object.defineProperty(a,"x",{value:n*2});const total=n*2',
    'const a={};Reflect.defineProperty(a,"x",{value:n*2});const total=n*2',
    'const a={};Object.defineProperty(a,"x",{value:untrack(()=>n*2)});const total=n*2',
    'const a={};const ok=true;Object.defineProperty(a,"x",{value:n*2,writable:ok});const total=n*2',
  ]) {
    await assertLiveDouble(setup)
  }
  for (const setup of [
    'const a={};a.x=0;Object.defineProperty(a,"x",{value:n*2});const total=n*2',
    'const a=[];Object.defineProperty(a,"length",{value:n*2});const total=n*2',
  ]) {
    assertStrictHint(setup, 'FICT-R002')
    await assertLiveDouble(setup)
  }
})

test('reactive snapshots follow transfers across bindings and plain fields in order', async () => {
  for (const setup of [
    'const a={};const b={};a.x=n*2;b.y=a.x;const total=b.y',
    'const a={};const b={};const d={};a.x=n*2;b.y=a.x+0;d.z=b.y;const total=d.z',
    'const a={};a.x=n*2;const b={x:a.x};const total=b.x',
    'let v=0;v=n*2;const a={};a.x=v;const total=a.x',
    'const a={};a.x=n*2;const x=a.x;const b={};b.y=x;const total=b.y',
    'const a={};a.x=n*2;const b={};Object.defineProperty(b,"y",{value:a.x});const total=b.y',
    'const a={};a.x=n*2;const b={};const c=b;c.y=a.x;const total=b.y',
    'let v=0;v=n*2;const a=[];a[0]=v;const total=a[0]',
    'const a={};a.x=n*2;const b={};b.y=a.x;a.x=0;const total=b.y',
    'const a={};a.x=n*2;const b={};b.y=a.x;const total=b.y;b.y=2',
    'const a={};a.x=n*2;const b={};b.y=a.x;const {y:total}=b',
    'const a={};a.x=n*2;const b={};b.y=a.x;const total=$memo(()=>b.y)',
    'const a={};a.x=n*2;const b={};b.y=a.x;const r=()=>b.y;const total=r()',
    'const a={};a.x=n*2;const b={};b.y=a.x;const total=Reflect.get(b,"y")',
    'const a={};a.x=n*2;const b={};Object.defineProperties(b,{y:{value:a.x,configurable:true}});const total=b.y',
    'const a={};a.x=n*2;const b={};b.y=a.x;a.x=b.y;const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;const b={x:a.x,y:2};const total=b.y*n',
    'const a={};a.x=n*2;const b={};b.y=a.x;const total=n*2',
    'const a={};a.x=n*2;const b={};b.y=a.x;b.y=2;const total=b.y*n',
    'let v=0;v=n*2;const a={x:2};a.y=v;const total=a.x*n',
    'const a={};a.x=n*2;const b={};b.x=untrack(()=>a.x);const total=b.x*n',
    'let v=0;v=n*2;const a={};a.x=v;a.x=2;const init=a.x;const total=init*n',
    'const a={};a.x=n*2;const b={y:2};b.z=a.x;const total=b.y*n',
    'const a={};a.x=n*2;const b={};a.x=2;b.y=a.x;const init=b.y;const total=init*n',
    'const a={};a.x=n*2;const b={};b.y=a.x;const event=()=>b.y;const total=n*2',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('converging projected aliases do not exhaust storage analysis', async () => {
  for (const alternate of [false, true]) {
    let transfers = ''
    let key = 'x'
    for (let i = 0; i < 24; i++) {
      const next = alternate && key === 'x' ? 'y' : 'x'
      transfers += 'const a' + (i + 1) + '={};a' + (i + 1) + '.' + next + '=a' + i + '.' + key + ';'
      key = next
    }
    const copy = transfers + 'const total=a24.' + key
    await assertLiveDouble('const a0={x:2};' + copy + '*n')
    assertStrictDiagnostic('const a0={};a0.x=n*2;' + copy, 'FICT-R006')
  }
})

test('snapshot analysis follows copied fields at each literal spread', async () => {
  for (const setup of [
    'const a={};a.x=n*2;const b={...a};const total=b.x',
    'const a={};a.x=n*2;const b={...a};a.x=2;const c={...b};const total=c.x',
    'const a=[];a[0]=n*2;const b=[...a];const total=b[0]',
    'const a=[];a[0]=n*2;const b={...a};const total=b[0]',
    'const a=[];a[0]=n*2;const b=[0,...a];const total=b[1]',
    'const a={};a.x=n*2;const total=({...a}).x',
    'const a=[];a[0]=n*2;const total=[...a][0]',
    'const a={};a.x=n*2;const {x}={...a};const total=x',
    'const a=[];a[0]=n*2;const b=[...a,...a];const total=b[1]',
    'const a={x:2};a.x=n*2;const b={...a};const total=b.x',
    'const a=[];a[0]=n*2;const b=[...[1,2],...a];const total=b[2]',
    'const a={};a.x=n*2;const b={x:3,...a};const total=b.x',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true,enumerable:true});const b={...a};const total=b.x',
    'const a=[];a[0]=n*2;const b={x:[...a]};const total=b.x[0]',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;const b={...a,x:2};const total=b.x*n',
    'const a={};a.x=n*2;const b={...a};b.x=2;const total=b.x*n',
    'const a={y:2};a.x=n*2;const b={...a};const total=b.y*n',
    'const a={x:2};const b={...a};a.x=n*2;const total=b.x*n',
    'const a=[1];a[0]=n;const b=[...a,2];const total=b[1]*n',
    'const a={};a.x=n*2;const b={...a,...{x:2}};const total=b.x*n',
    'const a={};a.x=n*2;const other={x:2};const b={...a,...other};const total=b.x*n',
    'const a={};a.x=n*2;const key="x";const b={...a,[key]:2};const total=b.x*n',
    'const a={};a.x=n*2;const b=untrack(()=>({...a}));const total=b.x*n',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true});const b={x:2,...a};const total=b.x*n',
    'const a=[];a.length=n*2;const b={length:2,...a};const total=b.length*n',
    'const a=[];a[0]=n*2;a.length=0;const b=[...a,2];const total=b[0]*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('snapshot analysis follows a getter or invoked method through its actual receiver', async () => {
  for (const setup of [
    'const a={read(){const self=this;return self.x}};a.x=n*2;const total=a.read()',
    'const a={read(){const get=()=>this.x;return get()}};a.x=n*2;const total=a.read()',
    'const a={get y(){return this.x}};a.x=n*2;const b={...a};const total=b.y',
    'const a={read(){return this.x}};a.x=n*2;const total=a?.read?.()',
    'const a={};const desc={get(){return this.x}};Object.defineProperty(a,"y",desc);a.x=n*2;const total=a.y',
    'const a={read(){return this.x}};a.x=n*2;const total=a.read()',
    'const a={get y(){return this.x},read(){return this.y}};a.x=n*2;const total=a.read()',
    'const a={get y(){return this.x}};a.x=n*2;const total=a.y',
    'const a={read(){return this.child()},child(){return this.x}};a.x=n*2;const total=a.read()',
    'const a={read(){return this.x}};const b=a;b.x=n*2;const total=b.read()',
    'const a={get y(){return this.x}};a.x=n*2;const total=Reflect.get(a,"y")',
    'const a={read(){return this["x"]}};a.x=n*2;const total=a.read()',
    'const a={read(){return (()=>this.x)()}};a.x=n*2;const total=a.read()',
    'const a={get y(){return this.x}};a.x=n*2;const {y}=a;const total=y',
    'const a={};a.read=function(){return this.x};a.x=n*2;const total=a.read()',
    'const a={};Object.defineProperty(a,"y",{get(){return this.x}});a.x=n*2;const total=a.y',
    'const a={read(){ const v=this.x; return v }};a.x=n*2;const total=a.read()',
    'const a={get x2(){return this.x},get y(){return this.x2}};a.x=n*2;const total=a.y',
    'const a={x:0,read(){return [this.x][0]}};a.x=n*2;const total=a.read()',
    'const a={read(){const {x}=this;return x}};a.x=n*2;const total=a.read()',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={read(){return untrack(()=>this.x)}};a.x=n*2;const v=a.read();const total=v*n',
    'const a={get y(){return untrack(()=>this.x)}};a.x=n*2;const v=a.y;const total=v*n',
    'const a={read(){const fn=()=>this.x;return 2}};a.x=n*2;const total=a.read()*n',
    'const a={get y(){return this.x}};Object.defineProperty(a,"y",{value:2});a.x=n*2;const total=a.y*n',
    'const a={read(){return this.info.x},info:{x:2}};a.x=n*2;const total=a.read()*n',
    'const a={read(){ this.x=3;return 2 }};a.x=n;const total=a.read()*n',
    'const a={y:2,read(){return this.y},unused(){return this.x}};a.x=n*2;const total=a.read()*n',
    'const a={read(){return this.x}};a.x=n*2;const total=typeof a.read==="function"?n*2:0',
    'const a={x:2,read(){return this.x}};const v=a.read();a.x=n*2;const total=v*n',
    'const a={x:2,get y(){return this.x}};const v=a.y;a.x=n*2;const total=v*n',
    'const a={get y(){return typeof this.read==="function"?2:0},read(){return this.x}};a.x=n*2;const total=a.y*n',
    'const a={read(){return this.x}};a.x=n*2;const later=()=>a.read();const total=n*2',
    'const a={get y(){return this.x}};a.x=n*2;const total=Reflect.get(a,"y",{x:2})*n',
    'const a={read(){return this.x}};a.read=()=>2;a.x=n*2;const total=a.read()*n',
    'const a={get y(){return this.x}};a.x=n*2;const v=untrack(()=>a.y);const total=v*n',
    'const a={get y(){return this.x}};a.x=n*2;a.x=2;const v=a.y;const total=v*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('synchronous local accessors keep setup order without escaping their captures', async () => {
  assertStrictDiagnostic(
    'const a={};Object.defineProperty(a,"x",{get(){return n*2},set(v){n=v}});const total=a.x',
    'FICT-R006',
  )
  for (const setup of [
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return local},set(v){local=v}});const later=()=>{a.x=3};const total=a.x*n',
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return local}});const d=Object.getOwnPropertyDescriptor(a,"x");const total=d.get()*n',
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return ()=>local}});const total=a.x()*n',
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return local}});const later=()=>{local++};const total=a.x*n',
  ]) {
    assertStrictHint(setup, 'FICT-R005')
    await assertLiveDouble(setup)
  }
  for (const setup of [
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return local}});const v=a.x;const total=v*n',
    'const a={};let local=$state(1);Object.defineProperty(a,"x",{get(){return local},set(v){local=v}});a.x=2;const v=a.x;const total=v*n',
    'const a={};let local=$state(2);Reflect.defineProperty(a,"x",{get(){return local}});const v=a.x;const total=v*n',
    'const a={};let local=$state(2);Object.defineProperty(a,"x",{get(){return local},enumerable:true});const d=Object.getOwnPropertyDescriptor(a,"x");const total=d?.enumerable?a.x*n:0',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('synchronous local accessors keep setup order across reads, writes and flag inspection', async () => {
  const source = `import { $state } from 'fict'
    export function Scenario(){
      let n = $state(1)
      const seen = []
      const box = {}
      Object.defineProperty(box, 'score', {
        enumerable: true,
        get(){ seen.push(+n); return n },
        set(next){ n = next }
      })
      const before = box.score
      box.score = 7
      const after = box.score
      const flags = Object.getOwnPropertyDescriptor(box, 'score')
      return [before,after,flags.enumerable,seen]
    }`
  for (const strictGuarantee of [true, false]) {
    const result = transform(source, { strictGuarantee })
    assert.deepEqual(result.diagnostics, [])
    assert.deepEqual(
      await executeCommonJsAsync(result.code, { exportName: 'Scenario', arguments: [] }),
      [1, 7, true, [1, 7]],
    )
  }
})

test('array snapshots follow the inserted value through index changes and removal', async () => {
  for (const setup of [
    'const a=[];const b=a;a.push(n*2);const total=b[0]',
    'const a=[];a.push(0);a.push(n*2);const total=a[1]',
    'const a=[];a.push(n*2);a.push(...a);const total=a[1]',
    'const a=[0];a[0]=n*2;const b={...a};a[0]=2;const total=b[0]',
    'const a=[];a.push(n*2);const b={a};const total=b.a[0]',
    'const a=[];a.push(n*2);const first=()=>a[0];const total=first()',
    'const a=[];a.push(n*2);const b=[];b.push(a[0]);const total=b[0]',
    'const a=[];a[9000]=n*2;const total=a.at(-1)',
    'const a=[];a.length=5000;a.fill(n*2);const total=a[4029]',
    'const a=[];a.push(n*2);const index=0;const total=a[index]',
    'const a=[];a.push(n*2);const total=a[0]',
    'const a=[];a.push(n*2);const total=a.at(-1)',
    'const a=[];a.unshift(n*2);const total=a[0]',
    'const a=[1];a.splice(0,1,n*2);const total=a[0]',
    'const a=[1];a.fill(n*2);const total=a[0]',
    'const a=[];a.push(n*2);const total=a.pop()',
    'const a=[];a.push(n*2);const total=a.shift()',
    'const a=[2];a.push(n*2);a.reverse();const total=a[0]',
    'const a=[];const b=a;b.push(n*2);const total=a[0]',
    'const a=[];a.push(n*2);const b=[...a];const total=b[0]',
    'const a=[];a.push(n*2);const b={...a};const total=b[0]',
    'const a=[0];a[1]=n*2;a.shift();const total=a[0]',
    'const a=[];a.push(n*2);const total=Reflect.get(a,0)',
    'const a=[];a.push(n*2);const [x]=a;const total=x',
    'const a=[];a.push(n*2);const total=a.splice(0,1)[0]',
    'const a=[];const last=-1;a.push(n*2);const total=a.at(last)',
    'const a=[];a.push(n*2);const total=[...a][0]',
    'const a=[1,2];a.fill(n*2,0,1);const total=a[0]',
    'const a=[1,2];a[0]=n*2;a.copyWithin(1,0);const total=a[1]',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[2];a.push=()=>0;a.push(n*2);const total=a[0]*n',
    'const a=[];a[0]=n;a.at=()=>2;const total=a.at(0)*n',
    'const a=[];a.push(n*2);const b=[...a];b.shift();b.push(2);const v=b[0];const total=v*n',
    'const a=[2];a.push(n*2);a.pop();const total=a[0]*n',
    'const a=[2];a.unshift(n*2);const v=a[1];const total=v*n',
    'const a=[2,2];a.fill(n*2,1);const total=a[0]*n',
    'const a=[];a.push(n*2);a[0]=2;const v=a[0];const total=v*n',
    'const a=[0,2];a[0]=n*2;a.shift();const v=a[0];const total=v*n',
    'const a=[2];a.push(n*2);const total=a.at(0)*n',
    'const a=[2];const v=a.at(0);a.unshift(n*2);const total=v*n',
    'const a=[];a.push(untrack(()=>n*2));const total=a[0]*n',
    'const a=[];a.push(n*2,2);const total=a[1]*n',
    'const a={push(x){}};a.push(n*2);const total=n*2',
    'const a=[];a.push(n*2);const event=()=>a[0];const total=n*2',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('array consumers observe only reachable snapshot values and used callback inputs', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);const total=a.map(function(){return arguments[0]})[0]',
    'const a=[];a[0]=n*2;const total=a.map(function helper(x){return x})[0]',
    'const a=[];a[0]=n*2;const total=a.map(x=>x)[0]',
    'const a=[];a[0]=n*2;const total=a.join()',
    'const a=[];a.push(n*2);const total=a.reduce((x,y)=>x+y,0)',
    'const a=[];a.push(n*2);const total=Array.from(a)[0]',
    'const a=[];a.push(n*2);const total=a.flatMap(x=>[x])[0]',
    'const a=[];a.push(n*2);const get=()=>a.join();const total=get()',
    'const a=[];a[0]=n*2;const total=a.map((_,i,values)=>values[i])[0]',
    'const a=[];a[0]=n*2;const total=a.reduce(x=>x)',
    'const a=[];a[0]=n*2;const total=a.filter(Boolean)[0]',
    'const a=[2];a.push(n*2);a.shift();const total=a.map(v=>v)[0]',
    'const a=[];a.push(n*2);const total=a.includes(2)?2:4',
    'const a=[2];a.push(n*2);const total=a.slice(1)[0]',
    'const a=[];a.push(n*2);const total=a.concat()[0]',
    'const a=[];a.push(n*2);const total=a.flat()[0]',
    'const a=[1];a.push(n*2);const total=a.toReversed()[0]',
    'const a=[];a.push(n*2);const total=Array.from(a,x=>x)[0]',
    'const a=[];a[0]=n*2;const total=String(a)',
    'const a=[];a[0]=n*2;const total=JSON.parse(JSON.stringify(a))[0]',
    'const a=[];a[0]=n*2;const xs=a.map(x=>x);const total=xs[0]',
    'const a=[];a.push(n*2);const total=a.toString()',
    'const a=[];a[0]=n*2;const total=a.values().next().value',
    'const a=[];a[0]=n*2;const [total]=a.map(x=>x)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];a[0]=n*2;const total=a.map(function(){return 2})[0]*n',
    'const a=[];a[0]=n*2;const total=(a.toReversed()[1]??2)*n',
    'const a=[];a.push(n*2);const total=a.map(()=>2)[0]*n',
    'const a=[2];a[1]=n*2;const total=a.map(x=>x)[0]*n',
    'const a=[];a[0]=n*2;const total=a.map(()=>2)[0]*n',
    'const a=[];a[0]=n*2;const total=a.map(x=>2)[0]*n',
    'const a=[];a[0]=n*2;const total=a.map((_,i)=>i+2)[0]*n',
    'const a=[2];a.push(n*2);a.pop();const v=a.join();const total=v*n',
    'const a=[];a.push(n*2);a.join();const total=n*2',
    'const a=[];a.push(n*2);const v=untrack(()=>a.join());const total=v*n',
    'const a=[2];a.push(n*2);const total=a.slice(0,1)[0]*n',
    'const a=[];a.push(n*2);const total=Array.from(a,()=>2)[0]*n',
    'const a=[];a[0]=n*2;a.join=()=>2;const total=a.join()*n',
    'const a=[];a[0]=n*2;const v=a.join;const total=typeof v==="function"?n*2:0',
    'const a=[2];a[1]=n*2;const total=Array.from(a)[0]*n',
    'const a=[];a[0]=n*2;const total=a.map(x=>x).length*n*2',
    'const a=[];a[0]=n*2;const total=a.filter(()=>false).length+n*2',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('spread snapshot checks use the selected call argument and bound offset', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);const v=Math.max.apply(null,a);const total=a[0]',
    'const a=[];a.push(n*2);const total=Math.max.apply(null,[...a])',
    'const a=[];a.push(n*2);const max=Math.max;const total=max.apply(null,a)',
    'const a=[];a.push(n*2);const v=Reflect.apply(Math.max,null,a);const total=v',
    'const a=[];a.push(n*2);const run=(x,y)=>y;const bound=run.bind(null,1);const total=Reflect.apply(bound,null,a)',
    'const a=[];a.push(n*2);const run={fn:x=>x};const total=run.fn.apply(null,a)',
    'const a=[2];a.push(n*2);const run=(x,y)=>y;const total=run.call(null,...a)',
    'const a=[];a.push(n*2);const id=x=>x;const total=id(...a)',
    'const a=[];a.push(n*2);const id=x=>x;const total=id.apply(null,a)',
    'const a=[];a.push(n*2);const id=x=>x;const total=id.call(null,...a)',
    'const a=[];a.push(n*2);const id=x=>x;const total=Reflect.apply(id,null,a)',
    'const a=[];a.push(n*2);const total=Math.max(...a)',
    'const a=[];a.push(n*2);const total=Math.max.apply(null,a)',
    'const a=[0];a.push(n*2);const run=(x,y,z)=>z;const total=run(1,...a)',
    'const a=[];a.push(n*2);const run=(x,y,z)=>z;const total=run(...[0,1],...a)',
    'const a=[];a.push(n*2);const run=(...xs)=>xs[0];const total=run(...a)',
    'const a=[];a.push(n*2);const run=(x,y)=>y;const total=run.bind(null,1)(...a)',
    'const a=[];a.push(n*2);const run=(x,y)=>y;const bound=run.bind(null,1);const total=bound(...a)',
    'const a=[];a.push(n*2);const run=x=>x;const read=()=>run(...a);const total=read()',
    'const a=[];a.push(n*2);function run(){return arguments[0]}const total=run(...a)',
    'const a=[];a.push(n*2);const run=x=>x;const total=run.apply(null,[...a])',
    'const a=[];a.push(n*2);const run=(x=2)=>x;const total=run(...a)',
    'const a=[];a.push(n*2);const run=x=>x;const total=run(...[...a])',
    'const a=[];a.push(n*2);const run=x=>x;const exec=run.bind(null,...a);const total=exec()',
    'const a=[];a.push(n*2);function run(x){return x};const total=run.apply(null,a)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];a.push(n*2);const run=(x,y)=>x;const bound=run.bind(null,2);const total=Reflect.apply(bound,null,a)*n',
    'const a=[2];a.push(n*2);const run=(x,y)=>x;const total=run(...a)*n',
    'const a=[2];a.push(n*2);const run=(x,y)=>x;const total=run.apply(null,a)*n',
    'const a=[];a.push(n*2);const run=x=>2;const total=run(...a)*n',
    'const a=[2];a.push(n*2);a.pop();const run=x=>x;const total=run(...a)*n',
    'const a=[];a.push(n*2);const run={apply(ctx,v){return 2}};const total=run.apply(null,a)*n',
    'const a=[];a.push(n*2);const run=x=>x;const v=untrack(()=>run(...a));const total=v*n',
    'const a=[];a.push(n*2);const run=x=>x;run(...a);const total=n*2',
    'const a=[2];a.push(n*2);const run=(...xs)=>xs[0];const total=run(...a)*n',
    'const a=[];a.push(n*2);const run=x=>x;const exec=run.bind(null,...a);const total=n*2',
    'const a=[];a.push(n*2);const run=(x,y)=>x;const total=run.apply(null,[2,...a])*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('local helper results follow selected parameters back to stored field values', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);const get=x=>(()=>x[0])();const total=get(a)',
    'const a=[];a.push(n*2);const get=x=>{const q=()=>x[0];return q()};const total=get(a)',
    'const a=[];a.push(n*2);const id=x=>x;const b=id(a);const total=b[0]',
    'const a=[];a.push(n*2);const get=x=>{const v=x[0];const y=v;return y};const total=get(a)',
    'const a={};Reflect.set(a,"x",n*2);const get=x=>{const {x:q}=x;return q};const total=get(a)',
    'const a=[];a.push(n*2);const get=x=>x?.[0];const total=get(a)',
    'const a=[];a.push(n*2);const get=(x,b=true)=>b?x[0]:get(x,true);const total=get(a)',
    'const a=[];a.push(n*2);const run=x=>x[0];const total=run(a)',
    'const a=[];a.push(n*2);const run=([x])=>x;const total=run(a)',
    'const a={};Reflect.set(a,"x",n*2);const run=x=>x.x;const total=run(a)',
    'const a={};Object.defineProperty(a,"x",{value:n*2,configurable:true});const run=({x})=>x;const total=run(a)',
    'const a={};Reflect.set(a,"x",n*2);function show(obj){return obj.x};const total=show(a)',
    'const a={};Reflect.set(a,"x",n*2);const show=(obj)=>Reflect.get(obj,"x");const total=show(a)',
    'const a={};Reflect.set(a,"x",n*2);const show=obj=>{const {x}=obj;return x};const total=show(a)',
    'const a=[];a.push(n*2);const show=o=>o.join();const total=show(a)',
    'const a=[];a.push(n*2);const show=o=>o.at(0);const total=show(a)',
    'const a=[];a.push(n*2);const show=o=>o.map(x=>x)[0];const total=show(a)',
    'const a=[];a.push(n*2);const run=o=>o[0];const read=run;const total=read(a)',
    'const a=[];a.push(n*2);const read=(v,o)=>o[0];const total=read(3,a)',
    'const a=[];a.push(n*2);const read=(v,o)=>o[0];const total=read.apply(null,[3,a])',
    'const a=[];a.push(n*2);const show=xs=>xs[0];const run=ys=>show(ys);const total=run(a)',
    'const a=[];a.push(n*2);const get=({0:x})=>x;const total=get(a)',
    'const a=[];a.push(n*2);const get={apply(c,b){return b[0]}};const total=get.apply(null,a)',
    'const a=[];a.push(n*2);const reader={get(x){return x[0]}};const total=reader.get(a)',
    'const a=[];a.push(n*2);const read=x=>{const v=x[0];return v};const total=read(a)',
    'const a=[];a.push(n*2);const run=x=>x;const total=run(a)[0]',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];a.push(n*2);const get=x=>{const q=x[0];return 2};const total=get(a)*n',
    'const a=[];a.push(n*2);const get=x=>{const q=()=>x[0];return 2};const total=get(a)*n',
    'const a=[];a.push(n*2);const get=x=>untrack(()=>x[0]);const v=get(a);const total=v*n',
    'const a=[];a.push(n*2);const get=x=>{x[0];return 2};const total=get(a)*n',
    'const a=[];a.push(n*2);const get=([x])=>untrack(()=>x);const v=get(a);const total=v*n',
    'const a=[];a.push(n*2);const get=x=>{const v=x[0];const y=v;return 2};const total=get(a)*n',
    'const a=[2];a.push(n*2);const run=x=>x[0];const total=run(a)*n',
    'const a=[2];a.push(n);const run=([x])=>x;const total=run(a)*n',
    'const a={y:2};Reflect.set(a,"x",n*2);const show=o=>o.y;const total=show(a)*n',
    'const a={y:2};Reflect.set(a,"x",n*2);const show=({y})=>y;const total=show(a)*n',
    'const a={y:2};Reflect.set(a,"x",n*2);const show=o=>{void o.x;return o.y};const total=show(a)*n',
    'const a={};Reflect.set(a,"x",n*2);const show=o=>2;const total=show(a)*n',
    'const a=[2];a.push(n*2);const show=o=>o.at(0);const total=show(a)*n',
    'const a=[];a.push(n*2);const b=[2];const show=(x,y)=>x[0];const total=show(b,a)*n',
    'const a={};Reflect.set(a,"x",n*2);const show=(o)=>o.x;const v=untrack(()=>show(a));const total=v*n',
    'const a={};Reflect.set(a,"x",n*2);const show=o=>o.x;const handler=()=>show(a);const total=n*2',
    'const a=[];a.push(n*2);const read=x=>{void x[0];return 2};const total=read(a)*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('setup property writes follow synchronous calls and visited iteration callbacks', async () => {
  for (const setup of [
    'const a={};const fn=()=>{a.x=n*2};const execute=fn;execute();const total=a.x',
    'const a={};function fn(){a.x=n*2};fn();const total=a.x',
    'const a={};const set=(v=n*2)=>{a.x=v};set();const total=a.x',
    'const a={};const set=v=>{a.x=v};const go=v=>set(v);go(n*2);const total=a.x',
    'const a=[];const set=v=>a.push(v);const go=v=>set(v);go(n*2);const total=a[0]',
    'const a={};function set(v){a.x=n*v};function run(){set(2)};run();const total=a.x',
    'const a=[];const xs=[2];const read=()=>xs.forEach(v=>a.push(n*v));read();const total=a[0]',
    'const a={};const arr=[2];arr.forEach(function(x){a.x=n*x});const total=a.x',
    'const a=[];[2].forEach(x=>a.push(n*x));const total=a[0]',
    'const a={};[2].forEach(x=>{a.x=n*x});const total=a.x',
    'const a=[];[2].forEach(x=>{a[0]=n*x});const total=a[0]',
    'const a={};[n*2].forEach(x=>{a.x=x});const total=a.x',
    'const a=[];[n*2].forEach(x=>a.push(x));const total=a[0]',
    'const a=[];const b=[n*2];b.forEach(x=>a.push(x));const total=a[0]',
    'const a={};const set=x=>{a.x=n*x};[2].forEach(set);const total=a.x',
    'const a=[];const add=x=>a.push(n*x);[2].forEach(add);const total=a[0]',
    'const a={};(()=>{a.x=n*2})();const total=a.x',
    'const a={};const set=()=>{a.x=n*2};set();const total=a.x',
    'const a={};const set=x=>{a.x=x};set(n*2);const total=a.x',
    'const a={};[2].forEach(x=>[1].forEach(y=>{a.x=n*x*y}));const total=a.x',
    'const a=[];[2].map(x=>a.push(n*x));const total=a[0]',
    'const a={};[2].reduce((_,x)=>{a.x=n*x;return 0},0);const total=a.x',
    'const a={};Array.from([2],x=>{a.x=n*x});const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={x:2};Array.from([],x=>{a.x=n*x});const total=a.x*n',
    'const a={x:2};const put=v=>{a.x=n*v};[].forEach(put);const total=a.x*n',
    'const a={};const put=()=>{a.x=untrack(()=>n*2)};put();const total=a.x*n',
    'const a={};const set=(v=n*2)=>{a.x=v};set(2);const total=a.x*n',
    'const a={};const read=()=>[].forEach(x=>a.x=n*x);read();const total=n*2',
    'const a={};[n*2].forEach(v=>{a.x=v});a.x=2;const val=a.x;const total=val*n',
    'const a={x:2};[].forEach(x=>{a.x=n*x});const total=a.x*n',
    'const a={x:2};[,].forEach(x=>{a.x=n*x});const total=a.x*n',
    'const a={x:2};const b=[2];b.pop();b.forEach(x=>{a.x=n*x});const total=a.x*n',
    'const a={x:2};[2].forEach(x=>{a.x=n*x});const total=n*2',
    'const a={};[2].forEach(x=>{a.x=untrack(()=>n*x)});const total=a.x*n',
    'const a={};untrack(()=>[2].forEach(x=>{a.x=n*x}));const total=a.x*n',
    'const a={x:2};const later=()=>[2].forEach(x=>{a.x=n*x});const total=a.x*n',
    'const a={};[n].forEach(()=>{a.x=2});const total=a.x*n',
    'const a={x:2};const added=()=>{a.x=n*2};const v=a.x;added();const total=v*n',
    'const a={x:2};[2].forEach(x=>{a.y=n*x});const total=a.x*n',
    'const a={x:2};[1].reduce((_,x)=>{a.x=n*x;return 0});const total=a.x*n',
    'const a={x:2};const set=()=>{a.x=n*2};const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('unreachable setup assignments leave ordinary properties unchanged', async () => {
  for (const setup of [
    'const a={};[true,false].some(v=>{if(!v){a.x=n*2;return v}});const total=a.x',
    'const a={};[false,false].forEach((v,i,xs)=>{xs[1]=true;if(v)a.x=n*2});const total=a.x',
    'const a={x:2};[true,false].every(v=>{if(v)a.x=n*2;return v});const total=a.x',
    'const a={x:2};[false,true].some(v=>{if(v)a.x=n*2;return v});const total=a.x',
    'const a={};function put(v){if(v)a.x=n*2}put(true);const total=a.x',
    'const a={};[false,true].forEach(x=>{if(x)a.x=n*2});const total=a.x',
    'const a={};if(true)a.x=n*2;const total=a.x',
    'const a={};true&&(a.x=n*2);const total=a.x',
    'const a={};false||(a.x=n*2);const total=a.x',
    'const a={};false?0:(a.x=n*2);const total=a.x',
    'const a={};const xs=[false];xs.push(true);xs.forEach(v=>{if(v)a.x=n*2});const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={x:2};if(false)a.x=n*2;const total=a.x*n',
    'const a={x:2};false&&(a.x=n*2);const total=a.x*n',
    'const a={x:2};[false,true].every(v=>{if(v)a.x=n*2;return v});const total=a.x*n',
    'const a={x:2};[false].forEach(v=>{if(v)a.x=n*2});const total=a.x*n',
    'const a={x:2};[2].forEach(v=>{if(false)a.x=n*2});const total=a.x*n',
    'const a={x:2};if(false){[2].forEach(v=>{a.x=n*v})};const total=a.x*n',
    'const a={x:2};function assign(v){if(v)a.x=n*2}assign(false);const total=a.x*n',
    'const a={x:2};[1].forEach(()=>{if(false)a.x=n*2});const total=a.x*n',
    'const a={x:2};const noop=()=>{if(false)a.x=n*2};noop();const total=a.x*n',
    'const a={x:2};true||(a.x=n*2);const total=a.x*n',
    'const a={x:2};true?0:(a.x=n*2);const total=a.x*n',
    'const a={x:2};if(true){}else a.x=n*2;const total=a.x*n',
    'const a={x:2};[true,false].some(v=>{if(!v)a.x=n*2;return v});const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('follow stored elements through synchronous loop and callback bindings', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);a.push(1);let total=0;a.reduce((x,y)=>{total=x;return x})',
    'const a=[];a.push(n*2);let total=0;a.forEach((...v)=>{total=v[0]})',
    'const a={};a.x=n*2;let total=0;[1].forEach(()=>total=a.x)',
    'const a=[];a.push(n*2);let total=0;for(const x of a){const y=x;total=y}',
    'const a=[];a.push(n*2);let total=0;a.forEach(x=>{total+=x})',
    'const a=[];a.push(n*2);const b={};a.forEach(x=>{b.x=x});const total=b.x',
    'const a=[];a.push(n*2);const b=[];a.forEach(x=>b.push(x));const total=b[0]',
    'const a=[];a.push(n*2);let total=0;for(const x of a)total+=x',
    'const a=[];a.push(n*2);const b={};for(const x of a)b.x=x;const total=b.x',
    'const a=[];a.push(n*2);let total=0;for(total of a){}',
    'const a=[];a.push(n*2);let total=0;const add=x=>{total+=x};a.forEach(add)',
    'const a=[];a.push(n*2);let total=0;a.forEach(x=>{const v=x;total+=v})',
    'const a=[];a.push(n*2);let total=0;Array.from(a,x=>{total+=x})',
    'const a=[];a.push(n*2);let total=0;a.reduce((z,x)=>{total+=x;return z},0)',
    'const a=[];a.push(n*2);let total=0;a.map(x=>{total+=x})',
    'const a=[];a.push(n*2);let total=0;const b=a;b.forEach(x=>{total=x})',
    'const a=[];a[0]=n*2;let total=0;a.forEach(x=>{total+=x})',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];a.push(n*2);let sum=0;a.reduce((x,y)=>{sum=x;return x},2);const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;const add=x=>{sum=x};a.forEach(add);sum=2;[2].forEach(add);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const add=x=>{sum=x};const later=()=>a.forEach(add);[2].forEach(add);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;a.forEach(x=>{const b=x;});const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;a.forEach(x=>{const b=x;sum=2});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;untrack(()=>a.forEach(x=>sum=x));const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach((...v)=>{sum=v[1]+2});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach(()=>{sum+=2});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach((x,i)=>{sum+=i+2});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach(x=>{sum+=x});sum=2;const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const run=()=>a.forEach(x=>{sum=x});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach(x=>{sum+=untrack(()=>x)});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;for(const x of a)sum+=2;const total=sum*n',
    'const a=[];a.push(n*2);a.length=0;let sum=2;for(const x of a)sum+=x;const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;a.forEach(x=>{if(false)sum=x});const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;a.forEach(x=>{sum=x});const total=2*n',
    'const a=[];a.push(untrack(()=>n*2));let sum=0;a.forEach(x=>{sum+=x});const total=sum*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('reflective array edits and deletion preserve call positions', async () => {
  for (const [setup, expr] of [
    ['const a=[1];Reflect.set(a,"length",0);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];Object.defineProperty(a,"length",{value:0});const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];Reflect.deleteProperty(a,0);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];Reflect.set(a,0,undefined);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];delete a[0];const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1,2];delete a[1];const run=(x,y=n*2)=>y;', 'run.apply(null,a)'],
    [
      'const a=[1];Object.defineProperty(a,"0",{value:undefined});const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    [
      'const a=[1];const b=a;const set=Reflect.set;set(b,0,undefined);const run=(x=n*2)=>x;',
      'run.apply(null,a)',
    ],
    [
      'const a=[1];const b=a;Reflect.defineProperty(b,"length",{value:0});const run=(x=n*2)=>x;',
      'run.apply(null,a)',
    ],
    [
      'const a=[1];const desc={value:0};Object.defineProperty(a,"length",desc);const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    ['const a=[1];const del=Reflect.deleteProperty;del(a,0);const run=(x=n*2)=>x;', 'run(...a)'],
    [
      'const a=[1];Object.defineProperties(a,{length:{value:0}});const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    [
      'const a=[1];Object.defineProperties(a,{0:{value:undefined}});const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    ['const a=[1];const b=[1];Reflect.set(a,0,undefined,b);const run=(x=n*2)=>x;', 'run(...b)'],
    [
      'const a=[1];Object.defineProperty(a,"0",{writable:false,value:undefined});Reflect.set(a,0,1);const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    ['const a=[1];if(true)delete a[0];const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];const k="length";Reflect.set(a,k,0);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[1];const b=a;delete b[0];const run=(x=n*2)=>x;', 'run(...a)'],
    [
      'const a=[1];Object.defineProperties(a,{length:{value:0},0:{value:2}});const run=(x=n*2)=>x;',
      'run(...a)',
    ],
    ['const a=[1];const key=0;Reflect.deleteProperty(a,key);const run=(x=n*2)=>x;', 'run(...a)'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('reflective array edits retain holes, unrelated receivers and omitted values', async () => {
  for (const setup of [
    'const a=[1];Object.defineProperty(a,"length",{value:0});a.push(2);const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[1];Object.defineProperty(a,"length",{value:0});a[0]=2;const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[2];const b=[2];Reflect.set(a,0,undefined,b);const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[2];Reflect.deleteProperty(a,0);a.push(2);const run=(x,y=n*2)=>y;let v=0;v=run(...a);const total=v*n',
    'const a=[2];Reflect.deleteProperty(a,"length");const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[2];Reflect.set(a,"length",0);a.push(2);const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[2];Reflect.deleteProperty(a,"01");const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
    'const a=[2];Object.defineProperty(a,"0",{writable:false});const run=(x=n*2)=>x;let v=0;v=run(...a);const total=v*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('conditional reflective array edits preserve an earlier hole', async () => {
  for (const [setup, expr] of [
    ['const a=[,];if(false)Reflect.set(a,0,1);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[,];Object.freeze(a);Reflect.set(a,0,1);const run=(x=n*2)=>x;', 'run(...a)'],
    ['const a=[,];if(false)a[0]=1;const run=(x=n*2)=>x;', 'run(...a)'],
    [
      'const a=[,];if(false)Object.defineProperty(a,0,{value:1});const run=(x=n*2)=>x;',
      'run(...a)',
    ],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('Reflect.apply projects actual arguments into reactive reads and defaults', async () => {
  for (const [setup, expr] of [
    [
      'const a=[1];const b=a;Reflect.defineProperty(b,"length",{value:0});const run=(x=n*2)=>x;',
      'Reflect.apply(run,null,a)',
    ],
    ['const run=(x=n*2)=>x;', 'Reflect.apply(run,null,[])'],
    ['const run=(x=n*2)=>x;const invoke=Reflect.apply;', 'invoke(run,null,[,])'],
    ['const run=(x=n*2)=>x;const {apply}=Reflect;', 'apply(run,null,[])'],
    ['function run(x=n*2){return x}', 'Reflect.apply(run,{},[undefined])'],
    ['const run=(x,y=n*2)=>y;', 'Reflect.apply(run,null,[2])'],
    ['const run=(x,y=n*2)=>y;const a=[1,2];a.pop();', 'Reflect.apply(run,null,a)'],
    ['const run=()=>n*2;', 'Reflect.apply(run,null,[])'],
    ['const run=({x=n*2})=>x;', 'Reflect.apply(run,null,[{}])'],
    ['const run=(x,y=n*2)=>y;const bound=run.bind(null,2);', 'Reflect.apply(bound,null,[])'],
    ['const run=(x=n*2)=>x;const a=[1];if(true)a.length=0;', 'Reflect.apply(run,null,a)'],
    ['const run=(x=n*2)=>x;', 'Reflect["apply"](run,null,[])'],
  ]) {
    await assertLiveDouble(setup + 'const total=' + expr)
    assertStrictDiagnostic(setup + 'let total=0;total=' + expr, 'FICT-R006')
  }
})

test('Reflect.apply projects supplied arguments without taking skipped defaults', async () => {
  for (const setup of [
    'const run=(x=n*2)=>x;let v=0;v=Reflect.apply(run,null,[2]);const total=v*n',
    'const run=(x=n*2)=>x;const invoke=Reflect.apply;let v=0;v=invoke(run,null,[2]);const total=v*n',
    'const run=(x,y=n*2)=>y;let v=0;v=Reflect.apply(run,null,[1,2]);const total=v*n',
    'const run=(x=n*2)=>x;const bound=run.bind(null,2);let v=0;v=Reflect.apply(bound,null,[]);const total=v*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('Reflect.apply projects the invocation into memo purity checks', async () => {
  for (const body of [
    'const run=(v=hits++)=>v;Reflect.apply(run,null,[])',
    'const run=()=>hits++;Reflect.apply(run,null,[])',
    'const run=(x,y=hits++)=>y;const apply=Reflect.apply;apply(run,{},[1])',
    'const run=({x=hits++})=>x;Reflect.apply(run,{},[{}])',
    'const a=[1];a.pop();const run=(v=hits++)=>v;Reflect.apply(run,null,a)',
    'const run=(a,b=hits++)=>a;const bound=run.bind(null,2);Reflect.apply(bound,null,[])',
    'const run=x=>x();Reflect.apply(run,null,[()=>hits++])',
    'const run=(v=hits++)=>v;const {apply}=Reflect;apply(run,null,[])',
  ]) {
    assertStrictDiagnostic(
      'const total=$memo(()=>{' + body + ';return n*2})',
      'FICT-M003',
      'let hits=0;',
    )
  }
  for (const body of [
    'const run=(v=hits++)=>v;Reflect.apply(run,null,[1])',
    'const run=(v=hits++)=>v;const apply=Reflect.apply;apply(run,null,[1])',
    'const run=(v=hits++)=>v;const bound=run.bind(null,2);Reflect.apply(bound,null,[])',
    'const Reflect={apply(){return 2}};const run=()=>hits++;Reflect.apply(run,null,[])',
    'const run=(a,b=hits++)=>a;Reflect.apply(run,null,[1,2])',
  ]) {
    await assertLiveDouble('let hits=0;const total=$memo(()=>{' + body + ';return n*2+hits})')
  }
})

test('check mutable local writes at the actual synchronous helper call', async () => {
  for (const setup of [
    'let total=0;(n===1?[1,2]:[1,2,3,4]).forEach(()=>{total+=1})',
    'let total=0;const values=Array.from({length:n*2});values.forEach(()=>{total+=1})',
    'let total=0;const values=Array.from({length:n*2});values.forEach((x,i)=>{total=i+1})',
    'let total=0;const values=n===1?[1,2]:[1,2,3,4];values.forEach(()=>{total+=1})',
    'const a={x:0};const values=n===1?[1,2]:[1,2,3,4];values.forEach(()=>{a.x+=1});const total=a.x',
    'let total=0;const values=n===1?[1,2]:[1,2,3,4];values.map(()=>{total+=1})',
    'let total=0;const values=n===1?[1,2]:[1,2,3,4];[...values].forEach(()=>{total+=1})',
    'let total=0;const save=()=>{const v=n*2;total=v};save()',
    'let total=0;const save=({x=n*2})=>{total=x};save({})',
    'let total=0;const save=([x=n*2])=>{total=x};save([])',
    'let total=0;const save=({x=n*2}={})=>{total=x};save()',
    'const a={};const save=({x=n*2})=>{a.x=x};save({});const total=a.x',
    'let total=0;function save(x){total=x};save(n*2)',
    'let total=0;const save=x=>{total=x*2};save(n+0)',
    'let total=0;const save=(x,y)=>{total=y};save(1,n*2)',
    'let total=0;const save=x=>{const val=x;total=val};save(n*2)',
    'let total=0;const save=(x,y)=>{if(y)total=x};save(n*2,true)',
    'let total=0;const save=x=>{total=x};function pass(x){save(x)}pass(n*2)',
    'let total=0;function save(x=n*2){total=x}save()',
    'let total=0;(x=>{total=x})(n*2)',
    'let total=0;const save=x=>{total=x};const copy=save;copy(n*2)',
    'let total=0;function save(x){total=x};total=2;save(n*2)',
    'let total=0;function save(x){total=x};[n*2].forEach(save)',
    'let total=0;const save=(z,x)=>{total=x;return 1};[n*2].reduce(save,0)',
    'let sum=0;const save=()=>{sum=n*2};sum=2;save();const total=sum',
    'let total=0;const save=x=>{const y=x*2;total=y};save(n+0)',
    'let total=0;const save=x=>{total=x};Array.from([n*2],save)',
    'let total=0;function save(x){total=x};const another=save;another(n*2)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'let sum=0;const values=[n,n];values.forEach((x,i)=>{sum=i+1});const total=sum*n',
    'let sum=0;const save=x=>{x=2;sum=x};save(n*2);const total=sum*n',
    'let sum=0;const save=(x,y)=>{sum=y};save(n*2,2);const total=sum*n',
    'let sum=0;const save=({x=n*2})=>{sum=x};save({x:2});const total=sum*n',
    'let sum=0;const save=([x=n*2])=>{sum=x};save([2]);const total=sum*n',
    'let sum=2;function save(x){sum=n*2};const total=sum*n',
    'let sum=0;function save(x){sum=2}save(n*2);const total=sum*n',
    'let sum=2;function save(){sum=n*2}save();sum=2;const total=sum*n',
    'let sum=2;function save(x=n*2){sum=x}save(2);const total=sum*n',
    'let sum=0;function save(x,y){sum=x}save(2,n*2);const total=sum*n',
    'let sum=2;const save=(x,y)=>{if(y)sum=x};save(n*2,false);const total=sum*n',
    'let sum=2;const save=x=>{sum=x};const later=()=>save(n*2);const total=sum*n',
    'let sum=2;function save(x){sum=x};[].forEach(save);const total=sum*n',
    'let sum=2;function save(x){sum=x}save(untrack(()=>n*2));const total=sum*n',
    'let sum=2;[n*2].forEach(()=>{sum=2});const total=sum*n',
    'let sum=2;const later=()=>{sum=n*2};const total=sum*n',
    'let sum=2;const save=x=>{if(false)sum=x};save(n*2);const total=sum*n',
    'let sum=2;const save=x=>{if(x)sum=n*2};save(false);const total=sum*n',
    'let sum=2;const save=()=>{sum=n*2};const v=sum;save();const total=v*n',
    'let sum=2;const save=(x,i)=>{sum=i+2};[n*2].forEach(save);const total=sum*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('follow stale arguments through helper writes even when the result is discarded', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);let total=0;function save(x){total=x};save(a[0])',
    'const a=[];a.push(n*2);let total=0;function save(x){total=x[0]};save(a)',
    'const a=[];a.push(n*2);let total=0;function save(x){total=x};save(...a)',
    'const a={};a.x=n*2;let total=0;function save(x){total=x*2};save(a.x/2)',
    'const a=[];a.push(n*2);const b={};const save=x=>{b.x=x};save(a[0]);const total=b.x',
    'const a=[];a.push(n*2);const b={};const save=x=>{b.x=x[0]};save(a);const total=b.x',
    'const a=[];a.push(n*2);let total=0;const save=([x])=>{total=x};save(a)',
    'const a=[];a.push(n*2);let total=0;const save=(x,y)=>{total=y};save(1,...a)',
    'const a=[];a.push(n*2);let total=0;const save=(x,y)=>{total=y};save(1,a[0])',
    'const a=[];a.push(n*2);let total=0;const save=x=>{const v=x[0];total=v};save(a)',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=Reflect.get(x,0)};save(a)',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};const pass=x=>save(x);pass(a[0])',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x.at(0)};save(a)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[2];a.push(n*2);let sum=0;const save=x=>{sum=x[0]};save(a);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{sum=x};save(a[0]);sum=2;const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;const save=x=>{sum=2};save(a[0]);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{const ignored=x;sum=2};save(...a);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=(x,y)=>{sum=y};save(...a,2);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=(x,y)=>{sum=x};save(2,a[0]);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{sum=untrack(()=>x)};save(a[0]);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{sum=2;return x[0]};save(a);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{sum=x[0]};save(a);sum=2;const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{x[0];sum=2};save(a);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{x[0];return 2};sum=save(a);const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;function save(x){x=2;sum=x}save(a[0]);const total=sum*n',
    'const a=[];a.push(n*2);let sum=2;const save=x=>{const y=x[0];return 2};sum=save(a);const total=sum*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('check local writes through call apply and invoked bound arguments', async () => {
  for (const setup of [
    'let total=0;const save=(x,y,z=n*2)=>{total=z};const s=save.bind(null,1);const b=s.bind(null,2);b()',
    'const a=[];a.push(n*2);let total=0;const save=(x,y,z)=>{total=z};const s=save.bind(null,1);const b=s.bind(null,2);b(...a)',
    'let total=0;const save=(x,y,z)=>{total=z};const s=save.bind(null,1);const b=s.bind(null,2,n*2);b()',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};save.apply(null,a)',
    'let total=0;const save=x=>{total=x};save.call(null,n*2)',
    'let total=0;const save=x=>{total=x};save.bind(null,n*2)()',
    'let total=0;const save=x=>{total=x};const s=save.bind(null,n*2);s()',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};save.call(null,a[0])',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};Reflect.apply(save,null,a)',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};save.bind(null,...a)()',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};const s=save.bind(null,...a);s()',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};save.apply(null,[a[0]])',
    'const a=[];a.push(n*2);let total=0;const save=x=>{total=x};Reflect.apply(save,null,[a[0]])',
    'let total=0;const save=(x=n*2)=>{total=x};save.apply(null,[])',
    'let total=0;const save=(x=n*2)=>{total=x};save.call(null)',
    'let total=0;const save=(x=n*2)=>{total=x};Reflect.apply(save,null,[])',
    'let total=0;const save=(x=n*2)=>{total=x};save.bind(null)()',
    'let total=0;const save=(x=n*2)=>{total=x};const s=save.bind(null);s()',
    'const a=[];a.push(n*2);let total=0;const save=(x,y)=>{total=y};save(...[0],a[0])',
    'const a=[];a.push(n*2);const save=x=>{b.x=x};const b={};save.apply(null,a);const total=b.x',
    'const a=[1];a.pop();let total=0;const save=(x=n*2)=>{total=x};save(...a)',
    'let total=0;const save=(x,y=n*2)=>{total=y};const s=save.bind(null,1);s()',
    'let total=0;const save=(x=n*2)=>{total=x};const invoke=Reflect.apply;invoke(save,null,[])',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'let sum=0;const save=(x,y,z=n*2)=>{sum=z};const s=save.bind(null,1);const b=s.bind(null,2);b(2);const total=sum*n',
    'let sum=0;const save=(x,y,z=n*2)=>{sum=z};const b=save.bind(null,1).bind(null,1,2);b();const total=sum*n',
    'let sum=0;const save=(x=n*2)=>{sum=x};save.apply(null,[2]);const total=sum*n',
    'let sum=0;const save=(x=n*2)=>{sum=x};save.call(null,2);const total=sum*n',
    'let sum=0;const save=(x=n*2)=>{sum=x};Reflect.apply(save,null,[2]);const total=sum*n',
    'let sum=0;const save=(x=n*2)=>{sum=x};save.bind(null,2)();const total=sum*n',
    'let sum=0;const save=(x=n*2)=>{sum=x};const s=save.bind(null,2);s();const total=sum*n',
    'let sum=2;const save=x=>{sum=x};const s=save.bind(null,n*2);const total=sum*n',
    'let sum=2;const save=()=>{sum=n*2};const s=save.bind(null);const total=sum*n',
    'const a=[];a.push(n*2);let sum=0;const save=(x,y)=>{sum=y};save.call(null,a[0],2);const total=sum*n',
    'const a=[2];a.push(n*2);let sum=0;const save=(x,y)=>{sum=x};save.apply(null,a);const total=sum*n',
    'const a=[2];a.push(n*2);let sum=0;const save=(x,y)=>{sum=x};const bound=save.bind(null,...a);bound();const total=sum*n',
    'const a=[2];let sum=0;const save=(x=n*2)=>{sum=x};save(...a);const total=sum*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('overwritten local data writes keep their setup order on later renders', async () => {
  for (const setup of [
    'const a={get y(){return this.x},read(){return this.x}};a.x=n*2;a.x=2;const total=a.x*n',
    'const a={get y(){return this.x},read(){return this.x}};a.x=n*2;a.x=2;const total=a.y*n',
    'const a={get y(){return this.x},read(){return this.x}};a.x=n*2;a.x=2;const total=a.read()*n',
    'const a={get y(){return this.x},read(){return this.x}};a.x=n*2;a.x=2;const total=Reflect.get(a,"x")*n',
    'const a=[];a[0]=n*2;a[0]=2;const total=a[0]*n',
    'const a={};Reflect.set(a,"x",n*2);a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;const b=a;b.x=2;const total=a.x*n',
    'const a={};Object.defineProperty(a,"x",{value:n*2,writable:true});a.x=2;const total=a.x*n',
    'const a={};Reflect.defineProperty(a,"x",{value:n*2,writable:true});a.x=2;const total=a.x*n',
    'const a={};const b=a;const c=b;b.x=n*2;c.x=2;const total=b.x*n',
    'const a={};a.x=n*2;a.x=2;const total=Reflect.get(a,"x")*n',
    'const a={};a.x=n*2;a.x=2;const total=(a.x+0)*n',
    'const a={x:0};a.x=n*2;a.x=2;const total=a.x*n',
    'let a={};a.x=n*2;a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;a.x=2;const read=()=>a.x;const total=read()*n',
    'const a={};a.x=n*2;a.x=2;const total=(()=>a.x)()*n',
    'const a={};a.x=n*2;a.x=2;const total=(a?.x??0)*n',
    'const a={};a.x=n*2;a.x=2;const total=({...a}).x*n',
    'const a={};a.x=n*2;a.x=2;const total=Object.values(a)[0]*n',
    'const a={};a.x=n*2;a.x=2;const total=(a.x===2?2:0)*n',
    'const a={};const set=Reflect.set;set(a,"x",n*2);a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;a.x=n+2;a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;a.y=1;a.x=2;const total=a.x*n',
    'const a={};a["x"]=n*2;a["x"]=2;const total=a.x*n',
    'const a={};a.x=n*2;const b={};b.x=3;a.x=2;const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('overwritten local data writes leave observable effects and captures intact', async () => {
  for (const [declarations, setup] of [
    ['const outside={};', 'outside.x=n*2;'],
    ['', 'const a={set x(value){external=value}};a.x=n*2;'],
    ['', 'const a={};a.x=record(n*2);a.x=2;'],
    ['', 'const a={};a.x=n*2;expose=()=>a.x;'],
    ['', 'const a={};const alias=a;alias.x=n*2;expose=()=>a.x;'],
    ['', 'const a={};Object.defineProperty(a,"x",{set(v){external=v}});a.x=n*2;'],
    ['', 'const a={put(v){this.x=record(v)}};a.put(n*2);a.x=2;'],
    ['', 'const a={put(v){this.x=v}};a.put(Number(record(n*2)));a.x=2;'],
    ['', 'const a={set y(v){this.x=record(v)}};a.y=n*2;a.x=2;'],
    ['', 'const a={put(v){this.x=v}};a.put(n*2);expose=()=>a.x;'],
    ['', 'const a={set y(v){this.x=v}};a.y=n*2;expose=()=>a.x;'],
    ['', 'const a={put(v){this.x=v}};a.put=v=>{external=v};a.put(n*2);a.x=2;'],
    [
      '',
      'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*2,writable:true}});a.x=2;expose=()=>a.y;',
    ],
    ['', 'const a={};Object.defineProperties(a,{x:{value:record(n*2),writable:true}});a.x=2;'],
  ]) {
    for (const fine of [true, false]) {
      const values = await renderCase(
        {
          declarations:
            'let external=0;let expose=()=>external;const record=x=>{external=x;return x};' +
            declarations,
          body: 'let n=$state(1);' + setup + 'return <button onClick={()=>n++}>{n}</button>',
          observe: declarations ? 'outside.x' : 'expose()',
          steps: [record, click, record, click, record],
        },
        fine,
      )
      assert.deepEqual(values, [2, 4, 6], setup)
    }
  }
})

test('structural array edits on isolated setup arrays run once', async () => {
  for (const setup of [
    'const a=[];a.push(n*2);a.push(2);const total=a.at(-1)*n',
    'const a=[];a.push(n*2);const total=(a.at(-2)??2)*n',
    'const a=[];a[1]=n*2;a.copyWithin(1,0);const total=(a[1]??2)*n',
    'const a=[];a[1]=n*2;a.length=0;const total=(a[1]??2)*n',
    'const a=[];a.push(n*2);const total=a.length*n*2',
    'const a=[];a.push(n*2);const read=x=>x.length;const total=read(a)*n*2',
    'const a=[];a.push(n*2);a.pop();const total=(a.length+2)*n',
    'const a=[];a.unshift(n*2);const total=a.length*n*2',
    'const a=[];a.splice(0,0,n*2);const total=a.length*n*2',
    'const a=[];a.push(n*2);const total=Object.keys(a).length*2*n',
    'const a=[];a.push(n*2);const total=a.slice().length*2*n',
    'const a=[];a.push(n*2);a.shift();const total=(a[0]??2)*n',
    'const a=[];const b=a;b.push(n*2);const total=a.length*n*2',
    'const a=[];a.push(n*2);a.length=0;const total=(a.length+2)*n',
    'const a=[];a.push(n*2);const total=(a[1]??2)*n',
    'const a=[1];a.fill(n*2);a[0]=2;const total=a[0]*n',
    'const a=[];a[0]=n*2;a.pop();const total=(a.length+2)*n',
    'const a=[];a.push(n*2);const total=a.map(x=>1).length*2*n',
    'const a=[];a.push(n*2);const total=(a.at(1)??2)*n',
    'const a=[];a.push(n*2);const v=a.length;const total=v*n*2',
    'const a=[];a[1]=n*2;a.splice(1,1);const total=(a[1]??2)*n',
    'const a=[];a.push(n*2);a.push(2);const total=a[1]*n',
    'const a=[];a.push(n*2);a.unshift(2);const total=a[0]*n',
    'const a=[];a.push(n*2);a.reverse();a[0]=2;const total=a[0]*n',
    'const a=[];a["push"](n*2);const total=a.length*2*n',
    'const a=[];const b=a;b.unshift(n*2);const total=a.length*2*n',
    'const a=[];a.push(n*2);a.push(n*2);const total=a.length*n',
    'const a=[];a.push(n*2);const total=(a[123]??2)*n',
    'const a=[];a.push(n*2);const size=x=>x.length;const total=size(a)*2*n',
    'const a=[];a.push(n*2);const total=Reflect.get(a,"length")*2*n',
    'const a=[];a.push(n*2);const total=a.length*2*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('structural array edits keep external and user-defined effects live', async () => {
  for (const [declarations, setup] of [
    ['const outside=[];', 'outside.push(n*2);expose=()=>outside.at(-1);'],
    ['', 'const a=[];a.push(n*2);expose=()=>a.at(-1);'],
    ['', 'const a=[];a.push=x=>{value=x};a.push(n*2);'],
    ['', 'const a=[];const b=a;b.push=x=>{value=x};a.push(n*2);'],
    ['', 'const a=[];a.push(+record(n*2));'],
    ['', 'const a=[];Object.defineProperty(a,"0",{set(v){value=v}});a[0]=n*2;'],
  ]) {
    for (const fine of [true, false]) {
      assert.deepEqual(
        await renderCase(
          {
            declarations:
              'let value=0;let expose=()=>value;const record=x=>{value=x;return x};' + declarations,
            body: 'let n=$state(1);' + setup + 'return <button onClick={()=>n++}>{n}</button>',
            observe: 'expose()',
            steps: [record, click, record, click, record],
          },
          fine,
        ),
        [2, 4, 6],
        setup,
      )
    }
  }
})

test('local helper replay respects later assignments and fixed iteration counts', async () => {
  for (const setup of [
    'let sum=2;function save(x){sum=x}save(n*2);sum=2;const total=sum*n',
    'let sum=2;function save(x){sum=untrack(()=>x)}save(n*2);const total=sum*n',
    'let sum=2;const save=x=>{sum=x};[n*2].forEach(save);sum=2;const total=sum*n',
    'let sum=0;const values=[n,n];values.forEach(()=>{sum+=1});const total=sum*n',
    'let sum=0;function save(x){sum=x}save(n*2);sum=2;const total=sum*n',
    'let sum=0;const save=x=>sum=x;save(n*2);sum=2;const total=sum*n',
    'let sum=0;const save=x=>{sum=x*2};save(n+0);sum=2;const total=sum*n',
    'let sum=0;const save=x=>{sum=x};save.call(null,n*2);sum=2;const total=sum*n',
    'let sum=0;const save=x=>{sum+=x};save(n*2);sum=2;const total=sum*n',
    'let sum=0;[n,n].forEach(()=>{sum+=1});const total=sum*n',
    'let sum=0;const add=()=>{sum+=1};[n,n].forEach(add);const total=sum*n',
    'let sum=0;const save=x=>{sum=x};[n*2].map(save);sum=2;const total=sum*n',
    'const a={};function save(x){a.x=x}save(n*2);a.x=2;const total=a.x*n',
    'const a={};[n*2].forEach(x=>{a.x=x});a.x=2;const total=a.x*n',
    'const a=[];[n*2].forEach(x=>a.push(x));const total=a.length*2*n',
    'const a=[];const add=x=>a.push(x);add(n*2);const total=a.length*2*n',
    'let sum=0;const save=x=>{sum=x};save.bind(null,n*2)();sum=2;const total=sum*n',
    'let sum=0;const save=x=>{sum=x};save(n*2);const v=2;sum=v;const total=sum*n',
    'let sum=0;const save=x=>{sum=x};save(n*2);sum=2;const total=n*sum',
    'let sum=0;const save=x=>{sum=x};const active=save;active(n*2);sum=2;const total=sum*n',
    'let sum=0;function add(){sum+=1};const items=[n,n];items.forEach(add);const total=sum*n',
    'let sum=0;const save=x=>{sum=x};[n*2].forEach(save);sum=2;const total=n*sum',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('local helper replay retains observable calls and captured writes', async () => {
  for (const setup of [
    'const save=x=>{external=x};save(n*2);',
    'const save=x=>{external=x};[n*2].forEach(save);',
    'let sum=0;const save=x=>{sum=x};save(n*2);expose=()=>sum;',
    'let sum=0;const save=x=>{sum=record(x)};save(n*2);sum=2;',
    'let sum=0;const save=x=>{sum=x;external=x};save(n*2);sum=2;',
    'const a={set x(v){external=v}};const save=x=>{a.x=x};save(n*2);',
  ]) {
    for (const fine of [true, false]) {
      assert.deepEqual(
        await renderCase(
          {
            declarations:
              'let external=0;let expose=()=>external;const record=x=>{external=x;return x};',
            body: 'let n=$state(1);' + setup + 'return <button onClick={()=>n++}>{n}</button>',
            observe: 'expose()',
            steps: [record, click, record, click, record],
          },
          fine,
        ),
        [2, 4, 6],
        setup,
      )
    }
  }
})

test('follow setup writes to this through local methods and setters', async () => {
  for (const setup of [
    'const a={x:2,put(v){if(v)this.x=n*2}};a.put(true);const total=a.x',
    'const a={x:2,set y(v){if(v)this.x=n*2}};a.y=true;const total=a.x',
    'const a={x:2,put(v){v=true;if(v)this.x=n*2}};a.put(false);const total=a.x',
    'const a={set(v){this.x=v}};a.set(n*2);const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const total=a.x',
    'const a={x:0,set y(v){this.x=v}};a.y=n*2;const total=a.x',
    'const a={put(v){this.x=v*2}};a.put(n+0);const total=a.x',
    'const a={put(v){this.x=v}};const b=a;b.put(n*2);const total=a.x',
    'const a={put(v){const b=this;b.x=v}};a.put(n*2);const total=a.x',
    'const a={put(v){this.x=v},get double(){return this.x}};a.put(n*2);const total=a.double',
    'const a={set y(v){this.x=v}};const b=a;b.y=n*2;const total=a.x',
    'const a={put(x,y){this.x=y}};a.put(1,n*2);const total=a.x',
    'const a={put(v=n*2){this.x=v}};a.put();const total=a.x',
    'const a={put(){this.x=n*2}};a.put();const total=a.x',
    'const a={set y(_){this.x=n*2}};a.y=2;const total=a.x',
    'const a={put(v){this["x"]=v}};a["put"](n*2);const total=a.x',
    'const a={put(v){this.x=v}};const b=[];b.push(n*2);a.put(b[0]);const total=a.x',
    'const a={set y(v){this.x=v}};Reflect.set(a,"y",n*2);const total=a.x',
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v}});a.y=n*2;const total=a.x',
    'const a={};a.put=function(v){this.x=v};a.put(n*2);const total=a.x',
    'const a={put(v){this.x=v}};const b={};a.put.call(b,n*2);const total=b.x',
    'const a={set y(v){this.x=v}};const b={};Reflect.set(a,"y",n*2,b);const total=b.x',
    'const a={put(v){this.x=v}};a.put(n*2);const {x}=a;const total=x',
    'const a={set y(v){this.x=v}};a.y=n*2;const b={...a};const total=b.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={x:2,put(v){if(v)this.x=n*2}};a.put(false);const total=a.x*n',
    'const a={x:2,put(v){this.x=v}};const original=a.put;a.put=()=>0;a.put(n*2);const total=a.x*n',
    'const a={x:2,set y(v){if(v)this.x=n*2}};a.y=false;const total=a.x*n',
    'const a={x:2,put(v){this.y=v}};a.put(n*2);const total=a.x*n',
    'const a={x:2,set y(v){this.y2=v}};a.y=n*2;const total=a.x*n',
    'const a={put(v){this.x=2}};a.put(n*2);const total=a.x*n',
    'const a={set y(v){this.x=2}};a.y=n*2;const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(2);const total=a.x*n',
    'const a={put(v=n*2){this.x=v}};a.put(2);const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);const total=n*2',
    'const a={put(v){this.x=v}};a.put(untrack(()=>n*2));const total=a.x*n',
    'const a={x:2,put(){this.x=n*2}};const total=a.x*n',
    'const a={x:2,put(v){if(false)this.x=v}};a.put(n*2);const total=a.x*n',
    'const a={x:2,put(v){const later=()=>{this.x=v}}};a.put(n*2);const total=a.x*n',
    'const a={put(x,y){this.x=y}};a.put(n*2,2);const total=a.x*n',
    'const a={put(x,y){this.x=x}};a.put(2,n*2);const total=a.x*n',
    'const a={x:2,put(v){this.x=v}};const before=a.x;a.put(n*2);const total=before*n',
    'const a={x:2,put(v){this.x=v}};a.put=function(v){this.y=v};a.put(n*2);const total=a.x*n',
    'const a={x:2,put(v){this.x=v}};const b={};a.put.call(b,n*2);const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('share local property overwrites and deletion between snapshots and replay', async () => {
  for (const setup of [
    'const a={};a.x=n*2;if(true)Object.defineProperty(a,"x",{writable:false});Reflect.set(a,"x",2);const total=a.x',
    'const a={};a.x=n*2;const lock=()=>Object.defineProperty(a,"x",{configurable:false});lock();Reflect.deleteProperty(a,"x");const total=a.x',
    'const a={};a.x=n*2;const b=Object.defineProperty(a,"x",{configurable:false});Reflect.deleteProperty(a,"x");const total=a.x',
    'const a={};a.x=n*2;delete a.y;const total=a.x',
    'const a={};a.x=n*2;const b={};delete b.x;const total=a.x',
    'const a={};a.x=n*2;Reflect.set(a,"y",2);const total=a.x',
    'const a={};a.x=n*2;Reflect.deleteProperty(a,"y");const total=a.x',
    'const a={};a.x=n*2;Object.defineProperty(a,"x",{enumerable:true});const total=a.x',
    'const a={};a.x=n*2;const v=a.x;delete a.x;const total=v',
    'const a={};a.x=n*2;if(false)delete a.x;const total=a.x',
    'const a={};a.x=n*2;const b={};Reflect.set(a,"x",2,b);const total=a.x',
    'const a={};a.x=n*2;Object.defineProperty(a,"x",{writable:false});Reflect.set(a,"x",2);const total=a.x',
    'const a={};a.x=n*2;Object.defineProperty(a,"x",{configurable:false});Reflect.deleteProperty(a,"x");const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;delete a.x;const total=(a.x??2)*n',
    'const a={};a.x=n*2;Reflect.deleteProperty(a,"x");const total=(a.x??2)*n',
    'const a={};a.x=n*2;Reflect.set(a,"x",2);const total=a.x*n',
    'const a={};a.x=n*2;const b=a;delete b.x;const total=(a.x??2)*n',
    'const a={};a.x=n*2;const b=a;Reflect.deleteProperty(b,"x");const total=(a.x??2)*n',
    'const a={};a.x=n*2;const b=a;Reflect.set(b,"x",2);const total=a.x*n',
    'const a={};a.x=n*2;delete a["x"];const total=(a["x"]??2)*n',
    'const a={};a.x=n*2;const remove=Reflect.deleteProperty;remove(a,"x");const total=(a.x??2)*n',
    'const a={};a.x=n*2;Reflect.defineProperty(a,"x",{value:2});const total=a.x*n',
    'const a={};Reflect.set(a,"x",n*2);delete a.x;const total=(a.x??2)*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('distinguish intact Object descriptor targets from retained callback values', async () => {
  for (const setup of [
    'const a={};a.x=n*2;const Object={defineProperty(t){globalThis.saved=t}};Object.defineProperty(a,"x",{value:2});const total=n*2',
    'const a={};a.x=n*2;const Object={defineProperties(t){globalThis.saved=t}};Object.defineProperties(a,{x:{value:2}});const total=n*2',
  ]) {
    assertStrictHint(setup, 'FICT-R002')
    await assertLiveDouble(setup)
  }
  for (const setup of [
    'const a={};a.x=n*2;Object.defineProperty(a,"p",{value:()=>n});const total=n*2',
    'const a={};a.x=n*2;Object.defineProperties(a,{p:{value:()=>n}});const total=n*2',
  ]) {
    assertStrictHint(setup, 'FICT-R005')
    await assertLiveDouble(setup)
  }
  for (const setup of [
    'const a={};a.x=n*2;Object.defineProperty(a,"y",{value:2});const total=a.y*n',
    'const a={};a.x=n*2;Object.defineProperties(a,{y:{value:2}});const total=a.y*n',
    'const a={};a.x=n*2;const define=Object.defineProperty;define(a,"y",{value:2});const total=a.y*n',
    'const a={};a.x=n*2;const define=Object.defineProperties;define(a,{y:{value:2}});const total=a.y*n',
    'const a={};a.x=n*2;const b=Object.defineProperty(a,"y",{value:2});const total=b.y*n',
    'const a={};a.x=n*2;const b=Object.defineProperties(a,{y:{value:2}});const total=b.y*n',
    'const a={};a.x=n*2;Object.defineProperty(a,"x",{value:2});const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('respect setup ordering for local receiver writes through methods and setters', async () => {
  for (const setup of [
    'const a={set y(v){this.x=v}};a.y=n*2;delete a.y;a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;Reflect.deleteProperty(a,"y");a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.x=n*2;delete a.y;a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.x=n*2;delete a.y;Reflect.set(a,"y",2);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);const b=a;b.put=function(v){this.y=v};a.put(2);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);if(true)a.put=function(v){this.y=v};a.put(2);const total=a.x',
    'const a={put(v){this.x=v}};a.x=n*2;a.put=()=>0;a.put(2);const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;Object.defineProperty(a,"y",{value:0,writable:true});a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;Reflect.defineProperty(a,"y",{value:0,writable:true});a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;if(true)delete a.y;a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;if(true)Reflect.deleteProperty(a,"y");a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const removed=delete a.y;a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const remove=()=>delete a.y;remove();a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const remove=()=>Reflect.deleteProperty(a,"y");remove();a.y=2;const total=a.x',
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v},configurable:true});a.y=n*2;Reflect.deleteProperty(a,"y");a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;Object.defineProperty(a,"y",{writable:true});a.y=2;const total=a.x',
    'const a={put(v){this.x=v}};a.x=n*2;Reflect.set(a,"put",function(v){this.y=v});a.put(2);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);const first=a.x;a.put(2);const total=first',
    'const a={put(v){this.x=v}};const b={put(v){this.x=v}};a.put(n*2);b.put(2);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);if(false)a.put(2);const total=a.x',
    'const a={put(v){this.x=v},other(v){this.y=v}};a.put(n*2);a.other(2);const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const first=a.x;a.y=2;const total=first',
    'const a={set y(v){this.x=v}};a.y=n*2;if(false)a.y=2;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;delete a.y;const total=a.x',
    'const a={set y(v){this.x=v}};a.y=n*2;const b={};Reflect.set(a,"y",2,b);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);a.put=function(v){this.y=v};a.put(2);const total=a.x',
    'const a={put(v){this.x=v}};a.put(n*2);a.put(3*n);const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v},configurable:true});a.y=n*2;a.y=2;const total=a.x*n',
    'const a={put(x){this.v=x}};a.put(n*2);a.v=2;const total=a.v*n',
    'const a={set y(v){this.x=v}};a.y=n*2;a.x=2;const total=a.x*n',
    'const a={set y(v){this.x=v}};Reflect.set(a,"y",n*2);a.x=2;const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);a.put(2);const total=a.x*n',
    'const a={set y(v){this.x=v}};a.y=n*2;a.y=2;const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);delete a.x;const total=(a.x??2)*n',
    'const a={put(v){this.x=v}};a.put(n*2);Reflect.set(a,"x",2);const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);a.x=2;const total=a.x*n',
    'const a={put(v){this.x=v*2}};a.put(n+0);a.x=2;const total=a.x*n',
    'const a={put(v){this.x=untrack(()=>v)}};a.put(n*2);const total=a.x*n',
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v}});a.y=n*2;a.x=2;const total=a.x*n',
    'const a={put(v){this.x=v}};const b=a;b.put(n*2);b.x=2;const total=a.x*n',
    'const a={set y(v){this.x=v}};const b=a;b.y=n*2;b.y=2;const total=a.x*n',
    'const a={x:2,put(v){this.x=v}};a.x=n*2;a.put(2);const total=a.x*n',
    'const a={x:2,set y(v){this.x=v}};a.x=n*2;a.y=2;const total=a.x*n',
    'const a={set y(v){this.x=v}};Reflect.set(a,"y",n*2);Reflect.set(a,"y",2);const total=a.x*n',
    'const a={set y(v){this.x=untrack(()=>v)}};a.y=n*2;const total=a.x*n',
    'const a={put(v){this.x=untrack(()=>v*2)}};a.put(n+0);const total=a.x*n',
    'const a={x:2,put(v){this.x=v}};a.put(n*2);a["x"]=2;const total=a.x*n',
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v}});a.y=n*2;a.y=2;const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);a["put"](2);const total=a.x*n',
    'const a={put(v){this.x=v}};a.put(n*2);const b={};a.put.call(b,3);a.x=2;const total=a.x*n',
    'const a={};a.put=function(v){this.x=v};a.put(n*2);a.x=2;const total=a.x*n',
    'const a={};a.put=function(v){this.x=v};a.put(n*2);a.put(2);const total=a.x*n',
    'const a={};Object.defineProperty(a,"y",{set(v){this.x=v}});Reflect.set(a,"y",n*2);a.x=2;const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('allow local destructuring reads after a proven setup overwrite', async () => {
  for (const setup of [
    'const a={put(v){this.x=v}};a.put(n*2);const {x}=a;a.put(2);const total=x',
    'const a={set y(v){this.x=v}};a.y=n*2;const {x:v}=a;a.y=2;const total=v',
    'const a={};a.x=n*2;const {x}=a;Reflect.set(a,"x",2);const total=x',
    'const a={};a.x=n*2;Reflect.set(a,"z",2);const {x}=a;const total=x',
    'const a=[];a.push(n*2);const [v]=a;const total=v',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;Reflect.set(a,"x",2);const {x}=a;const total=x*n',
    'const a={};a.x=n*2;delete a.x;const {x=2}=a;const total=x*n',
    'const a={put(v){this.x=v}};a.put(n*2);a.put(2);const {x}=a;const total=x*n',
    'const a={set y(v){this.x=v}};a.x=n*2;a.y=2;const {x:v}=a;const total=v*n',
    'const a={set y(v){this.x=v}};a.y=n*2;Reflect.set(a,"y",2);const b=a;const {x}=b;const total=x*n',
    'const a={put(v){this.x=v}};a.x=n*2;a["put"](2);const b=a;const {x}=b;const total=x*n',
    'const a=[];a.push(n*2);a.push(2);const [,v]=a;const total=v*n',
    'const a=[];a.push(n*2);const {length}=a;const total=length*n*2',
    'const a=[];a.push(n*2);const [v]=a;const total=a.length*n*2',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('track the actual elements written by Reflect.set on arrays', async () => {
  for (const setup of [
    'const a=[];Reflect.set(a,0,n*2);const total=a.at(0)',
    'const a=[];Reflect.set(a,"0",n*2);const total=a.map(v=>v)[0]',
    'const a=[];Reflect.set(a,0,n*2);a.unshift(0);const total=a[1]',
    'const a=[];const b=a;Reflect.set(b,0,n*2);const total=a.at(-1)',
    'const a=[];const set=Reflect.set;set(a,0,n*2);const total=a.pop()',
    'const a=[];const o={};Reflect.set(o,0,n*2,a);const total=a.at(0)',
    'const a=[];Reflect.set(a,0,n*2);const total=a.join("")',
    'const a=[];Reflect.set(a,0,n*2);const total=Reflect.get(a,"0")',
    'const a=[];Reflect.set(a,0,n*2);const total=({...a})[0]',
    'const a=[];Reflect.set(a,0,n*2);const run=v=>v;const total=run(...a)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];Reflect.set(a,0,n*2);a.fill(2);const total=a[0]*n',
    'const a=[];Reflect.set(a,0,n*2);a.length=0;const [v=2]=a;const total=v*n',
    'const a=[];Reflect.set(a,0,n*2);a.shift();const total=(a[0]??2)*n',
    'const a=[];Reflect.set(a,0,n*2);a.splice(0,1,2);const total=a[0]*n',
    'const a=[];Reflect.set(a,0,n*2);Reflect.set(a,0,2);const total=a[0]*n',
    'const a=[];Reflect.set(a,0,n*2);a.unshift(2);const total=a[0]*n',
    'const a=[];Reflect.set(a,0,n*2);delete a[0];const total=(a.at(0)??2)*n',
    'const a=[];Reflect.set(a,0,n*2);a.shift();const total=(Reflect.get(a,0)??2)*n',
    'const a=[];Reflect.set(a,0,n*2);a.fill(2);const b=[...a];const total=b[0]*n',
    'const a=[];Reflect.set(a,0,untrack(()=>n*2));const total=a.at(0)*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('follow indexed array descriptors through movement and iteration', async () => {
  for (const setup of [
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=a.at(0)',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=a.map(x=>x)[0]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=[...a][0]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});a.unshift(2);const total=a[1]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=Reflect.get(a,0)',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=a.join("")',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});const total=({...a})[0]??2*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=a.at(0)',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=a.map(x=>x)[0]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=[...a][0]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});a.unshift(2);const total=a[1]',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=Reflect.get(a,0)',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=a.join("")',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=a.at(0)',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=a.map(x=>x)[0]',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=[...a][0]',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});a.unshift(2);const total=a[1]',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=Reflect.get(a,0)',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=a.join("")',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});const total=a.at(0)',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});const total=a.map(x=>x)[0]',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});const total=[...a][0]',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});a.unshift(2);const total=a[1]',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});const total=Reflect.get(a,0)',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});const total=a.join("")',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});a[0]=2;const total=a[0]*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});a.fill(2);const total=a[0]*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true,enumerable:true});a.length=0;const total=(a[0]??2)*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});a[0]=2;const total=a[0]*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});a.fill(2);const total=a[0]*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});a.length=0;const total=(a[0]??2)*n',
    'const a=[];Object.defineProperty(a,"0",{value:n*2,writable:true,configurable:true});const total=({...a})[0]??2*n',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});a[0]=2;const total=a[0]*n',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});a.fill(2);const total=a[0]*n',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});a.length=0;const total=(a[0]??2)*n',
    'const a=[];Reflect.defineProperty(a,0,{value:n*2,writable:true,configurable:true});const total=({...a})[0]??2*n',
    'const a=[];Object.defineProperty(a,0,{value:untrack(()=>n*2),writable:true});const total=a.at(0)*n',
    'const a=[];Object.defineProperty(a,0,{value:n*2,writable:true,configurable:true});a.unshift(2);const total=a[0]*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('respect overwrite order across complete descriptor batches', async () => {
  for (const setup of [
    'const a={};a.x=n*2;Object.defineProperties(a,{x:{enumerable:true}});const total=a.x',
    'const a={};a.x=n*2;Object.defineProperties(a,{y:{value:2}});const total=a.x',
    'const a={};a.x=n*2;Object.defineProperties(a,{x:{writable:false}});Reflect.set(a,"x",2);const total=a.x',
    'const a={};a.x=n*2;const before=a.x;Object.defineProperties(a,{x:{value:2},y:{value:3}});const total=before',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*2,writable:true}});a.x=2;const total=a.y',
    'const a={};a.x=n*2;Object.defineProperties(a,{x:{configurable:false}});Reflect.deleteProperty(a,"x");const total=a.x',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true}});const total=a.at(0)',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true}});a[0]=2;const total=a[0]*n',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true},1:{value:2}});a[0]=2;const total=a[0]*n',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true}});a.fill(2);const total=a[0]*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true}});a.x=2;const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:2}});a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;Object.defineProperties(a,{x:{value:2}});const total=a.x*n',
    'const a=[];a[0]=n*2;Object.defineProperties(a,{0:{value:2}});const total=a[0]*n',
    'const a={};a.x=n*2;Object.defineProperties(a,{x:{value:2},y:{value:1}});const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*2,writable:true}});a.x=2;a.y=2;const total=a.x*n',
    'const a=[];Object.defineProperties(a,{0:{value:n*2,writable:true,configurable:true}});a.length=0;const total=(a[0]??2)*n',
    'const a={};const define=Object.defineProperties;define(a,{x:{value:n*2,writable:true}});a.x=2;const total=a.x*n',
    'const a={};const b=a;Object.defineProperties(b,{x:{value:n*2,writable:true}});a.x=2;const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('resolve single use descriptor aliases before replay decisions', async () => {
  for (const setup of [
    'const a={};a.x=n*2;const d={enumerable:true};Object.defineProperty(a,"x",d);const total=a.x',
    'const a={};a.x=n*2;const d={x:{writable:false}};Object.defineProperties(a,d);Reflect.set(a,"x",2);const total=a.x',
    'const a={};a.x=n*2;const d={value:2};delete d.value;Object.defineProperty(a,"x",d);const total=a.x',
    'const a={};a.x=n*2;const d={x:{value:2}};delete d.x;Object.defineProperties(a,d);const total=a.x',
    'const a={};const d={value:n*2,writable:true};Object.defineProperty(a,"x",d);const v=a.x;a.x=2;const total=v',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=[];const d={value:n*2,writable:true,enumerable:true};Object.defineProperty(a,0,d);a[0]=2;const total=a[0]*n',
    'const a={};const d={value:n*2,writable:true};Object.defineProperty(a,"x",d);a.x=2;const total=a.x*n',
    'const a={};const d={x:{value:n*2,writable:true}};Object.defineProperties(a,d);a.x=2;const total=a.x*n',
    'const a={};const d={value:n*2,writable:true};const desc=d;Object.defineProperty(a,"x",desc);a.x=2;const total=a.x*n',
    'const a={};const d={value:n*2,writable:true};Reflect.defineProperty(a,"x",d);a.x=2;const total=a.x*n',
    'const a={};a.x=n*2;const d={value:2};Object.defineProperty(a,"x",d);const total=a.x*n',
    'const a={};a.x=n*2;const d={x:{value:2}};Object.defineProperties(a,d);const total=a.x*n',
    'const a=[];const d={value:n*2,writable:true};Object.defineProperties(a,{0:d});a.fill(2);const total=a[0]*n',
    'const a={};const d={set(v){this.x=v}};Object.defineProperty(a,"y",d);a.y=n*2;a.x=2;const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('account for surviving fields in partial descriptor overwrites', async () => {
  const batch =
    'const a={get g(){return this.y},read(){return this.y}};' +
    'Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.x=2;'
  for (const [read, expected] of [
    ['a.y', [3, 6, 9]],
    ['a.g', [3, 6, 9]],
    ['a.read()', [3, 6, 9]],
    ['Reflect.get(a,"y")', [3, 6, 9]],
    ['a.x', [2, 2, 2]],
    ['Reflect.get(a,"x")', [2, 2, 2]],
  ]) {
    for (const fine of [true, false]) {
      const values = await renderCase(
        {
          declarations: 'let expose;',
          body:
            'let n=$state(1);' +
            batch +
            'expose=()=>' +
            read +
            ';return <button onClick={()=>n++}>{n}</button>',
          observe: 'expose()',
          steps: [record, click, record, click, record],
        },
        fine,
      )
      assert.deepEqual(values, expected, read)
    }
  }
  assertStrictDiagnostic(batch + 'expose=()=>a.x+a.y;const total=n*2', 'FICT-R006', 'let expose;')
  for (const value of ['n*2', '1']) {
    assertStrictDiagnostic(
      `const a={};Object.defineProperties(a,{x:{value:${value},writable:true},y:{value:n*3,writable:true}});a.x=2;expose=()=>a.y;const total=a.x*n`,
      'FICT-R006',
      'let expose;',
    )
  }
  for (const setup of [
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.x=2;const total=a.y',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.x=2;const read=()=>a.y;const total=a.x*n+read()',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.x=2;const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.y=2;const total=a.y*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}});a.x=2;const read=()=>a.y;const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:1+1,writable:true}});a.x=2;const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:1+1,writable:true}});a.x=2;const total=a.y*n',
    'const a={};Object.defineProperties(a,{x:{value:1,writable:true},y:{value:n*3,writable:true}});a.x=2;const total=a.x*n',
    'const a={};Object.defineProperties(a,{x:{value:1,writable:true},y:{value:n*3,writable:true}});const read=()=>a.y;a.x=2;const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('preserve local write ordering across parentheses and erased types', async () => {
  assertStrictDiagnostic(
    'const a=({} as any);(Object.defineProperties((a),{x:{value:n*2,writable:true},y:{value:n*3,writable:true}}) as object);a.x=2;expose=()=>a.y;const total=a.x*n',
    'FICT-R006',
    'let expose;',
  )
  for (const setup of [
    'const a=({} as any);(a.x=n*2);const total=a.x',
    'const a=({} as any);(Reflect.set(a,"x",n*2) as boolean);const total=a.x',
    'const a=({});(Object.defineProperty(a,"x",{value:n*2,writable:true}));const total=a.x',
    'const a=({});(Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*2,writable:true}}));a.x=2;const total=a.y',
    'const a=[];(a as any)[0]=n*2;const total=a[0]',
    'const a=[];((a as any).push(n*2) as number);const total=a[0]',
    'const a=({});(a.x=n*2);const total=a.x;a.x=2',
    'const a={};a.x=n*2;false && ((a.x=2) as number);const total=a.x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a=({});(a as any).x=n*2;a.x=2;const total=a.x*n',
    'const a={} as any;(Object.defineProperty(a!,"x",{value:n*2,writable:true})) as unknown;a.x=2;const total=a.x*n',
    'const a={};(Object.defineProperties(a,{x:{value:n*2,writable:true},y:{value:n*3,writable:true}}));a.x=2;const total=a.x*n',
    'const a={};Reflect.set((a satisfies any),"x",n*2);a.x=2;const total=a.x*n',
    'const a=({} as Record<string,number>)!;((Reflect.defineProperty(a,"x",{value:n*2,writable:true})) satisfies any);a.x=2;const total=a.x*n',
    'const a={};Object.defineProperty(a,"x",{value:n*2,writable:true});a.x=2;const total=a.x*n',
    'const a={};(Object.defineProperties((a satisfies any),{x:{value:n*2,writable:true},y:{value:n*3,writable:true}}))!;a.x=2;const total=a.x*n',
    'const a=({} as any);const b=(a);b.x=n*2;(a as any).x=2;const total=(b.x)*n',
    'const a=([] as number[]);(a as number[]).push(n*2);(a[0]=2);const total=a[0]*n',
    'const a=[];(a as any)[0]=n*2;((a) as any)[0]=2;const total=a[0]*n',
    'const a=({x:1});(a.x=n*2);(delete (a).x);const total=(a.x??2)*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

test('treat asserted assignment targets like bare bindings and members', async () => {
  for (const setup of [
    'const a={};((a.x as any)=n*2);const total=a.x',
    'const a=[];((a[0] as any)=n*2);const total=a[0]',
    'let total=0;(total as number)=n*2',
    'const a={put(v){(this.x as number)=v}};a.put(n*2);const total=a.x',
    'const a={set y(v){(this.x as number)=v}};a.y=n*2;const total=a.x',
    'const a={set y(v){this.x=v}};(a.y as number)=n*2;const total=a.x',
    'const a={};((a.x as number)!)=n*2;const before=a.x;a.x=2;const total=before',
    'const a={};(a.x satisfies number)=n*2;const total=a.x',
    'const a={};a.x! =n*2;const total=a.x',
    'const a=[];(a[0] satisfies number)=n*2;const total=a.at(0)',
    'const a=[];a[0]! =n*2;const total=a[0]',
    'const a=[];(a[0]!)=n*2;const total=a[0]',
    'const a={};(a.x!)=n*2;const total=a.x',
    'const a={};(a.x as any)=n*2;const total=(a.x as any)',
    'const a={};(a.x as any)=n*2;const {x}=a;const total=x',
  ]) {
    assertStrictDiagnostic(setup, 'FICT-R006')
  }
  for (const setup of [
    'const a={};a.x=n*2;(a.x as any)=2;const total=a.x*n',
    'const a=[];a[0]=n*2;(a[0] as any)=2;const total=a[0]*n',
    'const a=[];(a)!["0"]=n*2;(a.length as number)=0;const total=(a.at(0)??2)*n',
    'const a={};((a.x as any)=n*2);(a.x as any)=2;const total=a.x*n',
    'const a={};(a.x as any)=n*2;a.x=2;const total=a.x*n',
    'const a={};(a.x as any)=n*2;(a.x)=2;const total=a.x*n',
    'const a=[];((a[0] as any)=n*2);(a[0] as any)=2;const total=a[0]*n',
    'const a=[];(a[0] as any)=n*2;a[0]=2;const total=a[0]*n',
    'const a=[];(a[0] as any)=n*2;(a[0])=2;const total=a[0]*n',
    'let k=0;k=n*2;(k as any)=2;const total=k*n',
    'let k=0;(k as any)=n*2;k=2;const total=k*n',
    'const a={put(v){(this.x as number)=v}};a.put(n*2);a.x=2;const total=a.x*n',
    'const a={set y(v){(this.x as number)=v}};a.y=n*2;a.x=2;const total=a.x*n',
    'const a={set y(v){this.x=v}};(a.y as number)=n*2;(a.x as number)=2;const total=a.x*n',
    'const a={};(a.x as any)=untrack(()=>n*2);const total=a.x*n',
  ]) {
    await assertLiveDouble(setup)
  }
})

function assertClassComponent(declarations, tag, rejected = true) {
  const code = `${declarations}; export function Parent() { return <${tag} /> }`
  for (const fineGrainedDom of [true, false]) {
    for (const strictGuarantee of [true, false]) {
      const result = transform(code, { fineGrainedDom, strictGuarantee })
      const errors = result.diagnostics.filter(d => d.severity === 'error')
      assert.deepEqual(
        errors.map(d => d.code),
        rejected ? ['FICT-COMPONENT-CLASS'] : [],
        code,
      )
      assert.equal(Boolean(result.code), !rejected, code)
    }
  }
}

test('reject statically known JSX class values through local aliases and copies', () => {
  for (const [declarations, tag] of [
    ['class Base{};const View=Base', 'View'],
    ['class Base{};const UI={View:Base}', 'UI.View'],
    ['class Base{};const UI={};UI.View=Base', 'UI.View'],
    ['const UI={};UI.box={View:class {}}', 'UI.box.View'],
    ['const UI={box:{View:class {}}};const {View}=UI.box', 'View'],
    ['const UI={box:{View:class {}}};const box=UI.box', 'box.View'],
    ['const View=class{};const UI={View};const U=UI', 'U.View'],
    ['class Base{};let View;View=Base', 'View'],
    ['class Base{};const View=true?Base:()=>null', 'View'],
    ['const UI={View:class{}};const {View}=UI', 'View'],
    ['const [View]=[class {}]', 'View'],
    ['const {View}={View:class {}}', 'View'],
    ['const UI={View:class{}};const A={...UI}', 'A.View'],
    ['const UI={["View"]:class{}}', 'UI.View'],
    ['const UI={["View" as string]:class{}}', 'UI.View'],
    ['const UI={View:class{}};const View=UI.View;UI.View=()=>null', 'View'],
    ['class Base{};const V=Base;const View=(V as any)!', 'View'],
    ['class Base{};const a=[Base]; const [View]=a', 'View'],
    ['class Base{};const UI={};const A=UI;A.View=Base', 'UI.View'],
    ['const UI={};const A=UI;A.View=class{}', 'UI.View'],
    ['const UI={};const A=UI;UI.View=class{}', 'A.View'],
    ['const UI={View:class{}};const A={View:()=>null,...UI}', 'A.View'],
    ['const View=class{};const A={View: View}; const {View:B}=A', 'B'],
    ['const UI={};UI.View=class {};const V=UI.View', 'V'],
    ['const UI={View:class{}};const A={...UI};UI.View=()=>null', 'A.View'],
    ['class View{};const Panel=View; View=()=>null', 'Panel'],
    ['const UI={};const View=(UI.View=class{})', 'View'],
    ['const UI=[class{}];const View=UI[0]', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const A=()=>null;const View=A', 'View'],
    ['const UI={View:class{}};UI.View=()=>null', 'UI.View'],
    ['let View=class {};View=()=>null', 'View'],
    ['const UI={View:class{}};const A={...UI,View:()=>null}', 'A.View'],
    ['const UI={View:class{},View:()=>null}', 'UI.View'],
    ['const UI={View:class{},...{View:()=>null}}', 'UI.View'],
    ['const UI={View:class{}};const A=UI; A.View=()=>null', 'UI.View'],
    ['class Base{};let View=Base; View=()=>null', 'View'],
    ['class Base{};const View=(true ? ()=>null : Base)', 'View'],
    ['class Base{};const View=(false ? Base : ()=>null)', 'View'],
    ['const UI={Other:class{}, View:()=>null};const A=UI.View', 'A'],
    ['const UI={View:class{}};const A={...UI};A.View=()=>null', 'A.View'],
    ['const UI={};UI.View=class{};UI.View=()=>null', 'UI.View'],
    ['class View{};View=()=>null;const Panel=View', 'Panel'],
    ['const {A:View}={A:()=>null}', 'View'],
    ['const C=class{};const View=()=>new C()', 'View'],
    ['const UI=[class{}];UI[0]=()=>null;const View=UI[0]', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('select class values in assignment patterns and object rest copies', () => {
  for (const [declarations, tag] of [
    ['class Base{};let View;({View}={View:Base})', 'View'],
    ['const obj={A:class{}};const {A,...UI}=obj;const View=A', 'View'],
    ['const obj={A:class{}};const {...UI}=obj', 'UI.A'],
    ['let View;([View]=[class{}])', 'View'],
    ['let View;({Panel:View}={Panel:class{}})', 'View'],
    ['let View;({box:{Panel:View}}={box:{Panel:class{}}})', 'View'],
    ['let View;([View] = [class{}]); const A=View', 'A'],
    ['const UI={};({V:UI.View}={V:class{}})', 'UI.View'],
    ['const UI={};[(UI.View as any)]=[class{}]', 'UI.View'],
    ['const {Other,...UI}={View:class{},Other:1}', 'UI.View'],
    ['const obj={View:class{}};const {...UI}=obj;obj.View=()=>null', 'UI.View'],
    ['const obj={View:class{}};let View;({View=()=>null}=obj)', 'View'],
    ['const {View=()=>null}={View:class{}}', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const obj={A:class{}};const {A,...UI}=obj;UI.A=()=>null', 'UI.A'],
    ['const obj={A:class{},View:()=>null};const {A,...UI}=obj', 'UI.View'],
    ['const obj={A:class{},View:()=>null};const {A,...UI}=obj', 'UI.A'],
    ['const obj={View:class{}};const {...UI}=obj;UI.View=()=>null', 'UI.View'],
    ['let View=class{};({View}={View:()=>null})', 'View'],
    ['let View=class{};([View]=[()=>null])', 'View'],
    ['const UI={View:class{}};({V:UI.View}={V:()=>null})', 'UI.View'],
    ['const {View=class{}}={View:()=>null}', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('select only evaluated class defaults and keep rest identities separate', () => {
  for (const [declarations, tag] of [
    ['const {View=class{}}={}', 'View'],
    ['let View;({View=class{}}={})', 'View'],
    ['let View;({A:View=class{}}={})', 'View'],
    ['const [View=class{}]=[]', 'View'],
    ['let View;[View=class{}]=[]', 'View'],
    ['const {View=class{}}={View:undefined}', 'View'],
    ['const {View=class{}}={View:void 0}', 'View'],
    ['const o={View:class{}};let UI;({...UI}=o)', 'UI.View'],
    ['const o={A:0,View:class{}};let A,UI;({A,...UI}=o)', 'UI.View'],
    ['const [,...rest]=[0,class{}];const View=rest[0]', 'View'],
    ['let rest;[,...rest]=[0,class{}];const View=rest[0]', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const {View=class{}}={View:()=>null}', 'View'],
    ['let View;({View=class{}}={View:()=>null})', 'View'],
    ['let View;({A:View=class{}}={A:()=>null})', 'View'],
    ['const [View=class{}]=[()=>null]', 'View'],
    ['let View;[View=class{}]=[()=>null]', 'View'],
    ['const undefined=()=>null;const {View=class{}}={View:undefined}', 'View'],
    ['const o={A:class{},View:()=>null};let A,UI;({A,...UI}=o)', 'UI.View'],
    ['const [,...rest]=[class{},()=>null];const View=rest[0]', 'View'],
    ['let rest;[,...rest]=[class{},()=>null];const View=rest[0]', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('preserve write order and default reads in repeated component targets', () => {
  for (const [declarations, tag] of [
    ['let View;[View,View]=[()=>null,class{}]', 'View'],
    ['let View;({A:View,B:View}={A:()=>null,B:class{}})', 'View'],
    ['let View;({A:View,View}={A:()=>null,View:class{}})', 'View'],
    ['let View;[View,View=class{}]=[()=>null]', 'View'],
    ['let View;[View,View=View]=[class{}]', 'View'],
    ['const [C,View=C]=[class{}]', 'View'],
    ['let C,View;({C,View=C}={C:class{}})', 'View'],
    ['let View;[[View],View]=[[()=>null],class{}]', 'View'],
    ['const UI={};[UI.View,UI.View]=[()=>null,class{}]', 'UI.View'],
    ['let View;[View,...View]=[()=>null,class{}];const V=View[0]', 'V'],
    ['let C,View;[C,View=C]=[class{}]', 'View'],
    ['const {C,View=C}={C:class{}}', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['let View;[View,View]=[class{},()=>null]', 'View'],
    ['let View;({A:View,B:View}={A:class{},B:()=>null})', 'View'],
    ['let View;({A:View,View}={A:class{},View:()=>null})', 'View'],
    ['let View;[View,View=()=>null]=[class{}]', 'View'],
    ['let View=class{};[View,View=View]=[()=>null]', 'View'],
    ['const [C,View=C]=[()=>null];class Other{}', 'View'],
    ['let C=class{},View;({C,View=C}={C:()=>null})', 'View'],
    ['let View;[[View],View]=[[class{}],()=>null]', 'View'],
    ['const UI={};[UI.View,UI.View]=[class{},()=>null]', 'UI.View'],
    ['let View;[View,...View]=[class{},()=>null];const V=View[0]', 'V'],
    ['let C=class{},View;[C,View=C]=[()=>null]', 'View'],
    ['let C=class{},View;[C]=[];[View=C]=[]', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

function assertClassSite(code, index) {
  const tags = [...code.matchAll(/<[A-Z][.\w]*\s*\/>/g)]
  const expected =
    index < 0 ? [] : [{ start: tags[index].index, end: tags[index].index + tags[index][0].length }]
  for (const fineGrainedDom of [true, false]) {
    for (const strictGuarantee of [true, false]) {
      const result = transform(code, { fineGrainedDom, strictGuarantee })
      const errors = result.diagnostics.filter(d => d.severity === 'error')
      assert.deepEqual(
        errors.map(d => [d.code, d.primarySpan]),
        expected.map(span => ['FICT-COMPONENT-CLASS', span]),
        code,
      )
      assert.equal(Boolean(result.code), index < 0, code)
    }
  }
}

test('check class components at each JSX use and isolate uncalled bodies', () => {
  for (const [code, index] of [
    ['let View=class{}; const first=<View/>; View=()=>null; export const last=<View/>', 0],
    ['let View=()=>null; const first=<View/>; View=class{}; export const last=<View/>', 1],
    [
      'export function Parent(){let View=class{};const first=<View/>;View=()=>null;return <View/>}',
      0,
    ],
    [
      'export function Parent(){let View=()=>null;const first=<View/>;View=class{};return <View/>}',
      1,
    ],
    [
      'let View=class{}; function unused(){View=()=>null} export function Parent(){return <View/>}',
      0,
    ],
    [
      'let View=()=>null; function unused(){View=class{}} export function Parent(){return <View/>}',
      -1,
    ],
    ['let View=class{}; export function Parent(){return <View/>} View=()=>null', -1],
    ['let View=()=>null; export function Parent(){return <View/>} View=class{}', 0],
    [
      'const UI={View:class{}};function unused(){UI.View=()=>null}export function Parent(){return <UI.View/>}',
      0,
    ],
    [
      'const UI={View:()=>null};function unused(){UI.View=class{}}export function Parent(){return <UI.View/>}',
      -1,
    ],
    ['let View=class{};export function Parent(){View=()=>null;return <View/>}', -1],
    ['let View=()=>null;export function Parent(){View=class{};return <View/>}', 0],
    [
      'let View=class{};export function Child(){View=()=>null;return <View/>}export function Parent(){return <View/>}',
      1,
    ],
    [
      'let View=()=>null;export function Child(){View=class{};return <View/>}export function Parent(){return <View/>}',
      0,
    ],
    [
      'let View=class{};const set=()=>View=()=>null; set();export function Parent(){return <View/>}',
      -1,
    ],
    [
      'let View=()=>null;const set=()=>View=class{}; set();export function Parent(){return <View/>}',
      0,
    ],
    [
      'const UI={View:class{}};const first=<UI.View/>;UI.View=()=>null;export const last=<UI.View/>',
      0,
    ],
    [
      'const UI={View:()=>null};const first=<UI.View/>;UI.View=class{};export const last=<UI.View/>',
      1,
    ],
    [
      'const UI={View:class{}};const A=UI;const x=()=>A.View=()=>null;export function Parent(){return <UI.View/>}',
      0,
    ],
    [
      'let View=class{};function build(){let View=()=>null;return <View/>}export const result=<View/>',
      1,
    ],
    [
      'let View=()=>null;function build(){let View=class{};return <View/>}export const result=<View/>',
      0,
    ],
    ['let View=()=>null;function prepare(){View=class{}}prepare();export const result=<View/>', 0],
    [
      'let View=()=>null;function prepare(){View=class{}}prepare();View=()=>null;prepare();export const result=<View/>',
      0,
    ],
    [
      'let View=class{};const reset=()=>{View=()=>null};reset();View=class{};reset();export const result=<View/>',
      -1,
    ],
    ['let View=class{};function prepare(){View=()=>null}export const result=<View/>;prepare()', 0],
    ['let View=()=>null;function prepare(){View=class{}}export const result=<View/>;prepare()', -1],
    [
      'export function Parent(){const UI={View:class{}};const x=()=>{UI.View=()=>null};return <UI.View/>}',
      0,
    ],
    [
      'class X{};const UI={View:()=>null};function a(){UI.View=X;return <UI.View/>}export const result=<UI.View/>',
      0,
    ],
    [
      'let View=class{};function outer(){const View=()=>null;return ()=> <View/>}export function Parent(){return <View/>}',
      1,
    ],
    [
      'let View=()=>null;const First=()=>View=class{};const Second=()=>{First();return <View/>};export const last=<View/>',
      0,
    ],
    [
      'let View=class{};const a=()=>b();const b=()=>a();export function Parent(){return <View/>}',
      0,
    ],
  ])
    assertClassSite(code, index)
})

test('terminate branch analysis on cyclic negated aliases', () => {
  // A synchronous native call cannot be interrupted by the test runner's timeout.
  const script = `
    const assert = require('node:assert/strict')
    const compiler = require(process.argv[1])
    for (const [branch, expected] of [
      ['const f=!f', ['FICT-R006']],
      ['const f=!g,g=!f', ['FICT-R006']],
      ['const f=!g,g=f', ['FICT-R006']],
      ['const f=!!true', ['FICT-R006']],
      ['const t=true,f=!t', []],
      ['const f=false', []],
    ]) {
      const code = "import {$state} from 'fict';export function App(){let n=$state(1);" + branch +
        ";const a={};if(f){a.x=n*2}return <button onClick={()=>n++}>{a.x}</button>}"
      for (const fineGrainedDom of [true,false]) {
        const result = compiler.transformSync({filename:'/cycle.tsx',code,options:{dev:false,fineGrainedDom,strictGuarantee:true}})
        assert.deepEqual(result.diagnostics.filter(d => d.severity==='error').map(d => d.code),expected,branch)
        assert.equal(Boolean(result.code), !expected.length, branch)
      }
    }
  `
  execFileSync(process.execPath, ['-e', script, nativePath], {
    timeout: 15000,
    killSignal: 'SIGKILL',
  })
})

test('ignore unreachable class replacements across fixed branches', () => {
  for (const [code, index] of [
    ['let View=()=>null;if(false) View=class{};export function Parent(){return <View/>}', -1],
    ['let View=class{};if(false) View=()=>null;export function Parent(){return <View/>}', 0],
    ['let View=class{};false && (View=()=>null);export function Parent(){return <View/>}', 0],
    ['let View=()=>null;true || (View=class{});export function Parent(){return <View/>}', -1],
    ['let View=()=>null;if(0){View=class{}};export function Parent(){return <View/>}', -1],
    [
      'let View=()=>null;if(false) {} else {View=()=>null};export function Parent(){return <View/>}',
      -1,
    ],
    ['let View=()=>null;if(!true)View=class{};export function Parent(){return <View/>}', -1],
    [
      'let View=()=>null;const x=false;if(x)View=class{};export function Parent(){return <View/>}',
      -1,
    ],
    [
      'let View=()=>null;const x=true;x || (View=class{});export function Parent(){return <View/>}',
      -1,
    ],
    ['let View=()=>null;true ? 42 : (View=class{});export function Parent(){return <View/>}', -1],
    ['let View=()=>null;false ? (View=class{}) : 42;export function Parent(){return <View/>}', -1],
    [
      'let View=()=>null;const x=false;!x || (View=class{});export function Parent(){return <View/>}',
      -1,
    ],
    ['let View=()=>null;0 ?? (View=class{});export function Parent(){return <View/>}', -1],
    ['let View=()=>null;false ?? (View=class{});export function Parent(){return <View/>}', -1],
    [
      'let View=()=>null;const change=()=>View=class{};false&&change();export function Parent(){return <View/>}',
      -1,
    ],
    ['let View=()=>null;while(false){ View=class{} };export function Parent(){return <View/>}', -1],
    ['let View=()=>null;for(;false;){ View=class{} };export function Parent(){return <View/>}', -1],
    ['let View=()=>null;if(!false){View=class{}};export function Parent(){return <View/>}', 0],
    [
      'let View=()=>null;if(true)View=class{};else View=()=>null;export function Parent(){return <View/>}',
      0,
    ],
    [
      'let View=()=>null;const x=false;if(!x)View=class{};export function Parent(){return <View/>}',
      0,
    ],
    [
      'let View=()=>null;const x=false;x || (View=class{});export function Parent(){return <View/>}',
      0,
    ],
    [
      'let View=()=>null;true ? (View=class{}) : (View=()=>null);export function Parent(){return <View/>}',
      0,
    ],
    ['let View=()=>null;false ? 42 : (View=class{});export function Parent(){return <View/>}', 0],
    [
      'let View=()=>null;const x=false;!x && (View=class{});export function Parent(){return <View/>}',
      0,
    ],
    ['let View=()=>null;null ?? (View=class{});export function Parent(){return <View/>}', 0],
    ['let View=()=>null;void 0 ?? (View=class{});export function Parent(){return <View/>}', 0],
    [
      'let View=()=>null;const change=()=>View=class{};true&&change();export function Parent(){return <View/>}',
      0,
    ],
    [
      'const UI={View:class{}};if(0)UI.View=()=>null;export function Parent(){return <UI.View/>}',
      0,
    ],
    [
      'const UI={View:()=>null};if(0)UI.View=class{};export function Parent(){return <UI.View/>}',
      -1,
    ],
    ['const on=false;const View=on?()=>null:class{};export const tree=<View/>', 0],
    ['const on=false;const View=on?class{}:()=>null;export const tree=<View/>', -1],
  ])
    assertClassSite(code, index)
})

test('select class values only from evaluated logical operands', () => {
  for (const [declarations, tag] of [
    ['const View=true&&class{}', 'View'],
    ['const View=false||class{}', 'View'],
    ['const flag=false;const View=flag||class{}', 'View'],
    ['const View=null??class{}', 'View'],
    ['const View=undefined??class{}', 'View'],
    ['const View=class{}??(()=>null)', 'View'],
    ['const View=!!true?class{}:()=>null', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const View=false&&class{}', 'View'],
    ['const View=true||class{}', 'View'],
    ['const flag=true;const View=flag||class{}', 'View'],
    ['const View=(()=>null)??class{}', 'View'],
    ['const undefined=()=>null;const View=undefined??class{}', 'View'],
    ['const View=0??class{}', 'View'],
    ['const View=!!false?class{}:()=>null', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve computed class member names from immutable keys', () => {
  for (const [declarations, tag] of [
    ["const k='View';const UI={[k]:class{}}", 'UI.View'],
    ["const k='A';const {[k]:View}={A:class{}}", 'View'],
    ["const k='A';let View;({[k]:View}={A:class{}})", 'View'],
    ["const k='View';const UI={[(k as string)!]:class{}}", 'UI.View'],
    ["const k='View';const UI={[k]:class{}};const A={...UI}", 'A.View'],
    ["const k='A';const src={[k]:class{}};const {A:View}=src", 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ["const k='View';const UI={View:class{},[k]:()=>null}", 'UI.View'],
    ["const k='A';const {[k]:A,...UI}={A:class{},View:()=>null}", 'UI.A'],
    ["const k='View';const UI={[k]:class{},View:()=>null}", 'UI.View'],
    ["const k='A';let A,UI;({[k]:A,...UI}={A:class{},View:()=>null})", 'UI.A'],
    ["const k='Other';const UI={[k]:class{},View:()=>null}", 'UI.View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve static component fields and skip unconstructed instance writes', () => {
  for (const [declarations, tag] of [
    ['const Panel=class{static View=class{}}', 'Panel.View'],
    ['class UI { static View=class{} }', 'UI.View'],
    ['class UI { static box={View:class{}} }', 'UI.box.View'],
    ['class UI { static View=class{} }const A=UI', 'A.View'],
    ["const k='View';class UI {static [k]=class{}}", 'UI.View'],
    ['class UI {static View=class{}}const {View}=UI', 'View'],
    ['class UI {static Base=class{};static View=this.Base}', 'UI.View'],
    ['class UI {static Base=class{};static View=UI.Base}', 'UI.View'],
    ['class UI {static {this.View=class{}}}', 'UI.View'],
    ['class Root {static View=class{}} class UI extends Root {}', 'UI.View'],
    ['class UI {static View=class{}} const A={...UI}', 'A.View'],
    ['class UI {static View=class{};static {this.Other=this.View;this.View=()=>null}}', 'UI.Other'],
    ['class Root{static View=class{}}class UI extends Root{}const {View}=UI', 'View'],
    ['let View=class{};class UI {field=(View=()=>null)}', 'View'],
    ['class UI {static {this.View=class{}}; static Other=this.View}', 'UI.Other'],
    ['class UI {static View=class{};static #View=()=>null}', 'UI.View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['class UI {static View=()=>null;Other=class{}}', 'UI.View'],
    ['class UI {View=class{}}', 'UI.View'],
    ['class UI {static #View=class{}}', 'UI.View'],
    ['class UI {static View=class{}}UI.View=()=>null', 'UI.View'],
    ['class UI {static View=class{};static {this.View=()=>null}}', 'UI.View'],
    ['class Root {static View=class{}} class UI extends Root {static View(){}}', 'UI.View'],
    ['class Root {static View=class{}} class UI extends Root {}const A={...UI}', 'A.View'],
    ['class UI {static #View=class{};static View=()=>null}', 'UI.View'],
    ['let View=()=>null;class UI {field=(View=class{})}', 'View'],
    [
      'class UI{static View=class{};static Other=this.View;static {this.Other=()=>null}}',
      'UI.Other',
    ],
    ['class Root {static View=class{}} class UI extends Root {static View=()=>null}', 'UI.View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('apply class component initializers only to constructed instances', () => {
  for (const [declarations, tag] of [
    ['let View=()=>null;class X{field=(View=class{})}new X()', 'View'],
    ['let View=()=>null;class X{constructor(){View=class{}}}new X()', 'View'],
    ['class X{View=class{}} const UI=new X()', 'UI.View'],
    ['class X{constructor(){this.View=class{}}}const UI=new X()', 'UI.View'],
    ['class X{View=class{}}const {View}=new X()', 'View'],
    ['class X{Base=class{};View=this.Base}const UI=new X()', 'UI.View'],
    ['class A{View=class{}}class X extends A{}const UI=new X()', 'UI.View'],
    ['class X{View=class{}}const UI=new X(),Outer=new X();Outer.View=()=>null', 'UI.View'],
    ['class X{View=class{}}const Y=X;const UI=new Y()', 'UI.View'],
    ['class X{constructor(){this.View=class{}}}const {View}=new X()', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['let View=class{};class X{field=(View=()=>null)}new X()', 'View'],
    ['let View=class{};class X{constructor(){View=()=>null}}new X()', 'View'],
    ['class X{View=class{};constructor(){this.View=()=>null}} const UI=new X()', 'UI.View'],
    ['class X{static View=class{};View=()=>null}const UI=new X()', 'UI.View'],
    ['class X{View=class{}}const UI=new X();UI.View=()=>null', 'UI.View'],
    ['class A{View=class{}}class X extends A{View=()=>null}const UI=new X()', 'UI.View'],
    ['class X{View=class{}}const Outer=new X(),UI=new X();UI.View=()=>null', 'UI.View'],
    ['let View=()=>null;class X{constructor(){View=class{}}}', 'View'],
    ['class X{#View=class{}}const UI=new X()', 'UI.View'],
    ['let View=()=>null;class X{field=(View=class{});constructor(){View=()=>null}}new X()', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('honor returned objects and the order of base and derived initializers', () => {
  for (const [declarations, tag] of [
    ['class X{constructor(){return {View:class{}}}}const UI=new X()', 'UI.View'],
    ['class X{constructor(){this.View=class{}}}class Y extends X{}const UI=new Y()', 'UI.View'],
    [
      'class X{constructor(){this.View=()=>null}}class Y extends X{View=class{}}const UI=new Y()',
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['class X{View=class{};constructor(){return {View:()=>null}}}const UI=new X()', 'UI.View'],
    [
      'class X{constructor(){this.View=class{}}}class Y extends X{View=()=>null}const UI=new Y()',
      'UI.View',
    ],
    [
      'class X{View=class{}}class Y extends X{constructor(){super();this.View=()=>null}}const UI=new Y()',
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('read class getters on their receiver and snapshot enumerable copies', () => {
  for (const [declarations, tag] of [
    ['const UI={get View(){return class{}}}', 'UI.View'],
    ['class Base{};const UI={get View(){return Base}}', 'UI.View'],
    ['class UI {static get View(){return class{}}}', 'UI.View'],
    ['class X {get View(){return class{}}}const UI=new X()', 'UI.View'],
    ['class A{get View(){return class{}}}class X extends A{}const UI=new X()', 'UI.View'],
    ['const UI={C:class{},get View(){return this.C}}', 'UI.View'],
    ['const UI={get C(){return class{}},get View(){return this.C}}', 'UI.View'],
    ['const UI={get View(){return class{}},set View(x){}}', 'UI.View'],
    ['const UI={set View(x){},get View(){return class{}}}', 'UI.View'],
    ['const UI={get View(){return class{}}};const {View}=UI', 'View'],
    ['const UI={get View(){return class{}}};const copy={...UI}', 'copy.View'],
    ['let C=class{};const UI={get View(){return C}};const copy={...UI};C=()=>null', 'copy.View'],
    ['let C=class{};const UI={get View(){return C}};const {...copy}=UI;C=()=>null', 'copy.View'],
    ['let C=()=>null;const UI={get View(){return C}};C=class{}', 'UI.View'],
    ['class X {View=class{};get Panel(){return this.View}}const UI=new X()', 'UI.Panel'],
    ['const UI={get box(){return {View:class{}}}}', 'UI.box.View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const UI={View(){return class{}}}', 'UI.View'],
    ['const UI={get View(){return ()=>null},C:class{}}', 'UI.View'],
    ['const UI={C:class{},get View(){return this.C}};UI.C=()=>null', 'UI.View'],
    ['let C=class{};const UI={get View(){return C}};C=()=>null', 'UI.View'],
    ['let C=()=>null;const UI={get View(){return C}};const copy={...UI};C=class{}', 'copy.View'],
    ['class A {static get View(){return class{}}}const UI={...A}', 'UI.View'],
    ['class A {get View(){return class{}}}const UI={...new A()}', 'UI.View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('terminate recursive getter aliases without dropping repeated member reads', async () => {
  const examples = [
    'const o={get v(){return o.v}};',
    'const o={get v(){return this.v}};',
    'const o={get a(){return o.b},get b(){return o.a}};',
    'const o={get a(){return o.b.x},get b(){return o.a.y}};',
    'const o={get a(){return o.a.x}};',
    'const o={get a(){return o.a}};const f=()=>o.a.x;',
    'const o={get ["v"](){return o["v"]}};',
    'const C=class{static get v(){return C.v}}',
    'const o={};Object.defineProperty(o,"v",{get(){return o.v}});',
    'const a={get v(){return b.v}},b={get v(){return a.v}};',
    'const o={get v(){return o}};const c=o.v.v.v.v.v;',
    'const o={get v(){return o.w},get w(){return o.x},get x(){return 42}};export const result=o.v;',
    'const UI={get View(){return UI.View}};class Other{};export function Parent(){return <UI.View/>}',
    'const UI={get View(){return this.C},get C(){return this.View}};class Other{};export function Parent(){return <UI.View/>}',
  ]
  const script = `
    const assert = require('node:assert/strict')
    const compiler = require(process.argv[1])
    for (const code of JSON.parse(require('node:fs').readFileSync(0,'utf8'))) {
      for (const fineGrainedDom of [true,false]) {
        const r = compiler.transformSync({filename:'/getters.tsx',code,options:{dev:false,fineGrainedDom,strictGuarantee:true}})
        assert.deepEqual(r.diagnostics.filter(d=>d.severity==='error'),[],code)
        assert.ok(r.code,code)
      }
    }
  `
  execFileSync(process.execPath, ['-e', script, nativePath], {
    input: JSON.stringify(examples),
    timeout: 10000,
    killSignal: 'SIGKILL',
  })
  for (const setup of [
    'const a={get next(){return a},get value(){return n*2}};const total=a.next.next.value',
    'const a={get v(){return a.w},get w(){return a.x},get x(){return n*2}};const total=a.v',
  ])
    await assertLiveDouble(setup)
})

test('resolve shared getter call paths without enumerating empty creator chains', async () => {
  // Each getter observes every later getter through the returned member.
  const script = `
    const compiler = require(process.argv[1])
    const chain = Array.from({length:28},(_,i)=> 'get v'+i+'(){return '+(i===27?'42':'a.v'+(i+1))+'}')
    const code = 'const wrap = item => () => item.x; const read = wrap({x:1}); const a={' + chain.join(',') +
       '};export const x=a.v0;export function Scenario(){return x+read()}'
    const result = compiler.transformSync({code, filename:'/chain.tsx', moduleKind:'commonjs',options:{dev:false,strictGuarantee:true}})
    require('node:assert/strict').deepEqual(result.diagnostics.filter(d=>d.severity==='error'),[])
    process.stdout.write(result.code)
  `
  const code = execFileSync(process.execPath, ['-e', script, nativePath], {
    encoding: 'utf8',
    timeout: 15000,
    killSignal: 'SIGKILL',
  })
  assert.equal(await executeCommonJsAsync(code, { exportName: 'Scenario', arguments: [] }), 43)
  await assertLiveDouble(
    'function make(x){return ()=>x*2};const a={get v(){return a.w},get w(){return make(n)}};const total=a.v()',
  )
  assertStrictDiagnostic(
    'const total=$memo(()=>{const a={get v(){return a.w},get w(){return ()=>hits++}};a.v();return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
})

test('discard unused getter results without replaying nested getter chains', async () => {
  const script = `
    const compiler = require(process.argv[1])
    const getters = Array.from({length:96},(_,i)=> 'get v'+i+'(){return a.v'+((i+1)%96)+'}')
    const result = compiler.transformSync({code:'const a={'+getters.join(',')+'};export const ok=1;',filename:'/cycle.tsx'})
    require('node:assert/strict').deepEqual(result.diagnostics,[])
    require('node:assert/strict').ok(result.code)
  `
  execFileSync(process.execPath, ['-e', script, nativePath], {
    timeout: 15000,
    killSignal: 'SIGKILL',
  })
  assertStrictDiagnostic(
    'const total=$memo(()=>{const a={get x(){return a.y},get y(){hits++;return 1}};a.x;return n*2})',
    'FICT-M003',
    'let hits=0;',
  )
  await assertLiveDouble(
    'const a={get x(){return b}};const b={get y(){return n*2}};const total=a.x.y',
  )
})

test('follow the identity of native object merges and frozen JSX namespaces', () => {
  for (const [declarations, tag] of [
    ['const UI={};Object.assign(UI,{View:class{}})', 'UI.View'],
    ['const UI=Object.freeze({View:class{}})', 'UI.View'],
    ['const UI=Object.assign({},{View:class{}})', 'UI.View'],
    ['const UI=Object.assign({View:()=>null},{},{View:class{}})', 'UI.View'],
    ['const a={View:class{}};const UI=Object.assign({},a);a.View=()=>null', 'UI.View'],
    ['const UI={};const alias=Object.assign(UI,{});alias.View=class{}', 'UI.View'],
    ['const UI=Object.seal({View:class{}})', 'UI.View'],
    ['const UI=Object.preventExtensions({View:class{}})', 'UI.View'],
    ['const merge=Object.assign;const UI=merge({},{View:class{}})', 'UI.View'],
    ['const UI=Object.assign({},{get View(){return class{}}})', 'UI.View'],
    ['const UI={};const a=UI;Object.assign(a,{View:class{}})', 'UI.View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const UI={View:class{}};Object.assign(UI,{View:()=>null})', 'UI.View'],
    ['const UI=Object.assign({View:class{}},{View:()=>null})', 'UI.View'],
    ['const UI=Object.assign({},{View:class{}},{View:()=>null})', 'UI.View'],
    ['const a={View:()=>null};const UI=Object.assign({},a);a.View=class{}', 'UI.View'],
    ['const UI={View:class{}};const alias=Object.assign(UI,{});alias.View=()=>null', 'UI.View'],
    ['const UI=Object.freeze({View:()=>null});class X{}', 'UI.View'],
    [
      'const Object={assign(){}};const UI={View:()=>null};Object.assign(UI,{View:class{}})',
      'UI.View',
    ],
    ['const UI={View:()=>null};Object.assign=()=>{};Object.assign(UI,{View:class{}})', 'UI.View'],
    ['const UI={View:()=>null};function unused(){Object.assign(UI,{View:class{}})}', 'UI.View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve reflected components on the selected receiver and drop deleted slots', () => {
  for (const [declarations, tag] of [
    ["const UI={};Reflect.set(UI,'View',class{})", 'UI.View'],
    ["const UI={};Reflect.set({},'View',class{},UI)", 'UI.View'],
    ["const k='View';const UI={};Reflect.set(UI,k,class{})", 'UI.View'],
    ["const UI={View:class{}};const View=Reflect.get(UI,'View')", 'View'],
    ["const UI={get View(){return this.C}};const View=Reflect.get(UI,'View',{C:class{}})", 'View'],
    ['const UI={View:class{}};function later(){delete UI.View}', 'UI.View'],
    [
      'class A {static View=class{}}class UI extends A {static View=()=>null}delete UI.View',
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ["const UI={View:class{}};Reflect.set(UI,'View',()=>null)", 'UI.View'],
    ["const UI={View:class{}};Reflect.deleteProperty(UI,'View')", 'UI.View'],
    ['const UI={View:class{}};delete UI.View', 'UI.View'],
    ["const UI={View:class{}};delete (UI as any)['View']", 'UI.View'],
    ["const UI={View:()=>null};Reflect.set(UI,'View',class{},{})", 'UI.View'],
    ["const Reflect={set(){}};const UI={};Reflect.set(UI,'View',class{})", 'UI.View'],
    [
      "const UI={C:class{},get View(){return this.C}};const View=Reflect.get(UI,'View',{C:()=>null})",
      'View',
    ],
    ['const UI={View:class{}};delete UI.View;const A={View:()=>null,...UI}', 'A.View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve descriptor components without copying nonenumerable or inherited fields', () => {
  for (const [declarations, tag] of [
    ['const UI={};Object.defineProperty(UI,"View",{value:class{}})', 'UI.View'],
    ["const UI={};Reflect.defineProperty(UI,'View',{value:class{}})", 'UI.View'],
    ["const UI=Object.defineProperty({},'View',{value:class{}})", 'UI.View'],
    [
      'const UI=Object.defineProperties({},{Other:{value:()=>null},View:{value:class{}}})',
      'UI.View',
    ],
    ['const UI={};const defs={View:{value:class{}}};Object.defineProperties(UI,defs)', 'UI.View'],
    ["const d={value:class{}};const UI={};Object.defineProperty(UI,'View',d)", 'UI.View'],
    ["const UI={};Object.defineProperty(UI,'View',{get(){return class{}}})", 'UI.View'],
    ["const UI={C:class{}};Object.defineProperty(UI,'View',{get(){return this.C}})", 'UI.View'],
    [
      "const o={};Object.defineProperty(o,'View',{enumerable:true,value:class{}});const UI={...o}",
      'UI.View',
    ],
    ["const o={};Object.defineProperty(o,'View',{value:class{}});const {View}=o", 'View'],
    [
      "const o={View:()=>null};Object.defineProperty(o,'View',{value:class{}});const UI={...o}",
      'UI.View',
    ],
    ['const UI=Object.create({View:class{}})', 'UI.View'],
    ['const UI=Object.create(null,{View:{value:class{}}})', 'UI.View'],
    [
      "const o={};Object.defineProperty(o,'View',{value:class{},configurable:true});Object.defineProperty(o,'View',{enumerable:true});const UI={...o}",
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ["const UI={View:class{}};Object.defineProperty(UI,'View',{value:()=>null})", 'UI.View'],
    ['const UI={View:class{}};Object.defineProperties(UI,{View:{value:()=>null}})', 'UI.View'],
    [
      "const o={};Object.defineProperty(o,'View',{value:class{}});const UI={View:()=>null,...o}",
      'UI.View',
    ],
    [
      "const o={};Object.defineProperty(o,'View',{value:class{}});const UI=Object.assign({View:()=>null},o)",
      'UI.View',
    ],
    ["const o={};Object.defineProperty(o,'View',{value:class{}});const {...UI}=o", 'UI.View'],
    [
      "const o={View:class{}};Object.defineProperty(o,'View',{enumerable:false});const UI={...o}",
      'UI.View',
    ],
    ['const UI=Object.create({View:class{}},{View:{value:()=>null}})', 'UI.View'],
    ['const o=Object.create({View:class{}});const UI={...o}', 'UI.View'],
    [
      "const Object={defineProperty(){}};const UI={};Object.defineProperty(UI,'View',{value:class{}})",
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('retain visibility on descriptor updates and distinguish setter replacements', () => {
  for (const [declarations, tag] of [
    [
      "const o={};Object.defineProperty(o,'View',{value:class{},enumerable:1});const UI={...o}",
      'UI.View',
    ],
    [
      "const UI={get View(){return class{}}};Object.defineProperty(UI,'View',{set(x){}})",
      'UI.View',
    ],
    [
      "const UI={View:class{}};function f(){Object.defineProperty(UI,'View',{enumerable:false})};const A={...UI}",
      'A.View',
    ],
    [
      "const o={};Object.defineProperty(o,'View',{value:1,configurable:true});delete o.View;o.View=class{};const UI={...o}",
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ["const UI={View:class{}};Object.defineProperty(UI,'View',{set(x){}})", 'UI.View'],
    [
      "const o={};Object.defineProperty(o,'View',{value:class{},enumerable:0});const UI={...o}",
      'UI.View',
    ],
    [
      "const o={};Object.defineProperty(o,'View',{value:class{},configurable:true});function f(){Object.defineProperty(o,'View',{enumerable:true})};const UI={...o}",
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('check class results of synchronous local factories at each call', () => {
  for (const [declarations, tag] of [
    ['const C=class{};const View=(()=>C)()', 'View'],
    ['const View=(()=>class{})()', 'View'],
    ['function make(){return class{}}const View=make()', 'View'],
    ['const make=()=>({View:class{}});const UI=make()', 'UI.View'],
    ['const id=x=>x;const View=id(class{})', 'View'],
    ['const f=({View})=>View;const View=f({View:class{}})', 'View'],
    ['const choose=(x=class{})=>x;const View=choose()', 'View'],
    ['const mk=v=>({View:v});const UI=mk(class{});const later=mk(()=>null)', 'UI.View'],
    ['const o={C:class{},read(){return this.C}};const View=o.read()', 'View'],
    ['const o={};const init=x=>x.View=class{};init(o)', 'o.View'],
    ['const o={init(){this.View=class{}}};o.init()', 'o.View'],
    ['const UI={};function same(v){return v}const copy=same(UI);copy.View=class{}', 'UI.View'],
    ['const helper=()=>class{};const View=(()=>helper())()', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const C=class{};const View=(()=>null)', 'View'],
    ['const id=x=>x;const View=id(()=>null);const C=id(class{})', 'View'],
    ['const f=({View})=>View;const View=f({View:()=>null,other:class{}})', 'View'],
    ['const choose=(x=class{})=>x;const View=choose(()=>null)', 'View'],
    ['const mk=v=>({View:v});const UI=mk(()=>null);const later=mk(class{})', 'UI.View'],
    ['const o={C:()=>null,read(){return this.C},Other:class{}};const View=o.read()', 'View'],
    ['const o={View:class{},init(){this.View=()=>null}};o.init()', 'o.View'],
    [
      'const UI={View:class{}};function same(v){return v}const copy=same(UI);copy.View=()=>null',
      'UI.View',
    ],
    ['const f=async()=>class{};const View=f()', 'View'],
    ['function* f(){return class{}}const View=f()', 'View'],
    ['function f(){return f()}const View=f();class X{}', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('keep nested factory results and captured fields separate across calls', () => {
  for (const [declarations, tag] of [
    [
      'const make=V=>({get View(){return V}});const UI=make(class{}),next=make(()=>null)',
      'UI.View',
    ],
    ['const make=V=>({box:{View:V}});const UI=make(class{}),next=make(()=>null)', 'UI.box.View'],
    ['const mk=V=>[{View:V}];const [UI]=mk(class{});const other=mk(()=>null)', 'UI.View'],
    [
      'const mk=V=>({View:V});const first=mk(class{}),second=mk(class{});second.View=()=>null',
      'first.View',
    ],
    ['const o={};const mk=V=>({box:V});const first=mk(o);o.View=class{}', 'first.box.View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    [
      "function make(x){const obj={};Object.defineProperty(obj,'View',{value:x});return obj}const o=make(class{});const UI={View:()=>null,...o}",
      'UI.View',
    ],
    [
      'const make=V=>({get View(){return V}});const UI=make(()=>null),next=make(class{})',
      'UI.View',
    ],
    ['const make=V=>({box:{View:V}});const UI=make(()=>null),next=make(class{})', 'UI.box.View'],
    ['const mk=V=>[{View:V}];const [UI]=mk(()=>null);const other=mk(class{})', 'UI.View'],
    [
      'const mk=V=>({View:V});const first=mk(()=>null),second=mk(()=>null);second.View=class{}',
      'first.View',
    ],
    [
      'const o={View:class{}};const mk=V=>({box:V});const first=mk(o);o.View=()=>null',
      'first.box.View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('isolate factory arguments and match spread slots and rest parameters', () => {
  for (const [declarations, tag] of [
    ['const f=x=>x;const View=f(...[class{}])', 'View'],
    ['const f=(a,b)=>b;const View=f(...[,],class{})', 'View'],
    ['const f=({View})=>View;const View=f(...[{View:class{}}])', 'View'],
    ['const f=(a,...xs)=>xs[1];const View=f(0,...[false,class{}])', 'View'],
    ['const arr=[class{}];const [View]=[...arr]', 'View'],
    ['const arr=[class{}];let View;[,View]=[0,...arr]', 'View'],
    ['const arr=[1,class{}];const [,...rest]=arr;const [View]=[...rest]', 'View'],
    ['const f=(x=class{})=>x;const View=f(...[,])', 'View'],
    ['const f=(x,...[View])=>View;const View=f(1,class{})', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const f=x=>x;const a=f(class{});const View=f(...[()=>null])', 'View'],
    ['const make=(V=class{})=>V;const UI=make(...[()=>null])', 'UI'],
    ['const f=x=>x;const first=f(class{});const View=f(...globalThis.items)', 'View'],
    [
      'const f=({View})=>View;const first=f({View:class{}});const View=f(...globalThis.items)',
      'View',
    ],
    ['const f=({View})=>View;const first=f({View:class{}});const View=f(globalThis.item)', 'View'],
    ['const f=(a=class{})=>a;const View=f(...globalThis.items)', 'View'],
    ['const [View=class{}]=[...globalThis.items]', 'View'],
    ['const f=(a,b=class{})=>b;const View=f(...[,],()=>null)', 'View'],
    ['const f=(a,...xs)=>xs[0];const View=f(0,...[()=>null,class{}])', 'View'],
    ['const invoke=f=>f(); const A=invoke(()=>class{}); const View=invoke(globalThis.f)', 'View'],
    ['const f=(a,...xs)=>xs[0];const A=f(null,class{}),View=f(null,()=>null)', 'View'],
    ['const f=(x=class{})=>x;const a=[class{}];a[0]=()=>null;const View=f(...a)', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('track indexed writes and length changes before component array reads', () => {
  for (const [declarations, tag] of [
    ['const f=x=>x;const a=[];a[0]=class{};const View=f(...a)', 'View'],
    ['const f=(x=class{})=>x;const a=[()=>null];a.length=0;const View=f(...a)', 'View'],
    ['const a=[];a[1]=class{};const [,View]=[...a]', 'View'],
    ["const a=[];Reflect.set(a,'1',class{});const f=(x,y)=>y;const View=f(...a)", 'View'],
    [
      'const a=[class{}];function uncalled(){a.length=0}const UI={get View(){return a[0]}}',
      'UI.View',
    ],
    ['const a=[];a.length=2;const [, , View]=[...a,class{}]', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const f=(x=class{})=>x;const a=[];a[0]=()=>null;const View=f(...a)', 'View'],
    ['const f=x=>x;const a=[class{}];a.length=0;const View=f(...a)', 'View'],
    ['const a=[class{}];a.length=0;a.length=1;const [View=()=>null]=a', 'View'],
    ['const a=[];a[0]=class{};delete a[0];const [View=()=>null]=a', 'View'],
    ['const a=[class{}];a.length=globalThis.len;const f=x=>x;const View=f(...a)', 'View'],
    ['const a=[class{}];a.length=0;const [View]=a', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('respect array mutations when selecting and returning JSX components', () => {
  for (const [declarations, tag] of [
    ['const a=[];a.push(class{});const [View]=a', 'View'],
    [
      'const a=[()=>null];const alias=a;alias.unshift(class{});const f=x=>x;const View=f(...a)',
      'View',
    ],
    ['const a=[()=>null,class{}];const [View]=a.reverse()', 'View'],
    ['const a=[class{}];const View=a.pop()', 'View'],
    ['const a=[()=>null,class{}];a.shift();const [View]=a', 'View'],
    ['const a=[()=>null,class{}];const [View]=a.splice(-1,1)', 'View'],
    ['const a=[()=>null];a.splice(0,1,class{});const [View]=a', 'View'],
    ['const a=[()=>null];a.fill(class{});const [View]=a', 'View'],
    ['const a=[()=>null,class{}];a.copyWithin(0,1);const [View]=a', 'View'],
    ['const a=[class{}];a.push(...a);const [,View]=a', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const f=(x=class{})=>x;const a=[];a.push(()=>null);const View=f(...a)', 'View'],
    ['const a=[class{}];a.pop();const [View=()=>null]=a', 'View'],
    ['const a=[class{},()=>null];a.shift();const [View]=a', 'View'],
    ['const a=[class{},()=>null];a.reverse();const [View]=a', 'View'],
    ['const a=[class{}];a.splice(0,1,()=>null);const [View]=a', 'View'],
    ['const a=[class{}];a.fill(()=>null);const [View]=a', 'View'],
    ['const a=[class{},()=>null];a.copyWithin(0,1);const [View]=a', 'View'],
    ['const a=[];a.push=()=>{};a.push(class{});const [View=()=>null]=a', 'View'],
    [
      'const a=[()=>null];function unused(){a.unshift(class{})}const UI={get View(){return a[0]}}',
      'UI.View',
    ],
    ['const a=[class{}];a.length=4294967295;a.reverse();const [View=()=>null]=a', 'View'],
    ['const a=[class{},()=>null];a.fill(()=>null,0,1);const [View]=a', 'View'],
    ['const a=[class{},()=>null];a.splice(0);const [View=()=>null]=a', 'View'],
    ['const a=[];const View=a.shift()', 'View'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('reject JSX choices only when every selectable value is a class', () => {
  for (const [declarations, tag] of [
    ['const View=class{};class Base{};const A=Math.random()>0.5 ? Base:View', 'A'],
    ['class A{}class B{}const T=globalThis.flag?A:B;const UI={View:T}', 'UI.View'],
    ['class A{}class B{}const T=globalThis.flag?A:globalThis.other?B:class{}', 'T'],
    ['const UI={View:class{}};const T=globalThis.flag?UI:UI', 'T.View'],
    [
      'const f=(A,B)=>globalThis.flag?A:B;const T=f(class{},class{});const Other=f(()=>null,()=>null)',
      'T',
    ],
    ['const T=false?()=>null:class{}', 'T'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const T=globalThis.flag?class{}:()=>null', 'T'],
    ['const T=globalThis.flag?()=>null:class{}', 'T'],
    ['const T=globalThis.flag?class{static View=class{}}:class{static View=()=>null}', 'T.View'],
    [
      'const f=(A,B)=>globalThis.flag?A:B;const T=f(class{},class{});const Other=f(()=>null,()=>null)',
      'Other',
    ],
    ['const T=true?()=>null:class{}', 'T'],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve conditional and short circuit results from factory inputs', () => {
  for (const [declarations, tag] of [
    ['const choose=(on)=>on?class{}:()=>null;const View=choose(true)', 'View'],
    ['const make=x=>x && class{};const View=make(true)', 'View'],
    ['const make=x=>x ?? class{};const View=make(null)', 'View'],
    ['const choose=(flag,C,F)=>flag?C:F;const View=choose(true,class{},()=>null)', 'View'],
    ['const choose=(flag,C,F)=>flag?C:F;const View=choose(false,()=>null,class{})', 'View'],
    ['const pick=(x,C,F)=>!x?F:C;const View=pick(true,class{},()=>null)', 'View'],
    ['const pick=(x,C)=>x||C;const View=pick(0,class{})', 'View'],
    ['const pick=(x,C)=>x??C;const View=pick(undefined,class{})', 'View'],
    ['const pick=(x,C)=>x??C;const View=pick(class{},()=>null)', 'View'],
    [
      'const choose=(flag,C,F)=>flag?C:F;const a=choose(false,class{},()=>null);const View=choose(true,class{},()=>null)',
      'View',
    ],
    ['const make=(flag=true)=>flag?class{}:()=>null;const View=make()', 'View'],
    ['const make=(flag=true)=>flag?class{}:()=>null;const View=make(...[,])', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const choose=(on)=>on?class{}:()=>null;const View=choose(false)', 'View'],
    ['const pick=(x,C,F)=>!x?F:C;const View=pick(true,()=>null,class{})', 'View'],
    ['const pick=(x,C)=>x||C;const View=pick(()=>null,class{})', 'View'],
    ['const pick=(x,C)=>x??C;const View=pick(()=>null,class{})', 'View'],
    [
      'const choose=(flag,C,F)=>flag?C:F;const a=choose(true,class{},()=>null);const View=choose(false,class{},()=>null)',
      'View',
    ],
    [
      'const choose=(flag,C,F)=>flag?C:F;const View=choose(globalThis.enabled,class{},()=>null)',
      'View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('apply only the branch selected by each local component setup call', () => {
  for (const [declarations, tag] of [
    [
      'const box={};const setup=flag=>{if(flag)box.View=class{};else box.View=()=>null};setup(true)',
      'box.View',
    ],
    [
      'const UI={View:()=>null};function set(flag){if(!flag)UI.View=()=>null;else UI.View=class{}}set(true)',
      'UI.View',
    ],
    [
      'const init=flag=>flag? (UI.View=class{}):(UI.View=()=>null);const UI={};init(true)',
      'UI.View',
    ],
    ['const init=x=>x||(UI.View=()=>null);const UI={View:class{}};init(true)', 'UI.View'],
    ['const init=x=>x??(UI.View=()=>null);const UI={View:class{}};init(false)', 'UI.View'],
    ['let View=class{};function set(x){if(x) View=()=>null}set(false)', 'View'],
    [
      'const box={};function apply(x,y){if(x){if(y)box.View=()=>null;else box.View=class{}}else box.View=()=>null}apply(true,false)',
      'box.View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['const box={View:()=>null};function set(x){if(x)box.View=class{}}set(false)', 'box.View'],
    [
      'const UI={View:()=>null};function set(x){if(x)UI.View=()=>null;else UI.View=class{}}set(true)',
      'UI.View',
    ],
    [
      'const init=flag=>flag?(UI.View=()=>null):(UI.View=class{});const UI={};init(true)',
      'UI.View',
    ],
    ['const init=x=>x&&(UI.View=class{});const UI={View:()=>null};init(false)', 'UI.View'],
    ['const init=x=>x??(UI.View=class{});const UI={View:()=>null};init(false)', 'UI.View'],
    [
      'const name=()=>null;let View=name;const set=(on)=>{if(on)View=class{};else View=name};set(true);set(false)',
      'View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve actual factory returns and stop writes after a selected exit', () => {
  for (const [declarations, tag] of [
    [
      'function make(on){const UI={View:class{}};if(on)UI.View=()=>null;return UI}const UI=make(false)',
      'UI.View',
    ],
    [
      'function make(x){let View=()=>null;if(x)View=class{};else View=()=>null;return View}const View=make(true)',
      'View',
    ],
    [
      'function make(enabled){if(enabled)return class{};return ()=>null}const View=make(true)',
      'View',
    ],
    [
      'function inner(x){if(x)return class{};return ()=>null}const make=x=>inner(x);const View=make(true)',
      'View',
    ],
    [
      'const box={View:class{}};function set(skip){if(skip)return;box.View=()=>null}set(true)',
      'box.View',
    ],
    [
      'const make=(enabled=true)=>{if(!enabled)return ()=>null;return class{}};const View=make()',
      'View',
    ],
    [
      'const make=x=>{if(x){return {View:class{}}}else{return {View:()=>null}}};const UI=make(true)',
      'UI.View',
    ],
    [
      'const make=x=>{if(x)return class{};return ()=>null};const First=make(true);const b=make(false)',
      'First',
    ],
    ['function make(){try{return ()=>null}finally{return class{}}}const View=make()', 'View'],
    [
      'const box={View:()=>null};function make(){try{return null}finally{box.View=class{}}}make()',
      'box.View',
    ],
    [
      'function make(){try{try{return ()=>null}finally{return ()=>null}}finally{return class{}}}const View=make()',
      'View',
    ],
    [
      'function make(){try{return class{}}finally{const x=1}return ()=>null}const View=make()',
      'View',
    ],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    [
      'function make(on){const UI={View:()=>null};if(on)UI.View=class{};return UI}const UI=make(false)',
      'UI.View',
    ],
    [
      'function make(x){let View=()=>null;if(!x)View=class{};return View}const View=make(true)',
      'View',
    ],
    [
      'const make=(flag=false)=>{const o={};if(!flag)o.View=()=>null;else o.View=class{};return o};const ui=make()',
      'ui.View',
    ],
    [
      'function make(enabled){if(enabled)return class{};return ()=>null}const View=make(false)',
      'View',
    ],
    [
      'const box={View:()=>null};function set(skip){if(skip)return;box.View=class{}}set(true)',
      'box.View',
    ],
    [
      'function inner(x){if(!x)return class{};return ()=>null}const make=x=>inner(x);const View=make(true)',
      'View',
    ],
    [
      'const make=x=>{if(x)return class{};return ()=>null};const a=make(true);const View=make(false)',
      'View',
    ],
    [
      'function make(x){if(x)return class{};return ()=>null}const View=make(globalThis.dynamic)',
      'View',
    ],
    [
      'function make(x){if(x)return ()=>null;return class{}}const View=make(globalThis.dynamic)',
      'View',
    ],
    ['function make(){try{return class{}}finally{return ()=>null}}const View=make()', 'View'],
    ['const a=class{}', 'a'],
    [
      'const UI={View:()=>null};function make(){return null;try{}finally{UI.View=class{}}}make()',
      'UI.View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('skip loop bodies and updates on falsy component factory inputs', () => {
  for (const [declarations, tag] of [
    ['function make(x){while(x){return ()=>null}return class{}}const View=make(false)', 'View'],
    ['function make(x){for(;x;)return ()=>null;return class{}}const View=make(false)', 'View'],
    ['function make(x){for(;x;)return class{};return ()=>null}const View=make(true)', 'View'],
    ['function make(x){while(x){return class{}}return ()=>null}const View=make(true)', 'View'],
    ['let View=()=>null;function make(x){for(View=class{};x;View=()=>null){}}make(false)', 'View'],
  ])
    assertClassComponent(declarations, tag)
  for (const [declarations, tag] of [
    ['function make(x){while(x){return class{}}return ()=>null}const View=make(false)', 'View'],
    ['function make(x){for(;x;){return class{}}return ()=>null}const View=make(false)', 'View'],
    ['let View=()=>null;function set(x){while(x){View=class{};break}}set(false)', 'View'],
    [
      'const UI={View:()=>null};function set(flag){for(;flag;UI.View=class{}){flag=false}}set(false)',
      'UI.View',
    ],
    [
      'const f=x=>{while(x)return class{};return ()=>null};const View=f(globalThis.dynamic)',
      'View',
    ],
  ])
    assertClassComponent(declarations, tag, false)
})

test('resolve strict equality against actual component factory arguments', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const [factory, yes, no] of [
    ['kind=>kind==="old"?C:F', '"old"', '"new"'],
    ['kind=>{let t=F;if(kind==="old")t=C;return t}', '"old"', '"new"'],
    ['x=>x===0?C:F', '-0', '-1'],
    ['x=>x!==-1?F:C', '-1', '+1'],
    ['x=>{if(x!==1)return F;return C}', '1', '"1"'],
    ['x=>{const box={View:F};if(!(true!==x))box.View=C;return box.View}', 'true', '1'],
    ['x=>{if(x===null)return C;return F}', 'null', 'void 0'],
    ['x=>x===undefined?C:F', '', 'null'],
    ['x=>{const active=x;return active!==false?C:F}', '0', 'false'],
    ['x=>{if(x==="old")return C;return F}', '"old"', 'globalThis.kind'],
  ]) {
    const source = prefix + 'const make=' + factory + ';'
    assertClassComponent(source + 'const View=make(' + yes + ');make(' + no + ')', 'View')
    assertClassComponent(source + 'make(' + yes + ');const View=make(' + no + ')', 'View', false)
  }
  assertClassComponent(
    prefix + 'const undefined="old",pick=x=>x===undefined?C:F;const View=pick("old")',
    'View',
  )
  assertClassComponent(
    prefix + 'const undefined="old",pick=x=>x===undefined?C:F;const View=pick()',
    'View',
    false,
  )
})

test('select JSX factories using a field of the current receiver or argument', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const [factory, yes, no] of [
    ['x=>x.active?C:F', '{active:true}', '{active:false}'],
    ['x=>{let t=F;if(x.active)t=C;return t}', '{active:1}', '{active:0}'],
    ['x=>{if (!x.cfg.on) return F;return C}', '{cfg:{on:true}}', '{cfg:{on:false}}'],
    ['x=>{const ns={View:F};x[0]&&(ns.View=C);return ns.View}', '[true]', '[false]'],
    [
      'x=>{if(x.active)return C;return F}',
      '{get active(){return this.flag},flag:true}',
      '{get active(){return this.flag},flag:false}',
    ],
    ['x=>{let t=F;x.on??(t=C);return t}', '{on:null}', '{on:false}'],
    ['x=>x.active?C:F', '{active:true}', '{get active(){return this.active}}'],
  ]) {
    const source = prefix + 'const make=' + factory + ';'
    assertClassComponent(source + 'const View=make(' + yes + ');make(' + no + ')', 'View')
    assertClassComponent(source + 'make(' + yes + ');const View=make(' + no + ')', 'View', false)
  }
  const setup =
    prefix +
    'const box={on:true,pick(){return this.on?C:F}};const Old=box.pick();box.on=false;const Current=box.pick()'
  assertClassComponent(setup, 'Old')
  assertClassComponent(setup, 'Current', false)
})

test('merge only proven JSX class values after unresolved branches', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null,flag=globalThis.flag;'
  for (const body of [
    'let View=F;if(flag)View=C',
    'let View=F;if(flag)View=F;else View=C',
    'let View=C;if(flag)View=F;else View=C',
    'let View=F;flag&&(View=C)',
    'let View=F;flag??(View=C)',
    'let View=F;flag?(View=F):(View=C)',
    'let View=F;if(flag)View=C;else View=View',
    'const ui={View:F};const alias=ui;if(flag)alias.View=C;const View=ui.View',
    'const ui={View:F};if(flag)ui.View=F;else ui.View=C;const View=ui.View',
    'const list=[F];if(flag)list[0]=C;const [View]=list',
    'let View=F;function set(){View=C}if(flag)set()',
    'let View=F;if(flag){if(globalThis.other)View=C}else View=D',
    'const pick=x=>{let v=F;if(x)v=C;return v};const View=pick(flag)',
    'const pick=x=>{let v=F;while(x){v=C;break}return v};const View=pick(flag)',
    'const ui={View:F};if(flag)Object.defineProperty(ui,"View",{value:C});const View=ui.View',
    'let View=F;if(flag)View=C;else {const copy=View;View=copy}',
  ])
    assertClassComponent(prefix + body, 'View', false)
  for (const body of [
    'let View=C;if(flag)View=D',
    'let View=F;if(flag)View=D;else View=C',
    'let View=C;if(flag)View=F;View=D',
    'const ui={View:F};if(flag)ui.View=C;else ui.View=D;const View=ui.View',
    'const list=[F];if(flag)list[0]=C;else list[0]=D;const [View]=list',
    'let View=C;if(flag){View=F;View=C}',
    'let View=C;if(flag){if(globalThis.other)View=D}else View=C',
  ])
    assertClassComponent(prefix + body, 'View')
})

test('join early component returns and their external writes at the call boundary', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null,flag=globalThis.flag;'
  for (const body of [
    'const View=(x=>{if(x)return F;try{return C}finally{return D}})(flag)',
    'const View=(x=>{try{return C}finally{if(x)return F;return C}})(flag)',
    'let View=F;function set(x){if(x)return;try{}finally{View=C;return}}set(flag)',
    'let View=C;function set(x,y){if(x){View=F;if(y)return;else View=C}else View=C}set(flag,flag)',
    'let View=C;function set(x,y){if(x){View=F;if(y)View=C;else return}else View=C}set(flag,!flag)',
    'let View=F;function set(x){if(x)return;View=C}set(flag)',
    'let View=F;function set(x){if(x){View=F;return}View=C}set(flag)',
    'let View=C;function set(x){if(x){View=F;return;View=C}View=C}set(flag)',
    'let View=F;function set(x){if(x){View=C}else return;View=C}set(flag)',
    'const ui={View:F};function set(x){if(x)return;ui.View=C}set(flag);const View=ui.View',
    'const View=(x=>{if(x)return F;return C})(flag)',
    'const View=(x=>{if(x)return C})(flag)',
    'const View=(x=>{try{return C}finally{if(x)return F}})(flag)',
    'const View=(x=>{if(x)return C;else return F;return C})(flag)',
    'const View=(x=>{if(x){if(globalThis.y)return F;return C}return D})(flag)',
    'const View=(x=>{try{if(x)return F;return C}finally{return F}})(flag)',
  ])
    assertClassComponent(prefix + body, 'View', false)
  for (const body of [
    'const View=(x=>{if(x)return C;return D})(flag)',
    'const View=(x=>{if(x)return C;else return D;return F})(flag)',
    'const View=(x=>{if(x){if(globalThis.y)return C;return D}return C})(flag)',
    'const View=(x=>{try{if(x)return F;return C}finally{return D}})(flag)',
    'const View=(x=>{try{return C}finally{if(x)return D}})(flag)',
    'let View=F;function set(x){try{if(x)return}finally{View=C}}set(flag)',
    'let View=C;function set(x){if(x)return;View=D}set(flag)',
    'const make=x=>{if(x)return C;return F};make(flag);const View=make(true)',
  ])
    assertClassComponent(prefix + body, 'View')
})

test('bound repeated exit analysis across independent component writes', () => {
  const script = `
    const compiler = require(process.argv[1])
    const body=Array.from({length:768}, (_,i)=>'if(globalThis.flag)return C;ui.x'+i+'=C;').join('')
    const code='const C=class{},ui={};function make(){'+body+'return C}const View=make();export function Parent(){return <View/>}'
    const result=compiler.transformSync({code,filename:'/exits.tsx',options:{dev:false,strictGuarantee:true}})
    require('node:assert/strict').deepEqual(result.diagnostics.map(d=>d.code),['FICT-COMPONENT-CLASS'])
  `
  execFileSync(process.execPath, ['-e', script, nativePath], { timeout: 15000 })
  const prefix = 'const C=class {},D=class {},F=()=>null,a=globalThis.a,b=globalThis.b;'
  for (const body of [
    'let View=F;function set(){if(a)return;if(b){View=C;return}View=D}set()',
    'let View=C;function set(){if(a)return;View=F;if(b)return;View=D}set()',
    'const ui={View:F};function set(){if(a)return;if(b){ui.View=C;return}ui.View=D}set();const View=ui.View',
  ])
    assertClassComponent(prefix + body, 'View', false)
  assertClassComponent(
    prefix + 'let View=C;function set(){if(a)return;if(b){View=C;return}View=D}set()',
    'View',
  )
})

test('honor break and continue when resolving JSX writes inside loops', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const body of [
    'let View=C;while(true){View=F;break;View=C}',
    'let View=F;for(;true;View=C){break}',
    'let View=F;do{continue;View=C}while(false)',
    'let View=F;for(const x of [0]){break;View=C}',
    'let View=F;for(const x in {x:0}){continue;View=C}',
    'let View=F;while(true){try{break}finally{View=F}View=C}',
    'let View=F;while(true){try{try{break}finally{View=C}}finally{View=F}View=C}',
    'let View=F;function set(x){while(true){if(x)break;View=C;break}}set(true)',
    'const View=(()=>{while(true){try{break}finally{return F}}return C})()',
  ])
    assertClassComponent(prefix + body, 'View', false)
  for (const body of [
    'let View=F;while(true){View=C;break;View=F}',
    'let View=F;for(let run=true;run;View=C){run=false;continue;View=F}',
    'let View=F;do{continue;View=F}while((View=C,false))',
    'let View=F;while(true){switch(1){case 1:break} View=C;break}',
    'let View=F;while(true){while(true){break} View=C;break}',
    'let View=F;while(true){try{break}finally{View=C}View=F}',
    'let View=F;function set(x){while(true){if(x)break;View=C;break}}set(false)',
  ])
    assertClassComponent(prefix + body, 'View')
})

test('match switch clauses before following JSX component writes and fallthrough', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const [factory, yes, no] of [
    ['x=>{switch(x){case "old":return C;default:return F}}', '"old"', '"new"'],
    ['x=>{switch(x){default:return C;case "new":return F}}', '"old"', '"new"'],
    ['x=>{let t=F;switch(x){case true:t=C;break;case false:t=F}return t}', 'true', 'false'],
    ['x=>{let t=C;switch(x){case 1:t=F;break}return t}', '"1"', '1'],
    ['x=>{switch(x){case 1:case 2:return C}return F}', '2', '3'],
    [
      'x=>{let t=F;switch(x){case "go":t=C;case "skip":break;default:t=F}return t}',
      '"go"',
      '"skip"',
    ],
    ['x=>{let t=F;switch(x){case 1:break;case (t=C,2):break}return t}', '2', '1'],
    [
      'x=>{switch(x){case null:return C;case undefined:return F;default:return C}}',
      'null',
      'void 0',
    ],
    ['x=>{switch(x){case "a":switch(x){case "a":return C}break}return F}', '"a"', '"b"'],
    ['x=>{const tag=()=>"a";switch(x){case tag():return C;default:return F}}', '"a"', '"b"'],
    ['x=>{switch(x){case true:return C;default:return F}}', 'true', 'globalThis.unknown'],
  ]) {
    const setup = prefix + 'const pick=' + factory + ';'
    assertClassComponent(setup + 'const View=pick(' + yes + ');pick(' + no + ')', 'View')
    assertClassComponent(setup + 'pick(' + yes + ');const View=pick(' + no + ')', 'View', false)
  }
  assertClassComponent(
    prefix + 'let View=F;switch(globalThis.key){case "a":View=C;break}',
    'View',
    false,
  )
  assertClassComponent(prefix + 'let View=F;switch(globalThis.key){case (View=C,2):break}', 'View')
})

test('interpret signed numeric arguments as booleans in component factories', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const [n, truthy] of [
    ['-1', true],
    ['+1', true],
    ['-0', false],
    ['+0', false],
  ]) {
    assertClassComponent(
      prefix + 'const pick=x=>x.flag?C:F; const View=pick({flag:' + n + '})',
      'View',
      truthy,
    )
    assertClassComponent(
      prefix + 'const pick=x=>{let v=F;if(x.flag)v=C;return v};const View=pick({flag:' + n + '})',
      'View',
      truthy,
    )
    assertClassComponent(
      prefix +
        'const pick=x=>{let v=F;while(true){if(x)break;v=C;break}return v};const View=pick(' +
        n +
        ')',
      'View',
      !truthy,
    )
    assertClassComponent(
      prefix + 'const pick=x=>{let v=C;x.flag??(v=F);return v};const View=pick({flag:' + n + '})',
      'View',
    )
  }
})

test('preserve exhaustive JSX class returns in switches with unknown inputs', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null;'
  for (const [body, rejected] of [
    ['case true:return C;default:return D', true],
    ['default:return D;case false:return C', true],
    ['case 1:case 2:return D;default:return C', true],
    ['case 1:return D;case 2:return C', false],
    ['case 1:return C;default:return F', false],
    ['case 1:break;default:return C', false],
    ['case 1:return F;default:return C', false],
  ]) {
    assertClassComponent(
      prefix +
        'const make=x=>{switch(x){' +
        body +
        '}return F};const View=make(globalThis.unknown)',
      'View',
      rejected,
    )
  }
})

test('resolve each JSX loop exit against its enclosing statement', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const body of [
    'let View=F;while(true){break;while(true){break}View=C}',
    'let View=F;while(true){break;switch(1){case 1:break}View=C}',
    'let View=F;do{continue;for(const t of [0]){break}View=C}while(false)',
    'let View=F;switch(1){case 1:break;case 2:while(true){break}View=C}',
  ])
    assertClassComponent(prefix + body, 'View', false)
  assertClassComponent(prefix + 'let View=C;while(true){break;for(;;){break}View=F}', 'View')
})

test('guard JSX writes after a conditional loop exit with unknown inputs', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null,flag=globalThis.flag;'
  for (const body of [
    'let View=F;while(true){if(flag)break;View=C;break}',
    'let View=F;while(true){if(flag){}else break;View=C;break}',
    'let View=F;do{if(flag)continue;View=C}while(false)',
    'let View=F;for(;true;View=C){if(flag)break;View=C;break}',
    'let View=F;switch(1){case 1:if(flag)break;View=C}',
    'const View=(x=>{let v=F;while(true){if(x)break;v=C;break}return v})(flag)',
  ])
    assertClassComponent(prefix + body, 'View', false)
  for (const body of [
    'let View=C;while(true){if(flag)break;View=D;break}',
    'let View=F;do{if(flag)continue;View=F}while((View=C,false))',
    'let View=F;while(true){if(flag)break;View=F;break}View=C',
  ])
    assertClassComponent(prefix + body, 'View')
})

test('choose JSX catch handlers only for possible exceptions and preserve thrown values', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null;'
  for (const [body, rejected] of [
    ['let View=C;try{View=F}catch{View=C}', false],
    ['let View=F;try{View=C}catch{View=F}', true],
    ['let View=C;try{throw F;View=C}catch(e){View=e}', false],
    ['let View=F;try{View=C;throw F;View=F}catch{}', true],
    ['let View=F;try{throw {v:C}}catch({v}){View=v}', true],
    ['let View=F;try{invoke()}catch{View=C}', false],
    ['let View=F;try{invoke();View=C}catch{View=F}', false],
    ['let View=F;try{throw 1}catch{View=F}finally{View=C}', true],
    ['let View=F;try{try{throw C}finally{View=F}}catch(e){View=e}', true],
    ['let View=F;try{throw C;try{}catch{View=F}}catch(e){View=e}', true],
  ]) {
    assertClassComponent(prefix + body, 'View', rejected)
  }
  for (const [first, second, rejected] of [
    ['C', 'F', false],
    ['F', 'C', false],
    ['C', 'D', true],
  ]) {
    const make =
      prefix +
      'const make=x=>{let v=' +
      first +
      ';try{if(x)throw ' +
      first +
      ';v=' +
      second +
      '}catch(e){v=e}return v};'
    assertClassComponent(make + 'const View=make(globalThis.flag);make(false)', 'View', rejected)
    assertClassComponent(make + 'make(true);const View=make(false)', 'View', second !== 'F')
    assertClassComponent(make + 'make(false);const View=make(true)', 'View', first !== 'F')
  }
})

test('snapshot thrown JSX values before running intervening finalizers', () => {
  const prefix = 'const C=class {},F=()=>null;'
  for (const [first, last] of [
    ['C', 'F'],
    ['F', 'C'],
  ]) {
    const start = prefix + 'let View=' + first + ';'
    for (const body of [
      'try{throw View}finally{View=' + last + '}',
      'try{try{throw View}finally{View=' + last + '}}finally{}',
    ])
      assertClassComponent(start + 'try{' + body + '}catch(e){View=e}', 'View', first === 'C')
    assertClassComponent(
      start + 'try{try{throw View}finally{throw ' + last + '}}catch(e){View=e}',
      'View',
      last === 'C',
    )
  }
})

test('merge thrown JSX values arriving from different paths in the same handler', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null;'
  for (const [a, b] of [
    ['C', 'F'],
    ['F', 'C'],
    ['C', 'D'],
    ['F', 'F'],
  ]) {
    for (const mid of [';', ';else ', ';y=3;', ';else {y=3;']) {
      const body = 'if(x)throw ' + a + mid + 'throw ' + b + (mid.includes('{') ? '}' : '')
      const make = prefix + 'const pick=x=>{let y,v=F;try{' + body + '}catch(e){v=e}return v};'
      assertClassComponent(
        make + 'const View=pick(globalThis.flag)',
        'View',
        a !== 'F' && b !== 'F',
      )
      assertClassComponent(make + 'const View=pick(false)', 'View', b !== 'F')
      assertClassComponent(make + 'const View=pick(true)', 'View', a !== 'F')
    }
  }
})

test('propagate conditional throws past nested finalizers in JSX factories', () => {
  const prefix = 'const C=class {},D=class {},F=()=>null;'
  for (const [a, b] of [
    ['C', 'F'],
    ['F', 'C'],
    ['C', 'D'],
    ['F', 'F'],
  ]) {
    for (const cleanup of ['', 'v=' + a, 'let t=0']) {
      const body = 'try{if(x)throw ' + b + ';v=' + a + '}finally{' + cleanup + '}'
      const make =
        prefix + 'const make=x=>{let v=' + a + ';try{' + body + '}catch(e){v=e}return v};'
      assertClassComponent(
        make + 'const View=make(globalThis.flag)',
        'View',
        a !== 'F' && b !== 'F',
      )
      assertClassComponent(make + 'const View=make(false)', 'View', a !== 'F')
      assertClassComponent(make + 'const View=make(true)', 'View', b !== 'F')
    }
  }
  assertClassComponent(
    prefix +
      'const View=(x=>{try{try{if(x)throw F}finally{return C}}catch(e){return e}})(globalThis.flag)',
    'View',
  )
})
