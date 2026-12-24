import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const native = require(
  process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
)

function compile(code, options = {}, allowedDiagnostics = []) {
  const result = native.transformSync({
    code,
    filename: '/bug-regressions.tsx',
    moduleKind: 'commonjs',
    options: { dev: false, strictGuarantee: true, ...options },
  })
  assert.deepEqual(
    result.diagnostics.filter(d => !allowedDiagnostics.includes(d.code) || d.severity === 'error'),
    [],
  )
  assert.ok(result.code)
  return result.code
}

test('incomplete callable reachability does not hide an escaping reactive closure', () => {
  const result = native.transformSync({
    filename: '/history.tsx',
    options: { strictGuarantee: true },
    code: `import { $state } from 'fict'
      export function App(holder) {
        const count = $state(0)
        let current = { action: () => count }
        const previous = current
        current = { previous }
        holder.callback = current.previous.action
        return count
      }`,
  })
  assert.ok(result.code)
  assert.deepEqual(
    result.diagnostics.map(d => [d.code, d.severity]),
    [['FICT-R002', 'info']],
  )
})

test('returned callback diagnostics survive an unrelated immutable history', () => {
  for (const history of [
    '',
    'let step = { index: 0 }; const previous = step; step = { previous }',
  ]) {
    const result = native.transformSync({
      filename: '/returned.tsx',
      options: { strictGuarantee: true },
      code: `import { $state } from 'fict'
        export function App(values) {
          let count = $state(0)
          ${history}
          function make() { return () => values.forEach(() => { count++ }) }
          const callback = make()
          callback()
          return count
        }`,
    })
    assert.ok(result.code)
    const hints = result.diagnostics.filter(d => d.severity === 'info').map(d => d.code)
    assert.ok(hints.includes('FICT-R002'))
    assert.ok(hints.includes('FICT-R005'))
  }
})

test('a hook result with accessors keeps plain writes only when strict checks are off', async () => {
  const code = `
      import { $state, render } from 'fict'
      let root
      function usePair() { const count = $state(0); return [count] }
      function useCounter() { const count = $state(0); return { count } }
      function App() {
        let pair = usePair()
        const counter = useCounter()
        const alias = (0, counter)
        pair = [1]
        alias.count = 3
        alias.count++
        return <span>{pair[0]}:{alias.count}</span>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() { return root.textContent }
    `
  assert.deepEqual(
    await executeDomCommonJs(compile(code, { strictGuarantee: false }, ['FICT-H002']), {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [{ kind: 'record', label: 'mounted' }],
    }),
    [{ label: 'mounted', value: '1:4' }],
  )
  const strict = native.transformSync({
    code,
    filename: '/bug-regressions.tsx',
    options: { strictGuarantee: true },
  })
  assert.ok(!strict.code)
  assert.deepEqual(
    strict.diagnostics.map(d => [d.code, d.severity]),
    [
      ['FICT-H002', 'error'],
      ['FICT-H002', 'error'],
    ],
  )
})

for (const strictGuarantee of [false, true]) {
  test(`bindings returned by hooks with their own state can be reassigned (strictGuarantee=${strictGuarantee})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function useCount() { const count = $state(1); return count }
      function useWrapped() {
        const count = $state(2)
        const read = () => count
        const wrap = () => read()
        return wrap()
      }
      function App() {
        let count = useCount()
        let wrapped = useWrapped()
        count = 2
        wrapped = 3
        return <span>{count}:{wrapped}</span>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() { return root.textContent }
    `,
      { strictGuarantee },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [{ kind: 'record', label: 'mounted' }],
      }),
      [{ label: 'mounted', value: '2:3' }],
    )
  })

  test(`immutable history preserves callback effects (strictGuarantee=${strictGuarantee})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let count = $state(0)
        let current = { action: () => count++ }
        const previous = current
        current = { label: 'Undo', previous }
        return <button onClick={() => current.previous.action()}>{current.label}:{count}</button>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() { return root.textContent }
    `,
      { strictGuarantee },
    )
    const observations = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'clicked' },
      ],
    })
    assert.deepEqual(observations, [
      { label: 'initial', value: 'Undo:0' },
      { label: 'clicked', value: 'Undo:1' },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`option value preserves the label fallback (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let value = $state('initial')
        return <div><select><option value={value}>Label</option><option prop:value={value}>Forced</option></select>
          <button id="remove" onClick={() => value = undefined}>remove</button>
          <button id="empty" onClick={() => value = ''}>empty</button></div>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() { return [...root.querySelectorAll('option')].map(o => [o.getAttribute('value'), o.value]) }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#remove' },
        { kind: 'record', label: 'missing' },
        { kind: 'click', selector: '#empty' },
        { kind: 'record', label: 'empty' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: [
          ['initial', 'initial'],
          ['initial', 'initial'],
        ],
      },
      {
        label: 'missing',
        value: [
          [null, 'Label'],
          ['', ''],
        ],
      },
      {
        label: 'empty',
        value: [
          ['', ''],
          ['', ''],
        ],
      },
    ])
  })
}

for (const detached of [false, true]) {
  test(`bug 1: keyed rows and refs exist synchronously at mount (detached=${detached})`, async () => {
    const code = compile(`
      import { $state, render, onMount } from 'fict'
      let root, atMount, afterRender, rowMounts = []
      const refs = []
      function Row(props) {
        let element
        onMount(() => { rowMounts.push(root.contains(element)) })
        return <li ref={el => { element = el; refs[props.id] = el }}>{props.id}</li>
      }
      function App() {
        let items = $state([0, 1])
        onMount(() => { atMount = [root.querySelectorAll('li').length, refs.length] })
        return <div><button onClickCapture={() => { items = [...items, items.length] }}>add</button>
          <ul>{items.map(id => <Row key={id} id={id} />)}</ul></div>
      }
      export function mount(container) {
        if (${detached}) container.remove()
        root = container
        const dispose = render(() => <App />, root)
        afterRender = root.querySelector('ul').textContent
        return dispose
      }
      export function observe() {
        return { atMount, afterRender, text: root.querySelector('ul').textContent, rowMounts }
      }
    `)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: { atMount: [2, 2], afterRender: '01', text: '01', rowMounts: [true, true] },
      },
      {
        label: 'updated',
        value: { atMount: [2, 2], afterRender: '01', text: '012', rowMounts: [true, true, true] },
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 2: bigint children render and update (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let count = $state(1n)
        return <div><button onClick={() => count++}>inc</button>
          <p>{count}</p><b>{0n}</b><i>{[2n, 3n]}</i></div>
      }
      export function mount(container) { root = container; return render(() => <App />, root) }
      export function observe() { return ['p','b','i'].map(tag => root.querySelector(tag).textContent) }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['1', '0', '23'] },
      { label: 'updated', value: ['2', '0', '23'] },
    ])
  })
}

for (const expression of [
  'name ? <Profile name={name} /> : <i>login</i>',
  'name && <Profile name={name} />',
]) {
  test(`bug 31: truthy updates preserve conditional component identity (${expression})`, async () => {
    const code = compile(`
      import { $state, render, onMount } from 'fict'
      let root, first, mounts = 0
      function Profile(props) {
        let edits = $state(0)
        onMount(() => { mounts++ })
        return <b onClick={() => edits++}>{props.name}:{edits}</b>
      }
      function App() {
        let name = $state('ann')
        return <div><button onClick={() => { name += '!' }}>rename</button>
          <section>{${expression}}</section></div>
      }
      export function mount(container) {
        root = container
        const dispose = render(() => <App />, root)
        first = root.querySelector('b')
        return dispose
      }
      export function observe() {
        return { text: root.querySelector('b').textContent, same: root.querySelector('b') === first, mounts }
      }
    `)
    assert.match(code, /createConditional/)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'click', selector: 'b' },
        { kind: 'click', selector: 'b' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'renamed' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'renamed', value: { text: 'ann!:2', same: true, mounts: 1 } },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 39: empty text hydrates strictly and updates (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root, first, preserved
      const issues = []
      function App() {
        let n = $state(1)
        return <div><button onClick={() => n++}>inc</button>
          {n > 0 && <span>{n} item{n !== 1 ? 's' : ''} left</span>}</div>
      }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App />)
        first = root.querySelector('span')
        const dispose = hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => { issues.push(issue.code) } })
        preserved = root.querySelector('span') === first
        return dispose
      }
      export function observe() { return { text: root.querySelector('span').textContent, same: preserved, issues } }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'hydrated' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'hydrated', value: { text: '1 item left', same: true, issues: [] } },
      { label: 'updated', value: { text: '2 items left', same: true, issues: [] } },
    ])
  })
}

for (const initial of ['x', '']) {
  test(`bug 9: adjacent dynamic text claims SSR nodes (initial=${JSON.stringify(initial)})`, async () => {
    const code = compile(`
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root
      const issues = []
      function Pair(props) { return <><b>{props.a}</b><i>!</i></> }
      function App() {
        let a = $state(${JSON.stringify(initial)}), b = $state(1)
        const rows = [1, 2]
        return <div><button onClick={() => { a += 'y'; b++ }}>inc</button>
          <p>{a}{b}{a}</p><p>{a} {b}</p><p><b>static</b>{b}</p>
          <p>{b > 0 && <i>yes</i>}{b}</p><p><Pair a={a}/>{b}</p>
          <ul>{rows.map(k => <li key={k}>{k}{b}</li>)}</ul>
        </div>
      }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App />)
        return hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => { issues.push(issue.code) } })
      }
      export function observe() { return { text: Array.from(root.querySelectorAll('p,li'), element => element.textContent), issues } }
    `)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'hydrated' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'hydrated',
        value: {
          text: [
            `${initial}1${initial}`,
            `${initial} 1`,
            'static1',
            'yes1',
            `${initial}!1`,
            '11',
            '21',
          ],
          issues: [],
        },
      },
      {
        label: 'updated',
        value: {
          text: [
            `${initial}y2${initial}y`,
            `${initial}y 2`,
            'static2',
            'yes2',
            `${initial}y!2`,
            '12',
            '22',
          ],
          issues: [],
        },
      },
    ])
  })
}

for (const control of ['if', 'switch']) {
  test(`bug 32: ${control} return ranges hydrate and switch branches`, async () => {
    const small = `<div><button onClick={() => { n = (n + 1) % 3 }}>next</button>small{n}</div>`
    const big = `<p><button onClick={() => { n = (n + 1) % 3 }}>next</button>big{n}</p>`
    const body =
      control === 'if'
        ? `if (n > 1) return ${big}; return ${small}`
        : `switch(n) { case 2: return ${big}; default: return ${small} }`
    const code = compile(`
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root, preserved
      const issues = []
      function App() { let n = $state(0); ${body} }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App />)
        const first = root.querySelector('button')
        const dispose = hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => { issues.push(issue.code) } })
        preserved = root.querySelector('button') === first
        return dispose
      }
      export function observe() { return { text: root.textContent, preserved, issues } }
    `)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'hydrated' },
        { kind: 'click', selector: 'button' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'big' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'small' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'hydrated', value: { text: 'nextsmall0', preserved: true, issues: [] } },
      { label: 'big', value: { text: 'nextbig2', preserved: true, issues: [] } },
      { label: 'small', value: { text: 'nextsmall0', preserved: true, issues: [] } },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`statement branches before reactive returns keep setup semantics (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      const VERBOSE = true
      const setups = []
      let root
      function App() {
        let count = $state(0)
        if (VERBOSE) setups.push('statement')
        { if (VERBOSE) setups.push('block') }
        if (count > 1) return <b onClick={() => count++}>many {count}</b>
        return <button onClick={() => count++}>{count}</button>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() { return [root.textContent, setups.join(',')] }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'one' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'many' },
        { kind: 'click', selector: 'b' },
        { kind: 'record', label: 'more' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['0', 'statement,block'] },
      { label: 'one', value: ['1', 'statement,block'] },
      { label: 'many', value: ['many 2', 'statement,block'] },
      { label: 'more', value: ['many 3', 'statement,block'] },
    ])
  })
}

for (const [label, statement] of [
  ['side effect', `if (props.verbose) console.log('render')`],
  ['assignment and side effect', `if (n > 2) { tone = 'loud'; console.log('render') }`],
  [
    'switch assignment and side effect',
    `switch (n) { case 3: tone = 'loud'; break; default: console.log('render') }`,
  ],
]) {
  for (const strictGuarantee of [true, false]) {
    test(`reactive ${label} branches before returns report their own fallback (strict=${strictGuarantee})`, () => {
      const result = native.transformSync({
        filename: '/leading-branch.tsx',
        moduleKind: 'commonjs',
        options: { strictGuarantee },
        code: `import { $state } from 'fict'
          export function App(props) {
            let n = $state(0)
            let tone = 'quiet'
            ${statement}
            if (n > 4) return <b>{tone}:{n}</b>
            return <i>{tone}:{n}</i>
          }`,
      })
      assert.deepEqual(
        result.diagnostics.map(diagnostic => [
          diagnostic.code,
          diagnostic.severity,
          diagnostic.guaranteeClass,
        ]),
        [['FICT-R006', strictGuarantee ? 'error' : 'warning', 'fallback']],
      )
      assert.equal(Boolean(result.code), !strictGuarantee)
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  for (const [label, statement] of [
    ['if', `if (n > 1) { tone = 'loud' }`],
    ['switch', `switch (n) { case 0: case 1: tone = 'quiet'; break; default: tone = 'loud' }`],
  ]) {
    test(`${label} regions before returns stay live inside each branch (fineGrainedDom=${fineGrainedDom})`, async () => {
      const code = compile(
        `
        import { $state, render } from 'fict'
        let root
        function App() {
          let n = $state(0)
          let tone = 'quiet'
          ${statement}
          if (n > 2) return <b onClick={() => n++}>{tone}:{n}</b>
          return <button onClick={() => n++}>{tone}:{n}</button>
        }
        export function mount(host) { root = host; return render(() => <App />, host) }
        export function observe() { return root.textContent }
      `,
        { fineGrainedDom },
      )
      const observations = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'region' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'branch' },
        ],
      })
      assert.deepEqual(observations, [
        { label: 'initial', value: 'quiet:0' },
        { label: 'region', value: 'loud:2' },
        { label: 'branch', value: 'loud:3' },
      ])
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`local tag aliases close reactive JSX elements (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function Frame(props) { return <section data-x={props.x}>{props.children}</section> }
      const ui = { Frame }
      function Box(props) {
        const Tag = props.as ?? 'div'
        return <Tag class="box" title={props.label}>{props.children}</Tag>
      }
      function Panel(props) {
        const UI = props.ui
        return <UI.Frame x={props.x}>{props.x}</UI.Frame>
      }
      function App() {
        let tag = $state('section')
        let Mark = $state('b')
        let n = $state(1)
        return <main>
          <button onClick={() => { tag = 'article'; Mark = 'i'; n++ }}>next</button>
          <Box as={tag} label={'n' + n}>{n}</Box>
          <Panel ui={ui} x={n} />
          <Mark>{n}</Mark>
        </main>
      }
      export function mount(host) { root = host; return render(() => <App />, host) }
      export function observe() {
        return [...root.querySelector('main').children].slice(1).map(element => [
          element.localName,
          element.getAttribute('title') ?? element.getAttribute('data-x'),
          element.textContent,
        ])
      }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'next' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: [
          ['section', 'n1', '1'],
          ['section', '1', '1'],
          ['b', null, '1'],
        ],
      },
      {
        label: 'next',
        value: [
          ['article', 'n2', '2'],
          ['section', '2', '2'],
          ['i', null, '2'],
        ],
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  for (const parent of ['p', 'svg']) {
    test(`destructured props rest stays live in VNode output (fineGrainedDom=${fineGrainedDom}; parent=${parent})`, async () => {
      const code = compile(
        `
        import { $state, render } from 'fict'
        let root
        function Child(props) { return <i data-a={props.a}>{props.a}</i> }
        function Link({ label, ...rest }) {
          return <a data-label={label} data-b={rest.b}>{rest.a}<Child {...rest} /><Child a={rest.a} /></a>
        }
        function App() {
          let n = $state(1)
          return <div><button onClick={() => n++}>next</button><${parent}><Link label="L" a={n} b={'b' + n} /></${parent}></div>
        }
        export function mount(host) { root = host; return render(() => <App />, host) }
        export function observe() {
          const link = root.querySelector('a')
          return [
            link.namespaceURI === 'http://www.w3.org/2000/svg',
            link.getAttribute('data-b'),
            link.textContent,
            [...link.querySelectorAll('i')].map(child => child.getAttribute('data-a')),
          ]
        }
      `,
        { fineGrainedDom },
      )
      const result = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'next' },
        ],
      })
      const svg = parent === 'svg'
      assert.deepEqual(result, [
        { label: 'initial', value: [svg, 'b1', '111', ['1', '1']] },
        { label: 'next', value: [svg, 'b2', '222', ['2', '2']] },
      ])
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 34: context providers hydrate their live subtree (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, createContext, useContext, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      const Theme = createContext('default')
      let root, preserved
      const issues = []
      function Leaf() { const theme = useContext(Theme); return ${fineGrainedDom ? '<span>leaf:{theme}</span>' : '<span>leaf:<em>{theme}</em></span>'} }
      function App() {
        let theme = $state('dark')
        return <div><button onClick={() => { theme = 'light' }}>light</button>
          <Theme.Provider value={theme}><Leaf/><b>static</b>
            <Theme.Provider value="inner"><Leaf/></Theme.Provider>
          </Theme.Provider><i>tail</i></div>
      }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App />)
        const first = root.querySelector('span')
        const dispose = hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => { issues.push(issue.code) } })
        preserved = root.querySelector('span') === first
        return dispose
      }
      export function observe() { return { text: root.textContent, preserved, issues } }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'hydrated' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'hydrated',
        value: { text: 'lightleaf:darkstaticleaf:innertail', preserved: true, issues: [] },
      },
      {
        label: 'updated',
        value: { text: 'lightleaf:lightstaticleaf:innertail', preserved: true, issues: [] },
      },
    ])
  })
}

for (const Boundary of ['Suspense', 'ErrorBoundary']) {
  for (const fineGrainedDom of [true, false]) {
    test(`bug 23: ${Boundary} direct children remain reactive (fineGrainedDom=${fineGrainedDom})`, async () => {
      const code = compile(
        `
        import { $state, render, ${Boundary} } from 'fict'
        let root
        function A() { return <b>A</b> }
        function B() { return <b>B</b> }
        function App() {
          let n = $state(1), items = $state(['x'])
          return <div><button onClick={() => { n++; items = [...items, 'y' + n] }}>inc</button>
            <p><${Boundary} fallback="fallback">{n}</${Boundary}></p>
            <p><${Boundary} fallback="fallback">{items.map(item => <span key={item}>{item}</span>)}</${Boundary}></p>
            <p><${Boundary} fallback="fallback">{n % 2 ? <A/> : <B/>}</${Boundary}></p>
            <p><${Boundary} fallback="fallback">{n % 2 > 0 && <i>shown</i>}</${Boundary}></p>
            <p><${Boundary} fallback="fallback"><span>{n}</span></${Boundary}></p>
          </div>
        }
        export function mount(container) { root = container; return render(() => <App />, root) }
        export function observe() { return Array.from(root.querySelectorAll('p'), element => element.textContent) }
      `,
        { fineGrainedDom },
      )
      const result = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'updated' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'again' },
        ],
      })
      assert.deepEqual(result, [
        { label: 'initial', value: ['1', 'x', 'A', 'shown', '1'] },
        { label: 'updated', value: ['2', 'xy2', 'B', '', '2'] },
        { label: 'again', value: ['3', 'xy2y3', 'A', 'shown', '3'] },
      ])
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 35: SSR preserves boolean form and media properties (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root
      function App() {
        let on = $state(true), off = $state(false)
        return <div><input id="static" type="checkbox" checked readOnly />
          <input id="dynamic" type="checkbox" checked={on} readOnly={on} />
          <input id="off" type="checkbox" checked={off} readOnly={off} />
          <select multiple><option value="a" selected>A</option><option value="b" selected={on}>B</option><option value="c" selected={off}>C</option></select>
          <video id="muted" muted/><audio id="sound" muted={off}/>
        </div>
      }
      export function mount(container) {
        root = container; root.innerHTML = renderToString(() => <App />)
        return () => root.replaceChildren()
      }
      export function observe() {
        return {
          inputs: Array.from(root.querySelectorAll('input'), input => [input.checked, input.readOnly]),
          multiple: root.querySelector('select').multiple,
          options: Array.from(root.querySelectorAll('option'), option => [option.selected, option.hasAttribute('selected')]),
          media: [root.querySelector('video').hasAttribute('muted'), root.querySelector('audio').hasAttribute('muted')],
        }
      }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [{ kind: 'record', label: 'server' }],
    })
    assert.deepEqual(result, [
      {
        label: 'server',
        value: {
          inputs: [
            [true, true],
            [true, true],
            [false, false],
          ],
          multiple: true,
          options: [
            [true, true],
            [true, true],
            [false, false],
          ],
          media: [true, false],
        },
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 7: inline fragments preserve flattened DOM paths and text runs (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let n = $state(1)
        return <div><section><><button id="inc" onClick={() => n++}>inc</button>
          <span title={'t' + n}><><i>{n}</i></></span></></section>
          <p id="text">x<><>{n}</></>y</p>
          <p id="joined">a<>b<></></>c<button id="next" onClick={() => n++}>next</button><em>{n}</em></p>
          <table><><tr><td>{n}</td></tr></><tr><td>{n + 1}</td></tr></table>
        </div>
      }
      export function mount(container) { root = container; return render(() => <App />, root) }
      export function observe() { return {
        title: root.querySelector('span').title, number: root.querySelector('i').textContent,
        text: root.querySelector('#text').textContent, joined: root.querySelector('#joined').textContent,
        cells: Array.from(root.querySelectorAll('td'), el => el.textContent),
        bodies: root.querySelectorAll('tbody').length,
      } }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#inc' },
        { kind: 'record', label: 'updated' },
        { kind: 'click', selector: '#next' },
        { kind: 'record', label: 'again' },
      ],
    })
    assert.deepEqual(
      result,
      [1, 2, 3].map((n, i) => ({
        label: ['initial', 'updated', 'again'][i],
        value: {
          title: 't' + n,
          number: '' + n,
          text: 'x' + n + 'y',
          joined: 'abcnext' + n,
          cells: ['' + n, '' + (n + 1)],
          bodies: 1,
        },
      })),
    )
  })
}

for (const fineGrainedDom of [true, false]) {
  for (const ssr of [false, true]) {
    test(`bug 8: AND preserves falsy operands and updates (fineGrainedDom=${fineGrainedDom}, ssr=${ssr})`, async () => {
      const code = compile(
        `
        import { $state, render, hydrate } from 'fict'
        import { renderToString } from '@fictjs/ssr'
        let root, first
        const issues = []
        function App() {
          let n = $state<any>(0)
          return <div>
            <button id="nan" onClick={() => n = NaN}>NaN</button>
            <button id="false" onClick={() => n = false}>false</button>
            <button id="bigint" onClick={() => n = 0n}>0n</button>
            <button id="one" onClick={() => n = 1}>one</button>
            <button id="two" onClick={() => n = 2}>two</button>
            <button id="zero" onClick={() => n = 0}>zero</button>
            <p>{n && <em>x</em>}</p><b>{n && 'txt'}</b>
          </div>
        }
        export function mount(container) {
          root = container
          if (${ssr}) {
            root.innerHTML = renderToString(() => <App />)
            return hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => issues.push(issue.code) })
          }
          return render(() => <App />, root)
        }
        export function observe() {
          const node = root.querySelector('em')
          if (node && !first) first = node
          return [root.querySelector('p').textContent, root.querySelector('b').textContent, issues, ${fineGrainedDom} ? !node || node === first : true]
        }
      `,
        { fineGrainedDom },
      )
      const steps = [{ kind: 'record', label: 'initial' }]
      for (const value of ['nan', 'false', 'bigint', 'one', 'two', 'zero']) {
        steps.push({ kind: 'click', selector: '#' + value }, { kind: 'record', label: value })
      }
      const result = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps,
      })
      assert.deepEqual(
        result,
        [
          ['initial', '0', '0'],
          ['nan', 'NaN', 'NaN'],
          ['false', '', ''],
          ['bigint', '0', '0'],
          ['one', 'x', 'txt'],
          ['two', 'x', 'txt'],
          ['zero', '0', '0'],
        ].map(([label, a, b]) => ({ label, value: [a, b, [], true] })),
      )
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 33: inserted elements and wrapper children claim their SSR range (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root, before
      const issues = []
      function Wrap(props) { return <section>{props.children}</section> }
      function Layout(props) { return <article>{props.children}</article> }
      function header(title) { return <h1>{title}</h1> }
      function row(item) { return <li>{item}</li> }
      function Rows(props) { return <ol>{props.items.map(row)}</ol> }
      function App() {
        let n = $state(0), items = $state(['a', 'b']), empty = $state([])
        const mixed = n ? 'value' : <em>mixed</em>
        return <div><button onClick={() => { n++; items = [...items, 'c']; empty = ['new'] }}>inc</button>
          <Wrap><i>{n}</i></Wrap>
          <Layout><Wrap><strong>{n}</strong></Wrap></Layout>
          <div id="headers">{header('H')}</div>
          <ul>{items.map(row)}</ul>
          <aside>{n || <em>fallback</em>}</aside>
          <Rows items={items}/><div id="mixed">{mixed}</div><div id="empty">{empty.map(row)}</div>
        </div>
      }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App />)
        before = Array.from(root.querySelectorAll('i,strong,h1,li,em'))
        return hydrate(() => <App />, root, { strictHydration: true, onHydrationIssue: issue => issues.push(issue.code) })
      }
      export function observe() {
        return {
          i: root.querySelector('section').textContent, nested: root.querySelector('article').textContent,
          headers: root.querySelector('#headers').textContent, rows: root.querySelector('ul').textContent,
          aside: root.querySelector('aside').textContent, mixed: root.querySelector('#mixed').textContent, empty: root.querySelector('#empty').textContent, delegatedRows: root.querySelector('ol').textContent, issues,
          count: root.querySelectorAll('i,strong,h1,li,em').length,
          initialIdentity: before.every(node => root.contains(node)),
        }
      }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: {
          i: '0',
          nested: '0',
          headers: 'H',
          rows: 'ab',
          aside: 'fallback',
          mixed: 'mixed',
          empty: '',
          delegatedRows: 'ab',
          issues: [],
          count: 9,
          initialIdentity: true,
        },
      },
      {
        label: 'updated',
        value: {
          i: '1',
          nested: '1',
          headers: 'H',
          rows: 'abc',
          aside: '1',
          mixed: 'value',
          empty: 'new',
          delegatedRows: 'abc',
          issues: [],
          count: 10,
          initialIdentity: false,
        },
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 38: forwarded and selected handlers read the latest callback (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function Button({ onSave }) { return <button id="destructured" onClick={onSave}>save</button> }
      function Optional(props) { return <button id="optional" onClick={props.onSave}>optional</button> }
      function Forward(props) { return <><button id="forward" onClick={props.onSave}>forward</button><button id="capture" onClickCapture={props.onSave}>capture</button></> }
      function App() {
        let ready = $state(false), mode = $state('a'), total = $state(0), seen = $state('')
        const saveA = () => { total++ }, saveB = () => { total += 10 }
        const handler = mode === 'a' ? saveA : saveB
        const consume = data => { seen = data }
        return <div>
          <button id="ready" onClick={() => ready = !ready}>ready</button>
          <button id="mode" onClick={() => mode = 'b'}>mode</button>
          <Optional onSave={ready ? saveA : undefined}/><Button onSave={handler}/><Forward onSave={handler}/>
          <button id="derived" onClick={handler}>derived</button>
          <button id="ternary" onClick={mode === 'a' ? saveA : saveB}>ternary</button>
          <button id="tuple" onClick={[consume, mode]}>tuple</button>
          <p>{total}</p><b>{seen}</b>
        </div>
      }
      export function mount(container) { root = container; return render(() => <App />, root) }
      export function observe() { return [root.querySelector('p').textContent, root.querySelector('b').textContent] }
    `,
      { fineGrainedDom },
    )
    const steps = [
      { kind: 'click', selector: '#optional' },
      { kind: 'record', label: 'disabled' },
      { kind: 'click', selector: '#ready' },
      { kind: 'click', selector: '#optional' },
    ]
    for (const selector of ['destructured', 'forward', 'capture', 'derived', 'ternary', 'tuple'])
      steps.push({ kind: 'click', selector: '#' + selector })
    steps.push({ kind: 'record', label: 'first' }, { kind: 'click', selector: '#mode' })
    for (const selector of ['destructured', 'forward', 'capture', 'derived', 'ternary', 'tuple'])
      steps.push({ kind: 'click', selector: '#' + selector })
    steps.push(
      { kind: 'record', label: 'switched' },
      { kind: 'click', selector: '#ready' },
      { kind: 'click', selector: '#optional' },
      { kind: 'record', label: 'disabled-again' },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps,
    })
    assert.deepEqual(result, [
      { label: 'disabled', value: ['0', ''] },
      { label: 'first', value: ['6', 'a'] },
      { label: 'switched', value: ['56', 'b'] },
      { label: 'disabled-again', value: ['56', 'b'] },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 25: single-assignment var derives reactively without changing hoisted storage (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let count = $state(1), read = $state('')
        let a = count * 2
        var b = count * 2
        const c = count * 2
        const earlier = late
        var late = 7
        var duplicate = 1; var duplicate = 2
        var changed = count * 3; changed = 9
        const early = peek()
        var hoisted = count * 5
        function peek() { return hoisted }
        return <div><button onClick={() => count++}>inc</button>
          <p>{a}:{b}:{c}</p><b>{String(earlier)}:{late}:{duplicate}:{changed}</b>
          <button id="read" onClick={() => { read = '' + b }}>read</button><u>{read}</u><small>{'' + early}:{hoisted}</small>
        </div>
      }
      export function mount(container) { root = container; return render(() => <App />, root) }
      export function observe() { return [root.querySelector('p').textContent, root.querySelector('b').textContent, root.querySelector('u').textContent, root.querySelector('small').textContent] }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'click', selector: '#read' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['2:2:2', 'undefined:7:2:9', '', 'undefined:5'] },
      { label: 'updated', value: ['4:4:4', 'undefined:7:2:9', '4', 'undefined:5'] },
    ])
  })
}

for (const [update, expected] of [
  ['[...items].reverse()', 'cab'],
  ['[...items].sort()', 'abc'],
  ['items.slice().reverse()', 'cab'],
  ["[...items, 'd'].sort()", 'abcd'],
  ['items.concat([]).reverse()', 'cab'],
  ['items.map(x => x).reverse()', 'cab'],
  ['Array.from(items).reverse()', 'cab'],
]) {
  test(`bug 5: copied array mutation retains array provenance (${update})`, async () => {
    const code = compile(`
      import { $state, render } from 'fict'
      let root
      function App() {
        let items = $state(['b', 'a', 'c'])
        return <div><button onClick={() => { items = ${update} }}>update</button>
          <ul>{items.map(item => <li key={item}>{item}</li>)}</ul></div>
      }
      export function mount(container) { root = container; return render(() => <App />, root) }
      export function observe() { return root.querySelector('ul').textContent }
    `)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: 'bac' },
      { label: 'updated', value: expected },
    ])
  })
}

for (const flag of [true, false]) {
  test(`bug 5: conditional array initialization retains array provenance (${flag})`, async () => {
    const code = compile(`
      import { $state, render } from 'fict'
      let root
      function App(props) {
        let items = $state(props.flag ? ['b', 'a', 'c'] : ['b', 'a'])
        return <div><button onClick={() => { items = items.toReversed() }}>update</button>
          <ul>{items.map(item => <li key={item}>{item}</li>)}</ul></div>
      }
      export function mount(container) { root = container; return render(() => <App flag={${flag}}/>, root) }
      export function observe() { return root.querySelector('ul').textContent }
    `)
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: flag ? 'bac' : 'ba' },
      { label: 'updated', value: flag ? 'cab' : 'ab' },
    ])
  })
}

for (const mutation of [
  'items.reverse()',
  'items.sort()',
  'items.fill({ n: 2 })',
  'items.copyWithin(0, 1)',
  '[...items][0].n++',
  'items.slice()[0].n++',
  'Array.from(items)[0].n++',
]) {
  test(`bug 5: copying does not allow mutations of state identity (${mutation})`, () => {
    const result = native.transformSync({
      code: `import { $state } from 'fict'; export function App() { let items = $state([{ n: 1 }]); return <button onClick={() => { ${mutation} }}>update</button> }`,
      filename: '/bug-5-mutation.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(diagnostic => diagnostic.code === 'FICT-M'),
      JSON.stringify(result.diagnostics),
    )
  })
}

test('bug 5: replaced array factories are not certified as fresh copies', () => {
  for (const replacement of ['Array.from = x => x', 'const A = Array; A.from = x => x']) {
    const result = native.transformSync({
      code: `import { $state } from 'fict'; ${replacement}; export function App() { let items = $state(['a']); return <button onClick={() => { items = Array.from(items).reverse() }}>update</button> }`,
      filename: '/bug-5-factory.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(result.diagnostics.some(diagnostic => diagnostic.severity === 'error'))
  }
})

for (const fineGrainedDom of [true, false]) {
  test(`bug 11: controlled select initializes after options and follows option updates (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let choice = $state('b'), opts = $state(['a', 'b', 'c']), other = $state('x')
        return <div>
          <select id="static" value="c"><option value="a">A</option><option value="c">C</option></select>
          <select id="bound" value={choice}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
          <select id="list" value={choice}>{opts.map(o => <option key={o} value={o}>{o}</option>)}</select>
          <select id="option" value="b"><option value="a">A</option><option value={other}>Other</option></select>
          <button id="choose" onClick={() => { choice = 'c' }}>choose</button>
          <button id="remove" onClick={() => { opts = ['a']; other = 'b' }}>remove</button>
          <button id="restore" onClick={() => { opts = ['c', 'b', 'a'] }}>restore</button>
        </div>
      }
      export function mount(container) {
        root = container
        const dispose = render(() => <App/>, root)
        if (root.querySelector('#static').value !== 'c' || root.querySelector('#bound').value !== 'b' || root.querySelector('#list').value !== 'b') throw new Error('select is incorrect at render return')
        return dispose
      }
      export function observe() { return Array.from(root.querySelectorAll('select'), s => [s.value, s.selectedIndex]) }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#choose' },
        { kind: 'record', label: 'choice' },
        { kind: 'click', selector: '#remove' },
        { kind: 'record', label: 'removed' },
        { kind: 'click', selector: '#restore' },
        { kind: 'record', label: 'restored' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: [
          ['c', 1],
          ['b', 1],
          ['b', 1],
          ['', -1],
        ],
      },
      {
        label: 'choice',
        value: [
          ['c', 1],
          ['c', 2],
          ['c', 2],
          ['', -1],
        ],
      },
      {
        label: 'removed',
        value: [
          ['c', 1],
          ['c', 2],
          ['', -1],
          ['b', 1],
        ],
      },
      {
        label: 'restored',
        value: [
          ['c', 1],
          ['c', 2],
          ['c', 0],
          ['b', 1],
        ],
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 11: controlled select serializes its selection and hydrates (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root, before, same
      function App() {
        let choice = $state('b'), opts = $state(['a', 'b', 'c'])
        return <div><button onClick={() => { choice = 'c' }}>choose</button>
          <select value={choice}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
          <select value={choice}>{opts.map(o => <option key={o} value={o}>{o}</option>)}</select></div>
      }
      export function mount(container) {
        root = container
        root.innerHTML = renderToString(() => <App/>)
        const first = root.querySelector('option')
        before = Array.from(root.querySelectorAll('select'), s => s.value)
        const dispose = hydrate(() => <App/>, root, { strictHydration: true })
        same = first === root.querySelector('option')
        return dispose
      }
      export function observe() { return { before, same, values: Array.from(root.querySelectorAll('select'), s => s.value) } }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: { before: ['b', 'b'], same: true, values: ['b', 'b'] } },
      { label: 'updated', value: { before: ['b', 'b'], same: true, values: ['c', 'c'] } },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 12: input values survive later constraint and type bindings (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let value = $state(150), limit = $state(200), kind = $state('range')
        return <div>
          <input type="range" value={value} min={0} max={limit}/>
          <input type="range" value={value} max="200"/>
          <input value={value} max={limit} type="range"/>
          <input value={value} type={kind} max={limit}/>
          <input type="number" value={value} max={limit}/>
          <button id="lower" onClick={() => { limit = 100 }}>lower</button>
          <button id="raise" onClick={() => { limit = 200 }}>raise</button>
          <button id="value" onClick={() => { value = 160 }}>value</button>
        </div>
      }
      export function mount(container) { root = container; return render(() => <App/>, root) }
      export function observe() { return Array.from(root.querySelectorAll('input'), i => i.value) }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#lower' },
        { kind: 'record', label: 'lowered' },
        { kind: 'click', selector: '#raise' },
        { kind: 'record', label: 'raised' },
        { kind: 'click', selector: '#value' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['150', '150', '150', '150', '150'] },
      { label: 'lowered', value: ['100', '150', '100', '100', '150'] },
      { label: 'raised', value: ['150', '150', '150', '150', '150'] },
      { label: 'updated', value: ['160', '160', '160', '160', '160'] },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 16: custom elements retain attributes and dispatch supported properties (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, render } from 'fict'
      let root
      function App() {
        let name = $state('first'), n = $state(1)
        return <div>
          <my-el id="plain" data-testid={name} data-static="s" tabindex="0" for="label" variant="primary" aria-label={name} prop:extra={n}/>
          <x-defined id="defined" foo-bar={n} config={{ count: n }} variant={name}/>
          <button id="built" is="my-btn" data-testid={name} tabindex="0">built</button>
          <button id="update" onClick={() => { name = 'next'; n++ }}>update</button>
        </div>
      }
      export function mount(container) {
        class Defined extends window.HTMLElement { set fooBar(value) { this.current = value } get fooBar() { return this.current } }
        class Built extends window.HTMLButtonElement {}
        window.customElements.define('x-defined', Defined)
        window.customElements.define('my-btn', Built, { extends: 'button' })
        root = container
        return render(() => <App/>, root)
      }
      export function observe() {
        const plain = root.querySelector('#plain'), defined = root.querySelector('#defined'), built = root.querySelector('#built')
        return { plain: [plain.dataset.testid, plain.dataset.static, plain.tabIndex, plain.getAttribute('for'), plain.getAttribute('variant'), plain.getAttribute('aria-label'), plain.extra],
          defined: [defined.fooBar, defined.config.count, defined.getAttribute('variant')],
          built: [built.getAttribute('is'), built.dataset.testid, built.tabIndex, built instanceof window.customElements.get('my-btn')] }
      }
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: '#update' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'initial',
        value: {
          plain: ['first', 's', 0, 'label', 'primary', 'first', 1],
          defined: [1, 1, 'first'],
          built: ['my-btn', 'first', 0, true],
        },
      },
      {
        label: 'updated',
        value: {
          plain: ['next', 's', 0, 'label', 'primary', 'next', 2],
          defined: [2, 2, 'next'],
          built: ['my-btn', 'next', 0, true],
        },
      },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 16: custom attributes survive SSR and hydration (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      let root, before, same
      function App() {
        let active = $state(true)
        return <div><my-el data-testid="custom" tabindex="0" variant="primary" data-active={active} active={active}/>
          <button is="fancy-button" data-testid="button" onClick={() => { active = false }}>off</button></div>
      }
      function attrs() { const el = root.querySelector('my-el'); return [el.dataset.testid, el.tabIndex, el.getAttribute('variant'), el.getAttribute('data-active'), el.hasAttribute('active'), root.querySelector('button').getAttribute('is')] }
      export function mount(container) {
        root = container; root.innerHTML = renderToString(() => <App/>)
        const first = root.querySelector('my-el'); before = attrs()
        const dispose = hydrate(() => <App/>, root, { strictHydration: true })
        same = first === root.querySelector('my-el'); return dispose
      }
      export function observe() { return { before, same, attrs: attrs() } }
    `,
      { fineGrainedDom },
    )
    const initial = ['custom', 0, 'primary', 'true', true, 'fancy-button']
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: { before: initial, same: true, attrs: initial } },
      {
        label: 'updated',
        value: {
          before: initial,
          same: true,
          attrs: ['custom', 0, 'primary', 'false', false, 'fancy-button'],
        },
      },
    ])
  })
}

for (const strictGuarantee of [true, false]) {
  for (const [declaration, code] of [
    ['let m = $state(100)', 'FICT-PLACEMENT-STATE-CONTROL'],
    ['$effect(() => { document.title = "n=" + n })', 'FICT-PLACEMENT-EFFECT-CONTROL'],
    ['const v = $memo(() => n * 3)', 'FICT-PLACEMENT-MEMO-CONTROL'],
    ['const t = useThing()', 'FICT-PLACEMENT-HOOK-CONTROL'],
  ]) {
    for (const guard of [
      'if (!props.on) return <p>off</p>',
      'switch (props.on) { case false: return <p>off</p> }',
    ]) {
      test(`bug 17: rejects hooks following early exits (${declaration}; ${guard}; strict=${strictGuarantee})`, () => {
        const source = `import { $state, $effect, $memo } from 'fict'; function useThing() { let x = $state(1); return { x } } export function Inner(props) { let n = $state(0); ${guard}; ${declaration}; return <p>{n}</p> }`
        const result = native.transformSync({
          code: source,
          filename: '/bug-17.tsx',
          options: { dev: false, strictGuarantee },
        })
        const diagnostic = result.diagnostics.find(diagnostic => diagnostic.code === code)
        assert.ok(diagnostic, JSON.stringify(result.diagnostics))
        assert.equal(diagnostic.severity, 'error')
        assert.match(diagnostic.message, /early return/)
        assert.ok(
          declaration.includes(
            source.slice(diagnostic.primarySpan.start, diagnostic.primarySpan.end),
          ),
        )
        assert.ok(!result.code)
      })
    }
  }
}

test('bug 17: nested callback returns do not make later top-level hooks conditional', () => {
  compile(`
    import { $state, $effect, $memo } from 'fict'
    function useThing() { let x = $state(1); return { x } }
    export function App(props) {
      const handler = () => { if (props.enabled) return 1; return 0 }
      const result = (() => { return 1 })()
      let n = $state(1)
      $effect(() => { document.title = '' + n })
      const doubled = $memo(() => n * 2)
      const thing = useThing()
      if (!props.on) return <p>off</p>
      const derived = n * 3
      return <button onClick={handler}>{doubled}:{thing.x}:{derived}:{result}</button>
    }
  `)
})

for (const [setup, value] of [
  ['', 'props.prefix'],
  ['const p = props.prefix;', 'p'],
  ['const { prefix: p } = props;', 'p'],
  ['const p = props.prefix; const q = p + "!";', 'q'],
]) {
  test(`bug 13: unknown collection callbacks retain prop capture diagnostics (${setup || 'direct'})`, () => {
    for (const strictGuarantee of [true, false]) {
      const result = native.transformSync({
        code: `function List(props) { ${setup} return <ul>{props.items.map(s => <li key={s}>{${value}}{s}</li>)}</ul> }`,
        filename: '/prop-capture.tsx',
        options: { dev: false, strictGuarantee },
      })
      assert.ok(result.diagnostics.some(d => d.code === 'FICT-R005'))
      assert.ok(result.diagnostics.every(d => ['FICT-R002', 'FICT-R005'].includes(d.code)))
      assert.ok(result.diagnostics.every(d => d.severity === 'info'))
      assert.ok(result.code)
    }
  })
}

test('bug 13: known collection and event hosts accept prop aliases and ordinary value arguments remain snapshots', () => {
  compile(`
    import { $state } from 'fict'
    declare function consume(value: string): void
    function List(props) {
      let items = $state(['x', 'y'])
      const prefix = props.prefix
      consume(prefix)
      return <ul onClick={() => consume(prefix)}>{items.map(s => <li key={s}>{prefix}{s}</li>)}</ul>
    }
  `)
})

for (const fineGrainedDom of [true, false]) {
  for (const [family, seed, update] of [
    ['Set', "['a']", "values = new Set([...values, 'b'])"],
    ['Set', "['a']", "values = new Set(values).add('b')"],
    ['Set', "['a']", "const next = new Set(values); next.add('b'); values = next"],
    ['Map', "[['a', 1]]", "values = new Map([...values, ['b', 5]])"],
    ['Map', "[['a', 1]]", "values = new Map(values).set('b', 5)"],
    ['Map', "[['a', 1]]", "const next = new Map(values); next.set('b', 5); values = next"],
  ]) {
    test(`bug 24: ${update} preserves the original collection and updates DOM (fineGrainedDom=${fineGrainedDom})`, async () => {
      const code = compile(
        `
        import { $state, render } from 'fict'
        let root
        const seed = new ${family}(${seed})
        function App() {
          let values = $state<${family}>(seed)
          return <button onClick={() => { ${update} }}>{values.size}:{values.has('b') ? 'yes' : 'no'}</button>
        }
        export function mount(container) { root = container; return render(() => <App />, root) }
        export function observe() { return [root.textContent, seed.size, seed.has('b')] }
      `,
        { fineGrainedDom },
      )
      const result = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'updated' },
        ],
      })
      assert.deepEqual(result, [
        { label: 'initial', value: ['1:no', 1, false] },
        { label: 'updated', value: ['2:yes', 1, false] },
      ])
    })
  }
}

for (const [update, severity] of [
  ["values.set('b', { n: 2 })", 'error'],
  ["const copy = values; copy.set('b', { n: 2 })", 'error'],
  ["new Map(values).get('a').n++", 'error'],
  ["const copy = new Map(values); copy.get('a').n++", 'error'],
  ["Map = external; const copy = new Map(values); copy.set('b', { n: 2 })", 'info'],
  ['Map.prototype.set = external; const copy = new Map(values)', 'info'],
  ['const Map = external; const copy = new Map(values)', 'info'],
]) {
  test(`bug 24: collection copies do not permit shared writes or certify unknown constructors (${update})`, () => {
    const result = native.transformSync({
      code: `import { $state } from 'fict'; declare const external: any; function App() { let values = $state(new Map([['a', {n:1}]])); return <button onClick={() => {${update}}}>{values.size}</button> }`,
      filename: '/map-negative.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(
        d => ['FICT-M', 'FICT-S002', 'FICT-R002'].includes(d.code) && d.severity === severity,
      ),
      JSON.stringify(result.diagnostics),
    )
    assert.equal(Boolean(result.code), severity === 'info')
  })
}

for (const fineGrainedDom of [true, false]) {
  for (const factorySetup of [
    "import { mergeProps, prop } from 'fict'",
    "import { mergeProps as merge, prop as memoProp } from 'fict'; const mergeProps = merge; const prop = memoProp",
    "import * as runtime from 'fict'; const mergeProps = runtime.mergeProps; const prop = runtime.prop",
  ]) {
    test(`bug 20: merged defaults and cached props stay live (${factorySetup}; fineGrainedDom=${fineGrainedDom})`, async () => {
      const code = compile(
        `
        import { $state, render } from 'fict'
        ${factorySetup}
        let root
        function Button(props) {
          const merged = mergeProps({ class: 'btn', type: 'button' }, props)
          const title = '[' + merged.class + ']'
          const content = prop(() => props.label + ':' + merged.class)
          return <button class={merged.class} type={merged.type} title={title}>{content}</button>
        }
        function App() {
          let phase = $state(0)
          const kind = phase === 1 ? 'hot' : phase === 2 ? null : undefined
          return <div><a onClick={() => phase++}>next</a><Button class={kind} label={phase}/></div>
        }
        export function mount(container) { root = container; return render(() => <App />, root) }
        export function observe() { const b = root.querySelector('button'); return [b.className, b.type, b.title, b.textContent] }
      `,
        { fineGrainedDom },
      )
      const result = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'default' },
          { kind: 'click', selector: 'a' },
          { kind: 'record', label: 'override' },
          { kind: 'click', selector: 'a' },
          { kind: 'record', label: 'null' },
          { kind: 'click', selector: 'a' },
          { kind: 'record', label: 'default again' },
        ],
      })
      assert.deepEqual(result, [
        { label: 'default', value: ['btn', 'button', '[btn]', '0:btn'] },
        { label: 'override', value: ['hot', 'button', '[hot]', '1:hot'] },
        { label: 'null', value: ['', 'button', '[null]', '2:null'] },
        { label: 'default again', value: ['btn', 'button', '[btn]', '3:btn'] },
      ])
    })
  }
}

for (const [source, code, severity] of [
  [
    "import { mergeProps } from 'external'; function App(props) { const result = mergeProps({}, props); return <p>{result.title}</p> }",
    'FICT-R002',
    'info',
  ],
  [
    "import { prop } from 'external'; function App(props) { const value = prop(() => props.title); return <p>{value}</p> }",
    'FICT-R006',
    'error',
  ],
  [
    "import { prop } from 'fict'; function App(props) { const value = prop(async () => { await Promise.resolve(); return props.title }); return <p>{value}</p> }",
    'FICT-R005',
    'error',
  ],
  [
    "import { prop as source } from 'fict'; declare const replace: any; function App(props) { let prop = source; prop = replace; const value = prop(() => props.title); return <p>{value}</p> }",
    'FICT-R006',
    'error',
  ],
]) {
  test(`bug 20: external, replaced and async prop factories remain escape boundaries (${source})`, () => {
    const result = native.transformSync({
      code: source,
      filename: '/prop-factory.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(result.diagnostics.some(d => d.code === code && d.severity === severity))
    assert.equal(Boolean(result.code), severity === 'info')
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 20: exported props metadata preserves cross-module updates (fineGrainedDom=${fineGrainedDom})`, async () => {
    const dependency = native.transformSync({
      code: `import { mergeProps, prop } from 'fict'; import { createSignal } from 'fict/internal';
        const value = createSignal(undefined);
        export const settings = mergeProps({ title: 'default' }, prop(() => ({ title: value() })));
        export const title = prop(() => settings.title + '!');
        export function update() { value('next') }`,
      filename: '/props-source.ts',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(dependency.diagnostics, [])
    assert.deepEqual(dependency.moduleMetadata.exports, { settings: 'store', title: 'memo' })
    const consumer = native.transformSync({
      code: `import { render } from 'fict'; import { settings, title, update } from './props-source';
        let root;
        function App() { const text = settings.title + ':' + title; return <button onClick={update}>{text}</button> }
        export function mount(container) { root=container; return render(() => <App/>, root) }
        export function observe() { return root.textContent }`,
      filename: '/props-consumer.tsx',
      moduleKind: 'commonjs',
      metadata: [
        {
          request: './props-source',
          resolvedId: '/props-source.ts',
          status: 'resolved',
          metadata: dependency.moduleMetadata,
          fingerprint: 'sha256:props-source',
        },
      ],
      options: { dev: false, strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(consumer.diagnostics, [])
    const code = `const dependency = {exports:{}};
      (function(require,module,exports){${dependency.code}\n})(require,dependency,dependency.exports);
      (function(require,module,exports){${consumer.code}\n})(name => name === './props-source' ? dependency.exports : require(name),module,exports);`
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: 'default:default!' },
      { label: 'updated', value: 'next:next!' },
    ])
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 21: store keys, manual signal memos, deferred values and lifecycle hosts update (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, $store, createMemo, useDeferredValue, onMount, render } from 'fict'
      import { createSignal } from 'fict/advanced'
      let root
      function App() {
        const store=$store({labels:{a:'A',b:'B'},items:['x','y']})
        const labels=store.labels
        let key=$state('a'), index=$state(0), query=$state('first'), mounted=$state(0)
        const items=createSignal([1,2,3]), threshold=createSignal(1)
        const filtered=createMemo(()=>items().filter(n=>n>threshold()))
        const count=createMemo(()=>items().length)
        const deferred=useDeferredValue(()=>query)
        onMount(()=>{mounted=1})
        return <div><button onClick={()=>{key='b';index=1;query='next';items([1,2,3,4]);threshold(2)}}>update</button>
          <button id="mutate" onClick={()=>{store.labels.b='BB'}}>mutate</button>
          <p>{store.labels[key]}:{labels[key]}:{store.items[index]}:{mounted}</p>
          <b>{filtered().join(',')}:{count()}</b><i>{deferred()}</i></div>
      }
      export function mount(container){root=container;return render(()=><App/>,root)}
      export function observe(){return ['p','b','i'].map(tag=>root.querySelector(tag).textContent)}
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
        { kind: 'click', selector: '#mutate' },
        { kind: 'record', label: 'store write' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['A:A:x:1', '2,3:3', 'first'] },
      { label: 'updated', value: ['B:B:y:1', '3,4:4', 'next'] },
      { label: 'store write', value: ['BB:BB:y:1', '3,4:4', 'next'] },
    ])
  })

  test(`bug 21: conditional context reads and props resource getters compile and update (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import { $state, createContext, useContext, hasContext, render } from 'fict'
      import { resource } from 'fict/plus'
      import { reactive } from 'fict/advanced'
      const Ctx=createContext('default')
      const users=resource(async (_, id)=>'user-'+id)
      let root
      function Child(props){
        const user=users.read(reactive(()=>props.id))
        if(hasContext(Ctx)){const theme=useContext(Ctx);return <p><b>{theme}</b><i>{user.data}</i></p>}
        return null
      }
      function App(){let id=$state(1);return <div><button onClick={()=>id++}>next</button><Ctx.Provider value="provided"><Child id={id}/></Ctx.Provider></div>}
      export function mount(container){root=container;return render(()=><App/>,root)}
      export function observe(){return root.querySelector('p').textContent}
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: 'provideduser-1' },
      { label: 'updated', value: 'provideduser-2' },
    ])
  })

  const apiReference = readFileSync(new URL('../docs/api-reference.md', import.meta.url), 'utf8')
  test(`bug 21: the published Timer example updates and clears its timer (fineGrainedDom=${fineGrainedDom})`, async () => {
    const source = apiReference
      .slice(apiReference.indexOf('### $effect'))
      .match(/```tsx\n([\s\S]*?)\n```/)[1]
    compile(source, { fineGrainedDom })
    const code = compile(
      `import {render} from 'fict';let root;
      ${source}
      export function advance(){tick()}
      export function mount(container){root=container;return render(()=><Timer/>,root)}
      export function observe(){return [root.textContent,document.title,cleared]}
    `,
      { fineGrainedDom },
    )
    const clock = `let tick,cleared=0; const setInterval=fn=>{tick=fn;return 1}; const clearInterval=()=>{cleared++};`
    const result = await executeDomCommonJs(clock + code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'call', exportName: 'advance' },
        { kind: 'record', label: 'ticked' },
        { kind: 'dispose' },
        { kind: 'record', label: 'disposed' },
      ],
    })
    assert.deepEqual(result, [
      { label: 'initial', value: ['Elapsed: 0s', 'Timer: 0s', 0] },
      { label: 'ticked', value: ['Elapsed: 1s', 'Timer: 1s', 0] },
      { label: 'disposed', value: ['', 'Timer: 1s', 1] },
    ])
  })

  test(`bug 21: the published Todo example creates, completes and persists todos (fineGrainedDom=${fineGrainedDom})`, async () => {
    const source = apiReference
      .slice(apiReference.indexOf('## Full Example: Todo App'))
      .match(/```tsx\n([\s\S]*?)\n```/)[1]
    compile(source, { fineGrainedDom })
    const code = compile(
      source.replace(
        "render(() => <TodoApp />, document.getElementById('app')!)",
        `let root;
      export function mount(container){root=container;return render(()=><TodoApp/>,root)}
      export function observe(){return {rows:root.querySelectorAll('li').length, text:root.querySelector('li span')?.textContent, saved:JSON.parse(localStorage.getItem('todos'))}}
    `,
      ),
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        {
          kind: 'dispatch',
          selector: '.input-section input',
          event: 'input',
          constructor: 'Event',
          init: { bubbles: true },
          assign: { value: 'task' },
        },
        { kind: 'click', selector: '.input-section button' },
        { kind: 'record', label: 'added' },
        {
          kind: 'dispatch',
          selector: 'li input',
          event: 'change',
          constructor: 'Event',
          init: { bubbles: true },
          assign: { checked: true },
        },
        { kind: 'record', label: 'completed' },
      ],
    })
    assert.deepEqual(result, [
      {
        label: 'added',
        value: { rows: 1, text: 'task', saved: [{ id: 1, text: 'task', completed: false }] },
      },
      {
        label: 'completed',
        value: { rows: 1, text: 'task', saved: [{ id: 1, text: 'task', completed: true }] },
      },
    ])
  })
}

for (const [setup, expression] of [
  [
    'const items=createSignal([1,2,3]);',
    "items().filter(n=>{document.title='changed';return true})",
  ],
  ['const items=createSignal([1,2,3]);', 'items([4,5])'],
  ['const items=createSignal([1,2,3]);', 'items().sort()'],
  ['const items=createSignal([1,2,3]);Array.prototype.filter=external;', 'items().filter(n=>n>1)'],
]) {
  test(`bug 21: manual memo contracts reject visible mutations (${setup} ${expression})`, () => {
    const result = native.transformSync({
      code: `import{createSignal}from'fict/advanced';import{createMemo}from'fict';declare const external:any;function App(){${setup}const value=createMemo(()=>${expression});return <p>{value()}</p>}`,
      filename: '/memo-contract.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-M003'),
      JSON.stringify(result.diagnostics),
    )
    assert.ok(!result.code)
  })
}

for (const setup of [
  'items(external);',
  'items().filter=external;',
  'const alias=items();alias.filter=external;',
  'external(items());',
]) {
  test(`bug 21: manual memos may call methods that this file does not define (${setup})`, () => {
    compile(
      `import{createSignal}from'fict/advanced';import{createMemo}from'fict';declare const external:any;function App(){const items=createSignal([1,2,3]);${setup}const value=createMemo(()=>items().filter(n=>n>1));return <p>{value()}</p>}`,
    )
  })
}

for (const [source, severity] of [
  [
    "import{$state}from'fict';import{onMount}from'external';function App(){let n=$state(0);onMount(()=>n++);return <p>{n}</p>}",
    'info',
  ],
  [
    "import{$state,onMount}from'fict';function App(){let n=$state(0);onMount(async()=>{await Promise.resolve();n++});return <p>{n}</p>}",
    'info',
  ],
  [
    "import{$state,useDeferredValue}from'fict';function App(){let n=$state(0);const value=useDeferredValue(async()=>{await Promise.resolve();return n});return <p onClick={()=>n++}>{value()}</p>}",
    'error',
  ],
  [
    "import{$state}from'fict';import{createSelector}from'fict/advanced';function App(){let n=$state(0);const is=createSelector(async()=>{await Promise.resolve();return n});return <p onClick={()=>n++}>{is(1)}</p>}",
    'error',
  ],
]) {
  test(`bug 21: runtime host contracts exclude foreign and asynchronous callbacks (${source})`, () => {
    const result = native.transformSync({
      code: source,
      filename: '/runtime-host.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(result.diagnostics.some(d => d.code === 'FICT-R005' && d.severity === severity))
    assert.equal(Boolean(result.code), severity === 'info')
  })
}

test('bug 21: useContext placement exemption follows the runtime import identity', () => {
  const result = native.transformSync({
    code: "import{useContext}from'external';function App(props){if(props.on){const value=useContext({});return <p>{value}</p>}return null}",
    filename: '/context-host.tsx',
    options: { dev: false, strictGuarantee: true },
  })
  assert.ok(result.diagnostics.some(d => d.code === 'FICT-PLACEMENT-HOOK-CONTROL'))
  assert.ok(!result.code)
})

for (const [expression, expected, severity = 'error'] of [
  ['state.label()', /method call.*not proven read-only/],
  [
    'state.items.map(item => item.name.includes(query))',
    /`map` is assumed to only read this reactive value/,
    'info',
  ],
  ['state.items.sort()', /method call.*not proven read-only/],
  ["state.name = 'next'", /nested mutation/],
]) {
  test(`bug 14: mutation diagnostics distinguish calls from writes (${expression})`, () => {
    const result = native.transformSync({
      code: `import {$state} from 'fict';function App(){let state=$state({name:'old',items:[{name:'a'}],label(){return 'a'}});let query=$state('a');const value=${expression};return <p>{value}</p>}`,
      filename: '/diagnostic-method.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    const finding = result.diagnostics.find(d => d.code === 'FICT-M' && expected.test(d.message))
    assert.ok(finding, JSON.stringify(result.diagnostics))
    assert.equal(finding.severity, severity)
    assert.ok(finding.primarySpan)
  })
}

test('bug 14: snapshot help is actionable even inside an effect', () => {
  const result = native.transformSync({
    code: `import {$state,$effect} from 'fict';function report(value){}function App(){let count=$state({n:0});$effect(()=>report(count));return <p>{count.n}</p>}`,
    filename: '/diagnostic-snapshot.tsx',
    options: { dev: false, strictGuarantee: true },
  })
  const finding = result.diagnostics.find(d => d.code === 'FICT-S002')
  assert.ok(finding, JSON.stringify(result.diagnostics))
  assert.match(finding.help, /pass the primitive values it needs.*String\(value\.name\)/)
  assert.doesNotMatch(finding.help, /untrack/)
  assert.doesNotMatch(finding.help, /place the read inside/)
  compile(
    `import {$state,$effect,untrack} from 'fict';function App(){let count=$state(0);$effect(()=>{const snapshot=count;untrack(()=>console.log(snapshot))});return <p>{count}</p>}`,
  )
})

test('bug 14: inline callback advisory describes identity and documents its actual severity', () => {
  const result = native.transformSync({
    code: `function Child(props){return <p/>}function App(){return <Child renderLabel={()=>'label'}/>}`,
    filename: '/diagnostic-callback.tsx',
    options: { dev: false, strictGuarantee: true },
  })
  const finding = result.diagnostics.find(d => d.code === 'FICT-X003')
  assert.equal(finding?.severity, 'warning')
  assert.match(finding.message, /callback identity/)
  assert.doesNotMatch(finding.message, /re-render/)
  const docs = readFileSync(new URL('../docs/diagnostic-codes.md', import.meta.url), 'utf8')
  assert.match(docs, /### FICT-X003:[\s\S]*?\*\*Severity:\*\* Warning/)
})

test('bug 14: manual signal dependencies update memos without M001', async () => {
  const code = compile(
    `import{createSignal}from'fict/advanced';import{createMemo,render}from'fict';let root;function App(){const items=createSignal([1,2,3]);const length=createMemo(()=>items().length);return <div><button onClick={()=>items([1,2,3,4])}>add</button><p>{length()}</p></div>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.querySelector('p').textContent}`,
  )
  assert.deepEqual(
    await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    }),
    [
      { label: 'initial', value: '3' },
      { label: 'updated', value: '4' },
    ],
  )
})

test('bug 14: R006 opt-out can retain a setup snapshot and is documented as unsupported', async () => {
  const source = `import{$state,render}from'fict';let root;function Child(props){if(props.fail)throw new Error('failed');return <p>ready</p>}function App(){let fail=$state(false);return <div><button onClick={()=>fail=true}>fail</button><Child fail={fail}/></div>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.querySelector('p').textContent}`
  for (const strictGuarantee of [true, false]) {
    const result = native.transformSync({
      code: source,
      filename: '/diagnostic-control.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee },
    })
    const finding = result.diagnostics.find(d => d.code === 'FICT-R006')
    assert.equal(
      finding?.severity,
      strictGuarantee ? 'error' : 'warning',
      JSON.stringify(result.diagnostics),
    )
    if (strictGuarantee) assert.ok(!result.code)
    else
      assert.deepEqual(
        await executeDomCommonJs(result.code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'click', selector: 'button' },
            { kind: 'record', label: 'snapshot' },
          ],
        }),
        [{ label: 'snapshot', value: 'ready' }],
      )
  }
})

for (const fineGrainedDom of [true, false]) {
  test(`bug 10: eager SSR components preserve tables, options and foreign namespaces (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import {$state, hydrate} from 'fict'
      import {renderToString} from '@fictjs/ssr'
      let root, original, preserved, html
      const issues=[]
      function Cell(props){return <td>{props.n}</td>}
      function Row(props){return <tr><Cell n={props.n}/></tr>}
      function Opt(props){return <option value={props.n}>{props.n}</option>}
      function Dot(props){return <><circle cx={props.n} cy="10" r="5"/><circle cx="20" cy="10" r="5"/></>}
      function Fraction(props){return <><mi>{props.n}</mi><mi>2</mi></>}
      function App(){let n=$state(1);return <div><button onClick={()=>n++}>inc</button>
        <table><tbody><Row n={n}/></tbody></table>
        <select value={n}><Opt n={n}/><Opt n={n+1}/></select>
        <svg><Dot n={n}/></svg><math><mfrac><Fraction n={n}/></mfrac></math>
      </div>}
      export function mount(el){
        root=el;html=renderToString(()=>({type:App}))
        const explicit=renderToString(()=>({type:App}),{includeSnapshot:false})
        if(html!==explicit)throw new Error('default and explicit eager output differ')
        root.innerHTML=html
        original=[...root.querySelectorAll('tr,td,option,circle,mi')]
        const dispose=hydrate(()=>({type:App}),root,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)})
        preserved=original.every((node,index)=>node===[...root.querySelectorAll('tr,td,option,circle,mi')][index])
        return dispose
      }
      export function observe(){return {htmlHost:html.includes('<fict-host'),preserved,issues,cell:root.querySelector('td').textContent,options:[...root.querySelectorAll('option')].map(o=>[o.textContent,o.selected]),circle:[root.querySelector('circle').namespaceURI,root.querySelector('circle').getAttribute('cx')],fraction:[...root.querySelectorAll('mi')].map(m=>[m.namespaceURI,m.textContent])}}
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'hydrated' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    for (const [index, entry] of result.entries())
      assert.deepEqual(entry.value, {
        htmlHost: false,
        preserved: true,
        issues: [],
        cell: String(index + 1),
        options: [
          [String(index + 1), true],
          [String(index + 2), false],
        ],
        circle: ['http://www.w3.org/2000/svg', String(index + 1)],
        fraction: [
          ['http://www.w3.org/1998/Math/MathML', String(index + 1)],
          ['http://www.w3.org/1998/Math/MathML', '2'],
        ],
      })
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 6: same-module hook members feed derived declarations and effects (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,$memo,$effect,render}from'fict';let root;
      function useBase(){let n=$state(1);const twice=$memo(()=>n*2);return {n,twice,inc:()=>n++}}
      function App(){const base=useBase();const tripled=base.n*3;const label='n='+base.n;const big=base.n>2;const six=base.twice*3;$effect(()=>{document.title='n'+base.n});return <p onClick={base.inc}>{tripled}|{label}|{big?'big':'small'}|{six}</p>}
      export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.textContent,document.title]}
    `,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'second' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'third' },
        ],
      }),
      [
        { label: 'initial', value: ['3|n=1|small|6', 'n1'] },
        { label: 'second', value: ['6|n=2|small|12', 'n2'] },
        { label: 'third', value: ['9|n=3|big|18', 'n3'] },
      ],
    )
  })
  test(`bug 6: same-module hook tuples remain dependencies in another hook (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,$effect,render}from'fict';let root;
      function useBase(){let n=$state(1);return [n,()=>n++]}
      function useDerived(){const base=useBase();const tripled=base[0]*3;const label=()=>tripled;return {label,inc:base[1]}}
      function App(){const derived=useDerived();return <p onClick={derived.inc}>{derived.label()}</p>}
      export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.textContent}
    `,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: '3' },
        { label: 'updated', value: '6' },
      ],
    )
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 18: implicit hook memos expose accurate return metadata and remain live (fineGrainedDom=${fineGrainedDom})`, async () => {
    const source = `import{$state,$effect,render}from'fict';let root;
      export function useBase(){let n=$state(1);const doubled=n*2;return {doubled,inc:()=>n++}}
      export function useDirect(){let n=$state(2);const d=n*2;return d}
      export function useTuple(){const base=useBase();const tripled=base.doubled*3;return [tripled,base.inc]}
      export function useForward(){const base=useBase();return {value:base.doubled,inc:base.inc}}
      function App(){const base=useBase();const direct=useDirect();const pair=useTuple();const forward=useForward();const extra=base.doubled+1;$effect(()=>{document.title='d'+base.doubled});return <div><p onClick={base.inc}>{base.doubled+1}|{extra}|{direct+1}</p><b onClick={pair[1]}>{pair[0]+1}</b><i onClick={forward.inc}>{forward.value+1}</i></div>}
      export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.textContent,document.title]}`
    const result = native.transformSync({
      code: source,
      filename: '/hook-implicit.tsx',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(result.diagnostics, [])
    assert.equal(result.moduleMetadata.hooks.useBase.objectProps.doubled, 'memo')
    assert.equal(result.moduleMetadata.hooks.useDirect.directAccessor, 'memo')
    assert.equal(result.moduleMetadata.hooks.useTuple.arrayProps['0'], 'memo')
    assert.equal(result.moduleMetadata.hooks.useForward.objectProps.value, 'memo')
    assert.deepEqual(
      await executeDomCommonJs(result.code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'click', selector: 'b' },
          { kind: 'click', selector: 'i' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: ['3|3|573', 'd2'] },
        { label: 'updated', value: ['5|5|5135', 'd4'] },
      ],
    )
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 18: published implicit hook metadata drives cross-module reads (fineGrainedDom=${fineGrainedDom})`, async () => {
    const dependency = native.transformSync({
      code: `import{$state}from'fict';import{createSignal}from'fict/advanced';const source=createSignal(2);export function update(){source(source()+1)}export function useDirect(){const doubled=source()*2;return doubled}export function useCounter(){let n=$state(1);const value=n*3;return {value,inc:()=>n++}}`,
      filename: '/implicit-hooks.ts',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(dependency.diagnostics, [])
    const consumer = native.transformSync({
      code: `import{render}from'fict';import{useDirect,useCounter,update}from'./implicit-hooks';let root;function App(){const direct=useDirect();const counter=useCounter();const text=direct+':'+counter.value;return <div><p onClick={update}>{text}</p><b onClick={counter.inc}>{counter.value+1}</b></div>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.textContent}`,
      filename: '/implicit-consumer.tsx',
      moduleKind: 'commonjs',
      metadata: [
        {
          request: './implicit-hooks',
          resolvedId: '/implicit-hooks.ts',
          status: 'resolved',
          metadata: dependency.moduleMetadata,
          fingerprint: 'sha256:implicit-hooks',
        },
      ],
      options: { dev: false, strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(consumer.diagnostics, [])
    const code = `const dependency={exports:{}};(function(require,module,exports){${dependency.code}\n})(require,dependency,dependency.exports);(function(require,module,exports){${consumer.code}\n})(name=>name==='./implicit-hooks'?dependency.exports:require(name),module,exports);`
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'click', selector: 'b' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: '4:34' },
        { label: 'updated', value: '6:67' },
      ],
    )
  })
}

for (const returned of ['{nested:{n}}', '[[n]]', '{nested:{d}}']) {
  test(`bug 18: unsupported nested accessor returns fail closed (${returned})`, () => {
    for (const strictGuarantee of [true, false]) {
      const result = native.transformSync({
        code: `import{$state}from'fict';export function useNested(){let n=$state(0);const d=n*2;return ${returned}}`,
        filename: '/nested-hook.ts',
        options: { dev: false, strictGuarantee },
      })
      const finding = result.diagnostics.find(d => d.code === 'FICT-H002')
      assert.equal(
        finding?.severity,
        strictGuarantee ? 'error' : 'warning',
        JSON.stringify(result.diagnostics),
      )
      assert.match(finding.help, /nested accessors/)
      assert.ok(finding.primarySpan)
      if (strictGuarantee) assert.ok(!result.code)
    }
  })
}

test('bug 18: callback objects and ordinary plain helpers do not gain accessor metadata', () => {
  const result = native.transformSync({
    code: `import{$state}from'fict';export function useCallbacks(){let n=$state(0);return {nested:{read:()=>n}}}export function useful(){const doubled=4;return {doubled}}`,
    filename: '/plain-hook.ts',
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.deepEqual(result.moduleMetadata.hooks ?? {}, {})
})

for (const [body, expression] of [
  ['let local=$state(10);return local+n', 'useValue(count)'],
  ['let local=$state(10);return {total:local+n}', 'useValue(count)'],
  ["$effect(()=>{document.title='n'+n});return n*2", 'useValue(count)'],
  ['const value=$memo(()=>n*3);return value', 'useValue(count)'],
  ["let label='none';if(n>2)label='many';return {label:()=>label}", 'useValue(count)'],
  ['let local=$state(10);return local+n', 'useValue(count+1)'],
]) {
  test(`bug 4: stateful hook snapshot arguments fail closed (${body}; ${expression})`, () => {
    const source = `import{$state,$memo,$effect}from'fict';function useValue(n){${body}}function App(){let count=$state(1);const value=${expression};return <p onClick={()=>count++}>{value}</p>}`
    const result = native.transformSync({
      code: source,
      filename: '/hook-snapshot.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    const finding = result.diagnostics.find(
      d => d.code === 'FICT-S002' && /stateful hook/.test(d.message),
    )
    assert.equal(finding?.severity, 'error', JSON.stringify(result.diagnostics))
    assert.ok(finding.primarySpan)
    assert.ok(!result.code)
    assert.ok(!result.diagnostics.some(d => d.guaranteeClass === 'internal'))
  })
}

for (const fineGrainedDom of [true, false]) {
  for (const optOut of [false, true]) {
    test(`bug 4: hook setup stays stable with explicit or opt-out snapshots (fineGrainedDom=${fineGrainedDom}, optOut=${optOut})`, async () => {
      const result = native.transformSync({
        code: `import{$state,untrack,render,onMount}from'fict';let root,mounts=0;
        function useValue(n){let local=$state(10);onMount(()=>mounts++);const total=local+n;return {total,inc:()=>local++}}
        function App(){let count=$state(1);const value=useValue(${optOut ? 'count' : 'untrack(()=>count)'});return <div><button onClick={()=>count++}>outer</button><p onClick={value.inc}>{count}:{value.total}</p></div>}
        export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.querySelector('p').textContent,mounts]}`,
        filename: '/hook-snapshot-runtime.tsx',
        moduleKind: 'commonjs',
        options: { dev: false, strictGuarantee: !optOut, fineGrainedDom },
      })
      if (optOut) {
        assert.equal(result.diagnostics.length, 1)
        assert.equal(result.diagnostics[0].severity, 'warning')
        assert.equal(result.diagnostics[0].code, 'FICT-S002')
      } else assert.deepEqual(result.diagnostics, [])
      assert.deepEqual(
        await executeDomCommonJs(result.code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'record', label: 'initial' },
            { kind: 'click', selector: 'p' },
            { kind: 'click', selector: 'button' },
            { kind: 'record', label: 'updated' },
          ],
        }),
        [
          { label: 'initial', value: ['1:11', 1] },
          { label: 'updated', value: ['2:12', 1] },
        ],
      )
    })
  }
  test(`bug 4: manual accessor inputs preserve live values and hook state (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,render,onMount}from'fict';import{createSignal}from'fict/advanced';let root,mounts=0;
      function useValue(get){let local=$state(10);onMount(()=>mounts++);const total=local+get();return {total,inc:()=>local++}}
      function App(){const count=createSignal(1);const value=useValue(count);return <div><button onClick={()=>count(count()+1)}>outer</button><p onClick={value.inc}>{count()}:{value.total}</p></div>}
      export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.querySelector('p').textContent,mounts]}`,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: ['1:11', 1] },
        { label: 'updated', value: ['2:13', 1] },
      ],
    )
  })
  test(`bug 4: proven pure straight-line hooks keep reactive derivation (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,render}from'fict';let root;function useDouble(n){const d=n*2;return d}function useForward(n){return useDouble(n)}function App(){let n=$state(1);const d=useForward(n);return <p onClick={()=>n++}>{d}</p>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.textContent}`,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: '2' },
        { label: 'updated', value: '4' },
      ],
    )
  })
}

test('bug 4: aliases and metadata-backed imported hooks retain setup-only arguments', () => {
  for (const declaration of [
    'function useValue(n){let x=$state(1);return {x}}const invoke=useValue;',
    "import{useValue as invoke}from'./hook';",
  ]) {
    const result = native.transformSync({
      code: `import{$state}from'fict';${declaration}function App(){let count=$state(1);const value=invoke(count);return <p onClick={()=>count++}>{value.x+1}</p>}`,
      filename: '/hook-setup-alias.tsx',
      metadata: [
        {
          request: './hook',
          resolvedId: '/hook.ts',
          status: 'resolved',
          metadata: {
            version: 1,
            exports: {},
            hooks: { useValue: { objectProps: { x: 'signal' } } },
          },
          fingerprint: 'sha256:hook-setup',
        },
      ],
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-S002' && /stateful hook/.test(d.message)),
      JSON.stringify(result.diagnostics),
    )
    assert.ok(!result.code)
  }
})

for (const fineGrainedDom of [true, false]) {
  for (const declaration of [
    'const {count: n, doubled, inc} = useCounter()',
    'const api = useCounter(); const alias = api; const {count: n, doubled, inc} = alias',
    'let api = useCounter(); const {count: n, doubled, inc} = api',
  ]) {
    test(`bug 3: destructured hook accessors feed derivations, effects and captures (fineGrainedDom=${fineGrainedDom}; ${declaration})`, async () => {
      const code = compile(
        `import{$state,$effect,render}from'fict';let root;
        function useCounter(){let count=$state(1);const doubled=count*2;return {count,doubled,inc:()=>count++}}
        function App(){${declaration};const triple=n*3;const read=()=>n+1;$effect(()=>{document.title='c'+n});return <p onClick={inc}>{n+1}|{triple}|{doubled+1}|{read()}</p>}
        export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.textContent,document.title]}`,
        { fineGrainedDom },
      )
      assert.deepEqual(
        await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'record', label: 'initial' },
            { kind: 'click', selector: 'p' },
            { kind: 'record', label: 'updated' },
          ],
        }),
        [
          { label: 'initial', value: ['2|3|3|2', 'c1'] },
          { label: 'updated', value: ['3|6|5|3', 'c2'] },
        ],
      )
    })
  }
  test(`bug 3: destructured hook tuples preserve holes and boolean values (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,render}from'fict';let root;function useToggle(){let on=$state(false);return [0,on,()=>on=!on]}function App(){const [,on,toggle]=useToggle();return <p onClick={toggle}>{on?'on':'off'}</p>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.textContent}`,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: 'off' },
        { label: 'updated', value: 'on' },
      ],
    )
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 3: destructured hook metadata survives forwarding and module boundaries (fineGrainedDom=${fineGrainedDom})`, async () => {
    const dependency = native.transformSync({
      code: `import{$state,$memo,$store}from'fict';export function useCounter(){let count=$state(1);const doubled=$memo(()=>count*2);const store=$store({n:3});return {count,doubled,store}}export function useForward(){const {count,doubled,store}=useCounter();return {count,doubled,store}}export function useToggle(){let on=$state(false);return [on,()=>on=!on]}`,
      filename: '/pattern-hooks.ts',
      moduleKind: 'commonjs',
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(dependency.diagnostics, [])
    assert.deepEqual(dependency.moduleMetadata.hooks.useForward.objectProps, {
      count: 'signal',
      doubled: 'memo',
      store: 'store',
    })
    const consumer = native.transformSync({
      code: `import{render,$effect}from'fict';import{useForward as makeCounter,useToggle}from'./pattern-hooks';let root;function App(){const {count:c,doubled,store}=makeCounter();const [on,toggle]=useToggle();const label=c*3;$effect(()=>{document.title='c'+c});return <div><p onClick={()=>c(c+1)}>{c+1}|{doubled+1}|{label}</p><b onClick={()=>store.n++}>{store.n}</b><i onClick={toggle}>{on?'on':'off'}</i></div>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.textContent,document.title]}`,
      filename: '/pattern-consumer.tsx',
      moduleKind: 'commonjs',
      metadata: [
        {
          request: './pattern-hooks',
          resolvedId: '/pattern-hooks.ts',
          status: 'resolved',
          metadata: dependency.moduleMetadata,
          fingerprint: 'sha256:pattern-hooks',
        },
      ],
      options: { dev: false, strictGuarantee: true, fineGrainedDom },
    })
    assert.deepEqual(consumer.diagnostics, [])
    const code = `const dep={exports:{}};(function(require,module,exports){${dependency.code}\n})(require,dep,dep.exports);(function(require,module,exports){${consumer.code}\n})(name=>name==='./pattern-hooks'?dep.exports:require(name),module,exports);`
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'click', selector: 'b' },
          { kind: 'click', selector: 'i' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: ['2|3|33off', 'c1'] },
        { label: 'updated', value: ['3|5|64on', 'c2'] },
      ],
    )
  })
  test(`bug 3: var and let destructuring preserve signal writes (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import{$state,render}from'fict';let root;function useCounter(){let n=$state(1);return{n}}function App(){var {n}=useCounter();let {n:other}=useCounter();return <p onClick={()=>{n++;other+=2}}>{n+1}:{other+1}</p>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return root.textContent}`,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'p' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: '2:2' },
        { label: 'updated', value: '3:4' },
      ],
    )
  })
}

for (const pattern of ['{n=0}', '{...rest}', '{n:{value}}', '{[key]:n}']) {
  test(`bug 3: unsupported hook destructuring fails closed (${pattern})`, () => {
    const result = native.transformSync({
      code: `import{$state}from'fict';function useCounter(){let n=$state(1);return{n}}function App(){const key='n';const ${pattern}=useCounter();return <p/>}`,
      filename: '/pattern-unsupported.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(
        d => d.code === 'FICT-H002' && d.primarySpan && d.severity === 'error',
      ),
      JSON.stringify(result.diagnostics),
    )
    assert.ok(!result.code)
    assert.ok(!result.diagnostics.some(d => d.guaranteeClass === 'internal'))
  })
}

test('bug 3: destructured memos reject writes and captured accessors retain escape diagnostics', () => {
  for (const [statement, expected, severity] of [
    ['let {d}=useCounter();const change=()=>d++;', 'FICT-METADATA-READONLY', 'error'],
    ['const {n}=useCounter();external(()=>n);', 'FICT-R005', 'info'],
    ['const {d}=useCounter();external(()=>d);', 'FICT-R005', 'info'],
  ]) {
    const result = native.transformSync({
      code: `import{$state}from'fict';function useCounter(){let n=$state(1);const d=n*2;return{n,d}}function App(){${statement}return <p/>}`,
      filename: '/pattern-boundary.tsx',
      options: { dev: false, strictGuarantee: true },
    })
    assert.ok(
      result.diagnostics.some(d => d.code === expected && d.severity === severity),
      JSON.stringify(result.diagnostics),
    )
    assert.equal(Boolean(result.code), severity === 'info')
  }
})

test('bug 3: captured result objects can be destructured inside owned callbacks', async () => {
  const code = compile(
    `import{$state,$effect,render}from'fict';let root;function useCounter(){let n=$state(1);return{n,inc:()=>n++}}function App(){const api=useCounter();$effect(()=>{const{n}=api;document.title='n'+n});return <p onClick={()=>{const{inc}=api;inc()}}>{api.n+1}</p>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.textContent,document.title]}`,
  )
  assert.deepEqual(
    await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'p' },
        { kind: 'record', label: 'updated' },
      ],
    }),
    [
      { label: 'initial', value: ['2', 'n1'] },
      { label: 'updated', value: ['3', 'n2'] },
    ],
  )
})

test('bug 3: destructuring an unstable hook result fails closed', () => {
  const result = native.transformSync({
    code: `import{$state}from'fict';function useCounter(){let n=$state(1);return{n}}function App(){let api=useCounter();api={n:0};const{n}=api;return <p>{n+1}</p>}`,
    filename: '/pattern-reassigned.tsx',
    options: { dev: false, strictGuarantee: true },
  })
  assert.ok(
    result.diagnostics.some(d => d.code === 'FICT-H002' && d.severity === 'error'),
    JSON.stringify(result.diagnostics),
  )
  assert.ok(!result.code)
})

test('bug 3: destructuring a stateful hook in opt-out mode never repeats setup', async () => {
  const result = native.transformSync({
    code: `import{$state,render,onMount}from'fict';let root,mounts=0;function useCounter(input){let n=$state(1);onMount(()=>mounts++);const total=n+input;return{total,inc:()=>n++}}function App(){let count=$state(1);const{total,inc}=useCounter(count);return <div><button onClick={()=>count++}>outer</button><p onClick={inc}>{count}:{total}</p></div>}export function mount(el){root=el;return render(()=><App/>,el)}export function observe(){return [root.querySelector('p').textContent,mounts]}`,
    filename: '/pattern-setup.tsx',
    moduleKind: 'commonjs',
    options: { dev: false, strictGuarantee: false },
  })
  assert.equal(result.diagnostics.length, 1)
  assert.equal(result.diagnostics[0].code, 'FICT-S002')
  assert.deepEqual(
    await executeDomCommonJs(result.code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'p' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    }),
    [
      { label: 'initial', value: ['1:2', 1] },
      { label: 'updated', value: ['2:3', 1] },
    ],
  )
})

for (const fineGrainedDom of [true, false]) {
  for (const hydrated of [false, true]) {
    test(`bug 26: non-JSX component roots update after mount and strict hydration (fineGrainedDom=${fineGrainedDom}; hydrated=${hydrated})`, async () => {
      const code = compile(
        `
        import {$state,render,hydrate} from 'fict'
        import {renderToString} from '@fictjs/ssr'
        let root, preserved=true
        const issues=[]
        function ChildrenRoot(props){return props.children}
        const TextRoot=({n})=>('n='+n)
        function ArrRoot(props){return props.items.map(i=><li key={i}>{i}</li>)}
        function StateArrRoot(){let xs=$state(['p','q']);return xs.map(i=><li key={i} onClick={()=>xs=[...xs,'r']}>{i}</li>)}
        function NullRoot(props){return props.show?<em>shown</em>:null}
        const ArrayRoot=props=>[true,false,props.n,':',[props.n*2,null]]
        function App(){let n=$state(1);let items=$state(['a']);return <div>
          <button onClick={()=>{n++;items=[...items,'b']}}>change</button>
          <section><ChildrenRoot>{n}</ChildrenRoot><TextRoot n={n}/></section>
          <ol><ArrRoot items={items}/></ol><ul><StateArrRoot/></ul>
          <aside><ArrayRoot n={n}/></aside><NullRoot show={n<2}/>
        </div>}
        export function mount(el){root=el;
          if(!${hydrated})return render(()=><App/>,el)
          root.innerHTML=renderToString(()=><App/>)
          const original=[...root.querySelectorAll('div,button,section,ol,ul,li,aside,em')]
          const dispose=hydrate(()=><App/>,el,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)})
          preserved=original.every((node,index)=>node===[...root.querySelectorAll('div,button,section,ol,ul,li,aside,em')][index])
          return dispose
        }
        export function observe(){return {text:['section','ol','ul','aside'].map(tag=>root.querySelector(tag).textContent),shown:!!root.querySelector('em'),preserved,issues}}
      `,
        { fineGrainedDom },
      )
      assert.deepEqual(
        await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            { kind: 'record', label: 'initial' },
            { kind: 'click', selector: 'button' },
            { kind: 'click', selector: 'ul li' },
            { kind: 'record', label: 'updated' },
          ],
        }),
        [
          {
            label: 'initial',
            value: { text: ['1n=1', 'a', 'pq', '1:2'], shown: true, preserved: true, issues: [] },
          },
          {
            label: 'updated',
            value: {
              text: ['2n=2', 'ab', 'pqr', '2:4'],
              shown: false,
              preserved: true,
              issues: [],
            },
          },
        ],
      )
    })
  }
  test(`bug 26: root consumers track opaque reads and preserve hook setup (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import {$state,render,untrack} from 'fict'
      import {createSignal,reactive} from 'fict/advanced'
      let root;const value=createSignal(1);let setups=0,delegates=0
      function read(){return value()}
      function useRoot(){setups++;return reactive(()=>value())}
      function useDouble(n){return n*2}
      function Direct(){delegates++;const n=$state(10);return n+value()}
      function Delegate(){return Direct()}
      function Opaque(){return read()}
      function HookRoot(){return useRoot()}
      function PureRoot(props){return useDouble(props.n)}
      function Snapshot(){return untrack(()=>value())}
      function CallbackRoot(){return reactive(()=>value()+10)}
      function App(){let n=$state(1);return <main><button onClick={()=>{n++;value(value()+1)}}>inc</button>
        <p><Opaque/></p><b><HookRoot/></b><i><PureRoot n={n}/></i><s><Snapshot/></s><u><CallbackRoot/></u><small><Delegate/></small></main>}
      export function mount(el){root=el;return render(()=><App/>,el)}
      export function observe(){return [['p','b','i','s','u','small'].map(tag=>root.querySelector(tag).textContent),setups,delegates]}
    `,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'updated' },
        ],
      }),
      [
        { label: 'initial', value: [['1', '1', '2', '1', '11', '11'], 1, 1] },
        { label: 'updated', value: [['2', '2', '4', '1', '12', '12'], 1, 1] },
      ],
    )
  })
}

for (const expression of [
  'useNumber()+props.n',
  '(props.n++, props.n)',
  '(delete props.record.x, props.n)',
]) {
  test(`bug 26: root work that cannot move into a consumer fails closed (${expression})`, () => {
    const code = `import {$state} from 'fict';function useNumber(){let n=$state(1);return n}export function App(props){return ${expression}}export function Main(){return <App n={1} record={{x:1}}/>}`
    const strict = native.transformSync({
      code,
      filename: '/unsafe-root.tsx',
      options: { strictGuarantee: true },
    })
    assert.ok(
      strict.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
      JSON.stringify(strict.diagnostics),
    )
    const fallback = native.transformSync({
      code,
      filename: '/unsafe-root.tsx',
      options: { strictGuarantee: false },
    })
    assert.ok(fallback.code)
    assert.ok(
      fallback.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'warning'),
      JSON.stringify(fallback.diagnostics),
    )
  })
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 26: root wrappers preserve nested nodes, named map callbacks and namespaces during hydration (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import {$state,hydrate} from 'fict';import {renderToString} from '@fictjs/ssr';
      let root,preserved;const issues=[];
      function wrapper(props){return props.children}const Wrapper=wrapper;
      const row=n=><li>{n}</li>;
      function Rows(props){return props.items.map(row)}
      function Shapes(props){return [<circle cx={props.n}/>,<circle cx={props.n+1}/>]}
      function App(){let n=$state(1);return <main><button onClick={()=>n++}>inc</button>
        <Wrapper><span>{n}</span></Wrapper><ol><Rows items={[n,n+1]}/></ol><svg><Shapes n={n}/></svg></main>}
      export function mount(el){root=el;root.innerHTML=renderToString(()=><App/>);
        const before=[...root.querySelectorAll('span,li,circle')];
        const dispose=hydrate(()=><App/>,root,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)});
        preserved=before.every((node,i)=>node===[...root.querySelectorAll('span,li,circle')][i]);return dispose}
      export function observe(){return {text:[...root.querySelectorAll('span,li')].map(el=>el.textContent),circles:[...root.querySelectorAll('circle')].map(el=>[el.namespaceURI,el.getAttribute('cx')]),preserved,issues}}
    `,
      { fineGrainedDom },
    )
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'button' },
        { kind: 'record', label: 'updated' },
      ],
    })
    for (const [index, entry] of result.entries())
      assert.deepEqual(entry.value, {
        text: [String(index + 1), String(index + 1), String(index + 2)],
        circles: [
          ['http://www.w3.org/2000/svg', String(index + 1)],
          ['http://www.w3.org/2000/svg', String(index + 2)],
        ],
        preserved: true,
        issues: [],
      })
  })
}

test('bug 26: statement branches around value-only component returns fail closed', () => {
  const code = `function Root(props){if(props.show)return props.children;return null}export function App(){return <Root show={true}>ok</Root>}`
  const strict = native.transformSync({
    code,
    filename: '/root-branch.tsx',
    options: { strictGuarantee: true },
  })
  assert.ok(
    strict.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
    JSON.stringify(strict.diagnostics),
  )
  const fallback = native.transformSync({
    code,
    filename: '/root-branch.tsx',
    options: { strictGuarantee: false },
  })
  assert.ok(fallback.code)
  assert.ok(fallback.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'warning'))
})

test('bug 26: root signal setter calls are not turned into feedback loops', () => {
  const code = `import{$state}from'fict';export function App(){const n=$state(1);return n(2)}`
  const strict = native.transformSync({
    code,
    filename: '/root-setter.tsx',
    options: { strictGuarantee: true },
  })
  assert.ok(
    strict.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
    JSON.stringify(strict.diagnostics),
  )
  const fallback = native.transformSync({
    code,
    filename: '/root-setter.tsx',
    options: { strictGuarantee: false },
  })
  assert.ok(fallback.code)
  assert.ok(!fallback.code.includes('__fictReactive('))
})

for (const fineGrainedDom of [true, false]) {
  for (const hydrated of [false, true]) {
    test(`bug 19: keyed instances, dynamic types and branch lifetimes agree (fineGrainedDom=${fineGrainedDom}; hydrated=${hydrated})`, async () => {
      const code = compile(
        `
        import {$state,render,hydrate,onMount,onCleanup} from 'fict';
        import {renderToString} from '@fictjs/ssr';
        let root, mounts=0, cleans=0, childMounts=0, childCleans=0, preserved=true, originals=[];
        const issues=[];
        function Row(props){let count=$state(0);onMount(()=>mounts++);onCleanup(()=>cleans++);
          return <li data-id={props.id} onClick={()=>count++}>{props.label}:{count}</li>}
        function Child(){let count=$state(0);onMount(()=>childMounts++);onCleanup(()=>childCleans++);
          return <b onClick={()=>count++}>{count}</b>}
        function A(props){return <strong>A{props.n}</strong>}function B(props){return <strong>B{props.n}</strong>}
        function Editor(props){let text=$state('');return <input data-id={props.id} value={text} onInput={e=>text=e.target.value}/>}
        function App(){let items=$state([{id:1,t:'a'},{id:2,t:'b'}]);let n=$state(2);const Comp=n%2===0?A:B;
          return <main><button id="add" onClick={()=>{items=[...items,{id:3,t:'c'}];n++}}>add</button>
            <button id="reverse" onClick={()=>{items=items.map(i=>({...i,t:i.id===1?'A':i.id===2?'B':'C'})).toReversed();n++}}>reverse</button>
            <button id="filter" onClick={()=>items=items.filter(i=>i.id!==2)}>filter</button>
            <button id="hide" onClick={()=>n=0}>hide</button><button id="show" onClick={()=>n=2}>show</button>
            <ul>{items.map(i=><Row key={i.id} id={i.id} label={i.t}/>)}</ul>
            <section>{n>0&&<Child/>}</section><p><Comp n={n}/></p><Editor key={n} id={n}/></main>}
        export function mount(el){root=el;
          if(${hydrated}){root.innerHTML=renderToString(()=><App/>);mounts=childMounts=cleans=childCleans=0;
            const before=[...root.querySelectorAll('*')];const stop=hydrate(()=><App/>,root,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)});
            preserved=before.every((node,i)=>node===[...root.querySelectorAll('*')][i]);return stop}
          return render(()=><App/>,root)}
        export function remember(){originals=[...root.querySelectorAll('li')]}
        export function observe(){return {rows:[...root.querySelectorAll('li')].map(el=>[el.textContent,originals.includes(el)]),
          child:root.querySelector('b')?.textContent??null,type:root.querySelector('p')?.textContent??null,
          input:root.querySelector('input')?.value??null,mounts,cleans,childMounts,childCleans,preserved,issues}}
      `,
        { fineGrainedDom },
      )
      const trace = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'click', selector: 'li[data-id="1"]' },
          { kind: 'click', selector: 'li[data-id="2"]' },
          { kind: 'click', selector: 'li[data-id="2"]' },
          { kind: 'click', selector: 'b' },
          {
            kind: 'dispatch',
            selector: 'input',
            constructor: 'Event',
            event: 'input',
            assign: { value: 'hello' },
            init: { bubbles: true },
          },
          { kind: 'call', exportName: 'remember' },
          { kind: 'record', label: 'edited' },
          { kind: 'click', selector: '#add' },
          { kind: 'record', label: 'added' },
          { kind: 'click', selector: '#reverse' },
          { kind: 'record', label: 'reversed' },
          { kind: 'click', selector: '#filter' },
          { kind: 'record', label: 'filtered' },
          { kind: 'click', selector: '#hide' },
          { kind: 'record', label: 'hidden' },
          { kind: 'click', selector: '#show' },
          { kind: 'record', label: 'shown' },
          { kind: 'dispose' },
          { kind: 'record', label: 'disposed' },
        ],
      })
      const common = {
        mounts: 3,
        cleans: 0,
        childMounts: 1,
        childCleans: 0,
        preserved: true,
        issues: [],
      }
      const rows = [
        ['C:0', false],
        ['A:1', true],
      ]
      assert.deepEqual(trace, [
        {
          label: 'edited',
          value: {
            ...common,
            mounts: 2,
            rows: [
              ['a:1', true],
              ['b:2', true],
            ],
            child: '1',
            type: 'A2',
            input: 'hello',
          },
        },
        {
          label: 'added',
          value: {
            ...common,
            rows: [
              ['a:1', true],
              ['b:2', true],
              ['c:0', false],
            ],
            child: '1',
            type: 'B3',
            input: '',
          },
        },
        {
          label: 'reversed',
          value: {
            ...common,
            rows: [
              ['C:0', false],
              ['B:2', true],
              ['A:1', true],
            ],
            child: '1',
            type: 'A4',
            input: '',
          },
        },
        {
          label: 'filtered',
          value: { ...common, cleans: 1, rows, child: '1', type: 'A4', input: '' },
        },
        {
          label: 'hidden',
          value: { ...common, cleans: 1, childCleans: 1, rows, child: null, type: 'A0', input: '' },
        },
        {
          label: 'shown',
          value: {
            ...common,
            cleans: 1,
            childMounts: 2,
            childCleans: 1,
            rows,
            child: '0',
            type: 'A2',
            input: '',
          },
        },
        {
          label: 'disposed',
          value: {
            ...common,
            cleans: 3,
            childMounts: 2,
            childCleans: 2,
            rows: [],
            child: null,
            type: null,
            input: null,
          },
        },
      ])
    })
  }
  test(`bug 19: distinct JSX branches reset same-type components (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `import {$state,render,onMount,onCleanup} from 'fict';let root,mounts=0,cleans=0;
      function Child(props){let n=$state(0);onMount(()=>mounts++);onCleanup(()=>cleans++);return <b onClick={()=>n++}>{props.label}:{n}</b>}
      function App(){let n=$state(1);return <div><button onClick={()=>n++}>switch</button>
        {n%2 ? <Child label="odd"/> : <Child label="even"/>}</div>}
      export function mount(el){root=el;return render(()=><App/>,el)}
      export function observe(){return [root.querySelector('b').textContent,mounts,cleans]}`,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'click', selector: 'b' },
          { kind: 'record', label: 'odd' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'even' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'odd again' },
        ],
      }),
      [
        { label: 'odd', value: ['odd:1', 1, 0] },
        { label: 'even', value: ['even:0', 2, 1] },
        { label: 'odd again', value: ['odd:0', 3, 2] },
      ],
    )
  })
  for (const namespace of ['svg', 'math']) {
    test(`bug 19: foreign fallback keeps nested keyed rows (fineGrainedDom=${fineGrainedDom}; namespace=${namespace})`, async () => {
      const code = compile(
        `import {$state,hydrate,onMount,onCleanup} from 'fict';import {renderToString} from '@fictjs/ssr';
        let root,rows=[],leaves=[],mounts=0,cleans=0,preserved;const issues=[];
        function Leaf(props){let count=$state(0);return <a data-leaf={props.id} onClick={()=>count++}>{props.label}:{count}</a>}
        function Row(props){onMount(()=>mounts++);onCleanup(()=>cleans++);return <a data-row={props.id}>
          {props.children.map(i=><Leaf key={i.id} id={i.id} label={i.t}/>)}</a>}
        function App(){let xs=$state([{id:1,children:[{id:11,t:'a'},{id:12,t:'b'}]},{id:2,children:[{id:21,t:'c'}]}]);
          return <div><button onClick={()=>xs=xs.map(x=>({...x,children:x.id===1?[{id:12,t:'B'},{id:11,t:'A'}]:[{id:21,t:'C'}]})).toReversed()}>change</button>
            <${namespace}>{xs.map(x=><Row key={x.id} id={x.id} children={x.children}/>)}</${namespace}></div>}
        export function mount(el){root=el;root.innerHTML=renderToString(()=><App/>);mounts=cleans=0;
          const before=[...root.querySelectorAll('a')];const stop=hydrate(()=><App/>,root,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)});
          preserved=before.every((el,i)=>el===[...root.querySelectorAll('a')][i]);rows=[...root.querySelectorAll('[data-row]')];leaves=[...root.querySelectorAll('[data-leaf]')];return stop}
        export function observe(){return {rows:[...root.querySelectorAll('[data-row]')].map(el=>[el.getAttribute('data-row'),rows.includes(el)]),
          leaves:[...root.querySelectorAll('[data-leaf]')].map(el=>[el.textContent,leaves.includes(el),el.namespaceURI]),mounts,cleans,preserved,issues}}`,
        { fineGrainedDom },
      )
      const uri =
        namespace === 'svg' ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1998/Math/MathML'
      assert.deepEqual(
        await executeDomCommonJs(code, {
          mountExport: 'mount',
          observeExport: 'observe',
          steps: [
            {
              kind: 'dispatch',
              selector: '[data-leaf="11"]',
              constructor: 'Event',
              event: 'click',
              init: { bubbles: true },
            },
            {
              kind: 'dispatch',
              selector: '[data-leaf="12"]',
              constructor: 'Event',
              event: 'click',
              init: { bubbles: true },
            },
            { kind: 'click', selector: 'button' },
            { kind: 'record', label: 'changed' },
          ],
        }),
        [
          {
            label: 'changed',
            value: {
              rows: [
                ['2', true],
                ['1', true],
              ],
              leaves: [
                ['C:0', true, uri],
                ['B:1', true, uri],
                ['A:1', true, uri],
              ],
              mounts: 2,
              cleans: 0,
              preserved: true,
              issues: [],
            },
          },
        ],
      )
    })
  }
}

for (const fineGrainedDom of [true, false]) {
  test(`bug 19: keyed callbacks forward the computed key after the index slot (fineGrainedDom=${fineGrainedDom})`, async () => {
    const code = compile(
      `
      import {$state,render} from 'fict';let root,reads=0;
      function Row(props){return <li>{props.key}:{props.id}</li>}
      function App(){let ids=$state([3,7]);return <div><button onClick={()=>ids=[...ids,9]}>add</button>
        <ul>{ids.map(id=><Row key={(reads++,id)} id={id}/>)}</ul></div>}
      export function mount(el){root=el;return render(()=><App/>,el)}
      export function observe(){return [root.querySelector('ul').textContent,reads]}
    `,
      { fineGrainedDom },
    )
    assert.deepEqual(
      await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'initial' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'added' },
        ],
      }),
      [
        { label: 'initial', value: ['3:37:7', 2] },
        { label: 'added', value: ['3:37:79:9', 5] },
      ],
    )
  })
}

test('class static initializers cannot allocate owner-scoped hooks', () => {
  for (const [declaration, expected] of [
    ['let x=$state(0)', 'FICT-PLACEMENT-STATE-CONTROL'],
    ['$effect(()=>{})', 'FICT-PLACEMENT-EFFECT-CONTROL'],
    ['const x=$memo(()=>1)', 'FICT-PLACEMENT-MEMO-CONTROL'],
    ['const x=$async(()=>1)', 'FICT-PLACEMENT-ASYNC-CONTROL'],
  ]) {
    const result = native.transformSync({
      filename: 'static-block.tsx',
      code: `import {$state,$effect,$memo,$async} from 'fict'; export function App(){class C{static{${declaration}}}return <div/>}`,
    })
    assert.ok(!result.code)
    assert.ok(
      result.diagnostics.some(d => d.code === expected),
      JSON.stringify(result.diagnostics),
    )
  }
})

test('Unicode prop, rest and control-flow bindings survive EmitIR verification', () => {
  compile(`import { $state } from 'fict'
    export function Card({ café: 计数, π, ...剩余 }) {
      return <div>{计数}{π}{剩余.a}</div>
    }
    export function useLabel() {
      let 值 = $state(0)
      let 状态 = 'a'
      if (值 > 0) 状态 = 'b'
      return () => 状态
    }`)
})

test('memo slots are allocated at setup before JSX consumers run', () => {
  for (const body of [
    'return <div>{$memo(() => 1)}</div>',
    'return <div title={$memo(() => 1)}/>',
    'return <button onClick={() => { const x = $memo(() => 1) }}/>',
    '{ const x = $memo(() => 1) } return <div/>',
  ]) {
    const result = native.transformSync({
      filename: 'memo.tsx',
      code: `import {$memo} from 'fict'; export function App(){${body}}`,
    })
    assert.ok(result.diagnostics.some(d => d.code === 'FICT-PLACEMENT-MEMO-CONTROL'))
    assert.ok(!result.code)
  }
  const exported = native.transformSync({
    filename: 'module.ts',
    code: "import {$memo} from 'fict'; export default $memo(() => 1)",
  })
  assert.ok(exported.code, JSON.stringify(exported.diagnostics))
  compile(
    "import {$memo,$state} from 'fict'; export function App(){ let n=$state(1); const x=$memo(()=>n+1); return <div>{x}</div> }",
  )
})

async function checkDomUpdates(
  source,
  observe,
  actions,
  expected,
  options = {},
  allowedDiagnostics = [],
) {
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `${source}
      import { render } from 'fict'
      let host
      export function mount(container) { host = container; return render(() => <App/>, host) }
      export function observe() { return ${observe} }`,
      { fineGrainedDom, ...options },
      allowedDiagnostics,
    )
    const steps = [{ kind: 'record', label: 'initial' }]
    for (const selector of actions) {
      steps.push({ kind: 'click', selector }, { kind: 'record', label: selector })
    }
    const result = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps,
    })
    assert.deepEqual(
      result.map(step => step.value),
      expected,
    )
  }
}

test('destructured callbacks and render props read the latest function', async () => {
  await checkDomUpdates(
    `
    import { $state } from 'fict'
    const log = []
    function Child({ act, draw }) {return <button id="child" onClick={()=>act?.()}>{draw()}</button>}
    function App() {
      let next = $state(false)
      const a = function(){log.push(this === undefined ? 'A' : 'bad')}, b = () => log.push('B')
      const alpha = ()=>'Alpha', beta = ()=>'Beta'
      return <div><Child act={next ? b : a} draw={next ? beta : alpha}/>
        <button id="swap" onClick={()=>next=true}/></div>
    }`,
    "[host.querySelector('#child').textContent, log.join('')]",
    ['#child', '#swap', '#child'],
    [
      ['Alpha', ''],
      ['Alpha', 'A'],
      ['Beta', 'A'],
      ['Beta', 'AB'],
    ],
  )
})

test('reassigned destructured props report the snapshot at the declaration', () => {
  for (const strictGuarantee of [true, false]) {
    const result = native.transformSync({
      filename: 'props.tsx',
      options: { strictGuarantee },
      code: 'export function Child({ a }) { a = a + 10; return <span>{a}</span> }',
    })
    const diagnostic = result.diagnostics.find(d => d.code === 'FICT-P001')
    assert.equal(diagnostic?.severity, strictGuarantee ? 'error' : 'warning')
    assert.equal(Boolean(result.code), !strictGuarantee)
  }
})

test('reactive destructuring applies defaults only to undefined', async () => {
  await checkDomUpdates(
    `
    import { $state } from 'fict'
    function App() {
      let data = $state({ a: 1 })
      const { a, b = 5 } = data
      return <button onClick={() => { data = { a: a + 1, b: a === 1 ? null : 9 } }}>{a}:{String(b)}</button>
    }`,
    'host.textContent',
    ['button', 'button'],
    ['1:5', '2:null', '3:9'],
  )
  await checkDomUpdates(
    `import {$store} from 'fict/plus';function App(){const source=$store({a:1});const {a,b=a+1}=source;return <button onClick={()=>source.a=4}>{a}|{b}</button>}`,
    'host.textContent',
    ['button'],
    ['1|2', '4|5'],
  )
})

test('destructuring a direct store hook retains member subscriptions', async () => {
  await checkDomUpdates(
    `
    import { $store } from 'fict/plus'
    function useData() { return $store({ count: 1 }) }
    function App() {
      const data = useData()
      const { count } = data
      const doubled = data.count * 2
      return <button onClick={()=>data.count++}>{count}|{doubled}</button>
    }`,
    'host.textContent',
    ['button'],
    ['1|2', '2|4'],
  )
  await checkDomUpdates(
    `import {$state} from 'fict';let update, mounts=0;
      function useSource(){mounts++;let state=$state({count:1});update=()=>state={count:4};return state}
      function App(){const {count}=useSource();const doubled=count*2;return <button onClick={()=>update()}>{count}|{doubled}</button>}`,
    '[host.textContent,mounts]',
    ['button'],
    [
      ['1|2', 1],
      ['4|8', 1],
    ],
  )
})

test('changing an intrinsic key remounts the subtree and resets local state', async () => {
  await checkDomUpdates(
    `
    import { $state } from 'fict'
    let mounts = 0
    function Inner(){ mounts++; let n=$state(0); return <button id="inc" onClick={()=>n++}>{mounts}|{n}</button> }
    function App(){ let k=$state(1); return <main><div key={k}><Inner/></div><button id="again" onClick={()=>k=1}/><button id="swap" onClick={()=>k=2}/></main> }
  `,
    "host.querySelector('#inc').textContent",
    ['#inc', '#again', '#swap'],
    ['1|0', '1|1', '1|1', '2|0'],
  )
})

test('transparent default exports and ordered spread updates preserve their values', async () => {
  for (const expr of ['(createSignal(0))', '(createSignal(0) as unknown)!']) {
    const result = native.transformSync({
      filename: 'default.ts',
      code: `import {createSignal} from 'fict'; export default ${expr}`,
    })
    assert.equal(result.moduleMetadata.exports.default, 'signal')
  }
  await checkDomUpdates(
    `
    import {$state} from 'fict'
    function App() {
      let cls=$state('first'), overrides=$state(true)
      return <main><span class={cls} {...(overrides ? {class:'spread'} : {})}>x</span>
        <button id="change" onClick={()=>cls='second'}/><button id="remove" onClick={()=>overrides=false}/></main>
    }`,
    "host.querySelector('span').className",
    ['#change', '#remove'],
    ['spread', 'spread', 'second'],
    { strictGuarantee: false },
    ['FICT-J003'],
  )
})

test('a derived spread restores static DOM properties when its overrides disappear', async () => {
  for (const options of [
    { optimize: false },
    { optimize: true, optimizeLevel: 'safe' },
    { optimize: true, optimizeLevel: 'full' },
  ]) {
    await checkDomUpdates(
      `
      import {$state} from 'fict'
      function App() {
        let active=$state(false)
        const extra=active ? {disabled:false, title:'new', class:'extra', id:'ignored'} : {}
        return <main>
          <button disabled title="original" class="base" {...extra} id="save">Save</button>
          <button id="toggle" onClick={()=>active=!active}/>
        </main>
      }`,
      "(() => {const b=host.querySelector('#save');return [b.disabled,b.title,b.className]})()",
      ['#toggle', '#toggle'],
      [
        [true, 'original', 'base'],
        [false, 'new', 'extra'],
        [true, 'original', 'base'],
      ],
      options,
      ['FICT-J003'],
    )
  }
})

for (const parameter of ['props', '{id,...props}']) {
  test(`a forwarded component spread restores attributes after a key disappears (${parameter})`, async () => {
    await checkDomUpdates(
      `
    import { $state } from 'fict'
    function Child(${parameter}) {
      return <button disabled class="base" title="original" {...props} />
    }
    function App() {
      let active = $state(false)
      const extra = active ? { disabled: false, class: 'extra', title: 'new' } : {}
      return <main>
        <Child {...extra} />
        <button id="toggle" onClick={() => active = !active} />
      </main>
    }`,
      "(() => {const b=host.querySelector('button');return [b.disabled,b.className,b.title]})()",
      ['#toggle', '#toggle'],
      [
        [true, 'base', 'original'],
        [false, 'extra', 'new'],
        [true, 'base', 'original'],
      ],
      {},
      ['FICT-J003'],
    )
  })
}

test('pure optimization retains property coercion, receiver exceptions and valid statement bodies', () => {
  const code = compile(`"use pure";
    export function run(c){ if(c) var x=1; lbl: var y=2; while(false) var z=3; return 2 }
    export function side(obj){let ran=0; const x=obj[{toString(){ran++;return 'k'}}]; return ran}
    export function read(obj){ const x=obj.key; return 1 }
    export class C{#x; check(obj){const dead=obj.#x; return true}}
  `)
  const output = {}
  new Function('exports', code)(output)
  assert.equal(output.run(true), 2)
  assert.equal(output.side({ k: 1 }), 1)
  assert.throws(() => output.read(null), TypeError)
  assert.throws(() => output.read(undefined), TypeError)
  assert.throws(() => new output.C().check({}), TypeError)
})

test('module stores feed same-module destructuring, derivations and control flow', async () => {
  await checkDomUpdates(
    `
    import {$store} from 'fict/plus'
    const shared=$store({count:1,show:true})
    function App(){
      const doubled=shared.count*2; const {count}=shared;
      if(shared.show)return <button onClick={()=>{shared.count=5;shared.show=false}}>YES:{doubled}:{count}</button>
      return <span>NO:{doubled}:{count}</span>
    }`,
    'host.textContent',
    ['button'],
    ['YES:2:1', 'NO:10:5'],
  )
  await checkDomUpdates(
    `import {createSignal,createSelector} from 'fict/advanced';import {createMemo} from 'fict';
    var source=createSignal(1); const doubled=createMemo(()=>source()*2), selected=createSelector(source,(a,b)=>a===b);
    function App(){const answer=doubled()+1;const active=selected(2);return <button onClick={()=>source(2)}>{answer}|{String(active)}</button>}`,
    'host.textContent',
    ['button'],
    ['3|false', '5|true'],
  )
  for (const [factory, from, read] of [
    ['$async', 'fict', 'data'],
    ['createAsyncMemo', 'fict/advanced', 'data()'],
  ]) {
    const result = native.transformSync({
      filename: 'module.tsx',
      code: `import {${factory}} from '${from}';const data=${factory}(()=>Promise.resolve(42));export function App(){const doubled=${read}*2;return <i>{doubled}</i>}`,
    })
    assert.ok(result.code, JSON.stringify(result.diagnostics))
    assert.match(result.code, /const doubled = __fictUseMemo\(/)
  }
})

test('hook contracts diagnose nested accessors and inline reactive fields', () => {
  for (const value of [
    '{child: useBase()}',
    '{label: "v=" + count}',
    '[count * 2, () => count++]',
  ]) {
    const result = native.transformSync({
      filename: 'hooks.ts',
      options: { strictGuarantee: true },
      code: `
      import {$state} from 'fict'
      function useBase(){let a=$state(0);return {a}}
      export function useData(){let count=$state(1);return ${value}}`,
    })
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-H002' && d.severity === 'error'),
      JSON.stringify(result.diagnostics),
    )
    assert.ok(!result.code)
  }
})

test('hook spreads keep tuple offsets and overwrite object slots in source order', async () => {
  const result = native.transformSync({
    filename: 'spread.ts',
    options: { strictGuarantee: true },
    code: `
    import {$state} from 'fict'
    function useBase(){let a=$state(1); return [a,'plain',,] as const}
    export function useWrap(){let extra=$state(10);return [...useBase(),extra]}
    function useObj(){let a=$state(2);return {a,label:'x'}}
    export function useMerged(){let label=$state('old'); return {label,...useObj()}}`,
  })
  assert.ok(result.code, JSON.stringify(result.diagnostics))
  assert.deepEqual(result.moduleMetadata.hooks.useWrap.arrayProps, { 0: 'signal', 3: 'signal' })
  assert.deepEqual(result.moduleMetadata.hooks.useMerged.objectProps, { a: 'signal' })
  const unknown = native.transformSync({
    filename: 'unknown.ts',
    code: `import {$state} from 'fict';export function useWrap(xs){let n=$state(1);return [...xs,n]}`,
  })
  assert.ok(unknown.diagnostics.some(d => d.code === 'FICT-H002'))
})

test('JSX component roles determine prop reactivity independently of binding spelling', async () => {
  await checkDomUpdates(
    `
    import {$state} from 'fict'
    function _Card({n}){const d=n*2;return <i>{d}</i>}
    function $Card({n}){const d=n*2;return <i>{d}</i>}
    const UI={ Card({n}){const d=n*2;return <i>{d}</i>} }
    function App(){let n=$state(1);return <main><_Card n={n}/><$Card n={n}/><UI.Card n={n}/><button onClick={()=>n=5}/></main>}
  `,
    'host.textContent',
    ['button'],
    ['222', '101010'],
  )
  for (const decl of ['function({n})', '({n})=>']) {
    const result = native.transformSync({
      filename: 'default.tsx',
      code: `import {$state} from 'fict'; export default ${decl}{let s=$state(0); const d=n*2;return <i>{d+s}</i>}`,
    })
    assert.ok(result.code, JSON.stringify(result.diagnostics))
    assert.ok(!result.code.includes('const d = n * 2'))
  }
})

test('calls invoke stored and derived functions without treating arguments as signal writes', async () => {
  await checkDomUpdates(
    `
    import {$state,$memo} from 'fict'
    const make = n => (x=3)=>n+x, a=x=>'a'+x, b=x=>'b'+x
    function App(){let fn=$state(make(10)), flag=$state(true);const pick=flag?a:b;const adder=$memo(()=>x=>x+(flag?1:2));
      return <button onClick={()=>flag=false}>{fn(5)}|{fn()}|{typeof fn}|{pick(2)}|{adder(5)}</button>}
  `,
    'host.textContent',
    ['button'],
    ['15|13|function|a2|6', '15|13|function|b2|7'],
  )
  await checkDomUpdates(
    `import {$state} from 'fict';const add=x=>x+2;
     function App(){let a=$state(0),b=$state(0),c=$state(0),result=$state('');
       return <button onClick={()=>{
         a=Boolean(1)&&add;b=Boolean(0)||add;c=[null][0]??add;result=[a(1),b(2),c(3)].join(',')
       }}>{result}</button>}`,
    'host.textContent',
    ['button'],
    ['', '3,4,5'],
  )
})

test('TypeScript namespace member accesses retain their owner under lexical shadowing', () => {
  const code =
    compile(`export namespace N { export let x=1; export function inc(){const N={x:999};x++;return [x,N.x]}}
    export namespace N { export function read(N){return [x,N.x]} }`)
  const output = {}
  new Function('exports', code)(output)
  assert.deepEqual(output.N.inc(), [2, 999])
  assert.deepEqual(output.N.read({ x: 4 }), [2, 4])
  assert.equal(output.N.x, 2)
  const shadow = {}
  new Function(
    'exports',
    compile(
      `export namespace N { const N={x:99};export let x=1;export function read(){x++;return [x,N.x]} }`,
    ),
  )(shadow)
  assert.deepEqual(shadow.N.read(), [2, 99])
})

test('iteration writes through derived store receivers update the current object and DOM', async () => {
  for (const [declaration, loop] of [
    ['const inner = s.inner', 'for (inner.n of [2]) {}'],
    ['const { inner } = s', 'for ([inner.n] of [[2]]) {}'],
    ['const inner = s.inner', 'for (inner.n in {2: true}) {}'],
    ['const { inner } = s', 'for ({value: inner.n} of [{value: 2}]) {}'],
  ]) {
    await checkDomUpdates(
      `import { $store } from 'fict/plus'
       let read
       function App() {
         const s = $store({inner: {n: 1}})
         ${declaration}
         read = () => Number(s.inner.n)
         return <main><b>{s.inner.n}</b>
           <button id="replace" onClick={() => { s.inner = {n: 3} }}/>
           <button id="write" onClick={() => { ${loop} }}/>
         </main>
       }`,
      "[host.querySelector('b').textContent, read()]",
      ['#write', '#replace', '#write'],
      [
        ['1', 1],
        ['2', 2],
        ['3', 3],
        ['2', 2],
      ],
    )
  }
})

test('projected iteration writes produce the public state mutation diagnostic', () => {
  for (const body of [
    'for(s.a of [2]){}',
    'for(s.a in {x:1}){}',
    'for([s.a] of [[3]]){}',
    'const alias=s;for(alias.a of [2]){}',
    'const alias=s;for(alias.a in {x:1}){}',
    'const alias=s;for([alias.a] of [[3]]){}',
    'const inner=s.inner;for(inner.a of [2]){}',
    'const alias=s;[alias.a]=[2]',
    'const alias=s;({x:alias.a}={x:2})',
    'const inner=s.inner;[inner.a]=[2]',
  ]) {
    const code = `import {$state} from 'fict'; export function App(){let s=$state({a:1,inner:{a:1}}); return <button onClick={()=>{${body}}}>{s.a}</button>}`
    const result = native.transformSync({ code, filename: 'loop.tsx' })
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-M' && d.severity === 'error'),
      `${body}: ${JSON.stringify(result.diagnostics)}`,
    )
    assert.ok(result.diagnostics.every(d => d.guaranteeClass !== 'internal'))
  }
  const storeLoop = native.transformSync({
    code: `import {$store} from 'fict/plus'; export function App(){const s=$store({a:1}); return <button onClick={()=>{for(s.a of [2]){}}}>{s.a}</button>}`,
    filename: 'store-loop.tsx',
  })
  assert.deepEqual(storeLoop.diagnostics, [])
})

test('HTML parsing and compiled table paths agree in both DOM backends', async () => {
  for (const body of [
    '<p><span><div/></span></p>',
    '<main><p><div/></p></main>',
    '<div><a href="#1"><a href="#2">{1}</a></a></div>',
    '<div><button><button>{1}</button></button></div>',
    '<div><form><form>{1}</form></form></div>',
    '<table>{[1].map(n=><tr key={n}><td/></tr>)}</table>',
    '<table>{true && <tr><td/></tr>}</table>',
    '<table>{[1].map(function(n){return <tr key={n}><td/></tr>})}</table>',
    '<table>{<><tr><td/></tr></>}</table>',
    '<table><>{[1].map(n=><tr key={n}><td/></tr>)}</></table>',
    '<table><><>{true && <col/>}</></></table>',
    '<a href="#outer">{true && <a href="#inner">inner</a>}</a>',
    '<button>{flag ? <span><button/></span> : null}</button>',
    '<form>{items.map(item => <form key={item}/>)}</form>',
  ]) {
    for (const fineGrainedDom of [true, false]) {
      const result = native.transformSync({
        filename: 'table.tsx',
        code: `export function App(){return ${body}}`,
        options: { fineGrainedDom },
      })
      assert.ok(
        result.diagnostics.some(d => d.code === 'FICT-J006' && d.severity === 'error'),
        `${body}: ${JSON.stringify(result.diagnostics)}`,
      )
    }
  }
  await checkDomUpdates(
    `import {$state} from 'fict';function App(){let n=$state(1);return <main><table><tr><td>{n}</td></tr></table><button onClick={()=>n++}/></main>}`,
    "host.querySelector('table > tbody > tr > td')?.textContent",
    ['button'],
    ['1', '2'],
  )
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `
      import { $state, hydrate } from 'fict'
      import { renderToString } from '@fictjs/ssr'
      const issues=[];let cell,root;
      function App(){let n=$state(1);return <table><tr><td onClick={()=>n++}>{n}</td></tr></table>}
      export function mount(el){root=el;el.innerHTML=renderToString(()=><App/>);cell=el.querySelector('td');
        return hydrate(()=><App/>,el,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)})}
      export function observe(){return [cell===root.querySelector('table > tbody > tr > td'),cell.textContent,issues]}`,
      { fineGrainedDom },
    )
    const observations = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [
        { kind: 'record', label: 'initial' },
        { kind: 'click', selector: 'td' },
        { kind: 'record', label: 'updated' },
      ],
    })
    assert.deepEqual(
      observations.map(o => o.value),
      [
        [true, '1', []],
        [true, '2', []],
      ],
    )
  }
})

test('valid fragment rows and conditional links retain their server nodes under strict hydration', async () => {
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `import { hydrate } from 'fict'
       import { renderToString } from '@fictjs/ssr'
       let host, original; const issues = []
       function App(){return <main>
         <table><><tr><td>static</td></tr></></table>
         <table><tbody><>{[1].map(n => <tr key={n}><td>{n}</td></tr>)}</></tbody></table>
         <a href="#outer">{false && <a href="#inner"/>}{true ? <span>safe</span> : <a/>}</a>
       </main>}
       export function mount(el){host=el;el.innerHTML=renderToString(() => <App/>)
         original=[...el.querySelectorAll('td,a,span')]
         return hydrate(() => <App/>,el,{strictHydration:true,onHydrationIssue:i=>issues.push(i.code)})}
       export function observe(){return [original.every((node,i)=>node===host.querySelectorAll('td,a,span')[i]),
         [...host.querySelectorAll('td,a')].map(node=>node.textContent),issues]}`,
      { fineGrainedDom },
    )
    const observations = await executeDomCommonJs(code, {
      mountExport: 'mount',
      observeExport: 'observe',
      steps: [{ kind: 'record', label: 'hydrated' }],
    })
    assert.deepEqual(observations[0].value, [true, ['static', '1', 'safe'], []])
  }
})

test('hook control-flow outputs retain composite declaration and initializer order', async () => {
  await checkDomUpdates(
    `
    import {$state} from 'fict'; const history=[]; function initial(){history.push('first');return 'old'};function other(){history.push('second');return 3}
    function useHeading(){
      let n=$state(0);let label=initial(), extra=other();
      if(n>0) label='new';
      return {text:()=>label+extra, next:()=>n++}
    }
    function App(){const {text,next}=useHeading();return <button onClick={next}>{text()}</button>}
  `,
    "[host.textContent,history.join(',')]",
    ['button'],
    [
      ['old3', 'first,second'],
      ['new3', 'first,second'],
    ],
  )
})

test('reactive return dispatchers allocate branch-local var per invocation', async () => {
  await checkDomUpdates(
    `import {$state} from 'fict';function App(){let v=$state(1);if(v===1){var x='one';return <button onClick={()=>v=2}>{x}</button>}return <span>{String(x)}</span>}`,
    'host.textContent',
    ['button'],
    ['one', 'undefined'],
  )
  for (const code of [
    `import {$state} from 'fict';export function App(){let v=$state(1);let tag='';switch(v){case 1:tag+='a';case 2:tag+='b';return <i>{tag}</i>;default:return <b/>}}`,
    `import {$state} from 'fict';export function App(){let v=$state(1);let tag='init';if(v===1){[tag]=[tag+':1'];return <i>{tag}</i>}return <b>{tag}</b>}`,
    `import {$state} from 'fict';export function App(){let v=$state(1);const obj={n:0};if(v===1){obj.n+=1;return <i>{obj.n}</i>}obj.n+=10;return <b>{obj.n}</b>}`,
    `import {$state} from 'fict';export function App(){let v=$state(1);const obj={n:0};if(v===1){return <i>one</i>}obj.n+=10;return <b>{obj.n}</b>}`,
    `import {$state} from 'fict';export function App(){let v=$state(1);const obj:any={x:1};if(v===1){delete obj.x;return <i>{String(obj.x)}</i>}return <b>{String(obj.x)}</b>}`,
  ]) {
    const result = native.transformSync({ filename: 'switch.tsx', code })
    assert.ok(
      result.diagnostics.some(d => d.code === 'FICT-R006' && d.severity === 'error'),
      `${code}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
})

test('conditional return replay detects writes through aliases and synchronous calls', async () => {
  for (const [setup, branch, other = ''] of [
    ['const totals = {x: 0}', 'const alias = totals; alias.x++'],
    ['const totals = {x: 0}; const bump = () => { totals.x++ }', 'bump()'],
    ['const totals = {x: 0}; function bump(x) { x.x++ }', 'bump(totals)'],
    [
      'const totals = {x: 0}; const bump = () => { totals.x++ }; function run() { bump() }',
      'run()',
    ],
    ['const totals = {x: 0}; const bump = () => { totals.x++ }; const run = bump', 'run()'],
    ['const rows = []', 'const values = rows; values.push(1)'],
    ['const rows = []', "rows['push'](1)"],
    ['const rows = []', '', 'rows.splice(0, 0, 1)'],
    ['const totals={n:0}', '[1].forEach(()=>{totals.n++})'],
    ['const totals={n:0}; const bump=()=>{totals.n++}', '[1].map(bump)'],
    ['const totals={n:0}', 'Object.assign(totals,{n:totals.n+1})'],
    ['const totals={n:0}; const alias=totals', "Reflect.set(alias,'n',1)"],
    ['const totals=new Map()', "totals.set('sum',1)"],
    ['const totals=new Set()', 'totals.add(1)'],
    ['const rows=[{n:0}]', 'rows.forEach(item=>{item.n++})'],
    ['const totals={n:0}', '[1].reduce((acc,n)=>{acc.n+=n;return acc},totals)'],
    ['const totals={n:0}', '[1].reduceRight((acc,n)=>{acc.n+=n;return acc},totals)'],
    ['const rows=[{n:0},{n:1}]', 'rows.reduce((acc,row)=>{acc.n+=row.n;return acc})'],
    ['const rows=[{n:0},{n:1}]', 'rows.reduce((acc,row)=>{acc.n++;return row},{n:0})'],
    ['const totals={n:0}', 'Array.from([1],()=>{totals.n++})'],
    ['const totals={n:0}', '[totals].forEach(item=>item.n++)'],
    ['const totals={n:0}; const rows=[totals]', '[...rows].forEach(item=>item.n++)'],
    ['const totals={n:0}; function bump(value){value.n++}', 'bump.apply(null,[totals])'],
    ['const totals={n:0}; function bump(value){value.n++}', 'Reflect.apply(bump,null,[totals])'],
    [
      'const totals={n:0}; function bump(value){value.n++}; const actions={bump}',
      'actions.bump(totals)',
    ],
    ['const totals={n:0}', 'Array.from([totals],row=>{row.n++})'],
    ['const totals={n:0}; function bump(obj){obj.n++}', 'bump.call(null,totals)'],
    ['const totals={n:0}', 'new Map([[1,1]]).forEach(()=>{totals.n++})'],
  ]) {
    const code = `import {$state} from 'fict'; export function App() {
      let flag = $state(false); ${setup}
      if (flag) { ${branch}; return <i>on</i> }
      ${other}; return <b>off</b>
    }`
    for (const fineGrainedDom of [true, false]) {
      for (const strictGuarantee of [true, false]) {
        const result = native.transformSync({
          code,
          filename: 'branch.tsx',
          options: { fineGrainedDom, strictGuarantee },
        })
        assert.ok(
          result.diagnostics.some(
            d => d.code === 'FICT-R006' && d.severity === (strictGuarantee ? 'error' : 'warning'),
          ),
          `${code}: ${JSON.stringify(result.diagnostics)}`,
        )
        assert.equal(Boolean(result.code), !strictGuarantee)
      }
    }
  }
  for (const branch of [
    '[1].forEach(()=>{const local={n:0};local.n++})',
    '[1].forEach(()=>totals.n)',
    '[{n:0}].forEach(item=>item.n++)',
    '[totals].forEach((item,index,copy)=>copy.push(item))',
    'function bump(value){value.n++}; bump.apply(null,[{n:0},totals])',
    'function bump(value){value.n++}; bump.apply=()=>0; bump.apply(null,[totals])',
    'const Reflect={apply:()=>0}; function bump(value){value.n++}; Reflect.apply(bump,null,[totals])',
    '[1].reduce((acc,n)=>{acc.n+=n;return acc},{n:0})',
    '[1].reduce((acc,n)=>acc.n+n,totals)',
    'Array.from([1],()=>totals.n)',
    'const Array={from:(xs,cb)=>()=>cb()}; Array.from([1],()=>totals.n++)',
    'function bump(obj){obj.n++}; bump.call=()=>0; bump.call(null,totals)',
    'Object.assign({},totals)',
    'const local=new Map();local.set("n",1)',
    'const Object={assign:()=>0};Object.assign(totals)',
    'const queue={forEach(cb){return ()=>cb()}};queue.forEach(()=>{totals.n++})',
    'setTimeout(()=>{totals.n++},0)',
  ]) {
    compile(`import {$state} from 'fict';export function App(){let on=$state(false);const totals={n:0};
      if(on){${branch};return <i>on</i>}return <button onClick={()=>on=true}>off</button>}`)
  }
  await checkDomUpdates(
    `import {$state} from 'fict'; function App(){
      let on=$state(false); const rows=[]; rows.push('setup')
      function count(items){return items.length}
      function append(items){items.push('local')}
      if(on){const local=[]; append(local); return <button onClick={()=>on=false}>{count(rows)}:{local.join(',')}</button>}
      return <button onClick={()=>{rows.push('event');on=true}}>off</button>
    }`,
    'host.textContent',
    ['button', 'button', 'button'],
    ['off', '2:local', 'off', '3:local'],
  )
})

test('HTML nesting follows the rendered value of stable local bindings', () => {
  const cases = [
    ['const inner = <a/>; const alias = inner; return <a>{alias}</a>', true],
    ['const rows = [1].map(n => <tr key={n}><td/></tr>); return <table>{rows}</table>', true],
    [
      'function row(n){ return <tr key={n}/> } const rows = [1].map(row); return <table>{rows}</table>',
      true,
    ],
    [
      'const rows = [1].map(n => <tr key={n}/>); return <table><tbody>{rows}</tbody></table>',
      false,
    ],
    ['const inner = <a/>; {const inner = <span/>; return <a>{inner}</a>}', false],
    ['let child = <a/>; child = <b/>; return <a>{child}</a>', false],
    ['const f = () => <a/>; return <a onClick={f}><span/></a>', false],
    ['const link = <a/>; return <a>{false && link}</a>', false],
    ['const parts={link:<a/>}; return <a>{parts.link}</a>', true],
    ['const parts={link:<a/>}; const {link}=parts; return <a>{link}</a>', true],
    ['const {link:inner}={link:<a/>}; return <a>{inner}</a>', true],
    ['const [link]=[<a/>]; return <a>{link}</a>', true],
    ['const parts={slots:[<div/>]}; const {slots:[content]}=parts; return <p>{content}</p>', true],
    ['const {rows}={rows:[1].map(i=><tr key={i}/>)}; return <table>{rows}</table>', true],
    [
      'const {rows}={rows:[1].map(i=><tr key={i}/>)}; return <table><tbody>{rows}</tbody></table>',
      false,
    ],
    ['const parts={content:<span/>}; const {content}=parts; return <p>{content}</p>', false],
    [
      'const parts={obj:{link:<a/>}}; const {obj}=parts; obj.link=<b/>; return <a>{parts.obj.link}</a>',
      false,
    ],
    [
      'const parts={link:<a/>,label:<b/>}; const {[unknown]:link}=parts; return <a>{link}</a>',
      false,
    ],
    ['const parts=[<a/>]; const alias=parts; return <a>{alias[0]}</a>', true],
    ['const parts={items:[<a/>]}; const link=parts.items[0]; return <a>{link}</a>', true],
    ['const parts={rows:[1].map(i=><tr key={i}/>)}; return <table>{parts.rows}</table>', true],
    ['const parts={link:<a/>,label:<span/>}; return <a>{parts.label}</a>', false],
    ['const parts={link:<a/>}; parts.link=<b/>; return <a>{parts.link}</a>', false],
    ['const parts=[<a/>]; const alias=parts; alias[0]=<b/>; return <a>{parts[0]}</a>', false],
    [
      'const parts={items:[<a/>]}; const items=parts.items; items.pop(); return <a>{parts.items[0]}</a>',
      false,
    ],
    ['const parts={link:<a/>,...unknown}; return <a>{parts.link}</a>', false],
    ['const parts=[...unknown,<a/>]; return <a>{parts[1]}</a>', false],
    ['const parts={link:<a/>, link:<b/>}; return <a>{parts.link}</a>', false],
    ['const parts={link:<a/>}; return <section>{parts.link}</section>', false],
  ]
  for (const [body, invalid] of cases) {
    for (const fineGrainedDom of [false, true]) {
      const result = native.transformSync({
        code: `export function App() { ${body} }`,
        filename: '/bound-nesting.tsx',
        options: { fineGrainedDom, strictGuarantee: true },
      })
      assert.equal(
        result.diagnostics.some(d => d.code === 'FICT-J006'),
        invalid,
        body,
      )
      if (!invalid) assert.ok(result.code, JSON.stringify(result.diagnostics))
    }
  }
})

test('eager JSX values hydrate in their insertion scope and preserve pre-hydration input', async () => {
  for (const fineGrainedDom of [true, false]) {
    for (const strictHydration of [true, false]) {
      const code = compile(
        `import {hydrate,$state} from 'fict';import {renderToString} from '@fictjs/ssr';
        let host,original,inputRef,issues=[];
        function App(){
          let n=$state(0);
          function row(i){return <tr key={i}><td>{i}</td></tr>}
          function makeInput(){const node=<input name="draft" ref={el=>inputRef=el}/>;return node}
          const create=makeInput, renderRow=row;
          const field=create(), label=<div>first</div>, rows=[1,2].map(renderRow);
          return <div>{label}<button onClick={()=>n++}>{n}</button>{field}<table><tbody>{rows}</tbody></table></div>
        }
        export function mount(el){host=el;el.innerHTML=renderToString(()=><App/>);
          original=[...el.querySelectorAll('*')];el.querySelector('input').value='typed before hydration';
          return hydrate(()=><App/>,el,{strictHydration:${strictHydration},onHydrationIssue:i=>issues.push(i.code)})}
        export function observe(){return [original.every((node,i)=>node===host.querySelectorAll('*')[i]),
          inputRef===host.querySelector('input'),host.querySelector('input').value,host.textContent,issues]}`,
        { fineGrainedDom },
      )
      const observations = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [
          { kind: 'record', label: 'hydrated' },
          { kind: 'click', selector: 'button' },
          { kind: 'record', label: 'updated' },
        ],
      })
      assert.deepEqual(
        observations.map(x => x.value),
        [
          [true, true, 'typed before hydration', 'first012', []],
          [true, true, 'typed before hydration', 'first112', []],
        ],
      )
    }
  }
})

test('hydration preserves form drafts prepared in collections and object slots', async () => {
  for (const fineGrainedDom of [true, false]) {
    for (const strictHydration of [true, false]) {
      const code = compile(
        `import {hydrate} from 'fict'; import {renderToString} from '@fictjs/ssr';
        let host, inputs, issues=[];
        function App(){
          const fields=['counted'].map(name=><input key={name} name={name}/>);
          const slots={field:<input name="slot"/>, make(){return <input name="method"/>}};
          const assigned={}; assigned.field=<input name="assigned"/>;
          const made=slots.make();
          const queued=[]; queued.push(<input name="push"/>); queued.unshift(<input name="unshift"/>);
          queued.splice(1,0,<input name="splice"/>);
          return <form><output>{fields.length}</output>{fields.length ? fields : null}
            {slots.field}{made}{assigned.field}{queued}</form>
        }
        export function mount(el){
          host=el; el.innerHTML=renderToString(()=><App/>);
          inputs=[...el.querySelectorAll('input')];
          for(const input of inputs) input.value=input.name+' draft';
          return hydrate(()=><App/>,el,{strictHydration:${strictHydration},onHydrationIssue:i=>issues.push(i.code)})
        }
        export function observe(){return [[...host.querySelectorAll('input')].map((el,i)=>[el===inputs[i],el.value]),issues]}`,
        { fineGrainedDom },
      )
      const observations = await executeDomCommonJs(code, {
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [{ kind: 'record', label: 'hydrated' }],
      })
      assert.deepEqual(observations[0].value, [
        ['counted', 'slot', 'method', 'assigned', 'unshift', 'splice', 'push'].map(name => [
          true,
          name + ' draft',
        ]),
        [],
      ])
    }
  }
})

test('cross-module JSX factories preserve evaluation order, form drafts and DOM observations', async () => {
  for (const fineGrainedDom of [true, false]) {
    const options = { fineGrainedDom }
    const helpers = compile(
      `export const events=[];
      export function field(name){events.push(name);return <input name={name}/>}
      export const factories={name:'method', make(){return field(this.name)}};
      export function nested(){return <div><input name="nested"/></div>}
    `,
      options,
    )
    for (const strictHydration of [true, false]) {
      const app = compile(
        `import {hydrate} from 'fict';import {renderToString} from '@fictjs/ssr';
        import {field, factories, nested, events} from './fields';
        let host,original,issues=[],probe;
        function App(){
          const make=field; const first=make('first'); events.push('between');
          const second=factories.make(); const third=nested(); const queue=[];
          queue.push(field('queued'));
          return <div>{first}{second}{third}{queue}</div>
        }
        export function mount(el){host=el;
          ${fineGrainedDom ? "renderToString(()=>{const node=field('probe');probe=node.getAttribute('name');return null});events.length=0;" : ''}
          el.innerHTML=renderToString(()=><App/>);original=[...el.querySelectorAll('*')];
          for(const el of host.querySelectorAll('input'))el.value=el.name+' draft';
          return hydrate(()=><App/>,host,{strictHydration:${strictHydration},onHydrationIssue:i=>issues.push(i.code)})
        }
        export function observe(){return [original.every((el,i)=>el===host.querySelectorAll('*')[i]),
          [...host.querySelectorAll('input')].map(el=>el.value),events,issues,probe??null]}
      `,
        options,
      )
      const [observation] = await executeDomCommonJs(app, {
        modules: { './fields': helpers },
        mountExport: 'mount',
        observeExport: 'observe',
        steps: [{ kind: 'record', label: 'hydrated' }],
      })
      assert.deepEqual(observation.value, [
        true,
        ['first draft', 'method draft', 'nested draft', 'queued draft'],
        ['first', 'between', 'method', 'queued', 'first', 'between', 'method', 'queued'],
        [],
        fineGrainedDom ? 'probe' : null,
      ])
    }
  }
})
