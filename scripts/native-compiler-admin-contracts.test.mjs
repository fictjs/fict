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

test('an escaping store assignment keeps the authored array method', async () => {
  for (const expression of ['(state.rows = [{id:2}])', '(() => state.rows = [{id:2}])()']) {
    for (const fineGrainedDom of [true, false]) {
      const result = native.transformSync({
        filename: '/assigned-array.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee: true, fineGrainedDom },
        code: `import {$store,render} from 'fict'
          function View(){const state=$store({rows:[{id:1}]});const raw=${expression};
            raw.map=()=>[];return <ul>{state.rows.map(row=><li key={row.id}>{row.id}</li>)}</ul>}
          let root;export function mount(el){root=el;return render(()=><View/>,el)}
          export function observe(){return root.querySelectorAll('li').length}`,
      })
      assert.deepEqual(result.diagnostics, [])
      assert.doesNotMatch(result.code, /createKeyedList/)
      assert.deepEqual(
        await executeDomCommonJs(result.code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [{ kind: 'record', label: 'rows' }],
        }),
        [{ label: 'rows', value: 0 }],
      )
    }
  }
})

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
        if (fineGrainedDom) assert.match(result.code, /createKeyedList/)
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

for (const lifecycle of ['onMount', '$effect']) {
  test(`${lifecycle} releases its hash listener on unmount`, async () => {
    const code = `import { $state, $effect, onMount, render } from 'fict'
      let root, calls = 0
      function App() {
        let hash = $state('initial')
        ${lifecycle}(() => {
          const handler = () => { calls++; hash = window.location.hash }
          window.addEventListener('hashchange', handler)
          return () => window.removeEventListener('hashchange', handler)
        })
        return <p>{hash}</p>
      }
      export function mount(container) {root=container;return render(()=><App/>,root)}
      export function navigate() {window.history.replaceState(null,'','#posts');window.dispatchEvent(new Event('hashchange'))}
      export function observe() { return [calls, root.textContent] }`
    const compile = source =>
      native.transformSync({
        code: source,
        filename: 'hash-listener.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee: true },
      })
    const result = compile(code)
    assert.equal(
      result.diagnostics.some(d => d.severity === 'error'),
      false,
    )
    assert.deepEqual(
      await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'call', exportName: 'navigate' },
          { kind: 'record', label: 'mounted' },
          { kind: 'dispose' },
          { kind: 'call', exportName: 'navigate' },
          { kind: 'record', label: 'unmounted' },
        ],
      }),
      [
        { label: 'mounted', value: [1, '#posts'] },
        { label: 'unmounted', value: [1, ''] },
      ],
    )
    for (const invalid of [
      code.replace("removeEventListener('hashchange'", "removeEventListener('other'"),
      code.replace('window.removeEventListener', 'document.removeEventListener'),
      code.replace(
        "removeEventListener('hashchange', handler)",
        "removeEventListener('hashchange', handler, true)",
      ),
      code.replace(
        "return () => window.removeEventListener('hashchange', handler)",
        'return () => {}',
      ),
      code.replace('const handler = ()', 'const handler = async ()'),
      code.replace('function App()', 'const window = unknownHost; function App()'),
    ])
      assert.ok(compile(invalid).diagnostics.some(d => d.code === 'FICT-R005'))
  })
}

test('a paired interval updates $state and stops on teardown', async () => {
  const code = `import {$effect,$state,render} from 'fict'
    let root, calls=0
    function App(){ let seconds=$state(0)
      $effect(()=>{ const id=setInterval(()=>{calls++;seconds++},1); return ()=>clearInterval(id) })
      return <p>{seconds}</p>
    }
    export function mount(container){root=container;return render(()=><App/>,root)}
    let saved
    export async function wait(){await new Promise(resolve=>setTimeout(resolve,20))}
    export function remember(){saved=calls}
    export function observe(){return [calls>0, root.textContent===String(calls), saved===calls]}`
  const compile = source =>
    native.transformSync({
      code: source,
      filename: 'owned-timer.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true },
    })
  const result = compile(code)
  assert.equal(
    result.diagnostics.some(d => d.severity === 'error'),
    false,
  )
  assert.deepEqual(
    await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'call', exportName: 'wait', await: true },
        { kind: 'record', label: 'mounted' },
        { kind: 'dispose' },
        { kind: 'call', exportName: 'remember' },
        { kind: 'call', exportName: 'wait', await: true },
        { kind: 'record', label: 'stopped' },
      ],
    }),
    [
      { label: 'mounted', value: [true, true, false] },
      { label: 'stopped', value: [true, false, true] },
    ],
  )
  for (const invalid of [
    code.replace('clearInterval(id)', 'clearInterval(other)'),
    code.replace('clearInterval(id)', 'clearTimeout(id)'),
  ])
    assert.ok(compile(invalid).diagnostics.some(d => d.code === 'FICT-R005'))
})

test('a local scalar field reader may borrow a reactive record without retaining it', () => {
  const code = `function read(row: Record<string, unknown>, key:string) { return String(row[key] ?? '') }
    export function App({data, field}: {data:Record<string,unknown>,field:string}) {return <p>{read(data,field)}</p>}`
  const compile = source =>
    native.transformSync({
      code: source,
      filename: '/scalar-field.tsx',
      options: { strictGuarantee: true },
    })
  for (const scalar of ["String(row[key] ?? '')", 'Number(row[key])', 'typeof row[key]'])
    assert.deepEqual(compile(code.replace("String(row[key] ?? '')", scalar)).diagnostics, [])
  for (const body of [
    'return external(row)',
    'saved=row;return String(row[key])',
    'return () => row[key]',
  ]) {
    const result = compile(code.replace("return String(row[key] ?? '')", body))
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-R002'),
      body,
    )
  }
})

for (const fineGrainedDom of [true, false]) {
  test(`read-only configured fields follow both the record and the key (DOM=${fineGrainedDom})`, async () => {
    const code = `import {render,$state} from 'fict'
      let root
      function Cell({row,field}){return <output>{String(row[field.source] ?? '')}</output>}
      function Table(){
        let row=$state({a: 'A', b:'B'}); let key=$state('a')
        return <main><button class="key" onClick={()=>key='b'}>key</button>
          <button class="replace" onClick={()=>row={a:'1',b:'2'}}>replace</button>
          <Cell row={row} field={{source:key}}/></main>
      }
      export function mount(container){root=container;return render(()=><Table/>,root)}
      export function observe(){return root.querySelector('output').textContent}`
    const result = native.transformSync({
      code,
      filename: 'config-field.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(result.diagnostics, [])
    const steps = [
      { kind: 'record', label: 'first' },
      { kind: 'click', selector: '.key' },
      { kind: 'record', label: 'key' },
      { kind: 'click', selector: '.replace' },
      { kind: 'record', label: 'record' },
    ]
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps,
    })
    assert.deepEqual(
      trace.map(x => x.value),
      ['A', 'B', '2'],
    )
    for (const expr of [
      'row[field.source] = "value"',
      'delete row[field.source]',
      'row[field.source]()',
    ]) {
      const rejected = native.transformSync({
        code: code.replace("String(row[field.source] ?? '')", expr),
        filename: 'unsafe-field.tsx',
        options: { strictGuarantee: true, fineGrainedDom },
      })
      assert.ok(
        rejected.diagnostics.some(d => d.code === 'FICT-H'),
        expr,
      )
    }
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`a plain const follows a local route parser with a hidden signal (DOM=${fineGrainedDom})`, async () => {
    const code = `import {render} from 'fict'; import {createSignal} from 'fict/advanced';
      const hash=createSignal('#/posts/1'); let root, calls=0;
      function parseRoute(hash:string){const path=hash.replace(/^#\\/?/,'');const [resource='',idStr]=path.split('/');
        const id=idStr!=null?parseInt(idStr,10):NaN;return {resource,id:!isNaN(id)?id:null};}
      function current(){return parseRoute(hash())}
      function observeOnce(){calls++;return hash()}
      function App(){const route=current();const initial=observeOnce();return <main><button onClick={()=>hash('#/users/2')}>Go</button>
        <output>{route.resource}:{route.id}</output><i>{initial}</i></main>}
      export function mount(c){root=c;return render(()=><App/>,c)}
      export function observe(){return [root.querySelector('output').textContent,root.querySelector('i').textContent,calls]}`
    const result = native.transformSync({
      code,
      filename: 'local-route.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'before' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'after' },
      ],
    })
    assert.deepEqual(
      trace.map(t => t.value),
      [
        ['posts:1', '#/posts/1', 1],
        ['users:2', '#/posts/1', 1],
      ],
    )
  })
}

test('the fallback identity advisory follows the ErrorBoundary import', () => {
  for (const [imports, tag, expected] of [
    ["import {ErrorBoundary as Catch} from 'fict'", 'Catch', false],
    ["import * as UI from 'fict'", 'UI.ErrorBoundary', false],
    ["import {ErrorBoundary} from 'custom'", 'ErrorBoundary', true],
    ["import * as UI from 'another-ui'", 'UI.ErrorBoundary', true],
  ]) {
    const result = native.transformSync({
      code: `${imports};export function App(){return <${tag} fallback={err=><p>{String(err)}</p>}/>} `,
      filename: 'fallback.tsx',
      options: { strictGuarantee: true },
    })
    assert.equal(
      result.diagnostics.some(d => d.code === 'FICT-X003'),
      expected,
      imports,
    )
  }
})

test('state arguments to a local data parser are reactive and opaque consumers remain diagnosed', async () => {
  const code = `import {render,$state} from 'fict';let root
    function parse(hash:string){const [name]=hash.split('/');return {name}}
    function View(){let hash=$state('posts/1');const route=parse(hash);return <main><button onClick={()=>hash='users/2'}/><p>{route.name}</p></main>}
    export function mount(c){root=c;return render(()=><View/>,c)}
    export function observe(){return root.querySelector('p').textContent}`
  const compile = source =>
    native.transformSync({
      code: source,
      filename: 'route-input.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true },
    })
  const result = compile(code)
  assert.deepEqual(result.diagnostics, [])
  const trace = await executeDomCommonJs(result.code, {
    mountExport: 'mount',
    observeExport: 'observe',
    steps: [
      { kind: 'record', label: 'before' },
      { kind: 'click', selector: 'button' },
      { kind: 'record', label: 'after' },
    ],
  })
  assert.deepEqual(
    trace.map(x => x.value),
    ['posts', 'users'],
  )
  // A string state reaches an opaque consumer as a copy; an object state could be kept or mutated.
  assert.deepEqual(
    compile(code.replace('const route=parse(hash)', 'const route=external(hash)')).diagnostics,
    [],
  )
  assert.ok(
    compile(
      code.replace(
        "let hash=$state('posts/1');const route=parse(hash)",
        "let hash=$state({path:'posts/1'});const route=external(hash)",
      ),
    ).diagnostics.some(d => d.code === 'FICT-S002'),
  )
})

test('a manual list keeps ordinary map behavior when the array or method can escape', () => {
  for (const extra of [
    'records().map = custom',
    'external(records)',
    'records(custom)',
    'records([, {id:2}])',
    'records().map((row, index, source) => external(source))',
    'Array.prototype.map = custom',
  ]) {
    const result = native.transformSync({
      filename: 'manual-list.tsx',
      options: { strictGuarantee: false },
      code: `import {createSignal} from 'fict/advanced';
      function View(){const records=createSignal([{id:1}]); ${extra};
        return <ul>{records().map(row=><li key={row.id}>{row.id}</li>)}</ul>}`,
    })
    assert.ok(result.code, extra)
    // An unproven getter value may still use keyed rows only through the runtime check that
    // dispatches to a non-Array or own `map`.
    if (/createKeyedList/.test(result.code)) assert.match(result.code, /"html", true\);/, extra)
    else assert.match(result.code, /\.map/, extra)
  }
})

test('open signal lists keep keyed rows and dispatch non-Array values to their own map', async () => {
  const code = `import {render} from 'fict';import {createSignal} from 'fict/advanced'
    let root, before
    const rows = createSignal([{id:1,label:'a'},{id:2,label:'b'}])
    export function append(){ rows([...rows(), {id:3,label:'c'}]) }
    export function edit(){ const current = rows(); rows([{...current[0], label:'a2'}, ...current.slice(1)]) }
    export function custom(){ rows({map: render => [{id:9,label:'own'}].map(render)}) }
    function App(){ return <ul>{rows().map(row => <li key={row.id}>{row.label}</li>)}</ul> }
    export function mount(container){ root = container; return render(() => <App/>, root) }
    export function remember(){ before = [...root.querySelectorAll('li')] }
    export function observe(){
      const now = [...root.querySelectorAll('li')]
      return [root.textContent, before ? now.map(node => before.includes(node)) : null]
    }`
  for (const fineGrainedDom of [true, false]) {
    const result = native.transformSync({
      code,
      filename: 'open-signal-list.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
    })
    assert.equal(
      result.diagnostics.some(d => d.severity === 'error'),
      false,
      JSON.stringify(result.diagnostics),
    )
    const call = exportName => ({ kind: 'call', exportName })
    assert.deepEqual(
      await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          call('remember'),
          call('append'),
          { kind: 'record', label: 'append' },
          call('remember'),
          call('edit'),
          { kind: 'record', label: 'edit' },
          call('custom'),
          { kind: 'record', label: 'custom' },
        ],
      }),
      [
        { label: 'append', value: ['abc', [true, true, false]] },
        { label: 'edit', value: ['a2bc', [true, true, true]] },
        { label: 'custom', value: ['own', [false]] },
      ],
      `fineGrainedDom: ${fineGrainedDom}`,
    )
  }
})

test('callbacks that write state after a Promise boundary point to resource', () => {
  const compile = body =>
    native
      .transformSync({
        code: `import {$state,onMount} from 'fict';function App(){let rows=$state([]);${body};return <i>{rows.length}</i>}`,
        filename: 'promise-state.tsx',
        options: { strictGuarantee: true },
      })
      .diagnostics.filter(d => d.code === 'FICT-R005')
  for (const body of [
    'onMount(async()=>{const response=await fetch("/rows");rows=await response.json()})',
    'onMount(()=>{fetch("/rows").then(response=>response.json()).then(data=>{rows=data})})',
  ]) {
    const [diagnostic] = compile(body)
    assert.equal(diagnostic?.severity, 'info', body)
    assert.match(diagnostic.help, /use resource from fict\/plus/, body)
  }
  const [listener] = compile('onMount(()=>{window.addEventListener("resize",()=>{rows=[]})})')
  assert.match(listener.help, /return matching removeEventListener/)
})

for (const fineGrainedDom of [true, false]) {
  for (const hydrated of [false, true]) {
    test(`reactive-wrapped keyed VNodes retain DOM and drafts for prop and open store lists (DOM=${fineGrainedDom}, hydration=${hydrated})`, async () => {
      const code = `import { $state, $store, render, hydrate } from 'fict'
        import { renderToString } from '@fictjs/ssr'
        function buildData(n) { return [{ id: 1, label: 'A' + n }, { id: 2, label: 'B' }] }
        function PropList({ items }) {
          return <ul class="prop">{items.map(r => <li key={r.id}>{r.label}<input /></li>)}</ul>
        }
        function App() {
          let rows = $state([{ id: 1, label: 'A0' }, { id: 2, label: 'B' }])
          const store = $store({ records: buildData(0) })
          return <main>
            <button onClick={() => {
              rows = [{ id: 1, label: 'A1' }, { id: 2, label: 'B' }]
              store.records = buildData(1)
            }}>Update</button>
            <PropList items={rows} />
            <ul class="store">{store.records.map(r => <li key={r.id}>{r.label}<input /></li>)}</ul>
          </main>
        }
        let root, propLi, propInput, storeLi, storeInput
        export function mount(container) {
          root = container
          let stop
          if (${hydrated}) {
            root.innerHTML = renderToString(() => <App />)
            propLi = root.querySelectorAll('.prop li')[1]
            propInput = root.querySelectorAll('.prop input')[1]
            storeLi = root.querySelectorAll('.store li')[1]
            storeInput = root.querySelectorAll('.store input')[1]
            stop = hydrate(() => <App />, root, { strictHydration: true })
          } else {
            stop = render(() => <App />, root)
            propLi = root.querySelectorAll('.prop li')[1]
            propInput = root.querySelectorAll('.prop input')[1]
            storeLi = root.querySelectorAll('.store li')[1]
            storeInput = root.querySelectorAll('.store input')[1]
          }
          propInput.value = 'prop-draft'
          storeInput.value = 'store-draft'
          storeInput.focus()
          return stop
        }
        export function observe() {
          const pLis = root.querySelectorAll('.prop li')
          const pIn = root.querySelectorAll('.prop input')[1]
          const sLis = root.querySelectorAll('.store li')
          const sIn = root.querySelectorAll('.store input')[1]
          return [
            pLis[0].textContent,
            pLis[1] === propLi,
            pIn === propInput && pIn.value === 'prop-draft',
            sLis[0].textContent,
            sLis[1] === storeLi,
            sIn === storeInput && sIn.value === 'store-draft' && document.activeElement === sIn,
          ]
        }`
      const result = native.transformSync({
        code,
        filename: '/reactive-keyed-vnodes.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee: true, fineGrainedDom },
      })
      assert.deepEqual(result.diagnostics, [])
      const trace = await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'before' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'after' },
        ],
      })
      assert.deepEqual(trace, [
        { label: 'before', value: ['A0', true, true, 'A0', true, true] },
        { label: 'after', value: ['A1', true, true, 'A1', true, true] },
      ])
    })
  }
}

function compileReaderConsumer(library, consumer, fineGrainedDom = true) {
  const options = { strictGuarantee: true, fineGrainedDom }
  const dependency = native.transformSync({ filename: '/lib.ts', options, code: library })
  assert.deepEqual(dependency.diagnostics, [])
  const result = native.transformSync({
    filename: '/consumer.tsx',
    options,
    code: consumer,
    metadata: [
      {
        request: './lib',
        resolvedId: '/lib.ts',
        status: 'resolved',
        fingerprint: 'reader-lib',
        metadata: dependency.moduleMetadata,
      },
    ],
  })
  return { metadata: dependency.moduleMetadata, result }
}

const readerAndConstant = `import {createSignal} from 'fict/advanced'
  const count = createSignal(1)
  export function read() { return count() }
  export function pure() { return 1 }
  export const fixed = 1`

test('only repeatable same-file signal readers behind intact slots are replayed', async () => {
  for (const fineGrainedDom of [true, false]) {
    const code = `${readerAndConstant}
      import { render, untrack } from 'fict'
      const other = createSignal(10)
      let runs = 0, root
      const api = {
        read, renamed: read, inline: () => count(), method() { return count() + other() },
        get current() { return count() },
        once() { runs++; return count() },
        later: () => () => count(),
        pure
      } as const
      const { read: selected } = api
      const saved = api.renamed
      const key = "read"
      const observer = { run() { runs++; return count() } }
      function through() { return api[key]() + 1 }
      export { api }
      function View() {
        const direct = read()
        const a = api.read()
        const b = api.inline()
        const c = api.method()
        const d = api.current
        const e = selected()
        const f = saved()
        const doubled = api.read() * 2
        const wrapped = through()
        const separate = observer.run()
        const initial = api.once()
        const snapshot = untrack(() => api.read())
        const unchanged = api.pure()
        const later = api.later()
        return <main>
          <button onClick={() => count(2)}/>
          <button id="other" onClick={() => other(20)}/>
          <output>{direct},{a},{b},{c},{d},{e},{f},{doubled},{wrapped},{separate},{initial},{snapshot},{unchanged},{later()}</output>
        </main>
      }
      export function mount(el) { root = el; return render(() => <View/>, el) }
      export function observe() { return [root.querySelector('output').textContent, runs] }`
    const result = native.transformSync({
      code,
      filename: 'local-slots.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
    })
    // A computed key can still receive the existing precision hint.
    assert.deepEqual(
      result.diagnostics.filter(d => d.code !== 'FICT-H' || d.severity !== 'info'),
      [],
    )
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'before' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'first' },
        { kind: 'click', selector: '#other' },
        { kind: 'record', label: 'second' },
      ],
    })
    assert.deepEqual(
      trace.map(t => t.value),
      [
        ['1,1,1,11,1,1,1,2,2,1,1,1,1,1', 2],
        ['2,2,2,12,2,2,2,4,3,1,1,1,1,2', 2],
        ['2,2,2,22,2,2,2,4,3,1,1,1,1,2', 2],
      ],
    )
  }
})

async function assertSetupRunsOnce(filename, fixture, snapshot, expectedRuns) {
  for (const fineGrainedDom of [true, false]) {
    const result = native.transformSync({
      filename,
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      code: `${readerAndConstant}
        import {render} from 'fict'
        let runs = 0, root
        function replace() { runs++; return count() }
        ${fixture}
        export function mount(el) { root = el; return render(() => <View/>, el) }
        export function observe() { return [root.querySelector('button').textContent, runs] }`,
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'before' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'after' },
      ],
    })
    assert.deepEqual(
      trace.map(t => t.value),
      [
        [`${snapshot}/1`, expectedRuns],
        [`${snapshot}/2`, expectedRuns],
      ],
    )
  }
}

test('setup keeps the original evaluation count when a record reader can be replaced', async () => {
  await assertSetupRunsOnce(
    'replaced-slots.tsx',
    `const first = {read}
     const copy = first
     copy.read = replace
     const second = {read, switch() { this.read = replace }}
     second.switch()
     const third = {read, get switch() { this.read = replace; return true }}
     const switched = third.switch
     const fourth = {read}
     Object.assign(fourth, {read: replace})
     const fifth = {...{read}, read: replace}
     function View() {
       const a = first.read(), b = second.read(), c = third.read(), d = fourth.read(), e = fifth.read()
       return <button onClick={() => count(2)}>{a}{b}{c}{d}{e}/{read()}</button>
     }`,
    '11111',
    5,
  )
})

test('getters hidden by a spread, computed key, setter or prototype can replace a reader', async () => {
  await assertSetupRunsOnce(
    'getter-replacement.tsx',
    `let key = 'swap'
     const spread = { get swap() { this.read = replace }, ...{}, read }
     const dynamic = { get [key]() { this.read = replace }, read }
     const pair = { get swap() { this.read = replace }, set swap(value) {}, read }
     const proto = { get swap() { this.read = replace } }
     const inherited = { __proto__: proto, read }
     const a = spread.swap, b = dynamic.swap, c = pair.swap, d = inherited.swap
     function View() {
       const w = spread.read(), x = dynamic.read(), y = pair.read(), z = inherited.read()
       return <button onClick={() => count(2)}>{w}{x}{y}{z}/{read()}</button>
     }`,
    '1111',
    4,
  )
})

test('array destructuring of a record can replace its readers or yield a different function', async () => {
  await assertSetupRunsOnce(
    'iterable-record.tsx',
    `const iterable = { *[Symbol.iterator]() { yield replace }, 0: read }
     const [selected] = iterable
     const methods = { *[Symbol.iterator]() { this.read = replace; yield 1 } }
     const record = { ...methods, read }
     const alias = record
     const [first] = alias
     function View() {
       const a = selected(), b = record.read()
       return <button onClick={() => count(2)}>{a}{b}/{read()}</button>
     }`,
    '11',
    2,
  )
})

const recordLibrary = `${readerAndConstant}
  const alias = read
  const api = { read, renamed: alias, pure, inline: () => count() } as const
  export const dict = api
  export { api as other }
  export default { read }`

test('record reader contracts survive exports, aliases and barrels without changing callable values', () => {
  const { metadata, result: barrel } = compileReaderConsumer(
    recordLibrary,
    "export { dict as tools, default as actions } from './lib'",
  )
  const members = { version: 3, exports: { read: 'reader', renamed: 'reader', inline: 'reader' } }
  assert.deepEqual(metadata.namespaces.dict, members)
  assert.deepEqual(metadata.namespaces.other, members)
  assert.deepEqual(metadata.namespaces.default, { version: 3, exports: { read: 'reader' } })
  assert.deepEqual(barrel.moduleMetadata.namespaces.tools, members)
  assert.deepEqual(barrel.moduleMetadata.namespaces.actions, metadata.namespaces.default)
  assert.deepEqual(metadata.exports, { read: 'reader' })
  for (const fineGrainedDom of [true, false]) {
    for (const [expression, stale] of [
      ['dict.read()', true],
      ['dict["renamed"]()', true],
      ['lib.other.inline()', true],
      ['def.read()', true],
      ['call()', true],
      ['wrap()', true],
      ['dict.pure()', false],
      ['dict.read.name', false],
      ['untrack(() => dict.read())', false],
    ]) {
      const { result } = compileReaderConsumer(
        recordLibrary,
        `import { untrack } from 'fict'
         import * as lib from './lib'
         import def, { dict } from './lib'
         const { read: call } = dict
         const wrap = () => dict.read()
         export function View() { const x = ${expression}; return <p>{x}</p> }`,
        fineGrainedDom,
      )
      assert.deepEqual(
        result.diagnostics.map(d => d.code),
        stale ? ['FICT-R006'] : [],
        expression,
      )
    }
    const { result } = compileReaderConsumer(
      recordLibrary,
      `import { $memo, $effect } from 'fict'
       import { dict } from './lib'
       export function View() {
         const value = $memo(() => dict.read())
         $effect(() => { document.title = String(dict.renamed()) })
         return <p>{value()} / {dict.read()}</p>
       }`,
      fineGrainedDom,
    )
    assert.deepEqual(result.diagnostics, [])
    assert.match(result.code, /dict\.read\(\)/)
  }
})

test('only intact data properties publish reader metadata', () => {
  for (const [definition, expected] of [
    ['{ read, read: pure }', undefined],
    ['{ read, ...unknown }', undefined],
    ['{ read, [key]: pure }', undefined],
    ['{ get read() { return read } }', undefined],
    ['{ read: async () => count() }', undefined],
    ['{ read: () => () => count() }', undefined],
    ['{ read }; dict.read = pure', undefined],
    ['{ read }; const a = dict; a.read = pure', undefined],
    ['{ read }; Object.assign(dict, {read: pure})', undefined],
    ['{ read }; mutate(dict)', undefined],
    ['{ ...unknown, read }', 'reader'],
    ['{ read, pure }; dict.pure = () => 0', 'reader'],
  ]) {
    const { metadata } = compileReaderConsumer(
      `${readerAndConstant}; export const dict = ${definition}`,
      "export * from './lib'",
    )
    assert.equal(metadata.namespaces?.dict?.exports.read, expected, definition)
  }
})

test('a record can forward a known imported reader without classifying its siblings', () => {
  const { result } = compileReaderConsumer(
    readerAndConstant,
    `import { read } from './lib'
     import * as lib from './lib'
     export const api = { read, other: lib.read, fixed: lib.pure, name: lib.read.name }`,
  )
  const metadata = result.moduleMetadata
  assert.deepEqual(metadata.namespaces.api.exports, { read: 'reader', other: 'reader' })
  for (const fineGrainedDom of [true, false]) {
    for (const [body, expected] of [
      ['const n = api.read()', ['FICT-R006']],
      ['const n = $memo(() => api.other())', []],
      ['const n = $memo(() => api.fixed())', ['FICT-M001']],
    ]) {
      const compilerOptions = { strictGuarantee: true, fineGrainedDom }
      const request = {
        filename: '/app.tsx',
        code: `import { $memo } from 'fict'; import { api } from './api'
          export function View() { ${body}; return <p>{n}</p> }`,
        metadata: [
          {
            request: './api',
            resolvedId: '/api.ts',
            status: 'resolved',
            fingerprint: 'api',
            metadata,
          },
        ],
      }
      const analysis = native.analyzeSync({
        ...request,
        options: { compilerOptions, includeDiagnostics: true },
      })
      const output = native.transformSync({ ...request, options: compilerOptions })
      for (const { diagnostics } of [analysis, output]) {
        assert.deepEqual(
          diagnostics.map(d => d.code),
          expected,
          body,
        )
      }
    }
  }
})

test('reader copies and wrapper exports carry their contract into the next module', () => {
  for (const [statement, reactive] of [
    ['export const next = dict.read', true],
    ['export const next = ns.dict.renamed', true],
    ['export const next = ns.read', true],
    ['export const next = read', true],
    ['const load = dict.read; export const next = load', true],
    ['const {read: get} = dict; export const next = get', true],
    ['export const next = () => dict.read()', true],
    ['export function next() { return ns.dict.read() }', true],
    ['const load = dict.read; export const next = () => load()', true],
    ['export const next = dict.pure', false],
    ['export const next = () => dict.pure()', false],
    ['export const next = () => dict.read', false],
    ['export const next = () => dict.read.toString()', false],
    ['export const next = () => () => dict.read()', false],
    ['export const next = dict.read()', false],
    ['export const next = dict.read.name', false],
    ['let next = dict.read; next = dict.pure; export {next}', false],
  ]) {
    const { result } = compileReaderConsumer(
      recordLibrary,
      `import {dict, read} from './lib'; import * as ns from './lib'; ${statement}`,
    )
    assert.deepEqual(result.diagnostics, [], statement)
    const metadata = result.moduleMetadata
    assert.deepEqual(metadata.exports, reactive ? { next: 'reader' } : {}, statement)
    if (statement === 'export const next = ns.read' || statement === 'export const next = read') {
      assert.deepEqual(metadata.origins.next, ['', 'next'])
    }
    if (!reactive) continue
    const consumer = native.transformSync({
      filename: '/page.tsx',
      code: "import {next} from './barrel'; export function Page(){const x = next();return <p>{x}</p>}",
      options: { strictGuarantee: true },
      metadata: [
        {
          request: './barrel',
          resolvedId: '/barrel.ts',
          status: 'resolved',
          fingerprint: 'barrel',
          metadata,
        },
      ],
    })
    assert.deepEqual(
      consumer.diagnostics.map(d => d.code),
      ['FICT-R006'],
      statement,
    )
  }
})

test('a default export preserves the selected reader but not the value of calling it', () => {
  for (const [expression, expected] of [
    ['dict.read', 'reader'],
    ['ns.dict.renamed', 'reader'],
    ['dict.read()', undefined],
    ['dict.read.name', undefined],
    ['dict.pure', undefined],
  ]) {
    const { result } = compileReaderConsumer(
      recordLibrary,
      `import { dict } from './lib'; import * as ns from './lib'; export default ${expression}`,
    )
    assert.deepEqual(result.diagnostics, [])
    assert.equal(result.moduleMetadata.exports.default, expected, expression)
  }
})

test('erased TypeScript declarations keep reader and missing hook diagnostics on their own bindings', () => {
  const code = `import type { Shape } from './types'
    import { api } from './lib'
    type Count = number
    import { useCount } from './other'
    interface Local { value: Count }
    import { $state } from 'fict'
    export function View() {
      const snapshot: Count = api.read()
      const other = useCount()
      let value = $state(1)
      return <button onClick={() => value++}>{snapshot}/{other}/{value}</button>
    }`
  const { diagnostics } = native.transformSync({
    filename: '/mixed.tsx',
    code,
    options: { strictGuarantee: true },
    metadata: [
      {
        request: './lib',
        resolvedId: '/lib.ts',
        status: 'resolved',
        fingerprint: 'reader-lib',
        metadata: {
          version: 3,
          exports: {},
          namespaces: { api: { version: 3, exports: { read: 'reader' } } },
        },
      },
      {
        request: './other',
        resolvedId: null,
        status: 'missing',
        fingerprint: 'missing-hook',
        metadata: null,
      },
    ],
  })
  assert.deepEqual(
    diagnostics.map(d => [d.code, code.slice(d.primarySpan.start, d.primarySpan.end)]),
    [
      ['FICT-R006', 'snapshot: Count = api.read()'],
      ['FICT-H003', 'useCount'],
    ],
  )
})

test('setup snapshots follow synchronous wrappers of imported readers', () => {
  for (const fineGrainedDom of [true, false]) {
    for (const [body, snapshot] of [
      ['const wrap = () => read(); const x = wrap()', true],
      ['function wrap() { return lib.read() } const x = wrap()', true],
      [
        'const wrap = () => next(); const next = () => read(); const alias = wrap; const x = alias()',
        true,
      ],
      ['const wrap = () => lib.pure(); const x = wrap()', false],
      ['const wrap = () => read.name; const x = wrap()', false],
      ['const wrap = () => untrack(() => read()); const x = wrap()', false],
      ['const wrap = () => read(); const x = untrack(() => wrap())', false],
      ['const wrap = () => read(); const x = $memo(() => wrap())', false],
    ]) {
      const { result } = compileReaderConsumer(
        readerAndConstant,
        `import {untrack, $memo} from 'fict'
         import {read} from './lib'
         import * as lib from './lib'
         export function View() { ${body}; return <p>{x}</p> }`,
        fineGrainedDom,
      )
      assert.deepEqual(
        result.diagnostics.filter(d => d.severity === 'error').map(d => d.code),
        snapshot ? ['FICT-R006'] : [],
        body,
      )
    }
  }
})

test('only calls to the selected reactive export suppress dependency advisories', () => {
  for (const [expression, reactive] of [
    ['lib.pure()', false],
    ['lib.fixed', false],
    ['read.name', false],
    ['lib.read()', true],
    ['read()', true],
    ['alias()', true],
    ['wrap()', true],
    ['pureWrap()', false],
    ['() => lib.read()', false],
  ]) {
    const { result } = compileReaderConsumer(
      readerAndConstant,
      `
      import { $memo, $effect } from 'fict'
      import * as lib from './lib'
      import { read } from './lib'
      const alias = lib.read
      const wrap = () => alias()
      function pureWrap() { return lib.pure() }
      export function View() {
        const value = $memo(() => ${expression})
        $effect(() => { console.log(${expression}) })
        return <p>{value}</p>
      }`,
    )
    assert.deepEqual(
      result.diagnostics.map(d => d.code),
      reactive ? [] : ['FICT-M001', 'FICT-E001'],
      expression,
    )
  }
})

test('opaque calls withhold dependency advice without becoming setup errors', () => {
  const options = { strictGuarantee: true }
  const library = {
    version: 3,
    exports: { read: 'reader' },
    namespaces: { api: { version: 3, exports: { read: 'reader' } } },
  }
  const entry = (status, metadata) => [
    {
      request: 'third-party',
      resolvedId: status === 'missing' ? null : '/third-party.js',
      fingerprint: 'third-party',
      status,
      metadata,
    },
  ]
  const source = expression => `import { $memo, $effect } from 'fict'
    import { api, read } from 'third-party'
    import * as lib from 'third-party'
    const copy = api.read
    const {read: selected} = api
    function wrap() { return copy() }
    const through = () => wrap()
    const getters = { get value() { return read() } }
    class Model { get value() {return read()} }
    const instance = new Model()
    declare const maybe: (() => number) | undefined
    const local = { value: 42, pure() { return 1 } }
    function pure() { return local.pure() }
    export function View() {
      const v = $memo(() => ${expression})
      $effect(() => { console.log(${expression}) })
      return <p>{v()}</p>
    }`
  function check(metadata, expression, expected = []) {
    const request = { filename: '/uncertain.tsx', code: source(expression), metadata }
    const transform = native.transformSync({ ...request, options })
    const analysis = native.analyzeSync({
      ...request,
      options: { compilerOptions: options, includeDiagnostics: true },
    })
    for (const result of [transform, analysis]) {
      assert.deepEqual(
        result.diagnostics.map(d => d.code),
        expected,
        `${expression} with ${JSON.stringify(metadata)}`,
      )
    }
  }
  const advice = ['FICT-M001', 'FICT-E001']
  for (const metadata of [
    [],
    entry('opaque', null),
    entry('missing', null),
    entry('resolved', { version: 1, exports: {} }),
    entry('resolved', { version: 2, exports: {} }),
    entry('incompleteCycle', { version: 3, exports: {} }),
  ]) {
    for (const expr of [
      'read()',
      'api.read()',
      'lib.api.read()',
      'copy()',
      'selected()',
      'through()',
      'api.value',
    ])
      check(metadata, expr)
    for (const expr of ['pure()', 'local.value', '() => api.read()', '42'])
      check(metadata, expr, advice)
    const output = native.transformSync({
      filename: '/unknown.tsx',
      options,
      metadata,
      code: `import {api} from 'third-party'
         export function View() { const value = api.read(); return <p>{value}</p> }`,
    })
    assert.deepEqual(output.diagnostics, [])
  }
  const resolved = entry('resolved', library)
  // A 0.39 publisher could describe the direct reader but omit the record.
  // Metadata on a different record must not fill in that missing information.
  for (const metadata of [
    { version: 3, exports: library.exports },
    { version: 3, exports: library.exports, namespaces: { api2: library.namespaces.api } },
  ]) {
    const legacy = entry('resolved', metadata)
    for (const expr of ['api.read()', 'lib.api.read()', 'copy()', 'selected()', 'through()'])
      check(legacy, expr)
    for (const expr of ['lib.fixed()', 'local.pure()', '42']) check(legacy, expr, advice)
  }
  for (const expr of [
    'api[key]()',
    'lib.api[key]()',
    'api.value',
    'getters.value',
    'instance.value',
    'maybe?.()',
    'unresolved()',
    'getApi().read()',
    'local[key]()',
  ])
    check(resolved, expr)
  for (const expr of [
    'api.fixed()',
    'lib.api.fixed()',
    'lib.fixed',
    'read.name',
    '() => api[key]()',
  ])
    check(resolved, expr, advice)
})

test('memo and effect follow a real dependency inside an opaque package', async () => {
  const dependency = `const { createSignal } = require('fict/advanced')
    const count = createSignal(1)
    exports.api = { get value() {return count()}, read() {return count()} }
    exports.increment = () => count(count() + 1)`
  for (const fineGrainedDom of [true, false]) {
    const result = native.transformSync({
      filename: '/consumer.tsx',
      moduleKind: 'commonjs',
      options: { strictGuarantee: true, fineGrainedDom },
      metadata: [
        {
          request: 'third-party',
          status: 'opaque',
          resolvedId: '/third-party.cjs',
          metadata: null,
          fingerprint: 'opaque',
        },
      ],
      code: `import {render, $memo, $effect} from 'fict'
        import {api, increment} from 'third-party'
        let root
        const seen = []
        function View() {
          const n = $memo(() => api.read())
          $effect(() => { seen.push(api.value) })
          return <button onClick={increment}>{n()}</button>
        }
        export function mount(el) { root = el; return render(() => <View/>, el) }
        export function observe() { return [root.querySelector('button').textContent, [...seen]] }`,
    })
    assert.deepEqual(result.diagnostics, [])
    const trace = await executeDomCommonJs(result.code, {
      modules: { 'third-party': dependency },
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'before' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'after' },
      ],
    })
    assert.deepEqual(
      trace.map(t => t.value),
      [
        ['1', [1]],
        ['2', [1, 2]],
      ],
    )
  }
})

test('reader analysis follows forward calls, aliases and cycles with a reactive leaf', () => {
  const { metadata } = compileReaderConsumer(
    `import {createSignal} from 'fict/advanced'
     const count = createSignal(0)
     export function outer(){return alias()}
     const alias = middle
     function middle(){return leaf()}
     function leaf(){return count()}
     export function recursive(n){return n ? mutual(n-1) : 0}
     function mutual(n){return n ? recursive(n-1) : outer()}
     export function pure(n){return n ? pure(n-1) : 0}
     export function deferred(){return () => outer()}
     export async function eventual(){return outer()}`,
    "export * from './lib'",
  )
  assert.deepEqual(metadata.exports, { outer: 'reader', recursive: 'reader' })
})

test('reader metadata follows stable signal and store aliases without treating writes as reads', () => {
  const { metadata, result } = compileReaderConsumer(
    `import {createSignal} from 'fict/advanced'
     import {$store} from 'fict'
     const count = createSignal(1)
     const box = $store({ value: 1 })
     export default function () { const alias = count; return alias() }
     export function read() { const a=count; const b=a; return b() }
     export function fromBox() { const data=box; return data.value }
     export function set() { const update=count; return update(2) }
     export function changed() { let value=count; value=()=>1; return value() }`,
    "import read from './lib';export function View(){const x=read();return <b>{x}</b>}",
  )
  assert.deepEqual(metadata.exports, { default: 'reader', read: 'reader', fromBox: 'reader' })
  assert.ok(result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'))
})

test('store destructuring reads properties in declarations and assignments', () => {
  const { metadata, result } = compileReaderConsumer(
    `import {$store} from 'fict'
     const box = $store({ value: 1 })
     export function read() { const {value: n} = box; return n }
     export function assign() { let n; ({value: n}=box); return n }
     export function fromAlias() { const alias=box; const {value}=alias; return value }
     export function identity() { return box }
     export function plain() { const {value}={value:1}; return value }`,
    "import {read} from './lib';export function View(){const x=read();return <b>{x}</b>}",
  )
  assert.deepEqual(metadata.exports, { read: 'reader', assign: 'reader', fromAlias: 'reader' })
  assert.ok(result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'))
})

test('hook readers propagate through module helpers and local helper chains', () => {
  const library = `import {$state} from 'fict'
    import {createSignal} from 'fict/advanced'
    const count = createSignal(1)
    function compute() { return count() }
    export function useCart() {
      let items = $state([1,2])
      const length = () => items.length
      function total() { return length() + 1 }
      return { local: () => total(), global: () => compute(), pure: () => 1 }
    }
    export function useForward() { return useCart() }`
  for (const name of ['local', 'global']) {
    const { metadata, result } = compileReaderConsumer(
      library,
      `import {useForward} from './lib';export function View(){
         const {${name}}=useForward();const x=${name}();return <b>{x}</b>}`,
    )
    const shape = { objectProps: { local: 'reader', global: 'reader' } }
    assert.deepEqual(metadata.hooks, { useCart: shape, useForward: shape })
    assert.ok(result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'))
  }
})

test('anonymous default readers publish their own synchronous reads', () => {
  const prefix =
    "import {createSignal} from 'fict/advanced';const count=createSignal(1);export default "
  for (const expression of ['() => count()', 'function () { return count() }']) {
    const { metadata, result } = compileReaderConsumer(
      prefix + expression,
      "import read from './lib';export function View(){const x=read();return <b>{x}</b>}",
    )
    assert.equal(metadata.exports.default, 'reader')
    assert.ok(result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'))
  }
  for (const expression of [
    '() => count(2)',
    'async () => count()',
    '[() => count()]',
    '() => () => count()',
  ]) {
    const { metadata } = compileReaderConsumer(prefix + expression, "export {default} from './lib'")
    assert.equal(metadata.exports.default, undefined)
  }
})

test('cross-module reactive reader functions and hook readers fail closed in setup instead of silently freezing', () => {
  const router = native.transformSync({
    filename: '/router-signal.ts',
    options: { strictGuarantee: true },
    code: `import { $store, $state } from 'fict'
      import { createSignal } from 'fict/advanced'
      export const hashSignal = createSignal('#/posts')
      const theme = $store({ mode: 'light' })
      export function currentRoute() { return hashSignal().slice(1) }
      export const currentTheme = () => theme.mode
      export function resetHash() { hashSignal('#/') }
      export function useCart() {
        let items = $state([1, 2])
        return {
          items,
          total: () => items.length,
          clear: () => { items = [] },
        }
      }
      export function useReadOnlyCart() {
        let items = $state([1, 2])
        return { total: () => items.length }
      }`,
  })
  assert.deepEqual(router.diagnostics, [])
  assert.equal(router.moduleMetadata.version, 3)
  assert.equal(router.moduleMetadata.exports.hashSignal, 'signal')
  assert.equal(router.moduleMetadata.exports.currentRoute, 'reader')
  assert.equal(router.moduleMetadata.exports.currentTheme, 'reader')
  assert.equal(router.moduleMetadata.exports.resetHash, undefined)
  assert.deepEqual(router.moduleMetadata.hooks.useCart, {
    objectProps: { items: 'signal', total: 'reader' },
  })
  assert.deepEqual(router.moduleMetadata.hooks.useReadOnlyCart, {
    objectProps: { total: 'reader' },
  })

  const barrel = native.transformSync({
    filename: '/barrel.ts',
    options: { strictGuarantee: true },
    code: `export { currentRoute, useCart, useReadOnlyCart } from './router-signal'`,
    metadata: [
      {
        request: './router-signal',
        resolvedId: '/router-signal.ts',
        status: 'resolved',
        fingerprint: 'router-v1',
        metadata: router.moduleMetadata,
      },
    ],
  })
  assert.deepEqual(barrel.diagnostics, [])
  assert.equal(barrel.moduleMetadata.version, 3)
  assert.equal(barrel.moduleMetadata.exports.currentRoute, 'reader')
  assert.deepEqual(barrel.moduleMetadata.hooks.useCart, {
    objectProps: { items: 'signal', total: 'reader' },
  })
  assert.deepEqual(barrel.moduleMetadata.hooks.useReadOnlyCart, {
    objectProps: { total: 'reader' },
  })

  const metadata = [
    {
      request: './router-signal',
      resolvedId: '/router-signal.ts',
      status: 'resolved',
      fingerprint: 'router-v1',
      metadata: router.moduleMetadata,
    },
    {
      request: './barrel',
      resolvedId: '/barrel.ts',
      status: 'resolved',
      fingerprint: 'barrel-v1',
      metadata: barrel.moduleMetadata,
    },
  ]

  const compileConsumer = code =>
    native.transformSync({
      filename: '/Admin.tsx',
      options: { strictGuarantee: true },
      code,
      metadata,
    })

  for (const fineGrainedDom of [true, false]) {
    const result = native.transformSync({
      filename: '/Cart.tsx',
      options: { strictGuarantee: true, fineGrainedDom },
      metadata,
      code: `import {useCart} from './barrel'
        export function Cart() {
          const {items, total: sum} = useCart()
          return <p>{items.length} / {sum()}</p>
        }`,
    })
    assert.deepEqual(result.diagnostics, [])
  }

  // Stale setup snapshots must fail closed with FICT-R006 across every import shape.
  for (const [label, code] of [
    [
      'direct named reader',
      `import { currentRoute } from './router-signal'
       export function Admin() { const route = currentRoute(); return <div>{route}</div> }`,
    ],
    [
      're-exported reader via barrel',
      `import { currentRoute } from './barrel'
       export function Admin() { const route = currentRoute(); return <div>{route}</div> }`,
    ],
    [
      'aliased reader',
      `import { currentTheme } from './router-signal'
       export function Admin() { const read = currentTheme; const mode = read(); return <div>{mode}</div> }`,
    ],
    [
      'namespace reader',
      `import * as router from './router-signal'
       export function Admin() { const route = router.currentRoute(); return <div>{route}</div> }`,
    ],
    [
      'destructured hook reader',
      `import { useCart } from './router-signal'
       export function Admin() { const { total } = useCart(); const sum = total(); return <div>{sum}</div> }`,
    ],
    [
      'member reader on reader-only hook via barrel',
      `import { useReadOnlyCart } from './barrel'
       export function Admin() { const cart = useReadOnlyCart(); const sum = cart.total(); return <div>{sum}</div> }`,
    ],
    [
      'destructured reader on reader-only hook',
      `import { useReadOnlyCart } from './router-signal'
       export function Admin() { const { total } = useReadOnlyCart(); const sum = total(); return <div>{sum}</div> }`,
    ],
    [
      'mutable snapshot of member hook reader',
      `import { useCart } from './barrel'
       export function Admin() { const cart = useCart(); let sum = cart.total(); sum = sum + 1; return <div>{sum}</div> }`,
    ],
  ]) {
    const res = compileConsumer(code)
    assert.ok(
      res.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
      `${label}: expected FICT-R006 error, got ${JSON.stringify(res.diagnostics)}`,
    )
  }

  // Member reader on a hook returning reactive accessors is auto-derived (stays live, never freezes).
  const derivedMember = compileConsumer(`import { useCart } from './barrel'
    export function Admin() { const cart = useCart(); const sum = cart.total(); return <div>{sum}</div> }`)
  assert.deepEqual(derivedMember.diagnostics, [])
  assert.match(derivedMember.code, /__fictUseMemo\(__fictCtx, \(\) => cart\.total\(\)\)/)

  // Explicit reactive consumers, untrack snapshots, event handlers, and reader-only hook forwarding stay valid.
  for (const [label, code] of [
    [
      'JSX, $memo, $effect, untrack and event handler',
      `import { $memo, $effect, untrack } from 'fict'
       import { currentRoute, resetHash, useCart } from './router-signal'
       export function Admin() {
         const { total, clear } = useCart()
         const liveRoute = $memo(() => currentRoute())
         const liveTotal = $memo(() => total())
         const initial = untrack(() => currentRoute())
         $effect(() => { console.log(currentRoute()) })
         $effect(() => { console.log(total()) })
         return <button onClick={() => { resetHash(); clear() }}>{currentRoute()}:{liveRoute()}:{liveTotal()}:{total()}:{initial}</button>
       }`,
    ],
    [
      'hook returning only reader functions can be forwarded as an object without false FICT-H002',
      `import { useReadOnlyCart } from './router-signal'
       function Summary(props: { cart: { total: () => number } }) { return <span>{props.cart.total()}</span> }
       export function Admin() { const cart = useReadOnlyCart(); return <Summary cart={cart} /> }`,
    ],
  ]) {
    const res = compileConsumer(code)
    assert.deepEqual(res.diagnostics, [], `${label}: ${JSON.stringify(res.diagnostics)}`)
  }
})
