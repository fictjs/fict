import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

// `$effect` runs after the DOM is there: first when the DOM is mounted and refs are set, and for a
// change when the DOM shows that change.
const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

function transform(code, options = {}) {
  return native.transformSync({
    filename: '/effect-timing.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const errors = result => result.diagnostics.filter(d => d.severity === 'error')

/** `setup` is the body of `App`, `module` holds other components. Both can call `log`. */
const program = ({ module = '', setup }) => `
  import { $async, $effect, $state, $store, batch, createEffect, createRef } from 'fict'
  import { createElement, createPortal, ErrorBoundary, onMount, render, Suspense } from 'fict'
  let root
  let entries = []
  const log = entry => { entries.push(entry) }
  const actions = {}
  const pending = []
  const load = value => new Promise(resolve => pending.push(() => resolve('v' + value)))
  ${module}
  function App() {
    let n = $state(0)
    actions.n = value => { n = value }
    actions.load = () => pending.splice(0).forEach(resolve => resolve())
    ${setup}
  }
  export function mount(host) { root = host; return render(() => <App />, host) }
  export function act(name, value) { actions[name](value) }
  /** What was logged since the last call, and the text of the page. */
  export function observe() {
    const seen = entries
    entries = []
    return [...seen, '[' + root.textContent + ']']
  }`

async function run(source, calls = [], options = {}) {
  const result = transform(program(source), options)
  assert.deepEqual(errors(result), [], JSON.stringify(source))
  const steps = [{ kind: 'record', label: 'mount' }]
  for (const arguments_ of calls)
    steps.push(
      { kind: 'call', exportName: 'act', arguments: arguments_ },
      { kind: 'record', label: arguments_.join() },
    )
  const scenario = { mountExport: 'mount', observeExport: 'observe', steps }
  return (await executeDomCommonJs(result.code, scenario)).map(row => row.value.join(' '))
}

const n1 = ['n', 1]
const n2 = ['n', 2]

test('effect and memo callbacks keep per-run locals without allocating component hooks', async () => {
  for (const [memo, effect] of [
    ['createMemo', 'createEffect'],
    ['$memo', '$effect'],
  ]) {
    const source = {
      module: `import {createMemo, $memo} from 'fict'
               import {createSignal} from 'fict/advanced'
               const source = createSignal(1)`,
      setup: `
        actions.set = x => source(x)
        const doubled = ${memo}(() => {
          const current = source()
          return current * 2
        })
        ${effect}(() => {
          const value = source()
          if (value > 0) log('read' + value)
          return () => log('cleanup' + value)
        })
        return <p>{doubled()}</p>
      `,
    }
    for (const fineGrainedDom of [true, false]) {
      assert.deepEqual(
        await run(
          source,
          [
            ['set', 2],
            ['set', 3],
          ],
          { fineGrainedDom },
        ),
        ['read1 [2]', 'cleanup1 read2 [4]', 'cleanup2 read3 [6]'],
      )
    }
  }
})

test('editor traces keep runtime-owned effects and memos visible', () => {
  const result = native.analyzeSync({
    filename: '/computation.tsx',
    code: `import { $state, $memo, $effect } from 'fict'
      export function App() {
        let n = $state(0)
        const double = $memo(() => n * 2)
        $effect(() => console.log(n))
        return <p>{double()}</p>
      }`,
  })
  assert.equal(
    result.components.filter(component =>
      component.trace[0]?.markers[0]?.label.startsWith('Runtime-owned computation'),
    ).length,
    2,
  )
})

test('an effect starts when the elements of its component are mounted', async () => {
  const report = "$effect(()=>{log(name+':'+ref.current?.isConnected+ref.current?.textContent)});"
  const module = `function Child({name}){const ref=createRef();${report}return <b ref={ref}>{name}</b>}
    function useReport(name){const ref=createRef();${report}return ref}
    function Floating({name}){const ref=createRef();${report}
      return createPortal(document.body,()=><b ref={ref}>{name}</b>,createElement)}`
  const cases = [
    ['const name="app";const ref=createRef();' + report + 'return <p ref={ref}>x{n}</p>', 'x0'],
    ['return <div><p><Child name="child"/></p></div>', 'child'],
    ['return <ul>{[1].map(k=><li key={k}><Child name="row"/></li>)}</ul>', 'row'],
    ['return n<9?<Child name="branch"/>:null', 'branch'],
    ['const ref=useReport("hook");return <p ref={ref}>h{n}</p>', 'h0'],
    ['return <div><Floating name="portal"/></div>', 'portal', '[]'],
  ]
  for (const [setup, text, page = `[${text}]`] of cases) {
    const name = /name="(\w+)"|"(hook)"/.exec(setup).slice(1).find(Boolean)
    for (const fineGrainedDom of [true, false])
      assert.deepEqual(
        await run({ module, setup }, [], { fineGrainedDom }),
        [`${name}:true${text} ${page}`],
        setup,
      )
  }
})

test('an effect runs again when the DOM shows the change', async () => {
  const see = value => `$effect(()=>{log(${value}+'/'+ref.current.textContent)});`
  const cases = [
    [`${see('n')}return <p ref={ref}>{n}</p>`, ['0/0 [0]', '1/1 [1]', '2/2 [2]']],
    [`const d=n*2;${see('n')}return <p ref={ref}>{d}</p>`, ['0/0 [0]', '1/2 [2]', '2/4 [4]']],
    [`const d=n*2;${see('d')}return <p ref={ref}>{n}</p>`, ['0/0 [0]', '2/1 [1]', '4/2 [2]']],
    [
      `${see('n')}return <p ref={ref}>{n>0&&<b>on{n}</b>}</p>`,
      ['0/ []', '1/on1 [on1]', '2/on2 [on2]'],
    ],
    [
      `const list=Array.from({length:n},(_,i)=>i);${see('n')}
        return <p ref={ref}>{list.map(i=><i key={i}>{i}</i>)}</p>`,
      ['0/ []', '1/0 [0]', '2/01 [01]'],
    ],
    [`${see('n')}return <p ref={ref}><Child n={n}/></p>`, ['0/c0 [c0]', '1/c1 [c1]', '2/c2 [c2]']],
  ]
  const module = 'function Child({n}){return <b>c{n}</b>}'
  for (const [setup, expected] of cases)
    for (const fineGrainedDom of [true, false])
      assert.deepEqual(
        await run({ module, setup: `const ref=createRef();${setup}` }, [n1, n2], {
          fineGrainedDom,
        }),
        expected,
        setup,
      )
})

test('setup statements keep their place, effects and mount callbacks share one order', async () => {
  const setup = `log('a'+n);$effect(()=>{log('effect'+n)});onMount(()=>log('mounted'));
    createEffect(()=>{log('direct'+n)});$effect(()=>{log('second'+n)});log('b'+n);
    return <p>{n}</p>`
  assert.deepEqual(await run({ setup }, [n1]), [
    'a0 direct0 b0 effect0 mounted second0 [0]',
    'a1 direct1 b1 effect1 second1 [1]',
  ])
})

test('effects of child components start first, module effects start with the module', async () => {
  const module = `const shared=$store({theme:'light'});$effect(()=>{log('module '+shared.theme)});
    function Child({name}){$effect(()=>{log(name)});onMount(()=>log(name+' mounted'));return <b/>}`
  const setup = `actions.theme=v=>{shared.theme=v};$effect(()=>{log('parent '+shared.theme)});
    return <p><Child name="a"/><Child name="b"/>{n}</p>`
  assert.deepEqual(await run({ module, setup }, [['theme', 'dark']]), [
    'module light a a mounted b b mounted parent light [0]',
    'module dark parent dark [0]',
  ])
})

test('an effect sees the plain locals as setup leaves them', async () => {
  const setup = `let step=1;const next=n+step;$effect(()=>{log(next+':'+(n+step))});step=10;
    return <p>{n}</p>`
  // `next` belongs to its declaration. The callback itself reads the local when it runs.
  assert.deepEqual(await run({ setup }, [n1]), ['1:10 [0]', '2:11 [1]'])
})

test('state that an effect writes reaches the DOM before the next effect', async () => {
  const setup = `let width=$state(0);const ref=createRef();
    $effect(()=>{width=ref.current.title.length+n});
    $effect(()=>{log(width+'/'+ref.current.textContent)});
    return <p ref={ref} title="abc">{width}</p>`
  assert.deepEqual(await run({ setup }, [n1]), ['3/3 [3]', '4/4 [4]'])
})

test('a second mount effect sees the conditional ref enabled by the first one', async () => {
  const setup = `const panel=createRef(); let open=$state(false);
    $effect(()=>{open=n>=0});
    $effect(()=>{if(!open||!panel.current)return;panel.current.title='ready'});
    actions.inspect=()=>log(root.querySelector('button')?.title??'missing');
    return <div>{open&&<button ref={panel}/>}</div>`
  const inspect = ['inspect']
  for (const fineGrainedDom of [true, false]) {
    assert.deepEqual(
      await run({ setup }, [inspect, n1, inspect, ['n', -1], inspect, n2, inspect], {
        fineGrainedDom,
      }),
      ['[]', 'ready []', '[]', 'ready []', '[]', 'missing []', '[]', 'ready []'],
    )
  }
})

test('an effect that renders content disposes it before the content updates', async () => {
  const module = `function Inner({read}){$effect(()=>{log('inner'+read())});return <b>{read()}</b>}`
  const setup = `const host=document.createElement('div');
    $effect(()=>{const value=n;const stop=render(()=><Inner read={()=>n}/>,host);
      log('outer'+value+host.textContent);return ()=>{stop();log('gone'+value)}});
    return <p>{n}</p>`
  assert.deepEqual(await run({ module, setup }, [n1]), [
    'inner0 outer00 [0]',
    'gone0 inner1 outer11 [1]',
  ])
})

test('content that is removed or replaced stops its effects', async () => {
  const module = `function Child({n}){$effect(()=>{const v=n;log('run'+v);return ()=>log('stop'+v)});return <b>{n}</b>}
    function Unsafe({n}){$effect(()=>{log('try'+n);if(n===1)throw new Error('failed')});
      $effect(()=>{log('next'+n)});return <b>{n}</b>}`
  assert.deepEqual(await run({ module, setup: 'return <p>{n<2&&<Child n={n}/>}</p>' }, [n1, n2]), [
    'run0 [0]',
    'stop0 run1 [1]',
    'stop1 []',
  ])
  const setup =
    'return <ErrorBoundary fallback={e=><i>{e.message}</i>}><Unsafe n={n}/></ErrorBoundary>'
  assert.deepEqual(await run({ module, setup }, [n1, n2]), [
    'try0 next0 [0]',
    'try1 [failed]',
    '[failed]',
  ])
})

test('a cleanup can be the first code that reads a prop or a derived value', async () => {
  const module = `function Child({n,label,done}){$effect(()=>{log('run'+n);return ()=>done(label)});
    return <b>{n}</b>}`
  const setup = `const label='n'+n;const done=text=>log('done '+text);
    return <Child n={n} label={label} done={done}/>`
  assert.deepEqual(await run({ module, setup }, [n1, n2]), [
    'run0 [0]',
    'done n0 run1 [1]',
    'done n1 run2 [2]',
  ])
})

test('a cleanup reads what its effect saw when the change removes the component', async () => {
  const details = {
    destructured: '{item}){const read=()=>item.id;',
    props: 'props){const read=()=>props.item.id;',
    derived: '{item}){const id=item.id;const read=()=>id;',
  }
  for (const [name, start] of Object.entries(details)) {
    const module = `function Detail(${start}
      $effect(()=>{log('open '+read());return()=>{log('close '+read()+' of '+left)}});
      return <b>{read()}</b>}
      let left=0`
    const setup = `let item=$state({id:'a'});actions.select=value=>{left++;item=value};
      return <div>{item?<Detail item={item}/>:<i>none</i>}</div>`
    assert.deepEqual(
      await run({ module, setup }, [
        ['select', { id: 'b' }],
        ['select', null],
        ['select', { id: 'c' }],
      ]),
      ['open a [a]', 'close a of 1 open b [b]', 'close b of 2 [none]', 'open c [c]'],
      name,
    )
  }
})

test('an effect that runs twice for one change ends what each run started', async () => {
  const setup = `let filter=$state('a');let page=$state(1);
    actions.search=value=>{filter=value;page=7};
    $effect(()=>{log('sub '+filter+page);return()=>{log('unsub '+filter+page)}});
    $effect(()=>{if(filter)page=1});
    return <p>{filter}{page}</p>`
  assert.deepEqual(
    await run({ setup }, [
      ['search', 'b'],
      ['search', 'c'],
    ]),
    ['sub a1 [a1]', 'unsub a1 sub b7 unsub b7 sub b1 [b1]', 'unsub b1 sub c7 unsub c7 sub c1 [c1]'],
  )
})

test('an effect that writes state it has read always runs again', async () => {
  const cases = [
    ['', 'idle ready'],
    ["log('now '+status);", 'idle now ready ready'],
    ["log('now '+label);", 'idle now ready! ready'],
    ['show();', 'idle show ready ready'],
  ]
  for (const [rest, lines] of cases) {
    const setup = `let status=$state('idle');const label=status+'!';
      const show=()=>{log('show '+status)};
      $effect(()=>{log(status);if(status==='idle'){status='ready';${rest}}});
      return <p>{status}</p>`
    assert.deepEqual(await run({ setup }), [`${lines} [ready]`], rest)
  }
  // A return after the write leaves the rest to the next run.
  const setup = `let page=$state(1);let last=$state(9);
    actions.page=value=>{page=value};actions.last=value=>{last=value};
    $effect(()=>{if(page>last){page=last;return}log('load '+page);return()=>{log('stop '+page)}});
    return <p>{page}</p>`
  assert.deepEqual(
    await run({ setup }, [
      ['page', 7],
      ['last', 3],
    ]),
    ['load 1 [1]', 'stop 1 load 7 [7]', 'stop 7 load 3 [3]'],
  )
})

test('effects of suspended content start when it is shown', async () => {
  const module = `function Data({n}){const data=$async(()=>load(n));const ref=createRef();
      $effect(()=>{log('ref'+ref.current?.textContent+ref.current?.isConnected)});
      $effect(()=>{log('data'+data+ref.current.textContent)});
      return <b ref={ref}>{data}</b>}`
  const setup = 'return <Suspense fallback={<i>wait</i>}><Data n={n}/></Suspense>'
  assert.deepEqual(await run({ module, setup }, [['load'], n1, ['load']]), [
    '[wait]',
    'refv0true datav0v0 [v0]',
    '[wait]',
    'datav1v1 [v1]',
  ])
})

test('the server runs effects after it built the tree', () => {
  const { renderToString } = require('../packages/ssr/dist/index.cjs')
  const fict = require('../packages/fict/dist/index.cjs')
  const internal = require('../packages/runtime/dist/internal.cjs')
  const { code } = transform(`import { $effect, $state, createRef } from 'fict'
    export const seen = []
    export function App() {
      let n = $state(1)
      const ref = createRef()
      $effect(() => { seen.push(ref.current.textContent); n = 2 })
      $effect(() => { seen.push(ref.current.textContent) })
      return <p ref={ref}>{n}</p>
    }`)
  const module = { exports: {} }
  const load = request => (request === 'fict' ? fict : internal)
  new Function('require', 'module', 'exports', code)(load, module, module.exports)
  const html = renderToString(() => ({ type: module.exports.App, props: {} }))
  assert.deepEqual(module.exports.seen, ['1', '1'])
  assert.match(html, /<p[^>]*>(<!--.*?-->)*1/)
})

// A run that finds no element and returns before it reads state subscribes to nothing.
const shown = 'const ref=createRef();let open=$state(false);actions.open=v=>{open=v};'
const inner = '{open&&<p ref={ref}/>}'
const optional = `<div>${inner}</div>`
const paint = '(el,v)=>{log("paint"+v)}'

test('strict builds reject effects that a missing element disables', async () => {
  const cases = [
    `$effect(()=>{if(!ref.current)return;draw(ref.current,n)});return ${optional}`,
    `$effect(()=>{const el=ref.current;if(el==null)return;draw(el,n)});return ${optional}`,
    `$effect(()=>{if(ref.current!==null){draw(ref.current,n)}});return ${optional}`,
    `$effect(()=>{if(!ref.current||!open)return;draw(ref.current,n)});return ${optional}`,
    `$effect(()=>{ref.current&&draw(ref.current,n)});return ${optional}`,
    `$effect(()=>{ref.current?.append(String(draw(null,n)))});return ${optional}`,
    `$effect(()=>{const box=ref.current?.getBoundingClientRect();if(!box)return;draw(box,n)});
      return ${optional}`,
    `const update=()=>{const el=ref.current;if(!el)return;draw(el,n)};$effect(update);
      return ${optional}`,
    `const update=el=>{if(!el)return;draw(el,n)};$effect(()=>update(ref.current));
      return ${optional}`,
    `$effect(()=>{if(!ref.current)return;ref.current.title='t'+n;draw(ref.current,n)});
      return ${optional}`,
    `const box=createRef();$effect(()=>{const w=box.current.offsetWidth;if(!ref.current)return;
      box.current.title='b'+n;draw(ref.current,n+w)});return <section ref={box}>${inner}</section>`,
    `$effect(()=>{if(!ref.current)return;draw(ref.current,n)});
      return <div>{open?<p ref={ref}/>:<i/>}</div>`,
    `$effect(()=>{if(!ref.current)return;draw(ref.current,n)});if(!open)return <i/>;
      return <p ref={ref}/>`,
    // Setup runs `createEffect` before the element exists, even if it is always rendered.
    `createEffect(()=>{if(!ref.current)return;draw(ref.current,n)});return <p ref={ref}/>`,
  ]
  for (const body of cases) {
    const source = { module: `const draw=${paint};`, setup: shown + body }
    const strict = transform(program(source))
    assert.deepEqual(
      errors(strict).map(d => d.code),
      ['FICT-R005'],
      body,
    )
    const [, names] = /reads? (.*?) (?:only|then)/.exec(errors(strict)[0].message)
    assert.match(names, /^`n`(?:, `open`)?$/, body)
    // Without strict checks the effect never paints, although the element appears.
    const lines = await lax(source, [['open', true], n1, n2])
    assert.ok(!lines.join().includes('paint'), `${body} ${lines}`)
  }
})

test('effects that read state before they look for the element stay live', async () => {
  const cases = [
    `$effect(()=>{if(!open||!ref.current)return;draw(ref.current,n)});return ${optional}`,
    `$effect(()=>{const v=n;if(!ref.current)return;draw(ref.current,v)});return ${optional}`,
    `const update=(el,v)=>{if(!el)return;draw(el,v)};$effect(()=>update(ref.current,n));
      return ${optional}`,
    `$effect(()=>{if(!ref.current){log('missing'+open);return}draw(ref.current,n)});
      return ${optional}`,
    `$effect(()=>{if(!ref.current)return;draw(ref.current,n)});return <p ref={ref}/>`,
    `$effect(()=>{if(!ref.current)return;draw(ref.current,n)});
      return <div>{open?<p ref={ref}/>:<b ref={ref}/>}</div>`,
  ]
  for (const body of cases) {
    const lines = await run({ module: `const draw=${paint};`, setup: shown + body }, [
      ['open', true],
      n1,
      n2,
    ])
    assert.match(lines.at(-1), /paint2/, body)
  }
})

async function lax(source, calls) {
  const { code } = transform(program(source), { strictGuarantee: false })
  const steps = calls.flatMap(arguments_ => [
    { kind: 'call', exportName: 'act', arguments: arguments_ },
    { kind: 'record', label: arguments_.join() },
  ])
  const rows = await executeDomCommonJs(code, {
    mountExport: 'mount',
    observeExport: 'observe',
    steps,
  })
  return rows.map(row => row.value.join(' '))
}
