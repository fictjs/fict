import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const native = require(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(root, 'target/release/fict_compiler_napi.node'),
)
const runtime = require(path.join(root, 'packages/runtime/dist/index.cjs'))
const internal = require(path.join(root, 'packages/runtime/dist/internal.cjs'))
const ssr = require(path.join(root, 'packages/ssr/dist/index.node.cjs'))
const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
const source = readme.split('### Async data fetching\n')[1]?.match(/```tsx\n([\s\S]*?)\n```/)?.[1]
assert.ok(source, 'The README async example must remain executable')

for (const optimizeLevel of ['disabled', 'safe', 'full'])
  for (const fineGrainedDom of [true, false]) {
    test(`README async example owns successful and rejected requests: ${optimizeLevel}, DOM=${fineGrainedDom}`, async () => {
      const result = native.transformSync({
        code: source + '\nexport { UserProfile }',
        filename: '/readme-async.tsx',
        moduleKind: 'commonjs',
        options: {
          dev: false,
          strictGuarantee: true,
          optimize: optimizeLevel !== 'disabled',
          optimizeLevel: optimizeLevel === 'full' ? 'full' : 'safe',
          fineGrainedDom,
        },
      })
      assert.ok(result.code, JSON.stringify(result.diagnostics))
      assert.ok(
        result.diagnostics.every(d => d.guaranteeClass === 'advisory'),
        JSON.stringify(result.diagnostics),
      )
      assert.match(result.code, /__fictUseAsyncMemo/)
      const module = { exports: {} }
      new Function('require', 'module', 'exports', result.code)(
        name => {
          if (name === 'fict') return runtime
          if (name === 'fict/internal') return internal
          throw new Error(`Unexpected dependency ${name}`)
        },
        module,
        module.exports,
      )
      const previousFetch = globalThis.fetch
      try {
        for (const ok of [true, false]) {
          const requests = []
          globalThis.fetch = async (url, options) => {
            requests.push({ url, signal: options.signal })
            return { ok, status: ok ? 200 : 503, json: async () => ({ name: 'Alice' }) }
          }
          const html = await ssr.renderToStringAsync(() => ({
            type: module.exports.UserProfile,
            props: {},
          }))
          assert.match(html, ok ? /Alice/ : /Request failed: 503/)
          assert.equal(requests.length, 1)
          assert.equal(requests[0].url, '/api/user/1')
          assert.ok(requests[0].signal instanceof AbortSignal)
          assert.equal(
            requests[0].signal.aborted,
            true,
            'The completed SSR request releases transport ownership',
          )
        }
      } finally {
        globalThis.fetch = previousFetch
      }
    })
  }

/** The only code block of a page that contains `text`. */
function example(file, text) {
  const blocks = readFileSync(path.join(root, file), 'utf8').matchAll(/```tsx\n([\s\S]*?)\n```/g)
  const found = Array.from(blocks, match => match[1]).filter(code => code.includes(text))
  assert.equal(found.length, 1, `${file}: ${text}`)
  return found[0]
}

function compileStrict(code, metadata = []) {
  const result = native.transformSync({
    code,
    filename: '/example.tsx',
    moduleKind: 'commonjs',
    metadata,
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(
    result.diagnostics.filter(d => d.severity === 'error'),
    [],
    code,
  )
  return result
}

const answer = (...args) => ({ kind: 'call', exportName: 'answer', arguments: args })
const select = id => ({ kind: 'call', exportName: 'select', arguments: [id] })

/** `expected` lists the page after each step and the requests that the step sent. */
async function assertFollows(source, page, expected, users) {
  const metadata = users && {
    request: './users',
    resolvedId: '/users.ts',
    status: 'resolved',
    metadata: users.moduleMetadata,
    fingerprint: 'sha256:users',
  }
  const { code } = compileStrict(
    `${source}
    import {$state,render} from 'fict';
    const requests=[];let sent=0;let host;let go=()=>{};
    globalThis.fetch=url=>new Promise((resolve,reject)=>{requests.push({url,resolve,reject})});
    export const select=id=>go(id);
    export const answer=(status,body)=>{
      const {resolve,reject}=requests.at(-1);
      if(status)resolve({ok:status===200,status,json:async()=>body});
      else reject(new Error(body));
    };
    export const mount=target=>{host=target;return render(()=>${page},host)};
    export const observe=()=>{
      const urls=requests.slice(sent).map(request=>request.url);sent=requests.length;
      return [host.innerHTML.replace(/<!--.*?-->/g,''),...urls];
    };`,
    metadata && [metadata],
  )
  const previousFetch = globalThis.fetch
  try {
    const trace = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      modules: users && { './users': users.code },
      steps: expected.flatMap(([step]) => [...(step ? [step] : []), { kind: 'record' }]),
    })
    assert.deepEqual(
      trace.map(record => record.value),
      expected.map(([, ...record]) => record),
      source,
    )
  } finally {
    globalThis.fetch = previousFetch
  }
}

test('the list examples show the request while it loads and what it returned', async () => {
  const rows = [
    { id: 1, title: 'One', name: 'One' },
    { id: 2, title: 'Two', name: 'Two' },
  ]
  const list = '<ul><li>One</li><li>Two</li></ul>'
  for (const [file, name, url, failure] of [
    ['docs/api-reference.md', 'PostList', '/api/posts', '<div>Error: Error: offline</div>'],
    ['docs/cycle-protection.md', 'List', '/api/items', '<ul></ul>'],
  ]) {
    const source = example(file, `Resource.read()\n\n  if (`)
    const loading = [null, '<div>Loading...</div>', url]
    await assertFollows(source, `<${name}/>`, [loading, [answer(200, rows), list]])
    await assertFollows(source, `<${name}/>`, [loading, [answer(0, 'offline'), failure]])
  }
})

test('the profile examples follow the id, failures and a retry with one request each', async () => {
  const loading = '<p>Loading…</p>'
  for (const [file, retry, args, hookArgs] of [
    ['guide/async.md', '<button>Try again</button>', '{ id }', '{ id: id() }'],
    ['api/resource.md', '<button>Retry</button>', 'reactive(() => id)', 'reactive(id)'],
  ]) {
    const read = `const user = users.read(${args})`
    const source = example(`packages/docs-site/docs/${file}`, read)
    const component = source.slice(source.indexOf('function UserProfile'))
    const request = source.slice(0, -component.length)
    const page =
      'function Page(){let id=$state("1");go=next=>{id=next};return <UserProfile id={id}/>}'
    const expected = [
      [null, loading, '/api/users/1'],
      [answer(200, { name: 'Ann' }), '<h1>Ann</h1>'],
      [select('2'), loading, '/api/users/2'],
      [answer(503), retry],
      [{ kind: 'click', selector: 'button' }, loading, '/api/users/2'],
      [answer(200, { name: 'Bob' }), '<h1>Bob</h1>'],
      [select('1'), '<h1>Ann</h1>'],
    ]
    await assertFollows(`${source}\n${page}`, '<Page/>', expected)

    // The same component with a hook that reads the request, in this module and in another one.
    for (const [returned, setup, prefix] of [
      ['user', 'const user=useUser(()=>id)', 'user.'],
      ['{user}', 'const {user}=useUser(()=>id)', 'user.'],
      ['{user}', 'const page=useUser(()=>id)', 'page.user.'],
      ['{page:{user}}', 'const {page}=useUser(()=>id)', 'page.user.'],
      ['[user]', 'const [user]=useUser(()=>id)', 'user.'],
      ['user', 'const {loading,error,data,refresh}=useUser(()=>id)', ''],
    ]) {
      const hook = `${request}
        export function useUser(id: () => string){const user=users.read(${hookArgs});return ${returned}}`
      const consumer = component.replace(read, setup).replaceAll('user.', prefix)
      await assertFollows(`${hook}\n${consumer}\n${page}`, '<Page/>', expected)
      const app = `import {useUser} from './users';\n${consumer}\n${page}`
      await assertFollows(app, '<Page/>', expected, compileStrict(hook))
    }
  }
})

test('the query example of the router is accepted', () => {
  const { code } = compileStrict(
    example('packages/router/docs/api.md', 'function UserProfile({ id }'),
  )
  assert.match(code, /createConditional/)
})
