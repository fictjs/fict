import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

// A component that returns early has to choose again when a value that chose changes, wherever
// setup got this value from. The server renders the same choice, and hydration keeps its nodes.
const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

function transform(code, metadata = []) {
  return native.transformSync({
    filename: '/early-returns.tsx',
    moduleKind: 'commonjs',
    code,
    metadata,
    options: { dev: false, strictGuarantee: true },
  })
}

function compile(code, metadata) {
  const result = transform(code, metadata)
  assert.deepEqual(
    result.diagnostics.filter(d => d.severity === 'error'),
    [],
    code,
  )
  return result
}

// `follow` hands the later values to the page that is being created.
const session = `export let now;let sets=[];
  export const start=(values,created)=>{now=values;const own=sets;sets=created;return own};
  export const follow=set=>{sets.push(set)};`
const store = 'const user=$store({...now});follow(next=>{Object.assign(user,next)});'
const state = `let loading=$state(now.loading);let error=$state(now.error);let name=$state(now.name);
  follow(next=>{loading=next.loading;error=next.error;name=next.name});`

// The hook that a component calls, its setup, and how the component names the three values.
const sources = {
  state: ['', state, ''],
  store: ['', store, 'user.'],
  'derived values': ['', `${store}const {loading,error,name}=user;`, ''],
  'an object in a store': [
    '',
    'const page=$store({user:{...now}});follow(next=>{page.user=next});',
    'page.user.',
  ],
  'a store of a hook': [`${store}return user`, 'const user=useUser();', 'user.'],
  'parts of a store of a hook': [
    `${store}return user`,
    'const {loading,error,name}=useUser();',
    '',
  ],
  'a member of a hook result': [`${store}return {user}`, 'const {user}=useUser();', 'user.'],
  'a hook result with a store': [`${store}return {user}`, 'const page=useUser();', 'page.user.'],
  'a nested hook result': [`${store}return {page:{user}}`, 'const {page}=useUser();', 'page.user.'],
  'an item of a hook result': [`${store}return [user]`, 'const [user]=useUser();', 'user.'],
  'state of a hook': [
    `${state}return {loading,error,name}`,
    'const {loading,error,name}=useUser();',
    '',
  ],
  'a hook result with state': [
    `${state}return {loading,error,name}`,
    'const user=useUser();',
    'user.',
  ],
}

const shapes = {
  chain: 'if(LOADING)return WAIT;if(ERROR)return FAILED;return READY',
  'a choice in the last return': 'if(LOADING)return WAIT;return ERROR?FAILED:READY',
  'a choice in the first return': 'if(!NAME)return ERROR?FAILED:WAIT;return READY',
  'a choice in every return': 'if(LOADING||ERROR)return ERROR?FAILED:WAIT;return NAME?READY:WAIT',
  'returns inside a branch': 'if(LOADING||ERROR){if(ERROR)return FAILED;return WAIT}return READY',
  'a switch over conditions':
    'switch(true){case LOADING:return WAIT;case !!ERROR:return FAILED;default:return READY}',
  'a value between the returns':
    'if(LOADING)return WAIT;const label=ERROR?"failed":NAME;if(ERROR)return <i>{label}</i>;return <b>{label}</b>',
  'no content': 'if(LOADING)return null;if(ERROR)return FAILED;return READY',
  'JSX of setup in every return':
    'const mark=<u>!</u>,label=<>{NAME}</>;if(LOADING)return <p>{mark}wait{label}</p>;return ERROR?<i>{mark}failed{label}</i>:<b>{mark}{label}</b>',
}

const views = { WAIT: '<p>wait</p>', FAILED: '<i>failed</i>' }
const steps = [
  { loading: true, error: null, name: '' },
  { loading: false, error: null, name: 'Ann' },
  { loading: false, error: null, name: 'Bob' },
  { loading: false, error: 'offline', name: '' },
  { loading: true, error: null, name: '' },
  { loading: false, error: 'offline', name: '' },
  { loading: false, error: null, name: 'Ann' },
]
const page = ({ loading, error, name }, shape) => {
  const mark = shape === 'JSX of setup in every return' ? '<u>!</u>' : ''
  if (loading) return shape === 'no content' ? '' : `<p>${mark}wait</p>`
  return error ? `<i>${mark}failed</i>` : `<b>${mark}${name}</b>`
}

function component([, setup, prefix], shape, index) {
  const body = shape
    .replace(/LOADING|ERROR|NAME/g, name => prefix + name.toLowerCase())
    .replaceAll('READY', `<b>{${prefix}name}</b>`)
    .replace(/WAIT|FAILED/g, name => views[name])
  return `function App${index}(){${setup}${body}}`
}

const run = `
  const html=el=>el.innerHTML.replace(/<!--.*?-->/g, '');
  let pages=[];
  export function mount(host, _, values){
    pages=apps.map(([name, App])=>{
      const view=()=><App/>, sets=[], issues=[], outer=start(values, []);
      const [client, server]=[0,0].map(()=>host.appendChild(document.createElement('main')));
      server.innerHTML=renderToString(view);
      const nodes=[...server.childNodes];
      start(values, sets);
      const stops=[render(view, client), hydrate(view, server, {
        onHydrationIssue:issue=>issues.push(issue.message),
      })];
      start(values, outer);
      if(!nodes.every(node=>node.parentNode===server))issues.push('replaced server nodes');
      return {name, client, server, issues, sets, stops};
    });
    return ()=>pages.forEach(({stops})=>stops.forEach(stop=>stop()));
  }
  export const update=values=>pages.forEach(({sets})=>sets.forEach(set=>set(values)));
  export const observe=()=>pages.map(({name, client, server, issues})=>
    [name, html(client), html(server), ...issues]);
`

/** One component for every shape. The hook is in the same module or in `./user`. */
function compilePage(source, imported) {
  const [hook] = source
  const library = `import {$state,$store} from 'fict';${session}
    ${hook && `export function useUser(){${hook}}`}`
  const page = `import {hydrate,render} from 'fict';import {renderToString} from '@fictjs/ssr';
    ${Object.values(shapes)
      .map((shape, i) => component(source, shape, i))
      .join('\n')}
    const apps=[${Object.keys(shapes).map((name, i) => `[${JSON.stringify(name)},App${i}]`)}];
    ${run}`
  if (!imported) return { code: compile(`${library}\n${page}`).code }
  const { code, moduleMetadata: metadata } = compile(library)
  const user = { request: './user', resolvedId: '/user.ts', status: 'resolved', metadata }
  return {
    code: compile(`import {start,useUser} from './user';${page}`, [
      { ...user, fingerprint: 'sha256:user' },
    ]).code,
    modules: { './user': code },
  }
}

for (const imported of [false, true]) {
  test(`early returns follow ${imported ? 'the result of an imported hook' : 'every source'}`, async () => {
    for (const [name, source] of Object.entries(sources)) {
      if (imported && !source[0]) continue
      const { code, modules } = compilePage(source, imported)
      for (const first of [0, 1, 3]) {
        const values = steps.slice(first)
        const trace = await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          props: values[0],
          modules,
          steps: values.flatMap((next, i) => [
            ...(i ? [{ kind: 'call', exportName: 'update', arguments: [next] }] : []),
            { kind: 'record', label: JSON.stringify(next) },
          ]),
        })
        assert.deepEqual(
          trace,
          values.map(next => ({
            label: JSON.stringify(next),
            value: Object.keys(shapes).map(shape => [shape, page(next, shape), page(next, shape)]),
          })),
          `${name}, first ${JSON.stringify(values[0])}`,
        )
      }
    }
  })
}

// The body of a row component, and its nodes.
const rows = {
  'an early return': [
    'if(!on)return <p>wait</p>;return <b>{id}</b>',
    (id, on) => (on ? `<b>${id}</b>` : '<p>wait</p>'),
  ],
  'a condition': [
    'return on?<b>{id}</b>:<p>wait</p>',
    (id, on) => (on ? `<b>${id}</b>` : '<p>wait</p>'),
  ],
  'no content': ['if(!on)return null;return <b>{id}</b>', (id, on) => (on ? `<b>${id}</b>` : '')],
  'a condition after an element': [
    'return <><b>{id}</b>{on&&<i>on</i>}</>',
    (id, on) => `<b>${id}</b>${on ? '<i>on</i>' : ''}`,
  ],
  'a condition before an element': [
    'return <>{on&&<i>on</i>}<b>{id}</b></>',
    (id, on) => `${on ? '<i>on</i>' : ''}<b>${id}</b>`,
  ],
  'text or an element': [
    'return <>{on?<i>on</i>:id}<b>{id}</b></>',
    (id, on) => `${on ? '<i>on</i>' : id}<b>${id}</b>`,
  ],
  'a list': [
    'return <><b>{id}</b>{(on?[1,2]:[]).map(n=><i key={n}>{n}</i>)}</>',
    (id, on) => `<b>${id}</b>${on ? '<i>1</i><i>2</i>' : ''}`,
  ],
  'a component': [
    'return <Early id={id} on={on}/>',
    (id, on) => (on ? `<b>${id}</b>` : '<p>wait</p>'),
  ],
  'a context value': [
    'return <Mode.Provider value={on?id:0}><Read/></Mode.Provider>',
    (id, on) => (on ? `<b>${id}</b>` : '<p>wait</p>'),
  ],
}
const orders = [
  { ids: [1, 2, 3], on: [] },
  { ids: [1, 2, 3], on: [1, 3] },
  { ids: [3, 2, 1], on: [1, 3] },
  { ids: [3, 2, 1], on: [2] },
  { ids: [2, 1, 4, 3], on: [2, 4] },
  { ids: [2, 1, 4, 3], on: [1, 3] },
  { ids: [4, 3], on: [3] },
  { ids: [3, 4], on: [4] },
]

test('rows that have changed their nodes stay whole when the list changes its order', async () => {
  const code = compile(
    `import {$state,createContext,hydrate,render,useContext} from 'fict';
    import {renderToString} from '@fictjs/ssr';${session}
    const Mode=createContext(0);
    function Read(){const id=useContext(Mode);if(!id)return <p>wait</p>;return <b>{id}</b>}
    function Early({id,on}){if(!on)return <p>wait</p>;return <b>{id}</b>}
    ${Object.values(rows)
      .map(
        ([body], i) => `function Row${i}({id,on}){${body}}
        function App${i}(){let ids=$state(now.ids),on=$state(now.on);
          follow(next=>{on=next.on;ids=next.ids});
          return <section>{ids.map(id=><Row${i} key={id} id={id} on={on.includes(id)}/>)}</section>}`,
      )
      .join('\n')}
    const apps=[${Object.keys(rows).map((name, i) => `[${JSON.stringify(name)},App${i}]`)}];
    ${run}`,
  ).code
  const trace = await executeDomCommonJs(code, {
    mountExport: 'mount',
    observeExport: 'observe',
    props: orders[0],
    steps: orders.flatMap((next, i) => [
      ...(i ? [{ kind: 'call', exportName: 'update', arguments: [next] }] : []),
      { kind: 'record', label: JSON.stringify(next) },
    ]),
  })
  assert.deepEqual(
    trace,
    orders.map(({ ids, on }) => ({
      label: JSON.stringify({ ids, on }),
      value: Object.entries(rows).map(([name, [, view]]) => {
        const html = `<section>${ids.map(id => view(id, on.includes(id))).join('')}</section>`
        return [name, html, html]
      }),
    })),
  )
})
