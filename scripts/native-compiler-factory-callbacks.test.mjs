import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const binding = require(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(root, 'target/release/fict_compiler_napi.node'),
)
const profiles = [
  { optimize: false, optimizeLevel: 'safe' },
  { optimize: true, optimizeLevel: 'safe' },
  { optimize: true, optimizeLevel: 'full' },
].flatMap(options => [true, false].map(fineGrainedDom => ({ ...options, fineGrainedDom })))

function compile(code, options = {}) {
  return binding.transformSync({
    code,
    filename: '/factory-callbacks.tsx',
    options: { dev: false, strictGuarantee: true, ...options },
  })
}

const imports = `import { $state, useTransition } from 'fict';
  import { resource } from 'fict/plus';
  import { reactive } from 'fict/advanced';`

test('published Resource recipes compile with strict guarantees in every output profile', async () => {
  const cookbook = await readFile(path.join(root, 'docs/strict-guarantee-cookbook.md'), 'utf8')
  const readme = await readFile(path.join(root, 'README.md'), 'utf8')
  const examples = [
    cookbook.match(
      /<!-- strict-example: resource-getter -->\s*```tsx\n([\s\S]*?)\n```\s*<!-- \/strict-example -->/,
    ),
    readme.match(/### Suspense\s*```tsx\n([\s\S]*?)\n```/),
  ]
  for (const example of examples) {
    assert.ok(example, 'missing executable Resource recipe')
    for (const profile of profiles) {
      const result = compile(example[1], profile)
      assert.deepEqual(result.diagnostics, [], JSON.stringify(result.diagnostics))
      assert.ok(result.code)
    }
  }
})

test('intact runtime factory results own explicitly marked getters and transition callbacks', () => {
  for (const profile of profiles) {
    for (const setup of [
      `const api = resource(async (_, id) => id); const beginRead = api.read;`,
      `const factory = resource; const api = factory(async (_, id) => id); const beginRead = api.read;`,
      `const api = resource(async (_, id) => id); const alias = api; const beginRead = alias.read;`,
      `const api = resource(async (_, id) => id); const { read: beginRead } = api;`,
    ]) {
      const result = compile(
        `${imports} ${setup}
        export function App() {
          let id = $state('one');
          const [pending, start] = useTransition();
          const begin = start;
          const value = beginRead(reactive(() => id));
          return <button onClick={() => begin(() => id = 'two')}>{value.data}:{pending()}</button>
        }`,
        profile,
      )
      assert.deepEqual(result.diagnostics, [], `${setup}: ${JSON.stringify(result.diagnostics)}`)
      assert.ok(result.code)
    }
    const namespaced = compile(
      `import { $state } from 'fict';
      import * as Runtime from 'fict'; import * as Query from 'fict/plus';
      import * as Advanced from 'fict/advanced';
      const api = Query.resource(async (_, id) => id);
      export function App() {
        let id = $state('one'); const transition = Runtime.useTransition();
        const value = api.read(Advanced.reactive(() => id));
        return <button onClick={() => transition[1](() => id = 'two')}>{value.data}</button>
      }`,
      profile,
    )
    assert.deepEqual(namespaced.diagnostics, [])
  }
})

test('direct resource exports retain their factory contract across aliases', () => {
  for (const declaration of [
    'export const api = resource(async (_, id) => id)',
    'const api = resource(async (_, id) => id); export { api }',
    'const api = resource(async (_, id) => id); const alias = api; export { alias }',
  ]) {
    for (const profile of profiles) {
      const result = compile(
        `${imports} ${declaration};
        export function App(){ let id=$state(0); const value=api.read(reactive(()=>id)); return <p>{value.data}</p> }`,
        profile,
      )
      assert.deepEqual(result.diagnostics, [])
      assert.ok(result.code)
    }
  }
})

test('resource metadata travels through re-exports and keeps replaced methods call-by-value', () => {
  const build = (code, filename, metadata = []) =>
    binding.transformSync({
      code,
      filename,
      moduleKind: 'commonjs',
      metadata,
      options: { dev: false, strictGuarantee: true },
    })
  const input = (request, result) => ({
    request,
    resolvedId: request + '.ts',
    status: 'resolved',
    metadata: result.moduleMetadata,
    fingerprint: 'resource-' + request,
  })
  const provider = build(
    "import {resource} from 'fict/plus'; export const users = resource(async (_, id) => id)",
    '/provider.ts',
  )
  const barrel = build("export {users as records} from './provider'", '/barrel.ts', [
    input('./provider', provider),
  ])
  assert.equal(provider.moduleMetadata.exports.users, 'resource')
  assert.equal(barrel.moduleMetadata.exports.records, 'resource')
  const consumer = build(
    `import * as service from './barrel'
    const begin = service.records.read
    const field = 'read'
    export function useRecords(name){return service.records.read({name})}
    export function useCaptured(name){return begin({name})}
    export function useOptional(name){const view = service.records.read?.({name}); return view}
    export function useIndexed(name){const view = service.records[field]({name}); return view}
    export function useConditional(name){const view = service.records?.read?.({name}); return view}
    export function readOnce(name){return service.records.read({name})}`,
    '/consumer.ts',
    [input('./barrel', barrel)],
  )
  assert.deepEqual(consumer.diagnostics, [])
  const api = require('../packages/fict/dist/plus.cjs').resource(async (_, args) => args)
  const { isReactive } = require('../packages/fict/dist/advanced.cjs')
  const load = records => {
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', consumer.code)(
      id =>
        id === './barrel'
          ? { records }
          : createRequire(path.join(root, 'packages/fict/package.json'))(id),
      mod,
      mod.exports,
    )
    return mod.exports
  }
  api.read = function (value) {
    return [this === api, value, isReactive(value)]
  }
  const current = load(api)
  const readInRender = useView => {
    const { renderToString } = require('../packages/ssr/dist/index.cjs')
    let observed
    function Probe() {
      const view = useView('posts')
      observed = typeof view === 'function' ? view() : view
      return null
    }
    renderToString(() => ({ type: Probe, props: {} }))
    return observed
  }
  assert.deepEqual(current.useRecords('posts'), [true, { name: 'posts' }, false])
  assert.deepEqual(current.useCaptured('posts'), [false, { name: 'posts' }, false])
  for (const useView of [current.useOptional, current.useIndexed, current.useConditional]) {
    assert.deepEqual(readInRender(useView), [true, { name: 'posts' }, false])
  }
  assert.deepEqual(current.readOnce('posts'), [true, { name: 'posts' }, false])
  api.read = undefined
  assert.equal(readInRender(current.useOptional), undefined)
  assert.equal(readInRender(current.useConditional), undefined)
  assert.deepEqual(current.useCaptured('posts'), [false, { name: 'posts' }, false])
  const legacy = {
    read(value) {
      return [this === legacy, isReactive(value), isReactive(value) ? value() : value]
    },
  }
  const previous = load(legacy)
  assert.deepEqual(previous.useRecords('users'), [true, true, { name: 'users' }])
  assert.deepEqual(previous.readOnce('users'), [true, false, { name: 'users' }])
})

test('only an intact resource view can refresh without writing the input state', () => {
  const read = 'const view = api.read(key)'
  for (const [setup, call, safe] of [
    [read, 'view.refresh()', true],
    [read + '; const alias = view', 'alias.refresh()', true],
    [read, "view['refresh']()", true],
    ['', 'api.read(key).refresh()', true],
    [read, 'view.data.refresh()', false],
    [read, 'view.data.push(1)', false],
    [read, 'view.invalidate()', false],
    ['const view = key', 'view.refresh()', false],
    ['api.read = v => v; ' + read, 'view.refresh()', false],
    [read + '; const alias = view; alias.refresh = () => {}', 'view.refresh()', false],
  ]) {
    const code = `${imports} const api=resource(async (_, arg) => arg)
      export function App(){ let key=$state([]); ${setup};
        return <button onClick={()=>${call}}>{key.length}</button> }`
    for (const profile of profiles) {
      const result = compile(code, profile)
      const errors = result.diagnostics.filter(d => d.severity === 'error')
      if (safe) {
        assert.deepEqual(errors, [], code)
        assert.ok(result.code, code)
      } else {
        assert.ok(
          errors.some(d => d.code === 'FICT-M' && d.primarySpan.start === code.lastIndexOf(call)),
          code,
        )
        assert.ok(!result.code, code)
      }
    }
  }
})

test('a repeated projection cannot create a fresh function key on every request', () => {
  const source = body => `${imports}
    const api = resource(async (_, fn) => fn())
    export function App() { ${body} }`
  for (const body of [
    'return <p>{api.read(() => 42).data}</p>',
    'const data = api.read(function key() { return 42 }).data; return <p>{data}</p>',
    "const data = api.read(() => 42)['data']; return <p>{data}</p>",
    'const { loading, data } = api.read(() => 42); return <p>{loading || data}</p>',
    'if (api.read(() => 42).loading) return <i/>; return <p/>',
    'return <p>{api.read(() => 42).error}</p>',
    'const { data } = api?.read(() => 42); return <p>{data}</p>',
    'const { data } = api.read?.(() => 42) ?? {}; return <p>{data}</p>',
    "const field = 'data'; return <p>{(api?.read(() => 42))[field]}</p>",
    'return <p>{api.read(() => 42)[`loading`]}</p>',
    'const read = api.read; return <p>{(read?.(() => 42)).data}</p>',
    'return <p>{(enabled ? api.read(() => 42) : {}).data}</p>',
    'return <p>{(enabled && api.read(() => 42)).data}</p>',
    'return <p>{(api.read(() => 42) || {}).data}</p>',
    'return <p>{(log(), api.read(() => 42)).data}</p>',
    'return <p>{[api.read(() => 42)][0].data}</p>',
    'return <p>{({ view: api.read(() => 42) }).view.data}</p>',
    'return <p>{[{ view: api?.read(() => 42) }][0].view?.error}</p>',
  ]) {
    for (const strictGuarantee of [true, false]) {
      const result = compile(source(body), { strictGuarantee })
      const issues = result.diagnostics.filter(d => d.message.includes('function key'))
      assert.deepEqual(
        issues.map(d => d.code),
        ['FICT-R006'],
        body,
      )
      assert.equal(issues[0].severity, strictGuarantee ? 'error' : 'warning')
      assert.match(issues[0].help, /setup constant/)
      assert.equal(Boolean(result.code), !strictGuarantee)
    }
  }
  for (const body of [
    'const view = api.read(() => 42); return <p>{view.data}</p>',
    'const key = () => 42; return <p>{api.read(key).data}</p>',
    'return <p>{api.read(reactive(() => 42)).data}</p>',
    'const { refresh } = api.read(() => 42); return <button onClick={refresh}/>',
    'return <button onClick={() => log(api.read(() => 42).data)}/>',
    'const view = api?.read(() => 42); return <p>{view.data}</p>',
    'const key = () => 42; const { data } = api?.read(key); return <p>{data}</p>',
    'return <p>{(api.read(() => 42) && other).data}</p>',
    'return <p>{(api.read(() => 42) ? other : another).data}</p>',
    'return <p>{(api.read(() => 42), other).data}</p>',
    'return <p>{[api.read(() => 42), other][1].data}</p>',
    'return <p>{({ one: api.read(() => 42), two: other }).two.data}</p>',
    'return <p>{({ view: api.read(() => 42), view: other }).view.data}</p>',
    'return <p>{(true ? other : api.read(() => 42)).data}</p>',
    'const { data } = true ? other : api?.read(() => 42); return <p>{data}</p>',
  ]) {
    const result = compile(source(body))
    assert.deepEqual(
      result.diagnostics.filter(d => d.severity === 'error'),
      [],
      body,
    )
    assert.ok(result.code, body)
  }
})

test('a plain request function reports only the changing inputs a consumer would miss', () => {
  const setup = body => `${imports}
    import { $effect, untrack } from 'fict'
    const api = resource(async (_, fn) => fn())
    export function App(props) {
      let id = $state(1), page = $state(1); const get = () => id
      register(() => { id++; page++ })
      ${body}
    }`
  const uses = [
    ['const view = api.read(() => id); return <p>{view.data}</p>', '() => id'],
    ['const value = api.read(get).data; return <p>{value}</p>', 'get'],
    ['const { data, loading } = api.read(get); return <p>{loading || data}</p>', 'get'],
    ['const view = api.read(get); if (view.loading) return <i/>; return <p/>', 'get'],
    ['return <p>{api.read(() => id).data}</p>', '() => id'],
    ['const alias = get; const view = api.read(alias); return <p>{view.data}</p>', 'alias'],
    ['const pageView = { view: api.read(get) }; return <p>{pageView.view.data}</p>', 'get'],
    [
      '$effect(() => { log(page); log(api.read(() => page + id).data) }); return <p/>',
      '() => page + id',
    ],
    [
      'if (globalThis.live) reactive(get); const view = api.read(get); return <p>{view.data}</p>',
      'get',
    ],
    [
      'const alias = get; if (globalThis.live) reactive(get); const view = api.read(alias); return <p>{view.data}</p>',
      'alias',
    ],
    [
      'let marked = globalThis.marked; marked ||= reactive(get); const view = api.read(get); return <p>{view.data}</p>',
      'get',
    ],
    [
      'const alias = get; const view = api.read(alias); reactive(get); return <p>{view.data}</p>',
      'alias',
    ],
    [
      'function mark() { reactive(get) } const view = api.read(get); return <p>{view.data}</p>',
      'get',
    ],
    [
      'const other = () => id; reactive(other); const view = api.read(get); return <p>{view.data}</p>',
      'get',
    ],
  ]
  for (const [body, input] of uses) {
    const code = setup(body)
    for (const strictGuarantee of [true, false]) {
      const result = compile(code, { strictGuarantee })
      const issues = result.diagnostics.filter(d => d.severity !== 'info')
      assert.deepEqual(
        issues.map(d => d.code),
        ['FICT-R005'],
        body,
      )
      const [issue] = issues
      assert.equal(issue.severity, strictGuarantee ? 'error' : 'warning')
      assert.equal(code.slice(issue.primarySpan.start, issue.primarySpan.end), input)
      assert.match(issue.message, /fetcher.*`id`/)
      assert.doesNotMatch(issue.message, /`page`/)
      assert.match(issue.help, /reactive\(\(\) => id\)/)
      assert.equal(Boolean(result.code), !strictGuarantee)
    }
  }
  for (const body of [
    'const view = api.read(get); return <p>{id}</p>',
    'const view = api.read(() => 42); return <p>{view.data}</p>',
    'const view = api.read(() => { log(id) }); return <p>{view.data}</p>',
    'const view = api.read(() => untrack(() => id)); return <p>{view.data}</p>',
    'const view = untrack(() => api.read(get)); return <p>{view.data}</p>',
    'reactive(get); const view = api.read(get); return <p>{view.data}</p>',
    'const alias = get; reactive(get); const view = api.read(alias); return <p>{view.data}</p>',
    'const alias = get; reactive(alias); const data = api.read(get).data; return <p>{data}</p>',
    'const marked = reactive(get); const begin = api.read; const view = begin(marked); return <p>{view.data}</p>',
    'const a = get, b = a; const marked = reactive(b); const view = api.read(a); return <p>{view.data}</p>',
    'function key() { return id } const alias = key; reactive(key); return <p>{api.read(alias).data}</p>',
    'const view = api.read(reactive(get)); return <p>{view.data}</p>',
    '$effect(() => { log(id); log(api.read(get).data) }); return <p/>',
    'return <button onClick={() => api.read(get)}>{id}</button>',
  ]) {
    const result = compile(setup(body))
    assert.deepEqual(
      result.diagnostics.filter(d => d.severity !== 'info'),
      [],
      body,
    )
    assert.ok(result.code, body)
  }
})

test('request helpers cannot certify a setup snapshot of a forwarded closure', () => {
  const cases = [
    ['const view = load(() => id); return <p>{view.data}</p>', true],
    ['const data = load(reactive(() => id)).data; return <p>{data}</p>', true],
    ['const { data } = load(get); return <p>{data}</p>', true],
    ['const view = load(get); if (view.loading) return <i/>; return <p>{view.data}</p>', true],
    ['const read = () => api.read(() => id); const view = read(); return <p>{view.data}</p>', true],
    ['const view = load(id + 1); return <p>{view.data}</p>', false],
    ['const view = load(() => 42); return <p>{view.data}</p>', false],
    ['load(() => id); return <p>{id}</p>', false],
    ['const data = api.read(reactive(get)).data; return <p>{data}</p>', false],
  ]
  for (const [body, stale] of cases) {
    const code = `${imports}
      const api = resource(async (_, key) => key)
      const load = key => api.read(key)
      export function App() {
        let id = $state(1); const get = () => id; register(() => id++);
        ${body}
      }`
    for (const profile of profiles) {
      const result = compile(code, profile)
      const errors = result.diagnostics.filter(d => d.severity === 'error')
      assert.deepEqual(
        errors.map(d => d.code),
        stale ? ['FICT-R006'] : [],
        body,
      )
      assert.equal(Boolean(result.code), !stale, body)
    }
  }
})

test('a request getter subscribes the view without subscribing its enclosing effect or selector', () => {
  const timer = '() => log(id)'
  const getter = 'api.read(reactive(() => id))'
  const cases = [
    [`$effect(() => { ${getter}; setTimeout(${timer}) })`, timer],
    [`$effect(() => { props.${getter}; queueMicrotask(${timer}) })`, timer],
    [
      `$effect(() => { const get = () => id; api.read(reactive(get)); Promise.resolve().then(${timer}) })`,
      timer,
    ],
    [`createSelector(() => ${getter}, () => id > 0)`, '() => id > 0'],
    [`$effect(() => { ${getter}; log(id); setTimeout(${timer}) })`, null],
    [`$effect(() => { api.read(id); setTimeout(${timer}) })`, null],
  ]
  for (const [body, late] of cases) {
    const code = `${imports} import { $effect } from 'fict'; import { createSelector } from 'fict/advanced';
      const api = resource(async (_, key) => key)
      export function App(props) { let id = $state(1); ${body};
        return <button onClick={() => id++}>{id}</button> }`
    for (const profile of profiles) {
      const result = compile(code, profile)
      const errors = result.diagnostics.filter(d => d.severity === 'error')
      assert.deepEqual(
        errors.map(d => d.code),
        late ? ['FICT-R005'] : [],
        body,
      )
      if (late) {
        const { start, end } = errors[0].primarySpan
        assert.equal(code.slice(start, end), late, body)
      } else {
        assert.ok(result.code, body)
      }
    }
  }
})

test('projecting a marked request through an opaque read retains closure hints', () => {
  for (const [setup, receiver] of [
    ['', 'props.api'],
    ['import { api } from "external"', 'api'],
    ['const api = resource(async (_, id) => id); api.read = fn => ({ data: fn() })', 'api'],
  ]) {
    const code = `${imports} ${setup};
      export function App(props) { let id = $state(1);
        const data = ${receiver}.read(reactive(() => id)).data;
        return <button onClick={() => id++}>{data}</button> }`
    for (const profile of profiles) {
      const result = compile(code, profile)
      const codes = result.diagnostics.map(d => `${d.severity} ${d.code}`)
      assert.deepEqual([...new Set(codes)].sort(), ['info FICT-R002', 'info FICT-R005'], code)
      assert.ok(result.code, code)
      assert.doesNotMatch(result.code, /__fictReadLive/)
    }
  }
})

test('unknown, overwritten, escaped and asynchronous factory contracts are not certified', () => {
  const cases = [
    `${imports} const api = resource(async (_, id) => id); export function App() { let id=$state(0); api.read(() => id); return <p>{id}</p> }`,
    `import { $state } from 'fict'; import { resource } from 'external'; import { reactive } from 'fict/advanced'; const api=resource(); export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} const api = resource(async (_, id) => id); api.read = fn => fn; export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} const api = resource(async (_, id) => id); const other=api; other.read=fn=>fn; export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} const api = resource(async (_, id) => id); Object.assign(api, {read: fn=>fn}); export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} import { replace } from 'external'; const api = resource(async (_, id) => id); replace(api); export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} import { replace } from 'external'; export const api = resource(async (_, id) => id); replace(api); export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    ...[
      'export const holder = { api }',
      'export const holder = [{ nested: api }]',
      'globalThis.holder = { api }',
      'export default { api }',
      'export class Holder { value = api }',
      'export function fail() { throw api }',
      'export function* getApi() { yield api }',
      'let holder = api; globalThis.saved = holder; holder = {}',
      'export default [{ api }]',
      'export const getter = () => api',
      'export function getApi() { return api }',
      'export const holder = { get value() { return api } }',
      'export const holder = { api }; holder.api = {}',
      'let holder; export { holder }; holder = api',
      'export function Holder() { return <External api={api}/> }',
      'export function Holder() { return <External {...{ api }}/> }',
      'const holder = { api }; globalThis.holder = holder; holder.api = {}',
      'const holder = [api]; globalThis.holder = holder; holder[0] = {}',
      'function expose() { const holder = { api }; globalThis.holder = holder; holder.api = {} }; expose()',
    ].map(
      exposure =>
        `${imports} const api = resource(async (_, id) => id); ${exposure}; export function App(){let id=$state(0);api.read(reactive(()=>id));return <p>{id}</p>}`,
    ),
    `${imports} const api = resource(async (_, id) => id); export function App(){let id=$state(0);api.read(reactive(async()=>{await Promise.resolve(); return id}));return <p>{id}</p>}`,
    `${imports} const api = resource(async (_, id) => id); export function App(){let id=$state(0);api.read(reactive(function*(){yield id}));return <p>{id}</p>}`,
    `${imports} const api = resource(async (_, id) => id); export function App(){let id=$state(0);const reactive=fn=>fn;api.read(reactive(()=>id));return <p>{id}</p>}`,
    `${imports} export function App(){let id=$state(0);const [pending,start]=useTransition();start(async()=>{await Promise.resolve(); id++});return <p>{id}:{pending()}</p>}`,
    `${imports} export function App(){let id=$state(0);let [pending,start]=useTransition();start=fn=>{globalThis.saved=fn};start(()=>id++);return <p>{id}:{pending()}</p>}`,
    `import { $state } from 'fict';import { useTransition } from 'external';export function App(){let id=$state(0);const [pending,start]=useTransition();start(()=>id++);return <p>{id}:{pending()}</p>}`,
    `${imports} Array.prototype[Symbol.iterator]=function*(){yield false;yield fn=>{globalThis.saved=fn}};export function App(){let id=$state(0);const [pending,start]=useTransition();start(()=>id++);return <p>{id}</p>}`,
  ]
  for (const source of cases) {
    for (const profile of profiles) {
      const result = compile(source, profile)
      assert.ok(result.code, source)
      const codes = result.diagnostics.map(d => `${d.severity} ${d.code}`)
      assert.deepEqual([...new Set(codes)].sort(), ['info FICT-R002', 'info FICT-R005'], source)
    }
  }
  const ordinary = compile(
    `${imports} const api=resource(async (_, fn) => fn());export function App(){const result=api.read(()=>123);return <p>{result.data}</p>}`,
  )
  assert.deepEqual(ordinary.diagnostics, [])
  assert.match(ordinary.code, /api\.read\(\(\) => 123\)/)
})

async function flush() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

for (const [index, profile] of profiles.entries()) {
  test(`resource keys and causal transitions update through compiled factory callbacks (${index})`, async () => {
    const { JSDOM } = require('../packages/runtime/node_modules/jsdom')
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
    const globals = [
      'window',
      'document',
      'Node',
      'Element',
      'HTMLElement',
      'SVGElement',
      'Text',
      'Comment',
      'Document',
      'DocumentFragment',
      'Event',
    ]
    const previous = globals.map(name => Object.getOwnPropertyDescriptor(globalThis, name))
    globals.forEach(name =>
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: dom.window[name],
      }),
    )
    const filename = path.join(
      root,
      'packages/fict',
      `.native-factory-callbacks-${process.pid}-${index}.mjs`,
    )
    let stop
    try {
      const transitionSetup = [
        'const [pending,start]=useTransition();',
        'const make=useTransition;const pair=make();const pending=pair[0];const start=pair[1];',
        'const [pending,baseStart]=Runtime.useTransition();const start=baseStart;',
      ][Math.floor(index / 2)]
      const pendingRead = Math.floor(index / 2) === 1 ? 'pair[0]()' : 'pending()'
      const compiled = compile(
        `${imports} import { render } from 'fict'; import * as Runtime from 'fict';
        export const requests = [];
        export const releases = [];
        export const aborted = [];
        export const identities = [];
        const api = resource({ cache: { mode: 'none' }, fetch: ({signal}, id) => {
          requests.push(id);
          signal.addEventListener('abort', () => aborted.push(id));
          return new Promise(resolve => releases.push(() => resolve('loaded:' + id)));
        }});
        function App(){
          let id=$state('one');${transitionSetup}
          const alias=pending;
          identities.push(typeof pending, alias === pending, typeof start);
          const pendingLabel=${pendingRead} ? 'pending' : 'settled';
          const read=api.read;
          const view=${['read(reactive(()=>id))', 'api.read(id)', 'api.read(reactive(()=>id))'][Math.floor(index / 2)]};
          return <section><button onClick={()=>start(()=>id='two')}>Next</button>
            <button onClick={()=>start(()=>id='three')}>Supersede</button>
            <p data-testid="pending">{${pendingRead} ? 'pending' : 'settled'}</p>
            <p data-testid="derived-pending">{pendingLabel}</p>
            <p data-testid="result">{view.loading ? 'loading' : view.data}</p></section>
        }
        export const mount=container=>render(()=> <App/>,container);`,
        profile,
      )
      assert.deepEqual(compiled.diagnostics, [])
      await writeFile(filename, compiled.code)
      const fixture = await import(pathToFileURL(filename).href)
      const container = document.createElement('div')
      document.body.append(container)
      stop = fixture.mount(container)
      await flush()
      assert.deepEqual(fixture.identities, ['function', true, 'function'])
      assert.deepEqual(fixture.requests, ['one'])
      fixture.releases[0]()
      await flush()
      assert.equal(container.querySelector('[data-testid="result"]').textContent, 'loaded:one')
      container.querySelectorAll('button')[0].click()
      await flush()
      assert.deepEqual(fixture.requests, ['one', 'two'])
      assert.equal(container.querySelector('[data-testid="pending"]').textContent, 'pending')
      assert.equal(
        container.querySelector('[data-testid="derived-pending"]').textContent,
        'pending',
      )
      container.querySelectorAll('button')[1].click()
      await flush()
      assert.deepEqual(fixture.requests, ['one', 'two', 'three'])
      assert.ok(fixture.aborted.includes('two'))
      fixture.releases[1]()
      await flush()
      assert.equal(container.querySelector('[data-testid="pending"]').textContent, 'pending')
      fixture.releases[2]()
      await flush()
      assert.equal(container.querySelector('[data-testid="result"]').textContent, 'loaded:three')
      assert.equal(container.querySelector('[data-testid="pending"]').textContent, 'settled')
      assert.equal(
        container.querySelector('[data-testid="derived-pending"]').textContent,
        'settled',
      )
      container.querySelectorAll('button')[0].click()
      await flush()
      assert.equal(fixture.requests.at(-1), 'two')
      stop()
      stop = undefined
      assert.equal(container.childNodes.length, 0)
      assert.equal(fixture.aborted.filter(id => id === 'two').length, 2)
      const requests = fixture.requests.length
      fixture.releases.at(-1)()
      await flush()
      assert.equal(fixture.requests.length, requests)
    } finally {
      stop?.()
      await unlink(filename).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      globals.forEach((name, i) => {
        if (previous[i]) Object.defineProperty(globalThis, name, previous[i])
        else delete globalThis[name]
      })
      dom.window.close()
    }
  })
}
