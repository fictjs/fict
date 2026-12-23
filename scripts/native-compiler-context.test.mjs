import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

function transform(code, options = {}) {
  return native.transformSync({
    filename: '/context.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error')

// What a component can do with the value `{ v, read }` during setup, and what it renders.
const consumers = {
  member: ['const c = useContext(C)', 'c.v'],
  destructured: ['const { v } = useContext(C)', 'v'],
  derived: ['const c = useContext(C); const twice = c.v * 2', 'twice / 2'],
  hook: ['const c = useC()', 'c.v'],
  memo: ['const c = useContext(C); const m = $memo(() => c.v + 0)', 'm'],
  function: ['const { read } = useContext(C)', 'read()'],
  called: ['const c = useContext(C); const now = c.read()', 'now'],
  accessor: ['const c = useContextAccessor(C)', 'c().v'],
}
const places = {
  alone: '<K/>',
  element: '<div>a<K/>b</div>',
  children: '<Card>a<K/></Card>',
  prop: '<Card head={<K/>}/>',
  transparent: '<Pass><Pass><K/></Pass></Pass>',
  list: '{[1, 2].map(i => <K key={i}/>)}',
  rows: '<ul>{[1, 2].map(i => <li key={i}>{i}<K/></li>)}</ul>',
  fragments: '{[1, 2].map(i => <Fragment key={i}>{i}<K/></Fragment>)}',
  unkeyed: '{[1, 2].map(i => <K/>)}',
  nested: '<ul>{[1, 2].map(i => <li key={i}>{[3].map(j => <K key={j}/>)}</li>)}</ul>',
  condition: '{m >= 0 ? <K/> : null}',
  and: '<div>{m >= 0 && <K/>}</div>',
  later: '<div>{m > 1 ? <K/> : "none"}</div>',
  growing: '<ul>{[1, 2, 3].slice(0, m).map(i => <li key={i}><K/></li>)}</ul>',
  array: '{["a", <K/>, "b"]}',
  helper: '<div>{view()}</div>',
  callback: '<Call render={() => <K/>}/>',
  dynamic: '<Dynamic is={K}/>',
  provider: '<D.Provider value={1}><K/></D.Provider>',
  suspense: '<Suspense fallback="wait"><K/></Suspense>',
  boundary: '<ErrorBoundary fallback="failed"><div><K/></div></ErrorBoundary>',
}
const value = '{v:n,read:()=>n}'
const own = 'let n=$state(start);sets.push(v=>{n=v});'
/** The component of the Provider, and the component `App` that renders `body` below it. */
const providers = {
  'in the component that owns the state': [
    '',
    body => `${own}return <main><C.Provider value={${value}}>${body}</C.Provider></main>`,
  ],
  'in a component with children': [
    `function P(props){${own}return <C.Provider value={${value}}>{props.children}</C.Provider>}`,
    body => `return <main><P>${body}</P></main>`,
  ],
  'around an element with children': [
    `function P({children}){${own}
      return <C.Provider value={${value}}><nav>{n}</nav><section>{children}</section></C.Provider>}`,
    body => `return <main><P>${body}</P></main>`,
  ],
}
const lib = `import {$state,$memo,createContext,useContext,useContextAccessor,
    ErrorBoundary,Fragment,Suspense,hydrate,render} from 'fict';
  import {renderToString} from '@fictjs/ssr';
  let start=1,sets=[],pages=[];
  const C=createContext(null),D=createContext(0);
  function useC(){const c=useContext(C);if(!c)throw new Error('no value');return c}
  function Card(props){return <section>{props.head}{props.children}</section>}
  function Pass(props){return <>{props.children}</>}
  function Call(props){return <section>{props.render()}</section>}
  function Dynamic(props){const Is=props.is;return <Is/>}`
// Each state of a page must equal a client render that starts in that state.
const run = `
  const html=el=>el.innerHTML.replace(/<!--.*?-->/g,'');
  export const update=v=>{start=v;for(const set of sets)set(v)};
  export function mount(host){
    pages=Object.entries(apps).flatMap(([name,App])=>[false,true].map(hydrated=>{
      const view=()=><App/>,el=document.createElement('main');host.append(el);
      if(hydrated)el.innerHTML=renderToString(view);
      sets=[];const stop=(hydrated?hydrate:render)(view,el);
      return {name:name+(hydrated?' (hydrated)':''),view,el,stop,set:sets};
    }));
    sets=pages.flatMap(page=>page.set);
    return ()=>pages.forEach(page=>page.stop());
  }
  export const observe=()=>pages.flatMap(({name,view,el})=>{
    const own=sets,fresh=document.createElement('main');const stop=render(view,fresh);
    const want=html(fresh),got=html(el);stop();sets=own;
    return got===want?[]:[name+': '+got+' instead of '+want];
  });`

for (const [where, [component, app]] of Object.entries(providers)) {
  for (const fineGrainedDom of [true, false]) {
    test(`useContext follows a Provider ${where} (templates=${fineGrainedDom})`, async () => {
      const declarations = [],
        apps = []
      for (const [name, [setup, output]] of Object.entries(consumers)) {
        const K = `K_${name}`
        declarations.push(`function ${K}(){${setup};return <b title={${output}}>{${output}}</b>}
          const view_${name}=()=><><${K}/>v</>;`)
        for (const [place, body] of Object.entries(places)) {
          const jsx = body.replaceAll(/<K\b|\{K\}/g, k => k.replace('K', K))
          apps.push(`${JSON.stringify(`${name} in ${place}`)}:App${apps.length}`)
          declarations.push(`function App${apps.length - 1}(){let m=$state(start);
            sets.push(v=>{m=v});${app(jsx.replace('view()', `view_${name}()`))}}`)
        }
      }
      const result = transform(
        `${lib}${component}${declarations.join('\n')}const apps={${apps}};${run}`,
        { fineGrainedDom },
      )
      assert.deepEqual(errors(result), [])
      const steps = [{ kind: 'record', label: 'first' }]
      for (const n of [2, 0, 3, 1])
        steps.push(
          { kind: 'call', exportName: 'update', arguments: [n] },
          { kind: 'record', label: `n=${n}` },
        )
      const trace = await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps,
      })
      assert.deepEqual(
        trace.flatMap(({ label, value }) => value.map(failure => `${label} ${failure}`)),
        [],
      )
    })
  }
}

/** `setup` runs in the Provider's component, `caller` in a component below it that renders `x`. */
const program = ({
  module = '',
  setup = '',
  value,
  tag = 'C.Provider',
  context = 'const c=useContext(C)',
  caller = '',
  output = 'x',
}) =>
  `import {$state,$memo,$store,createContext,createMemo,useContext,useContextAccessor,
      render,untrack} from 'fict';
    import {createSignal} from 'fict/advanced';
    let root,bump=()=>{};export const update=()=>bump();const C=createContext(null);${module}
    function useC(){const c=useContext(C);if(!c)throw new Error('no value');return c}
    function Child(){${context};${caller};return <p>{String(${output})}</p>}
    function P(props){let n=$state(1);bump=()=>{n++};${setup}
      return <${tag} value={${value}}>{props.children}</${tag}>}
    export function mount(host){root=host;return render(()=><P><Child/></P>,host)}
    export function observe(){return root.textContent}`

async function observe(code) {
  const steps = [
    { kind: 'record', label: 'first' },
    { kind: 'call', exportName: 'update', arguments: [] },
    { kind: 'record', label: 'next' },
  ]
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  return (await executeDomCommonJs(code, scenario)).map(row => row.value)
}

async function assertLive(source) {
  const label = JSON.stringify(source)
  const result = transform(program(source))
  assert.deepEqual(errors(result), [], label)
  assert.deepEqual(await observe(result.code), ['1', '2'], label)
}

async function assertReported(source, code = 'FICT-R006') {
  const label = JSON.stringify(source)
  const strict = transform(program(source))
  assert.deepEqual([...new Set(errors(strict).map(d => d.code))], [code], label)
  assert.ok(!strict.code, label)
  const fallback = transform(program(source), { strictGuarantee: false })
  assert.deepEqual(await observe(fallback.code), ['1', '1'], label)
}

const read = 'const x=c.read()'
const box = 'const box=$store({v:1,read(){return this.v}});bump=()=>{box.v++};'
const byKey = 'const useKey=key=>{const c=useContext(C);return c[key]};'

test('setup cannot keep what a function or getter of a context value answered', async () => {
  for (const source of [
    { value: '{read:()=>n}', caller: read },
    { value: '{read:()=>n}', caller: 'const {read}=c;const x=read()' },
    { value: '{read:()=>n}', caller: 'const x=useC().read()' },
    { value: '{read:()=>n}', caller: 'const d=useContext(C)??{read:()=>0};const x=d.read()' },
    { value: '{get v(){return n}}', caller: 'const {v:x}=c' },
    { value: '()=>n', caller: 'const x=c()' },
    { value: '[()=>n]', caller: 'const [get]=c;const x=get()' },
    { value: '{api:{read:()=>n}}', caller: 'const x=c.api.read()' },
    { setup: 'const value={read:()=>n};', value: 'value', caller: read },
    { setup: 'const value=$memo(()=>({read:()=>n}));', value: 'value', caller: read },
    { setup: 'const big=n>9;', value: '{big,read:()=>n}', caller: read },
    { setup: 'const s=createSignal(1);bump=()=>{s(2)};', value: '{s}', caller: 'const x=c.s()' },
    { setup: box, value: 'box', caller: 'const {v:x}=c' },
    { setup: box, value: 'box', caller: read },
    { setup: box, value: '{box}', caller: 'const x=c.box.v' },
    { module: 'const P1=C.Provider;', tag: 'P1', value: '{read:()=>n}', caller: read },
    // A hook without a block returns its expression.
    {
      module: 'const useRead=()=>useContext(C).read();',
      value: '{read:()=>n}',
      caller: 'const x=useRead()',
    },
    {
      module: 'const useV=()=>useContext(C).v;',
      setup: box,
      value: 'box',
      caller: 'const x=useV()',
    },
    // The name of the member is known at run time only.
    { module: byKey, setup: box, value: 'box', caller: "const x=useKey('v')" },
    { module: byKey, setup: box, value: 'box', caller: "const x=[...'v'].map(k=>c[k])[0]" },
    {
      module: `const box=$store({v:1});const D=createContext(box);`,
      setup: 'bump=()=>{box.v++};',
      value: '0',
      caller: 'const {v:x}=useContext(D)',
    },
  ])
    await assertReported(source)
})

test('setup can keep values of a context that change together with its value', async () => {
  for (const source of [
    { value: '{n,read:()=>n}', caller: read },
    { value: '{n,get v(){return n}}', caller: 'const {v:x}=c' },
    { value: '[n,()=>n]', caller: 'const x=c[1]()' },
    { setup: 'const a=n*2,b=a+n;', value: '{n,read:()=>b-a}', caller: read },
    { setup: 'const value={n,read:()=>n};', value: 'value', caller: read },
    { setup: 'const value=$memo(()=>({n,read:()=>n}));', value: 'value', caller: read },
    { value: 'n>9?null:{read:()=>n}', caller: read },
    {
      module: 'const useRead=()=>useContext(C).read();',
      value: '{n,read:()=>n}',
      caller: 'const x=useRead()',
    },
    { module: byKey, value: '{n}', caller: "const x=useKey('n')" },
    // Code that reads the state again.
    { value: '{read:()=>n}', caller: 'const x=$memo(()=>c.read())' },
    { value: '{read:()=>n}', caller: 'const x={toString:()=>c.read()}' },
    { setup: box, value: 'box', caller: 'const {read}=c;const x=$memo(()=>read.call(c))' },
  ])
    await assertLive(source)
  // Initial values, snapshots and calls that nothing renders.
  for (const caller of [
    'let x=$state(c.read())',
    'const x=untrack(()=>c.read())',
    'const x=1;const now=c.read();console.log(now)',
  ])
    assert.deepEqual(errors(transform(program({ value: '{read:()=>n}', caller }))), [], caller)
})

const accessors = {
  module: `const useA=()=>useContextAccessor(C);const useB=()=>useA();
    const useAll=()=>({c:useContextAccessor(C)});
    function useRequired(context){
      const c=useContextAccessor(context);if(!c())throw new Error('no value');return c
    }
    function useNow(){const c=useA();const {n}=c();return {n}}`,
  value: '{n,read:()=>n}',
}

test('a component can read a context accessor anywhere', async () => {
  for (const context of [
    'const c=useContextAccessor(C)',
    'const c=useA()',
    'const c=useB()',
    'const {c}=useAll()',
    'const c=useRequired(C)',
  ])
    for (const [caller, output] of [
      ['const {n:x}=c()'],
      ['const x=c().n'],
      ['const x=c().read()'],
      ['const now=c();const x=now.n'],
      ['const get=()=>c().n;const x=get()'],
      ['let x=0;if(c().n>0)x=c().n'],
      ['if(!c())return null', 'c().n'],
      ['if(c().n>9)return <i/>', 'c().n'],
      ['const get=()=>c().n', 'get()'],
    ])
      await assertLive({ ...accessors, context, caller, output })
  for (const [context, output] of [
    ['const {n:x}=useNow()'],
    ['', 'useContextAccessor(C)().n'],
    ['', 'useA()().n'],
    ['', 'useB()().n'],
  ])
    await assertLive({ ...accessors, context, output })
})

test('setup cannot keep what a context accessor returned once', async () => {
  const direct = 'const c=useContextAccessor(C)'
  for (const source of [
    { context: 'const x=useContextAccessor(C)().n' },
    { context: 'const {n:x}=useContextAccessor(C)()' },
    { context: 'const x=useA()().n' },
    { context: 'const x=useB()().read()' },
    { context: 'const {n:x}=useRequired(C)()' },
    { context: 'const x=useAll().c().n' },
    { context: direct, caller: 'let x;x=c().n' },
    { context: direct, caller: 'const list=[];list.push(c().n)', output: 'list[0]' },
  ])
    await assertReported({ ...accessors, ...source })
  for (const [body, code] of [
    ['return useContextAccessor(C)()', 'FICT-R006'],
    [`${direct};return c()`, 'FICT-H002'],
    [`${direct};return c().n`, 'FICT-H002'],
  ])
    await assertReported(
      {
        ...accessors,
        module: `function useNow(){${body}}`,
        context: 'const now=useNow()',
        output: body.endsWith('n') ? 'now' : 'now.n',
      },
      code,
    )
  // Initial values and snapshots.
  for (const caller of ['let x=$state(c().n)', 'const x=untrack(()=>c().n)'])
    assert.deepEqual(errors(transform(program({ ...accessors, context: direct, caller }))), [])
})

test('components follow the context of another module', async () => {
  for (const [hook, x] of [
    ['()=>useContext(C)', 'c.n'],
    ['()=>useContextAccessor(C)', 'c().n'],
    ['()=>{const c=useContextAccessor(C);const {n}=c();return {n}}', 'c.n'],
    ['()=>{const c=useContextAccessor(C);return {get n(){return c().n}}}', 'c.n'],
  ])
    for (const caller of [
      `return <p>{${x}}</p>`,
      `if(${x}>9)return <i/>;return <p>{${x}}</p>`,
      `return <p>{[1].map(i=><Row key={i}/>)}</p>`,
      `const next=$memo(()=>${x}+0);return <p>{next}</p>`,
      ...(hook.includes('get n') ? [] : [`const same=${x};return <p>{same}</p>`]),
    ]) {
      const label = `${hook} ${caller}`
      const context =
        transform(`import {$state,createContext,useContext,useContextAccessor} from 'fict';
        const C=createContext(null);export let bump=()=>{};export const useC=${hook};
        export function P(props){let n=$state(1);bump=()=>{n++};
          return <C.Provider value={{n}}><main>{props.children}</main></C.Provider>}`)
      const user = native.transformSync({
        filename: '/user.tsx',
        moduleKind: 'commonjs',
        code: `import {$memo,render} from 'fict';import {P,useC,bump} from './context';
          let root;export const update=()=>bump();
          function Row(){const c=useC();return <b>{${x}}</b>}
          function Child(){const c=useC();${caller}}
          export function mount(host){root=host;return render(()=><P><Child/></P>,host)}
          export function observe(){return root.textContent}`,
        metadata: [
          {
            request: './context',
            resolvedId: '/context.tsx',
            status: 'resolved',
            metadata: context.moduleMetadata,
            fingerprint: 'sha256:context',
          },
        ],
        options: { dev: false, strictGuarantee: true },
      })
      assert.deepEqual([...errors(context), ...errors(user)], [], label)
      const code = `const context={exports:{}};
        (function(module,exports){${context.code}\n})(context,context.exports);
        (function(require){${user.code}\n})(
          name=>name==='./context'?context.exports:require(name));`
      assert.deepEqual(await observe(code), ['1', '2'], label)
    }
})

test('useContext can follow a guard and run in memos, from every entry point', () => {
  for (const entry of ['fict', 'fict/advanced', '@fictjs/runtime', '@fictjs/runtime/advanced']) {
    const result = transform(`import {$memo} from 'fict';
      import {createContext,hasContext,useContext} from '${entry}';
      const Theme=createContext('light');
      export function Optional(){
        if(!hasContext(Theme))return <p>none</p>;
        return <p class={useContext(Theme)}>theme</p>
      }
      export function Label(){const label=$memo(()=>useContext(Theme)+'!');return <p>{label}</p>}`)
    assert.deepEqual(errors(result), [], entry)
  }
})
