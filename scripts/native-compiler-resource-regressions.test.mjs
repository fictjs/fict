import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { generatedCode } from './lib/native-generated-code-fixtures.mjs'
import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const nativePath = resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ?? 'target/release/fict_compiler_napi.node',
)
const native = createRequire(import.meta.url)(nativePath)
const depthCases = [
  ['jsx', 1500],
  ['parens', 4000],
  ['object', 5000],
]
const depthCheck = fileURLToPath(new URL('./lib/native-compiler-depth-check.mjs', import.meta.url))
for (const api of ['transformSync', 'transform', 'analyzeSync', 'analyze', 'scanSync', 'scan']) {
  for (const [kind, size] of depthCases) {
    test(`bug 29: ${api} contains ${size} nested ${kind} nodes`, () => {
      const child = spawnSync(process.execPath, [depthCheck, nativePath, api, kind, String(size)], {
        encoding: 'utf8',
        timeout: 30000,
      })
      assert.equal(child.error, undefined)
      assert.equal(child.signal, null, child.stderr)
      assert.equal(child.status, 0, child.stderr)
      assert.equal(child.stderr, '')
      assert.equal(child.stdout.trim(), 'depth rejected; compiler still usable')
    })
  }
}
for (const kind of ['branches', 'switch']) {
  test(`bug 29: large plain ${kind} keeps every branch`, () => {
    const result = native.transformSync({
      code: generatedCode(kind, 800),
      filename: '/dispatch.ts',
      moduleKind: 'commonjs',
    })
    assert.deepEqual(result.diagnostics, [])
    const context = { exports: {} }
    vm.runInNewContext(result.code, context)
    for (let i = 0; i < 800; i++) assert.equal(context.exports.f(i), i)
    assert.equal(context.exports.f(800), -1)
    for (const stage of ['frontend', 'metadata', 'lowering', 'codegen'])
      assert.ok(result.stats.stageDurationsNs[stage] > 0, stage)
  })
}
for (const kind of ['sum', 'states', 'derived']) {
  test(`bug 29: long ${kind} graph still updates its full result`, async () => {
    const size = 300
    const source = `${generatedCode(kind, size)}\nimport {render} from 'fict'; let root; export function mount(container){root=container;return render(()=><App/>,root)} export function observe(){return root.textContent}`
    const result = native.transformSync({
      code: source,
      filename: '/long.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(result.diagnostics, [])
    const observations = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(observations, [
      { label: 'initial', value: String(kind === 'derived' ? size : 0) },
      { label: 'updated', value: String(kind === 'derived' ? size + 1 : size) },
    ])
  })
}

test('an event read captures the resource argument at the time of the click', () => {
  const result = native.transformSync({
    filename: 'event-resource.tsx',
    options: { strictGuarantee: true },
    code: `import {$state} from 'fict';import {resource} from 'fict/plus'
      const records=resource({fetch:async(_ctx,id)=>id})
      export function View(){let id=$state('a');return <button onClick={async()=>{id='b';await records.read(id)}}/>}`,
  })
  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /__fictReadLive/)
  assert.match(result.code, /await records\.read\(/)
})

for (const fineGrainedDom of [true, false]) {
  const backend = fineGrainedDom ? 'DOM' : 'VNode'
  test(`a request without arguments starts before its first consumer in ${backend}`, async () => {
    for (const read of [
      'api.read()',
      'api["read"]()',
      'api.read?.()',
      'start()',
      'api?.read()',
      'api[index]()',
      'api[`read`]()',
    ]) {
      const code = compileRequests(
        `let calls = 0
         const api = resource({ suspense: false, fetch: async () => ++calls })
         const index = 'read'
         const start = api.read
         function App() {
           let show = $state(false)
           const view = ${read}
           return <main><button id="refresh" onClick={() => view.refresh()}/>
             <button id="show" onClick={() => show = true}/>{show ? view.data : 'hidden'}</main>
         }
         let host; export function mount(el) { host = el; return render(() => <App/>, el) }
         export function observe() { return [host.textContent, calls] }`,
        fineGrainedDom,
      )
      assert.doesNotMatch(code, /__fictReadLive/)
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'mount' },
          { kind: 'click', selector: '#refresh' },
          { kind: 'record', label: 'refresh' },
          { kind: 'click', selector: '#show' },
          { kind: 'record', label: 'show' },
        ],
      })
      assert.deepEqual(
        trace.map(step => step.value),
        [
          ['hidden', 1],
          ['hidden', 2],
          ['2', 2],
        ],
        read,
      )
    }
  })

  for (const [method, read] of [
    ['a literal bracket read', 'api["read"]'],
    ['a local read alias', 'begin'],
    ['a destructured read', 'start'],
    ['an optional method call', 'api.read?.'],
    ['an optional receiver', 'api?.read'],
    ['a constant method name', 'api[index]'],
    ['a static template method', 'api[`read`]'],
  ])
    test(`${method} keeps ordinary fields and follows the key in ${backend}`, async () => {
      const code = compileRequests(
        `let stamps = 0
       const stamp = () => ++stamps
       const api = resource({ suspense: false, fetch: async (_, key) => key.id + ':' + key.stamp })
       const index = 'read' as const
       const begin = api.read
       const { read: start } = api
       function App() {
         let id = $state(1)
         const view = ${read}({ id: id + 1, stamp: stamp() })
         return <button onClick={() => id++}>{view.data}</button>
       }
       let host; export function mount(el) { host = el; return render(() => <App/>, el) }
       export function observe() { return [host.textContent, stamps] }`,
        fineGrainedDom,
      )
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'mount' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'next' },
        ],
      })
      assert.deepEqual(
        trace.map(step => step.value),
        [
          ['2:1', 1],
          ['3:1', 1],
        ],
      )
    })

  test(`optional and fixed read names retain marked getters in ${backend}`, async () => {
    for (const [read, getter] of [
      ['api?.read', 'reactive(() => id)'],
      ['api?.["read"]?.', 'get'],
      ['api[index]', 'get'],
      ['api[`read`]', 'reactive(() => id)'],
    ]) {
      const code = compileRequests(
        `const index = 'read'
         const api = resource({ suspense: false, fetch: async (_, key) => key })
         function App() {
           let id = $state(1)
           const get = reactive(() => id)
           const view = ${read}(${getter})
           return <button onClick={() => id++}>{view.data}</button>
         }
         let host; export function mount(el) { host = el; return render(() => <App/>, el) }
         export function observe() { return host.textContent }`,
        fineGrainedDom,
      )
      assert.doesNotMatch(code, /__fictReadLive/)
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'mount' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'next' },
        ],
      })
      assert.deepEqual(
        trace.map(step => step.value),
        ['1', '2'],
        read,
      )
    }
  })

  test(`named resource objects preserve their first ordinary fields through aliases in ${backend}`, async () => {
    const result = native.transformSync({
      filename: '/named-input.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      code: `import {render, $state} from 'fict';import {resource} from 'fict/plus'
        const requests=[];let calls=0;const config={get token(){return ++calls}}
        const api=resource({suspense:false,fetch:async(_,value)=>{
          const key=[value.id,value.extra.token,value.extra.label,Object.hasOwn(value,'__proto__') && value.__proto__].join(':');requests.push(key);return key}})
        function Child(props){let label='initial';const __proto__='own';const args={id:props.id,extra:{token:config.token,label},__proto__};
          const alias=args;const result=api.read(alias);label='later';
          return <button id="refresh" onClick={()=>result.refresh()}>{result.data}</button>}
        function App(){let id=$state('A');return <main><button id="next" onClick={()=>id='B'}/><Child id={id}/></main>}
        let host;export function mount(el){host=el;return render(()=><App/>,el)}
        export function observe(){return [host.textContent,calls,[...requests]]}`,
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'click', selector: '#refresh' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'requests' },
      ],
    })
    assert.deepEqual(trace[0].value, [
      'B:1:initial:own',
      1,
      ['A:1:initial:own', 'A:1:initial:own', 'B:1:initial:own'],
    ])
  })
  test(`mixed resource arguments evaluate live and ordinary fields in source order in ${backend}`, async () => {
    const result = native.transformSync({
      filename: '/field-order.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      code: `import {render} from 'fict'; import {resource} from 'fict/plus'
        const events=[]; let counter=0
        const data={get id(){events.push('id');return counter}}, config={get token(){events.push('token');return ++counter}}
        const api=resource({suspense:false,fetch:async(_,args)=>{const key=args.first+':'+args.nested.token+':'+args.nested.last;events.push(key);return key}})
        function View(props){const result=api.read({first:props.data.id,nested:{token:config.token,last:props.data.id}})
          return <button onClick={()=>result.refresh()}>{result.data}</button>}
        let host;export function mount(el){host=el;return render(()=><View data={data}/>,el)}
        export function observe(){return [host.textContent,[...events]]}`,
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'refresh' },
      ],
    })
    assert.deepEqual(trace[0].value, ['0:1:1', ['id', 'token', 'id', '0:1:1', '0:1:1']])
  })
  test(`hook resource fields follow their own reactive dependencies in ${backend}`, async () => {
    const result = native.transformSync({
      filename: '/hook-input.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      code: `import {render, $store} from 'fict'; import {resource} from 'fict/plus'
        const config={token:'initial'}, source=$store({id:'A'}), requests=[]
        const api=resource({suspense:false,fetch:async(_,args)=>{const key=args.id+':'+args.token;requests.push(key);return key}})
        function useRecords(state,options){ return api.read({id:state.id,token:options.token}) }
        function View(){const result=useRecords(source,config)
          return <main><button id="refresh" onClick={()=>{config.token='later';result.refresh()}}/>
            <button id="next" onClick={()=>source.id='B'}/>{result.data}</main>}
        let host;export function mount(el){host=el;return render(()=><View/>,el)}
        export function observe(){return [host.textContent,[...requests]]}`,
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'click', selector: '#refresh' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'requests' },
      ],
    })
    assert.deepEqual(trace[0].value, ['B:initial', ['A:initial', 'A:initial', 'B:initial']])
  })

  test(`request helpers read the current store passed to a hook in ${backend}`, async () => {
    const code = compileRequests(
      `const model = $store({ page: 1 })
       let tokens = 0
       const token = () => ++tokens
       const api = resource({ suspense: false, fetch: async (_, key) => JSON.stringify(key) })
       function usePage(state) {
         const alias = state
         const source = alias
         const current = () => source.page
         function label() { return 'p' + current() }
         const row = { get value() { return state.page + 1 } }
         return api.read({
           label: label(),
           page: alias.page,
           value: row.value,
           indices: [0, 1].map(i => i + state.page),
           options: { [current()]: true },
           initial: untrack(() => current()),
           firstPage: untrack(() => state.page),
           token: token()
         })
       }
       function App() {
         const view = usePage(model)
         return <button onClick={() => model.page++}>{view.data}</button>
       }
       let host; export function mount(el) { host = el; return render(() => <App/>, el) }
       export function observe() { return [JSON.parse(host.textContent), tokens] }`,
      fineGrainedDom,
    )
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'first' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'second' },
      ],
    })
    for (const [index, step] of trace.entries()) {
      const page = index + 1
      assert.deepEqual(step.value, [
        {
          label: 'p' + page,
          page,
          value: page + 1,
          indices: [page, page + 1],
          options: { [page]: true },
          initial: 1,
          firstPage: 1,
          token: 1,
        },
        1,
      ])
    }
  })

  test(`resource inputs follow named and namespace store imports in ${backend}`, async () => {
    const compile = (code, filename, metadata = []) => {
      const result = native.transformSync({
        code,
        filename,
        metadata,
        moduleKind: 'commonjs',
        options: { dev: false, strictGuarantee: true, fineGrainedDom },
      })
      assert.deepEqual(result.diagnostics, [])
      return result
    }
    const state = compile(
      `import { $store } from 'fict'
      export const settings = $store({ id: 'A' })
      export const config = { token: 'initial' }
      export function advance() { config.token = 'later'; settings.id = 'B' }`,
      '/state.ts',
    )
    const metadata = [
      {
        request: './state',
        resolvedId: '/state.ts',
        status: 'resolved',
        metadata: state.moduleMetadata,
        fingerprint: 'state',
      },
    ]
    const app = compile(
      `import { render } from 'fict'; import { resource } from 'fict/plus'
      import { settings, advance } from './state'; import * as state from './state'
      const api = resource({ suspense: false, fetch: async (_, x) => [x.named, x.namespace, x.derived, x.token].join(':') })
      function View() {
        const derived = settings.id + '!'
        const result = api.read({ named: settings.id, namespace: state.settings.id, derived, token: state.config.token })
        return <button onClick={advance}>{result.data}</button>
      }
      let host; export function mount(el) { host=el; return render(()=><View/>,el) }
      export function observe() { return host.textContent }`,
      '/view.tsx',
      metadata,
    )
    const run = async app => {
      const code = `const state = (function(exports){ ${state.code}; return exports })({});
      (function(require){ ${app.code} })(id => id === './state' ? state : require(id))`
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'next' },
        ],
      })
      return trace.map(step => step.value)
    }
    assert.deepEqual(await run(app), ['A:A:A!:initial', 'B:B:B!:initial'])
    for (const input of ['settings.id', 'state.settings.id']) {
      const mapped = native.transformSync({
        filename: '/mapped.tsx',
        metadata,
        moduleKind: 'commonjs',
        options: { dev: false, strictGuarantee: true, fineGrainedDom },
        code: `import { render } from 'fict'; import { resource } from 'fict/plus'
        import { settings, advance } from './state'; import * as state from './state'
        const api = resource({ suspense: false, fetch: async (_, x) => x.join(':') })
        function View() {
          const result = api.read([1, 2].map(n => n + ${input}))
          return <button onClick={advance}>{result.data}</button>
        }
        let host; export function mount(el) { host=el; return render(()=><View/>,el) }
        export function observe() { return host.textContent }`,
      })
      assert.deepEqual(
        mapped.diagnostics.filter(d => d.severity !== 'info'),
        [],
      )
      assert.deepEqual(await run(mapped), ['1A:2A', '1B:2B'], input)
    }
  })

  test(`resource refresh preserves ordinary argument evaluation in ${backend}`, async () => {
    for (const [input, initial, calls] of [
      ['key', 'initial', 0],
      ['config.id', 'getter-1', 1],
    ]) {
      const result = native.transformSync({
        filename: 'snapshot.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee: true, fineGrainedDom },
        code: `import { render } from 'fict'; import { resource } from 'fict/plus'
          let calls=0; const config={get id(){return 'getter-' + ++calls}}
          const requests=[]; const api=resource({fetch:async(_,key)=>{requests.push(key);return key},suspense:false})
          function View(){let key='initial';const result=api.read(${input});key='after';
            return <button onClick={()=>result.refresh()}>{result.data}</button>}
          let host;export function mount(el){host=el;return render(()=><View/>,el)}
          export function observe(){return [host.textContent,calls,[...requests]]}`,
      })
      assert.deepEqual(result.diagnostics, [])
      const trace = await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'refresh' },
        ],
      })
      assert.deepEqual(
        trace.map(step => step.value),
        [
          [initial, calls, [initial]],
          [initial, calls, [initial, initial]],
        ],
      )
    }
  })
  test(`mixed resource fields capture once and follow derived props in ${backend}`, async () => {
    const result = native.transformSync({
      filename: 'mixed.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      code: `import { render, $state } from 'fict'; import { resource } from 'fict/plus'
        const events=[];const cfg={get token(){events.push('token');return undefined}}
        const api=resource({suspense:false,fetch:async(_,arg)=>{const key=arg.id+':'+arg.extra.key+':'+arg.extra.token;events.push(key);return key}})
        function Child(props){let key='initial';const id=props.id+'!';
          const result=api.read({id,extra:{key,token:cfg.token}});key='after';events.push('after-read');
          return <button id="refresh" onClick={()=>result.refresh()}>{result.data}</button>}
        function App(){let id=$state('a');return <main><button id="next" onClick={()=>id='b'}/><Child id={id}/></main>}
        let host;export function mount(el){host=el;return render(()=><App/>,el)}
        export function observe(){return [host.textContent,[...events]]}`,
    })
    assert.deepEqual(result.diagnostics, [])
    assert.match(result.code, /__fictReadLive/)
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'mount' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'changed' },
        { kind: 'click', selector: '#refresh' },
        { kind: 'record', label: 'refresh' },
      ],
    })
    const a = 'a!:initial:undefined',
      b = 'b!:initial:undefined'
    assert.deepEqual(
      trace.map(step => step.value[0]),
      [a, b, b],
    )
    const events = trace.at(-1).value[1]
    assert.equal(events[0], 'token')
    assert.equal(events.filter(event => event === 'token').length, 1)
    assert.deepEqual(
      events.filter(event => event.includes(':')),
      [a, b, b],
    )
  })
}

const compileRequests = (code, fineGrainedDom = true) => {
  const result = native.transformSync({
    filename: '/requests.tsx',
    moduleKind: 'commonjs',
    options: { dev: false, strictGuarantee: true, fineGrainedDom },
    code: `import { $state, $store, Suspense, createContext, render, untrack, useContext } from 'fict'
      import { reactive } from 'fict/advanced'
      import { resource } from 'fict/plus'
      ${code}`,
  })
  assert.deepEqual(
    result.diagnostics.filter(diagnostic => diagnostic.severity === 'error'),
    [],
  )
  return result.code
}

test('only intact, statically named read methods use the live receiver dispatcher', () => {
  for (const [setup, method, live] of [
    ['', 'api["read"]', true],
    ['', 'api["read" as const]', true],
    ['', 'api["read"]?.', false],
    ['', 'api?.["read"]', false],
    ['', 'api[(log(), "read")]', false],
    ['api.read = other;', 'api["read"]', false],
    ['', 'props.api["read"]', false],
  ]) {
    const code = compileRequests(
      `const api = resource(async (_, key) => key)
       ${setup}
       export function App(props) {
         let id = $state(1)
         const view = ${method}(id + 1)
         return <button onClick={() => id++}>{view.data}</button>
       }`,
    )
    assert.equal(code.includes('__fictReadLive'), live, setup + method)
    if (method.includes('log()')) assert.match(code, /log\(\)/)
  }
})

test('conditional and computed read calls keep the original receiver and key evaluation', () => {
  for (const [setup, method, tracked] of [
    ['', 'api?.read', true],
    ['', 'api?.[index]', true],
    ['', 'api[index]', true],
    ['', 'api[`read`]', true],
    ['api.read = other', 'api?.read', false],
    ['api.read = other', 'api[index]', false],
    ['let field = "read"; field = choose()', 'api[field]', false],
    ['const field = choose()', 'api[field]', false],
    ['', 'api[(log(), index)]', false],
    ['', 'props.api?.[index]', false],
  ]) {
    const code = compileRequests(
      `const api = resource(async (_, key) => key)
       const index = 'read'
       ${setup}
       export function App(props) {
         let id = $state(1)
         const view = ${method}(id + 1)
         return <button onClick={() => id++}>{view.data}</button>
       }`,
    )
    const initializer = code.match(/const view = ([^;]+);/)?.[1]
    assert.ok(initializer, method)
    assert.equal(initializer.includes('__fictReactive'), tracked, setup + method)
    assert.doesNotMatch(code, /__fictReadLive/)
    if (method.includes('log()')) assert.match(code, /log\(\)/)
    if (method === 'api[index]') assert.match(code, /api\[index\]/)
    if (method === 'api?.read') assert.match(code, /api\?\.read/)
  }
})

test('only a stable hook parameter alias keeps the store live beside a snapshot', () => {
  for (const [setup, key, live] of [
    ['const alias = state', 'alias.page', true],
    ['const ref = state; const alias = ref', 'alias.page', true],
    ['let alias = state; alias = { page: 9 }', 'alias.page', false],
    ['const alias = state.page', 'alias', false],
    ['const { page: alias } = state', 'alias', false],
  ]) {
    const code = compileRequests(
      `const api = resource(async (_, key) => key)
       export function usePage(state) {
         ${setup}
         return api.read({ key: ${key}, initial: untrack(() => state.page) })
       }`,
    )
    assert.equal(code.includes('__fictReadLive'), live, setup)
  }
})

test('a request that cannot execute does not report a stale key or a repeated write', () => {
  const check = (input, body, active) => {
    const result = native.transformSync({
      filename: '/request-branches.tsx',
      options: { dev: false, strictGuarantee: true },
      code: `import { $state } from 'fict'
        import { resource } from 'fict/plus'
        import { reactive } from 'fict/advanced'
        const api = resource(async (_, value) => value)
        export function App(props) {
          const disabled = false
          let id = $state(1)
          register(() => id++)
          ${body.replace('REQUEST', 'api.read(' + input + ').data')}
        }`,
    })
    const reports = result.diagnostics.filter(
      d => ['FICT-R005', 'FICT-R006'].includes(d.code) && d.severity === 'error',
    )
    assert.deepEqual(
      reports.map(d => d.code),
      active ? [input === '() => id' ? 'FICT-R005' : 'FICT-R006'] : [],
      input + body,
    )
    if (!active) assert.ok(result.code, JSON.stringify(result.diagnostics))
  }
  for (const input of ['() => 42', '() => id', 'id++', 'reactive(() => id++)']) {
    for (const expr of [
      'false && REQUEST',
      'true || REQUEST',
      '0 ?? REQUEST',
      'disabled ?? REQUEST',
      'true ? 0 : REQUEST',
      'disabled ? REQUEST : 0',
    ]) {
      check(input, `const data = ${expr}; return <p>{data}</p>`, false)
    }
    for (const expr of [
      'true && REQUEST',
      'false || REQUEST',
      'null ?? REQUEST',
      'props.enabled ? REQUEST : 0',
      'props.enabled && REQUEST',
    ]) {
      check(input, `const data = ${expr}; return <p>{data}</p>`, true)
    }
    if (input !== 'id++') check(input, 'if (disabled) return <p>{REQUEST}</p>; return <p/>', false)
  }
  check('id++', 'const data = flag || REQUEST; var flag = true; return <p>{data}</p>', true)
  check(
    'id++',
    'let on = false; on = globalThis.run; const data = on && REQUEST; return <p>{data}</p>',
    true,
  )
  check(
    'get',
    'const get = reactive(() => id++); false && api.read(get); return <p>{REQUEST}</p>',
    true,
  )
})

test('a known synchronous request getter cannot write its own dependencies', () => {
  const compile = (body, strictGuarantee) =>
    native.transformSync({
      filename: '/request-getter-effects.tsx',
      options: { dev: false, strictGuarantee },
      code: `import { $state, $store } from 'fict'
        import { reactive, createSignal } from 'fict/advanced'
        import { resource } from 'fict/plus'
        const api = resource(async (_, key) => key)
        const begin = api.read
        export function App(props) {
          let id = $state(1)
          const state = $store({ page: 1 }), value = createSignal(1)
          function next() { return ++id }
          ${body}
          return <p>{view.data}</p>
        }`,
    })
  for (const body of [
    'const view = api.read(reactive(() => id < 3 ? id++ : id))',
    'const view = api.read(reactive(() => id += 1))',
    'const view = api.read(reactive(() => next()))',
    'const view = begin(reactive(next))',
    'reactive(next); const view = api.read(next)',
    'const marked = reactive(next); const alias = marked; const view = begin(alias)',
    'const alias = next; reactive(alias); const view = api.read(next); api.read(alias)',
    'const get = () => id < 3 ? id++ : id; reactive(get); const view = api.read(get)',
    'const get = () => ++state.page; const alias = get; const marked = reactive(get); const view = begin(alias)',
    'const get = reactive(() => state.page++); const view = api.read(get); api.read(get)',
    'const view = api.read(reactive(() => value(value() + 1)))',
  ]) {
    for (const strict of [true, false]) {
      const result = compile(body, strict)
      const issues = result.diagnostics.filter(d => d.message.includes('resource getter'))
      assert.deepEqual(
        issues.map(d => d.code),
        ['FICT-R006'],
        body,
      )
      assert.equal(issues[0].severity, strict ? 'error' : 'warning')
      assert.equal(Boolean(result.code), !strict, body)
    }
  }
  for (const body of [
    'const view = api.read(reactive(() => { let key = id; return ++key }))',
    'const view = api.read(reactive(() => { const keys = [id]; keys.push(2); return keys }))',
    'const view = api.read(reactive(() => [id].map(x => x + 1)))',
    'const view = props.api.read(reactive(() => id++))',
    'reactive(next); const view = props.api.read(next)',
    'const other = () => id; reactive(next); const view = api.read(reactive(other))',
  ]) {
    const result = compile(body, true)
    assert.deepEqual(
      result.diagnostics.filter(d => d.severity === 'error'),
      [],
      body,
    )
    assert.ok(result.code, body)
  }
})

test('a resource argument that would replay writes requires an explicit snapshot', () => {
  const compile = (
    input,
    strictGuarantee,
    body = 'const view = api.read(INPUT); return <p>{view.data}</p>',
  ) =>
    native.transformSync({
      filename: '/request-writes.tsx',
      options: { dev: false, strictGuarantee },
      code: `import { $state, untrack } from 'fict'
        import { resource } from 'fict/plus'
        let calls=0;const key=value=>{calls++;return value}
        const api=resource(async(_,value)=>value)
        export function App(){let id=$state(1);${body.replace('INPUT', input)}}`,
    })
  for (const input of [
    'id++',
    '(calls++,id)',
    'key(id)',
    '(() => { calls++; return id })()',
    '{ nested: { value: key(id) } }',
    '{ [id]: ++calls }',
    '[id, ++calls]',
  ]) {
    for (const strict of [true, false]) {
      const result = compile(input, strict)
      const report = result.diagnostics.find(d => d.code === 'FICT-R006')
      assert.equal(report?.severity, strict ? 'error' : 'warning', input)
      assert.match(report.help, /untrack/, input)
      assert.equal(Boolean(result.code), !strict, input)
      if (!strict) assert.doesNotMatch(result.code, /__fictReadLive/, input)
    }
  }
  for (const [input, body] of [
    ['untrack(() => key(id))'],
    ['key(id)', 'return <button onClick={() => api.read(INPUT)} />'],
  ]) {
    const result = compile(input, true, body)
    assert.ok(result.code, JSON.stringify(result.diagnostics))
    assert.doesNotMatch(result.code, /__fictReadLive/)
  }
  for (const read of [
    'api["read"]',
    'api.read?.',
    'begin',
    'start',
    'api?.read',
    'api[index]',
    'api[`read`]',
  ]) {
    const result = compile(
      'id < 3 ? id++ : id',
      true,
      `const begin = api.read; const { read: start } = api; const index = 'read'
       const view = ${read}(INPUT); return <p>{view.data}</p>`,
    )
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
      read,
    )
    assert.ok(!result.code)
  }
})

// The argument, and the key of the request for an `id` and a flag.
const requestArguments = [
  ['id', id => id],
  ['id + 1', id => id + 1],
  ['`${id}/${on}`', (id, on) => `${id}/${on}`],
  ['on ? id : 0', (id, on) => (on ? id : 0)],
  ['none ?? id', id => id],
  ['-id', id => -id],
  ['letters[id]', id => 'abcd'[id]],
  ["row['k']", id => id * 7],
  ['row?.k', id => id * 7],
  ['settings.size', id => id * 3],
  ['label(id)', id => `#${id}`],
  ['String(id)', id => String(id)],
  ['id.toFixed(1)', id => id.toFixed(1)],
  ['current()', id => `now ${id}`],
  ['new Number(id).toFixed(2)', id => id.toFixed(2)],
  ['numbers.filter(n => n !== id)', id => [1, 2, 3].filter(n => n !== id)],
  ['[id, 1]', id => [id, 1]],
  ['[...numbers, id]', id => [1, 2, 3, id]],
  ['{ id }', id => ({ id })],
  ['{ id: label(id), on }', (id, on) => ({ id: `#${id}`, on })],
  ['{ ...row, id }', id => ({ k: id * 7, id })],
  ['{ ...settings }', id => ({ size: id * 3 })],
  ['{ [name]: id }', id => ({ field: id })],
  ['on ? { id } : null', (id, on) => (on ? { id } : null)],
  ['reactive(() => id * 2)', id => id * 2],
  // Other fields and arguments are read once, in the order of the source.
  ['{ id, at: tick() }', id => ({ id, at: 1 })],
  ['{ first: { at: tick() }, id: label(id) }', id => ({ first: { at: 2 }, id: `#${id}` })],
  ['{ id, first: untrack(() => id * 10 + tick()) }', id => ({ id, first: 13 })],
  ['tick()', () => 4],
  ['untrack(() => id)', () => 1],
]

for (const fineGrainedDom of [true, false]) {
  const backend = fineGrainedDom ? 'DOM' : 'VNode'
  test(`an earlier reactive mark follows the function across aliases in ${backend}`, async () => {
    const code = compileRequests(
      `const seen = []
       const api = resource({ suspense: false, fetch: async (_, key) => {
         seen.push(key)
         return key
       } })
       function App() {
         let id = $state(1)
         const get = () => id
         const alias = get
         reactive(alias)
         const data = api.read(get).data
         return <button onClick={() => id++}>{data}</button>
       }
       let host; export function mount(el) { host = el; return render(() => <App/>, el) }
       export function observe() { return [host.textContent, [...seen]] }`,
      fineGrainedDom,
    )
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'next' },
      ],
    })
    assert.deepEqual(
      trace.map(step => step.value),
      [
        ['1', [1]],
        ['2', [1, 2]],
      ],
    )
  })

  test(`plain function request data keeps its identity until refresh in ${backend}`, async () => {
    const code = compileRequests(
      `const seen = []
       function App() {
         let id = $state(1)
         const get = () => untrack(() => id)
         const api = resource(async (_, fn) => {
           seen.push(fn === get)
           return fn()
         })
         const view = api.read(get)
         return <main><button id="next" onClick={() => id++}/>
           <button id="refresh" onClick={() => view.refresh()}/>{view.data}</main>
       }
       let host; export function mount(el) { host = el; return render(() => <App/>, el) }
       export function observe() { return [host.textContent, [...seen]] }`,
      fineGrainedDom,
    )
    assert.doesNotMatch(code, /__fictReadLive/)
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'first' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'changed' },
        { kind: 'click', selector: '#refresh' },
        { kind: 'record', label: 'refresh' },
      ],
    })
    assert.deepEqual(
      trace.map(step => step.value),
      [
        ['1', [true]],
        ['1', [true]],
        ['2', [true, true]],
      ],
    )
  })

  test(`resource arguments preserve ordinary fields and evaluate safe helpers on demand in ${backend}`, async () => {
    const code = compileRequests(
      `const seen=[];let ticks=0;const token=()=>++ticks
       const api=resource({suspense:false,fetch:async(_,value)=>{
         const text=JSON.stringify(value);seen.push(text);return text
       }})
       function App(){
         let id=$state(1)
         function select(){return id * 3}
         const view=api.read({key:select(),first:token(),nested:{[id]:id+1},value:untrack(()=>id*2)})
         return <main><button id="next" onClick={()=>id++}/><button id="refresh" onClick={()=>view.refresh()}/>{view.data}</main>
       }
       let host;export function mount(el){host=el;return render(()=><App/>,el)}
       export function observe(){return [host.textContent,ticks,[...seen]]}`,
      fineGrainedDom,
    )
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'next' },
        { kind: 'click', selector: '#refresh' },
        { kind: 'record', label: 'refresh' },
      ],
    })
    const first = JSON.stringify({ key: 3, first: 1, nested: { 1: 2 }, value: 2 })
    const next = JSON.stringify({ key: 6, first: 1, nested: { 2: 3 }, value: 2 })
    assert.deepEqual(
      trace.map(step => step.value),
      [
        [first, 1, [first]],
        [next, 1, [first, next]],
        [next, 1, [first, next, next]],
      ],
    )
  })

  for (const place of ['setup', 'a hook'])
    test(`requests of ${place} follow every value that their argument reads in ${backend}`, async () => {
      const values = `let id=$state(1),on=$state(false),none=$state(null);const row={k:id*7},settings=$store({size:3});
        const current=()=>'now '+id;change=(nextId,nextOn)=>{id=nextId;on=nextOn;settings.size=nextId*3};`
      const reads = requestArguments.map(([argument]) => `load.read(${argument})`)
      const names = reads.map((_, index) => `r${index}`)
      const setup = reads.map((read, index) => `const ${names[index]}=${read}`).join('\n')
      const code = compileRequests(
        `let ticks=0;const tick=()=>++ticks,label=value=>'#'+value;
        const letters=['a','b','c','d'],numbers=[1,2,3],name='field';let change;
        const load=resource(async(_,key)=>JSON.stringify(key));
        ${place === 'setup' ? '' : `function useRequests(){${values}\n${setup}\nreturn {${names}}}`}
        function App(){${place === 'setup' ? `${values}\n${setup}` : `const {${names}}=useRequests()`}
          return <ol>{[${names.map(name => `${name}.data`)}].join('\\n')}</ol>}
        let host;export function mount(el){host=el;return render(()=><main><button id="b" onClick={()=>change(2,true)}/>
          <button id="c" onClick={()=>change(3,false)}/><App/></main>,el)}
        export function observe(){return [host.querySelector('ol').textContent.split('\\n'),ticks]}`,
        fineGrainedDom,
      )
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'first' },
          { kind: 'click', selector: '#b' },
          { kind: 'record', label: 'second' },
          { kind: 'click', selector: '#c' },
          { kind: 'record', label: 'third' },
        ],
      })
      const expected = [
        [1, false],
        [2, true],
        [3, false],
      ]
      for (const [step, values] of expected.entries()) {
        const [keys, ticks] = trace[step].value
        for (const [index, [argument, key]] of requestArguments.entries())
          assert.equal(keys[index], JSON.stringify(key(...values)), `${argument} for ${values}`)
        assert.equal(ticks, 4)
      }
    })
}

// Where a component takes the resource from: code of the module, of the setup, and its name there.
const requestSources = {
  module: ['', '', 'users'],
  object: ['const api = { users };', '', 'api.users'],
  'inline object': ['const api = { users: resource(fetchUser) };', '', 'api.users'],
  map: ["const all = new Map([['users', users]]);", '', "all.get('users')"],
  function: ['const getUsers = () => users;', '', 'getUsers()'],
  factory: ['const create = () => resource(fetchUser); const made = create();', '', 'made'],
  class: ['class Api { users = users } const api = new Api();', '', 'api.users'],
  setup: ['', 'const own = users;', 'own'],
  context: ['const Api = createContext({ users });', 'const api = useContext(Api);', 'api.users'],
  'part of a context': [
    'const Api = createContext({ users });',
    'const { users: own } = useContext(Api);',
    'own',
  ],
  hook: ['const useApi = () => ({ users });', 'const { users: own } = useApi();', 'own'],
  prop: ['', '', 'props.users'],
}
const requestUses = {
  JSX: read => `return <p>{${read}.data}</p>`,
  constant: read => `const user = ${read}; return <p>{user.data}</p>`,
  member: read => `const name = ${read}.data; return <p>{name}</p>`,
  pattern: read => `const { data, loading } = ${read}; return <p>{loading ? '' : data}</p>`,
  'early return': read =>
    `const user = ${read}; if (user.loading) return <i/>; return <p>{user.data}</p>`,
  'early return on a member': read =>
    `const { data, loading } = ${read}; if (loading) return <i/>; return <p>{data}</p>`,
  object: read =>
    `const page = { user: ${read} }; if (page.user.loading) return <i/>; return <p>{page.user.data}</p>`,
}

const requestCacheModes = Object.entries({
  memory: { mode: 'memory' },
  none: { mode: 'none' },
  'zero TTL': { ttlMs: 0 },
})

for (const fineGrainedDom of [true, false])
  for (const [mode, cache] of requestCacheModes)
    test(`requests follow their argument wherever the resource comes from: ${mode} cache, ${
      fineGrainedDom ? 'DOM' : 'VNode'
    }`, async () => {
      const inputs = ['id', "{ id: 'v' + id }", 'reactive(() => id)']
      const cases = Object.values(requestUses).flatMap(use => inputs.map(input => [use, input]))
      for (const [source, [module, setup, name]] of Object.entries(requestSources)) {
        const components = cases.map(
          (
            [use, input],
            index,
          ) => `function Case${index}(props){let id=$state(1);changes.push(()=>id++);
            ${setup} ${use(`${name}.read(${input})`)}}`,
        )
        const code = compileRequests(
          `let requests=0;const changes=[];const fetchUser=async(_,key)=>{
            if(++requests>500)await new Promise(()=>{});return JSON.stringify(key)};
          const users=resource({fetch:fetchUser,cache:${JSON.stringify(cache)}});${module}
          ${components.join('\n')}
          function App(){return <main><button onClick={()=>changes.forEach(change=>change())}/>
            ${cases.map((_, index) => `<section><Case${index} users={users}/></section>`).join('')}</main>}
          let host;export function mount(el){host=el;return render(()=><App/>,el)}
          export function observe(){return [[...host.querySelectorAll('section')].map(section=>section.textContent),requests]}`,
          fineGrainedDom,
        )
        const trace = await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'record', label: 'first' },
            { kind: 'click', selector: 'button' },
            { kind: 'record', label: 'second' },
          ],
        })
        for (const [step, { value }] of trace.entries()) {
          const [texts, requests] = value
          const id = step + 1
          for (const [index, [use, input]] of cases.entries())
            assert.equal(
              texts[index],
              JSON.stringify(input.startsWith('{') ? { id: `v${id}` } : id),
              `${source}: ${use(`${name}.read(${input})`)}`,
            )
          // Two different keys, which the cases share only when the cache keeps them.
          assert.ok(
            requests <= id * (mode === 'memory' ? 2 : cases.length * 2),
            `${requests} requests`,
          )
        }
      }
    })

test('a getter that the request gets stays as it is, so that older runtimes can call it', () => {
  const code = compileRequests(`const load=resource(async(_,id)=>id);
    export function App(){let id=$state(1);const user=load.read(reactive(()=>id));return <p onClick={()=>id++}>{user.data}</p>}`)
  assert.match(code, /load\.read\([^;]*reactive\)?\(\(\) => id\(\)\)\);/)
  assert.doesNotMatch(code, /__fictReadLive/)
})

// `READ` is a request for the current id, and its data is a text.
const requestPlaces = {
  text: '<p>{READ.data}</p>',
  'text between others': '<p>a{READ.data}b</p>',
  'a fragment': '<>{READ.data}</>',
  'a template': '<p>{`${READ.data}`}</p>',
  'a call': '<p>{String(READ.data)}</p>',
  'a fallback': "<p>{READ.data ?? ''}</p>",
  'a choice of texts': "<p>{READ.loading ? '' : READ.data}</p>",
  'a choice of elements': '<div>{READ.loading ? <i/> : <b>{READ.data}</b>}</div>',
  'an element': '<div>{READ.data && <b>{READ.data}</b>}</div>',
  'a list': '<div>{[READ.data].map(text => <b>{text}</b>)}</div>',
  'a list with keys': '<ul>{READ.data?.split().map(text => <li key={text}>{text}</li>)}</ul>',
  'an array': "<p>{[READ.data, '']}</p>",
  'spread children': '<p {...{ children: READ.data }}/>',
  'component children': '<Box>{READ.data}</Box>',
  'an element for a component': '<Box><i>{READ.data}</i></Box>',
  'a function for a component': '<Call>{() => READ.data}</Call>',
  'a component prop': '<Text value={READ.data}/>',
  'a request as a prop': '<Show request={READ}/>',
  'a local function': '<p>{current().data}</p>',
}

for (const fineGrainedDom of [true, false])
  for (const suspense of [false, true])
    for (const [mode, cache] of requestCacheModes)
      test(`JSX keeps a request that it reads until the next value: ${mode} cache, suspense ${suspense}, ${
        fineGrainedDom ? 'DOM' : 'VNode'
      }`, async () => {
        const names = Object.keys(requestPlaces)
        const components = names.map((name, index) => {
          const read = `load.read({place:${index},id:props.id})`
          return `function Place${index}(props){const current=()=>${read};return ${requestPlaces[name].replaceAll('READ', read)}}`
        })
        const sections = names.map(
          (_, index) =>
            `<section><Suspense fallback="…"><Place${index} id={id}/></Suspense></section>`,
        )
        const code = compileRequests(
          `const requests={};const load=resource({suspense:${suspense},cache:${JSON.stringify(cache)},fetch:async(_,{place,id})=>{
            const key=place+':'+id;requests[key]=(requests[key]??0)+1
            if(requests[key]>9)await new Promise(()=>{});return 'v'+id}});
          function Box(props){return <p>{props.children}</p>} function Text(props){return <p>{props.value}</p>}
          function Call(props){return <p>{props.children()}</p>} function Show({request}){return <p>{request.data}</p>}
          ${components.join('\n')}
          function App(){let id=$state(1);return <main><button onClick={()=>id++}/>${sections.join('')}</main>}
          export const wait=()=>new Promise(resolve=>setTimeout(resolve,0));
          let host;export function mount(el){host=el;return render(()=><App/>,el)}
          export function observe(){return [[...host.querySelectorAll('section')].map(section=>section.textContent),requests]}`,
          fineGrainedDom,
        )
        const wait = { kind: 'call', exportName: 'wait', await: true }
        const next = [{ kind: 'click', selector: 'button' }, ...Array(3).fill(wait)]
        const trace = await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            ...next.slice(1),
            { kind: 'record', label: 'first' },
            ...next,
            { kind: 'record', label: 'second' },
            ...next,
            { kind: 'record', label: 'third' },
          ],
        })
        for (const [step, { value }] of trace.entries()) {
          const [texts, requests] = value
          const text = `v${step + 1}`
          for (const [index, name] of names.entries()) {
            assert.equal(texts[index], name === 'text between others' ? `a${text}b` : text, name)
            const count = requests[`${index}:${step + 1}`]
            assert.ok(mode === 'memory' ? count === 1 : count <= 2, `${name}: ${count} requests`)
          }
        }
      })
