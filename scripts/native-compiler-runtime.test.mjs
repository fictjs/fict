#!/usr/bin/env node

import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const { JSDOM } = require('../packages/runtime/node_modules/jsdom')
const binding = require(path.join(root, 'target', 'release', 'fict_compiler_napi.node'))
const capabilityManifest = JSON.parse(
  readFileSync(path.join(root, 'packages/compiler/compiler-capabilities.json'), 'utf8'),
)
const runtimeAbi = JSON.parse(
  readFileSync(path.join(root, 'packages/runtime/runtime-abi.json'), 'utf8'),
)
const capabilityManifestDigest = `sha256:${createHash('sha256')
  .update(JSON.stringify(capabilityManifest))
  .digest('hex')}`

let dom

before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  })
  for (const name of [
    'window',
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'SVGElement',
    'MathMLElement',
    'Text',
    'Comment',
    'Document',
    'DocumentFragment',
    'ShadowRoot',
    'MutationObserver',
    'Event',
    'CustomEvent',
  ]) {
    if (name in dom.window) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: dom.window[name],
        writable: true,
      })
    }
  }
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window)
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window)
})

after(() => {
  dom.window.close()
})

function readComponentResult(value) {
  while (typeof value === 'function' && value[Symbol.for('fict:reactive-fn')] === true)
    value = value()
  return value
}

async function flushRuntime() {
  for (let index = 0; index < 4; index += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

async function importCompiledModule(code, name) {
  const fixture = path.join(
    root,
    'packages',
    'fict',
    `.native-runtime-rust-${name}-${process.pid}-${Date.now()}.mjs`,
  )
  await writeFile(fixture, code, 'utf8')
  try {
    return await import(`${pathToFileURL(fixture).href}?v=${Date.now()}`)
  } finally {
    await unlink(fixture)
  }
}

async function compileAndImport(source, name, settings = {}) {
  const result = binding.transformSync({
    code: source,
    filename: `/fixtures/${name}.tsx`,
    moduleId: `/fixtures/${name}.tsx`,
    ...(settings.moduleKind ? { moduleKind: settings.moduleKind } : {}),
    options: settings.options ?? {},
  })
  assert.deepEqual(
    result.diagnostics.map(diagnostic => diagnostic.code),
    settings.diagnosticCodes ?? [],
    result.diagnostics.map(diagnostic => diagnostic.message).join('\n'),
  )
  assert.match(result.compilerBuildId, /^fict-rust-p1-oxc0\.139\.0-m3-[0-9a-f]{64}$/)
  assert.notEqual(result.code, '')
  return importCompiledModule(result.code, name)
}

test('TypeScript lookahead preserves lexical errors across all public compiler paths', () => {
  for (const filename of ['example.ts', 'example.tsx', 'example.cts', 'example.mts']) {
    for (const [code, token] of [
      ['\\i<<x', '\\i'],
      ['const broken = "\\x"; a << 1', '"\\x"'],
      ['const broken = 1_; a << 1', '1_'],
    ]) {
      const input = { filename, code }
      const scan = binding.scanSync(input)
      const analysis = binding.analyzeSync(input)
      const start = code.indexOf(token)
      assert.equal(scan.diagnostics[0]?.code, 'FICT-PARSE')
      assert.deepEqual(scan.diagnostics[0].primarySpan, { start, end: start + token.length })
      assert.equal(analysis.diagnostics[0]?.code, 'FICT-PARSE')
      assert.equal(analysis.diagnostics[0].column, start + 1)
      assert.equal(analysis.diagnostics[0].endColumn, start + token.length + 1)
      for (const strictGuarantee of [false, true]) {
        const result = binding.transformSync({
          ...input,
          options: { strictGuarantee, sourcemap: true },
        })
        assert.equal(result.code, '')
        assert.equal(result.map, null)
        assert.deepEqual(result.artifacts, [])
        assert.deepEqual(result.diagnostics, scan.diagnostics)
      }
    }
  }
})

test('untracked list snapshots and deferred untracked reads keep distinct lifetimes', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const compiled = await compileAndImport(
    `
      import { $state, render, untrack as peek } from 'fict'
      export const seen = []
      function App() {
        let items = $state([{id: 1, name: "a"}, {id: 2, name: "b"}])
        const change = () => {
          items = [{id: 2, name: "B"}, {id: 1, name: "A"}]
        }
        return <main><button onClick={change}>change</button>
          <ul>{items.map(item => {
            const initial = peek(() => item)
            return <li key={item.id} onClick={() => seen.push(initial.name)}>{initial.name}</li>
          })}</ul>
          <ol>{items.map(item => {
            const initial = peek(() => item)
            return <li key={item.id} onClick={() => seen.push(peek(() => item).name)}>{initial.name}/{item.name}</li>
          })}</ol>
        </main>
      }
      export function mount(host) { return render(() => <App/>, host) }
    `,
    'list-snapshots',
    { options: { dev: false, strictGuarantee: true } },
  )
  const stop = compiled.mount(host)
  try {
    const snapshot = host.querySelector('ul').lastElementChild
    const mixed = host.querySelector('ol').lastElementChild
    host.querySelector('button').click()
    await flushRuntime()
    assert.equal(host.querySelector('ul').firstElementChild, snapshot)
    assert.equal(host.querySelector('ol').firstElementChild, mixed)
    assert.equal(snapshot.textContent, 'b')
    assert.equal(mixed.textContent, 'b/B')
    snapshot.click()
    mixed.click()
    assert.deepEqual(compiled.seen, ['b', 'B'])
  } finally {
    stop()
    host.remove()
  }
})

test('shared snapshot readers keep each mount, signal and live index independent', async () => {
  const fixture = '/fixtures/snapshot-projections.tsx'
  const result = binding.transformSync({
    code: `
      import { render, $state, untrack, createSelector } from 'fict'
      import { createSignal, type Signal } from 'fict/advanced'
      type Row = { id: number; label: Signal<string> }

      export const calls = []
      function App() {
        let items: Row[] = $state([
          { id: 1, label: createSignal('first') },
          { id: 2, label: createSignal('second') },
        ])
        let selected = $state(0)
        const active = createSelector(() => selected)
        const choose = (row: Row) => { calls.push(row.id); selected = row.id; row.label(row.label() + '!') }
        const swap = () => { items = [{ id: 2, label: createSignal('replacement') }, items[0]] }
        const position = (id: number, index: number) => id + ':' + index
        return <div>
          <button onClick={swap}>swap</button>
          <ul>{items.map((item, index) => {
            const row = untrack(() => item)
            return <li key={item.id} class={active(row.id) ? "active" : ""}>
              <a textContent={row.label()} onClick={() => choose(row)}/>
              <span textContent={position(row.id, index)}/>
            </li>
          })}</ul>
        </div>
      }
      export function mount(host) { return render(() => <App/>, host) }
    `,
    filename: fixture,
    moduleId: fixture,
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.match(
    result.code,
    /__fictRowStringClassAvailable \? __fictRowStringClass\([^;]+ : bindClass\(/,
  )
  for (const name of ['StringClass', 'Text', 'Event']) {
    assert.equal(result.code.split(`? __fictRow${name}(`).length - 1, 1, result.code)
  }
  assert.doesNotMatch(result.code, /__fictDelegateEvent/)
  const { mount, calls } = await importCompiledModule(result.code, 'snapshot-projections')
  const a = document.createElement('div')
  const b = document.createElement('div')
  document.body.append(a, b)
  const stopA = mount(a)
  const stopB = mount(b)
  try {
    const second = a.querySelector('li:last-child')
    const link = second.querySelector('a')
    link.click()
    await flushRuntime()
    assert.equal(second.textContent, 'second!2:1')
    assert.equal(second.className, 'active')
    assert.equal(b.querySelector('.active'), null)
    a.querySelector('button').click()
    await flushRuntime()
    assert.equal(a.querySelector('li'), second)
    assert.equal(second.textContent, 'second!2:0')
    link.click()
    await flushRuntime()
    assert.equal(second.textContent, 'second!!2:0')
    stopA()
    a.append(link)
    link.click()
    b.querySelector('a').click()
    await flushRuntime()
    assert.deepEqual(calls, [2, 2, 1])
    assert.equal(link.textContent, 'second!!')
    assert.equal(b.querySelector('.active').textContent, 'first!1:0')
    assert.equal(b.querySelector('li:last-child').textContent, 'second2:1')
  } finally {
    stopA()
    stopB()
    a.remove()
    b.remove()
  }
})

test('only proven text children in optimized HTML use the optional insertion helper', () => {
  function compile({
    init = '0',
    write = 'x++',
    setup = '',
    child = '<div>{x}</div>',
    options = {},
  } = {}) {
    const result = binding.transformSync({
      filename: '/fixtures/text-child.tsx',
      code: `
        import { $state } from 'fict'
        function Example() {
          let x = $state(${init})
          function update(v) { ${write} }
          ${setup}
          return ${child}
        }
      `,
      options: { dev: false, ...options },
    })
    assert.ok(result.code, JSON.stringify(result.diagnostics))
    return result.code
  }

  for (const input of [
    {},
    { init: '1n' },
    { init: '""', write: 'x += v' },
    { write: 'x = `value: ${v}`' },
    { write: 'x = +v' },
    { write: 'x = v + 1' },
    { write: 'let x = v; x = null' },
    { child: '<div>{-x}</div>' },
    { child: '<div>{x + "!"}</div>' },
    { child: '<div>{`v${x}`}</div>' },
    { init: 'false', child: '<div>{(x || 0) * 2}</div>' },
    { setup: 'const twice = x * 2', child: '<div>{twice}</div>' },
    { setup: 'let y = $state(3)', child: '<div>{x * y}</div>' },
  ]) {
    const code = compile(input)
    assert.match(code, /__fictInsertScalarAvailable \? __fictInsertScalar : insert/)
    assert.match(code, /__fictInsertScalarAvailable \? void 0 : createElement/)
  }

  for (const input of [
    ...['null', 'false', '[]', '<i/>', 'read()'].map(init => ({ init })),
    ...[
      'x = null',
      'x ||= false',
      'x = <i/>',
      'x = [v]',
      'x = v()',
      'if (v) x = v',
      'return () => { x = v }',
      '(x as any) = v',
      '({ x } = v)',
      '[x] = v',
      'for (x of v) {}',
      'x(v)',
    ].map(write => ({ write })),
    ...['<svg>{x}</svg>', '<math>{x}</math>', '<textarea>{x}</textarea>'].map(child => ({ child })),
    ...['x > 1', 'x && null', 'x.toString()', 'x.prop + 1', 'x + read()'].flatMap(expr => [
      { child: `<div>{${expr}}</div>` },
      { setup: `const result = ${expr}`, child: '<div>{result}</div>' },
    ]),
    { init: '1n', child: '<div>{x * 2n}</div>' },
    { write: 'x = v', setup: 'const twice = x * 2', child: '<div>{twice}</div>' },
    { write: 'x = { valueOf: () => 1 }', child: '<div>{x + 1}</div>' },
    { write: 'x += "s"', child: '<div>{x * 2}</div>' },
    { write: 'x = y', setup: 'let y = $state(0); y = read()', child: '<div>{x + 1}</div>' },
    { setup: 'const twice = x * 2', child: '<div>{twice}{twice}</div>' },
    { child: '<svg>{x + 1}</svg>' },
    { child: '<div>{x * 2}</div>', options: { dev: true } },
    { child: '<div>{x * 2}</div>', options: { optimize: false } },
    { options: { dev: true } },
    { options: { optimize: false } },
  ]) {
    assert.doesNotMatch(compile(input), /__fictInsertScalar/, JSON.stringify(input))
  }
})

test('compiled text preserves branch changes and multiple signal reads', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'
      function App() {
        let x = $state(1)
        let y = $state(8)
        let useX = $state(true)
        const twice = (useX ? x : y) * 2
        return <section>
          <button onClick={() => x++}>X</button>
          <button onClick={() => y++}>Y</button>
          <button onClick={() => useX = !useX}>Switch</button>
          <output>{twice} / {x * y}</output>
        </section>
      }
      export function start(host) { return render(() => <App/>, host) }
    `,
    'derived-text',
    { options: { dev: false, strictGuarantee: true } },
  )
  const host = document.body.appendChild(document.createElement('div'))
  const stop = compiled.start(host)
  try {
    const [x, y, toggle] = host.querySelectorAll('button')
    const output = host.querySelector('output')
    const children = [...output.childNodes]
    assert.equal(output.textContent, '2 / 8')
    for (const [button, expected] of [
      [y, '2 / 9'],
      [toggle, '18 / 9'],
      [x, '18 / 18'],
      [y, '20 / 20'],
      [toggle, '4 / 20'],
    ]) {
      button.click()
      await flushRuntime()
      assert.equal(output.textContent, expected)
      assert.equal(output.childNodes.length, children.length)
      children.forEach((node, i) => assert.equal(output.childNodes[i], node))
    }
  } finally {
    stop()
    host.remove()
  }
  assert.equal(host.childNodes.length, 0)
})

test('only local const functions used exclusively as HTML render roots may drop namespace fallback', async () => {
  function compile(definition, options = {}) {
    const result = binding.transformSync({
      filename: '/fixtures/constant-root.tsx',
      code: `
        import { $state, render } from 'fict'
        ${definition}
        export function mount(host) { return render(() => <App/>, host) }
      `,
      options: { dev: false, strictGuarantee: true, ...options },
    })
    assert.deepEqual(result.diagnostics, [], definition)
    return result.code
  }
  const body = '{ let x = $state(0); return <button onClick={() => x++}>{x}</button> }'
  const arrow = 'const App = () => ' + body
  for (const definition of [arrow, 'const App = function () ' + body]) {
    const code = compile(definition)
    assert.match(code, /__fictRenderTemplateAvailable \? __fictRenderTemplate : render/)
    assert.doesNotMatch(code, /__fictElementNamespaceMatches/)
    const { mount } = await importCompiledModule(code, 'constant-root')
    const host = document.body.appendChild(document.createElement('div'))
    const unmount = mount(host)
    try {
      const button = host.querySelector('button')
      button.click()
      await flushRuntime()
      assert.equal(button.textContent, '1')
    } finally {
      unmount()
      host.remove()
    }
    assert.equal(host.childNodes.length, 0)
  }
  assert.match(compile('const App = () => <button/>'), /__fictRenderTemplateAvailable/)
  for (const definition of [
    'export ' + arrow,
    'export default function App() ' + body,
    arrow + '; export { App }',
    arrow + '; export default App',
    arrow + '; const another = App',
    arrow + '; function Svg() { return <svg><App/></svg> }',
  ]) {
    const code = compile(definition)
    assert.match(code, /__fictRenderTemplateAvailable/, definition)
    assert.match(code, /__fictElementNamespaceMatches\("button", "html"\)/, definition)
    assert.match(code, /__fictTemplatePathAvailable/, definition)
  }
  for (const definition of [
    'function App() ' + body + '; App = () => null',
    'function App() ' + body + '; function replace() { [App] = [() => null] }',
    'function App() ' + body + '; function replace() { eval("App = () => null") }',
    'let App = () => ' + body,
    'const App = function Self() ' + body,
    'const App = () => <svg/>',
    'const App = () => { if (flag) return null; return <button/> }',
  ]) {
    assert.doesNotMatch(compile(definition), /__fictRenderTemplate/, definition)
  }
  assert.doesNotMatch(compile(arrow, { dev: true }), /__fictRenderTemplate/)
})

test('verified local component returns mount in order with or without the template chain helper', async () => {
  const { code, diagnostics } = binding.transformSync({
    filename: '/fixtures/template-chain.tsx',
    code: `
      import { render as mountRoot, onDestroy } from 'fict'
      export const log = []
      const __fictRenderTemplateChain = 'kept'
      function App() {
        log.push('app')
        onDestroy(() => { log.push('stop app') })
        return <Middle label={__fictRenderTemplateChain}/>
      }
      const Middle = ({label}) => {
        log.push('middle')
        onDestroy(() => { log.push('stop middle') })
        return <View label={label}/>
      }
      function View({label}) {
        log.push('view ' + label)
        onDestroy(() => { log.push('stop view') })
        return <button onClick={() => log.push('click')}>ready</button>
      }
      export function mount(host) { return mountRoot(() => <App/>, host) }
    `,
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(diagnostics, [])
  assert.match(
    code,
    /__fictRenderTemplateChainAvailable \? __fictRenderTemplateChain_\(2\) : mountRoot/,
  )
  assert.doesNotMatch(code, /__fictElementNamespaceMatches|__fictVNodeSlot/)
  for (const [name, js] of [
    ['chain', code],
    ['legacy-chain', code.replace('"__fictRenderTemplateChain" in __fictTemplates', 'false')],
  ]) {
    const { mount, log } = await importCompiledModule(js, name)
    const host = document.body.appendChild(document.createElement('div'))
    const unmount = mount(host)
    const button = host.firstElementChild
    try {
      assert.equal(button.textContent, 'ready')
      button.click()
      assert.deepEqual(log, ['app', 'middle', 'view kept', 'click'])
    } finally {
      unmount()
      host.remove()
    }
    unmount()
    assert.deepEqual(log.slice(4), ['stop view', 'stop middle', 'stop app'])
    assert.equal(host.childNodes.length, 0)
  }
})

test('shared forwarders keep their guards and ambiguous component returns keep ordinary mounts', () => {
  const leaf = 'function View() { return <button/> }'
  const local = 'function App() { return <View/> }' + leaf
  const compile = (body, options, expected = []) => {
    const result = binding.transformSync({
      filename: '/fixtures/forwarded-root.tsx',
      code: `import {render} from 'fict'; ${body}; export const mount=host=>render(()=> <App/>,host)`,
      options: { dev: false, strictGuarantee: true, ...options },
    })
    assert.deepEqual(
      result.diagnostics.map(d => d.code),
      expected,
      body,
    )
    return result.code
  }
  assert.match(compile('const App=()=> <View/>;' + leaf), /__fictRenderTemplateChain\(1\)/)
  assert.doesNotMatch(compile(local, { dev: true }), /__fictRenderTemplateChain/)
  assert.equal(
    compile('const App = async () => <View/>;' + leaf, {}, ['FICT-FUNCTION-ASYNC-COMPONENT']),
    '',
  )
  for (const source of [
    'export ' + local,
    local + '; export { View }',
    local + '; const another = View',
    local + '; function Other() { return <math><View/></math> }',
    local + '; function Other() { return <svg><App/></svg> }',
  ]) {
    const code = compile(source)
    assert.match(code, /__fictRenderTemplateChain\(1\)/, source)
    assert.match(code, /__fictElementNamespaceMatches/, source)
    assert.match(code, /__fictVNodeSlot/, source)
  }
  for (const source of [
    local + '; View = () => null',
    local + '; function replace(){ [App] = [() => null] }',
    'function App(){return <View/>} function View(){return <App/>}',
    'function App(){if (skip) return null; return <View/>}' + leaf,
    'const App = () => <View key="id"/>;' + leaf,
    'const App = () => <View {...input}/>;' + leaf,
    'const App = () => <View>child</View>;' + leaf,
    'const App = () => <View/>; const View = () => <svg/>',
  ])
    assert.doesNotMatch(compile(source), /__fictRenderTemplateChain/, source)
})

test('forwarded scalar props keep memo reads, effect snapshots and event cleanup', async () => {
  const { code, diagnostics } = binding.transformSync({
    filename: '/fixtures/forwarded-props.tsx',
    code: `
      import { $state, $effect, render } from 'fict'
      export const log = []
      function App() {
        let count = $state(0)
        const double = count * 2
        const inc = () => count++
        return <Counter count={count} inc={inc} double={double}/>
      }
      function Counter({count, inc, double: value}) {
        $effect(() => {
          log.push('current ' + count)
          return () => { log.push('prev ' + count) }
        })
        return <button onClick={inc}>{value}</button>
      }
      export function mount(host) { return render(() => <App/>, host) }
    `,
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(diagnostics, [])
  assert.match(code, /__fictInsertScalarAvailable/)
  assert.match(code, /__fictTemplateEventAvailable/)
  assert.match(code, /const double = __fictUseMemo/)
  assert.match(code, /double: __fictProp\(\(\) => double\(\)\)/)
  for (const [name, js] of [
    ['props', code],
    ['old-props', code.replace(/"__fict\w+" in __fictTemplates/g, 'false')],
  ]) {
    const { mount, log } = await importCompiledModule(js, name)
    const host = document.body.appendChild(document.createElement('div'))
    const unmount = mount(host)
    const button = host.firstElementChild
    try {
      const initial = button.firstChild
      for (const n of [0, 1, 2]) {
        if (n) button.click()
        await flushRuntime()
        assert.equal(button.textContent, String(n * 2))
        if (js === code) assert.equal(button.firstChild, initial)
      }
      assert.deepEqual(log, ['current 0', 'prev 0', 'current 1', 'prev 1', 'current 2'])
      unmount()
      host.appendChild(button)
      button.click()
      await flushRuntime()
      assert.deepEqual(log.slice(5), ['prev 2'])
    } finally {
      unmount()
      host.remove()
    }
  }
})

test('only proven text values pass through an unaliased accessor to scalar insertion', async () => {
  function compile({ input = 'count', write = 'count++', props = 'value', setup = '' }) {
    const result = binding.transformSync({
      filename: '/fixtures/uncertain-props.tsx',
      code: `
        import { $state, render } from 'fict'
        function App() {
          let count = $state(0)
          const change = () => { ${write} }
          return <View value={${input}} change={change}/>
        }
        function View({change, ${props}}) {
          ${setup}
          return <button onClick={change}>{value}</button>
        }
        export function mount(host) { return render(() => <App/>, host) }
      `,
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(result.diagnostics, [])
    return result.code
  }
  for (const input of ['count', '"constant"', '3n'])
    assert.match(compile({ input }), /__fictInsertScalarAvailable/)
  for (const example of [
    { input: 'unknownValue as number' },
    { input: 'compute()' },
    { input: 'false' },
    { write: 'count = null' },
    { write: 'count = false' },
    { write: 'count = compute()' },
    { setup: 'const alias = arguments[0]; alias.value = null' },
    { props: 'value = <i/>' },
    { props: 'value, ...rest' },
  ])
    assert.doesNotMatch(compile(example), /__fictInsertScalar/, JSON.stringify(example))

  const code = compile({ write: 'count = <b>changed</b>' })
  assert.doesNotMatch(code, /__fictInsertScalar/)
  const { mount } = await importCompiledModule(code, 'prop-change')
  const host = document.body.appendChild(document.createElement('div'))
  const stop = mount(host)
  try {
    assert.equal(host.textContent, '0')
    host.querySelector('button').click()
    await flushRuntime()
    assert.equal(host.querySelector('b').textContent, 'changed')
  } finally {
    stop()
    host.remove()
  }
})

test('only verified standalone HTML exports carry build-local template information', () => {
  const compile = (code, options = {}, moduleKind = 'module') => {
    const result = binding.transformSync({ code, filename: '/view.tsx', options, moduleKind })
    assert.deepEqual(result.diagnostics, [], code)
    return result
  }
  const declaration = 'function View() { return <b>ok</b> }'
  const view = compile(declaration + '; export { View as Label }; export default View')
  assert.deepEqual(view.templateExports, { runtime: 'fict', depths: { Label: 0, default: 0 } })
  assert.match(view.code, /__fictElementNamespaceMatches/)
  assert.deepEqual(view.moduleMetadata.exports, {})
  for (const expr of ['() => <b/>', 'function () { return <b/> }', declaration]) {
    assert.deepEqual(compile('export default ' + expr).templateExports?.depths, { default: 0 })
  }
  for (const expr of [
    '() => <Outer/>',
    'function () { return <Outer/> }',
    'function App() { return <Outer/> }',
  ]) {
    const result = compile(`${declaration}
      export { View as Label }
      export const Outer = () => <View/>
      export default ${expr}`)
    assert.deepEqual(result.templateExports?.depths, { Label: 0, Outer: 1, default: 2 })
    assert.match(result.code, /__fictElementNamespaceMatches/)
    assert.match(result.code, /__fictVNodeSlot/)
  }
  for (const code of [
    'export let View = () => <b/>',
    'export function View(){ if (hidden) return null; return <b/> }',
    'export function View(){ return <svg/> }',
    'export function View(){ return <Child/> }',
    'export function View(){ return <Child/> } function Child(){return <View/>}',
    declaration + '; export default () => <View key="id"/>',
    declaration + '; export default () => <View {...props}/>',
    declaration + '; export default () => <View/>; View = () => null',
    declaration + '; export default () => condition ? <View/> : null',
    'export { View } from "./other"',
    'export ' + declaration + '; View = () => null',
    'export ' + declaration + '; function replace(){ eval("View = null") }',
  ]) {
    assert.equal(compile(code).templateExports, undefined, code)
  }
  for (const options of [
    { dev: true },
    { fineGrainedDom: false },
    { preview: { resumable: true } },
  ]) {
    assert.equal(compile('export ' + declaration, options).templateExports, undefined)
  }
  assert.equal(compile('export ' + declaration, {}, 'commonjs').templateExports, undefined)
})

test('standalone template props preserve eager evaluation, live reads and teardown', async () => {
  const { code, diagnostics } = binding.transformSync({
    filename: '/fixtures/template-props.tsx',
    code: `
      import { render, onCleanup } from 'fict'
      import {createSignal} from 'fict/advanced'
      export const log = []
      export function Form(props) {
        onCleanup(() => log.push('done'))
        return <button title={props.label} onClick={props.run}>{props.count}</button>
      }
      export function mount(host) {
        const count = createSignal(0)
        const label = () => { log.push('read'); return 'current' }
        const run = () => count(count() + 1)
        return render(() => <Form label={label()} count={count()} run={run}/>, host)
      }
    `,
    options: { dev: false, strictGuarantee: true },
  })
  assert.deepEqual(diagnostics, [])
  assert.match(code, /__fictRenderTemplateAvailable/)
  for (const js of [code, code.replace('"__fictRenderTemplate" in __fictTemplates', 'false')]) {
    const { mount, log } = await importCompiledModule(js, 'template-props')
    const host = document.body.appendChild(document.createElement('div'))
    const stop = mount(host)
    try {
      const button = host.firstElementChild
      assert.equal(button.title, 'current')
      assert.equal(button.textContent, '0')
      button.click()
      await flushRuntime()
      assert.equal(host.firstElementChild, button)
      assert.equal(button.textContent, '1')
      assert.deepEqual(log, ['read'])
    } finally {
      stop()
      host.remove()
    }
    assert.deepEqual(log, ['read', 'done'])
  }
})

test('imported template mounts require matching resolution, bindings and runtime', () => {
  const producer = binding.transformSync({
    code: 'export const View = () => <button/>; export default View',
    filename: '/view.tsx',
  })
  const dependency = {
    request: './view',
    resolvedId: '/view.tsx',
    status: 'resolved',
    metadata: producer.moduleMetadata,
    fingerprint: 'fixture',
  }
  const compile = (body, options = {}, metadata = [dependency]) => {
    const result = binding.transformSync({
      code: 'import { render as mount } from "fict"; ' + body,
      filename: '/main.tsx',
      metadata,
      options: { templateImports: { './view': producer.templateExports }, ...options },
    })
    assert.deepEqual(result.diagnostics, [], body)
    return result.code
  }
  const render = 'mount(() => <Label/>, host)'
  const named = 'import { View as Label } from "./view"; '
  const chain =
    'const App = () => <Middle/>; function Middle(){ return <Label title="text"/> }; mount(() => <App/>, host)'
  for (const source of [named, 'import Label from "./view"; ']) {
    assert.match(
      compile(source + render),
      /__fictRenderTemplateAvailable \? __fictRenderTemplate : mount/,
    )
    assert.match(
      compile(source + 'mount(() => <Label title="a" active flag={flag}/>, host)'),
      /__fictRenderTemplateAvailable \? __fictRenderTemplate : mount/,
    )
    assert.match(
      compile(source + chain + '; function Icon(){return <svg><Label/></svg>}'),
      /__fictRenderTemplateChain\(2\)/,
    )
    const shared = compile(source + chain + '; export { Middle }')
    assert.match(shared, /__fictRenderTemplateChain\(2\)/)
    assert.match(shared, /__fictVNodeSlot/)
    assert.match(
      compile(source + chain, {
        templateImports: { './view': { runtime: 'fict', depths: { View: 2, default: 2 } } },
      }),
      /__fictRenderTemplateChain\(4\)/,
    )
  }
  // A proof from another producer can justify a mount in this module,
  // but must never escape through a re-export or another wrapper.
  const relay = binding.transformSync({
    filename: '/relay.tsx',
    code: named + 'export { Label }; export function Relay() { return <Label/> }',
    metadata: [dependency],
    options: { templateImports: { './view': producer.templateExports } },
  })
  assert.deepEqual(relay.diagnostics, [])
  assert.equal(relay.templateExports, undefined)
  for (const source of [
    named + 'function local(Label) { ' + render + '}',
    named + 'function local(mount) { ' + render + '}',
    named + 'mount(() => <Label key="a"/>, host)',
    named + 'mount(() => <Label title="a" key={id}/>, host)',
    named + 'mount(() => <Label ref={ref}/>, host)',
    named + 'mount(() => <Label {...fields}/>, host)',
    named + 'mount(() => <Label children={content}/>, host)',
    named + 'mount(() => <Label __proto__={obj}/>, host)',
    named + 'mount(() => <Label __fictSlot={1}/>, host)',
    named + 'mount(() => <Label>child</Label>, host)',
    named + chain.replace('title="text"', 'key="a"'),
    named + chain + '; Middle = () => null',
    named + chain.replace('Middle(){', 'Middle(Label){'),
    'import { Other as Label } from "./view"; ' + render,
    'import * as ns from "./view"; mount(() => <ns.View/>, host)',
  ]) {
    assert.doesNotMatch(compile(source), /__fictRenderTemplate/, source)
  }
  for (const options of [
    { dev: true },
    { fineGrainedDom: false },
    { templateImports: {} },
    { templateImports: { './view': { runtime: '@fictjs/runtime', depths: { View: 0 } } } },
    { typescript: { rewriteImportExtensions: true } },
  ]) {
    assert.doesNotMatch(compile(named + render, options), /__fictRenderTemplate/)
    assert.doesNotMatch(compile(named + chain, options), /__fictRenderTemplate/)
  }
  for (const metadata of [
    [],
    [{ ...dependency, status: 'incompleteCycle' }],
    [{ ...dependency, status: 'opaque', metadata: null }],
  ]) {
    assert.doesNotMatch(compile(named + render, {}, metadata), /__fictRenderTemplate/)
    assert.doesNotMatch(compile(named + chain, {}, metadata), /__fictRenderTemplate/)
  }
})

test('standalone mounts of shared templates preserve foreign uses and independent teardown', async () => {
  const source = `
    import { $state, render as mount } from 'fict'
    export function Link() {
      let value = $state(0)
      return <a onClick={() => value++}>{value}</a>
    }
    function Panel() {
      return <div><Link/><svg><g><Link/></g><foreignObject><Link/></foreignObject></svg>
        <math><mrow><Link/></mrow><mtext><Link/></mtext></math></div>
    }
    export const single = host => mount(() => <Link/>, host)
    export const mixed = host => mount(() => <Panel/>, host)
  `
  const html = 'http://www.w3.org/1999/xhtml'
  const svg = 'http://www.w3.org/2000/svg'
  const math = 'http://www.w3.org/1998/Math/MathML'
  const wrapper = source.replace(
    'export function Link()',
    'export function Link() { return <Inner/> } function Inner()',
  )
  for (const [input, dev] of [
    [source, true],
    [source, false],
    [wrapper, false],
  ]) {
    const { single, mixed } = await compileAndImport(input, 'shared-root', { options: { dev } })
    const first = document.createElement('div')
    const second = document.createElement('div')
    document.body.append(first, second)
    const dispose = single(first)
    const stop = mixed(second)
    try {
      const root = first.firstElementChild
      const links = [...second.querySelectorAll('a')]
      assert.equal(root.namespaceURI, html)
      assert.deepEqual(
        links.map(a => a.namespaceURI),
        [html, svg, html, math, html],
      )
      for (const link of [root, ...links]) {
        link.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      }
      await flushRuntime()
      for (const link of [root, ...links]) assert.equal(link.textContent, '1')
      dispose()
      assert.equal(first.childNodes.length, 0)
      assert.equal(root.$$click, undefined)
      links[0].click()
      await flushRuntime()
      assert.equal(links[0].textContent, '2')
    } finally {
      dispose()
      stop()
      first.remove()
      second.remove()
    }
  }
})

test('only option-free inline listeners on fresh templates use the delegated helper', async () => {
  const fixture = `
    import { render } from 'fict'
    export const seen = []
    function App() {
      return <button onClick={function (event) {
        seen.push(this, event.currentTarget, arguments.length, event.type)
        return () => seen.push('returned')
      }}>Go</button>
    }
    export function start(el) { return render(() => <App/>, el) }
  `
  const compile = (code, options = {}) => {
    const result = binding.transformSync({
      code,
      filename: '/app.tsx',
      options: { dev: false, ...options },
    })
    assert.deepEqual(result.diagnostics, [])
    return result.code
  }
  const direct = compile(fixture)
  assert.match(direct, /"__fictDelegateEvent" in __fictTemplates/)
  assert.match(direct, /__fictDelegateEventAvailable \? __fictDelegateEvent : addEventListener/)
  for (const name of ['onFocus', 'onClickOnce', 'onClickCapture', 'onClickPassive']) {
    const code = compile(fixture.replace('onClick', name))
    assert.doesNotMatch(code, /__fictDelegateEvent/)
    assert.match(code, /onDestroy\(bindEvent\(/)
  }
  const shared = compile(fixture + ' export { App }')
  assert.match(shared, /__fictDelegateEventAvailable/)
  assert.match(shared, /__fictElementNamespaceMatches/)
  assert.doesNotMatch(compile(fixture, { dev: true }), /__fictDelegateEvent/)
  assert.doesNotMatch(compile(fixture, { fineGrainedDom: false }), /__fictDelegateEvent/)
  // The production DOM backend chooses its template helpers independently of memo inlining.
  assert.match(compile(fixture, { optimize: false }), /__fictDelegateEventAvailable/)
  const module = await importCompiledModule(direct, 'inline-event')
  const host = document.body.appendChild(document.createElement('div'))
  const stop = module.start(host)
  const button = host.querySelector('button')
  try {
    button.click()
    assert.deepEqual(module.seen, [button, button, 1, 'click'])
  } finally {
    stop()
    host.remove()
  }
  assert.equal(button.$$click, undefined)
})

test('compiled text preserves its marker beside a general child through writes and teardown', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'
      function Mixed() {
        let value = $state(7n)
        let other = $state(0)
        return <button onClick={() => {
          value++
          other = other === 0 ? <b>ok</b> : false
        }}>before {value}<i>after</i>{other}</button>
      }
      export function start(host) { return render(() => <Mixed/>, host) }
    `,
    'mixed-text',
    { options: { dev: false, strictGuarantee: true } },
  )
  const host = document.body.appendChild(document.createElement('div'))
  const stop = compiled.start(host)
  try {
    const button = host.querySelector('button')
    const text = button.childNodes[1]
    const marker = text.nextSibling
    assert.equal(marker.nodeType, Node.COMMENT_NODE)
    assert.equal(button.textContent, 'before 7after0')
    for (const expected of ['before 8afterok', 'before 9after']) {
      button.click()
      await flushRuntime()
      assert.equal(button.textContent, expected)
      assert.equal(button.childNodes[1], text)
      assert.equal(text.nextSibling, marker)
    }
  } finally {
    stop()
    host.remove()
  }
  assert.equal(host.childNodes.length, 0)
})

test('closed template mounts retain literal children and keyed row ownership', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const compiled = await compileAndImport(
    `
      import { $state, render, onCleanup } from 'fict'
      export const log = []
      function Action(props) {
        return <button title={props.label} onClick={props.run}>{props.label}</button>
      }
      function List() {
        let rows = $state([{ id: 1, label: "one" }, { id: 2, label: "two" }])
        const swap = () => {
          log.push("swap")
          rows = [{ id: 2, label: "second" }, rows[0]]
        }
        onCleanup(() => log.push("stop"))
        return <main><Action label="swap" run={swap}/><ul>{rows.map(row =>
          <li key={row.id}>{row.label}</li>
        )}</ul></main>
      }
      export function start(host) { return render(() => <List/>, host) }
    `,
    'closed-template',
    { options: { dev: false, strictGuarantee: true } },
  )
  try {
    for (let mount = 0; mount < 2; mount++) {
      const stop = compiled.start(host)
      const button = host.querySelector('button')
      const [first, second] = host.querySelectorAll('li')
      assert.equal(button.title, 'swap')
      assert.equal(button.textContent, 'swap')
      assert.equal(second.textContent, 'two')
      button.click()
      await flushRuntime()
      assert.equal(host.querySelector('button'), button)
      assert.equal(host.querySelector('li:first-child'), second)
      assert.equal(host.querySelector('li:last-child'), first)
      assert.equal(second.textContent, 'second')
      stop()
      stop()
      button.click()
      assert.equal(host.childNodes.length, 0)
      assert.deepEqual(
        compiled.log,
        Array(mount + 1)
          .fill(['swap', 'stop'])
          .flat(),
      )
    }
  } finally {
    host.remove()
  }
})

test('literal children keep namespace guards and VNode identities outside the template arm', async () => {
  const source = `
    import { render } from 'fict'
    export const clicks = []
    function Link(props) {
      return <a title={props.text} onClick={props.run}>{props.text}</a>
    }
    export function Panel() {
      const click = event => clicks.push(event.currentTarget.textContent)
      return <section><Link text="one" run={click}/><Link text="two" run={click}/></section>
    }
    export const single = host => render(() => <Panel/>, host)
    export const mixed = host => render(() =>
      <div><svg><g><Panel/></g><foreignObject><Panel/></foreignObject></svg>
        <math><mrow><Panel/></mrow><mtext><Panel/></mtext></math></div>, host)
  `
  const compile = code => {
    const result = binding.transformSync({
      filename: '/fixtures/shared-leaf.tsx',
      code,
      options: { dev: false, strictGuarantee: true },
    })
    assert.deepEqual(result.diagnostics, [])
    return result.code
  }
  for (const extra of [
    'export { Link }',
    'export default Link',
    'export const alias = Link',
    'export function escape(label, run) { return <Link text={label} run={run}/> }',
  ])
    assert.doesNotMatch(compile(source + extra), /__fictInsertTemplate/, extra)

  const code = compile(source)
  assert.match(code, /__fictInsertTemplateAvailable/)
  assert.match(code, /__fictElementNamespaceMatches\("a", "html"\)/)
  const slots = [
    ...code.matchAll(
      /type: Link,\s*props: \{[^}]*\},\s*__fictVNodeScope,\s*__fictVNodeSlot: (\d+)/g,
    ),
  ]
  assert.equal(new Set(slots.map(match => match[1])).size, 2)

  const html = 'http://www.w3.org/1999/xhtml'
  const svg = 'http://www.w3.org/2000/svg'
  const math = 'http://www.w3.org/1998/Math/MathML'
  for (const legacy of [false, true]) {
    const js = legacy ? code.replaceAll(/"__fict\w+" in __fictTemplates/g, 'false') : code
    const { single, mixed, clicks } = await importCompiledModule(js, 'shared-leaf')
    const host = document.body.appendChild(document.createElement('div'))
    for (const [mount, expected] of [
      [single, [html]],
      [mixed, [svg, html, math, html]],
    ]) {
      const stop = mount(host)
      const links = [...host.querySelectorAll('a')]
      try {
        assert.deepEqual(
          links.map(a => a.namespaceURI),
          expected.flatMap(ns => [ns, ns]),
        )
        for (const link of links) {
          assert.equal(link.getAttribute('title'), link.textContent)
          link.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
        }
        assert.deepEqual(
          clicks.splice(0),
          expected.flatMap(() => ['one', 'two']),
        )
      } finally {
        stop()
      }
      assert.equal(host.childNodes.length, 0)
    }
    host.remove()
  }
})

test('a dynamic second call keeps a literal sibling on the tracked component path', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'
      function Label(props) { return <span>{props.text}</span> }
      function App() {
        let name = $state("first")
        return <main><Label text="static"/><Label text={name} />
          <button onClick={() => { name = "updated" }}>change</button>
        </main>
      }
      export function start(host) { return render(() => <App/>, host) }
    `,
    'mixed-template',
    { options: { dev: false, strictGuarantee: true } },
  )
  const stop = compiled.start(host)
  try {
    const [literal, dynamic] = host.querySelectorAll('span')
    assert.equal(dynamic.textContent, 'first')
    host.querySelector('button').click()
    await flushRuntime()
    assert.equal(host.querySelector('span'), literal)
    assert.equal(literal.textContent, 'static')
    assert.equal(dynamic.textContent, 'updated')
  } finally {
    stop()
    host.remove()
  }
})

test('the documented explicit primitive snapshot compiles under strict guarantees', () => {
  const cookbook = readFileSync(path.join(root, 'docs/strict-guarantee-cookbook.md'), 'utf8')
  const example = cookbook.match(
    /<!-- strict-example: primitive-snapshot -->\s*```tsx\n([\s\S]*?)\n```\s*<!-- \/strict-example -->/,
  )?.[1]
  assert.ok(example, 'missing executable cookbook snapshot example')
  const result = binding.transformSync({
    code: example,
    filename: '/cookbook/primitive-snapshot.tsx',
    options: { strictGuarantee: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.notEqual(result.code, '')
})

test('the documented live helper compiles under strict guarantees', () => {
  const cookbook = readFileSync(path.join(root, 'docs/strict-guarantee-cookbook.md'), 'utf8')
  const example = cookbook.match(
    /<!-- strict-example: live-helper -->\s*```tsx\n([\s\S]*?)\n```\s*<!-- \/strict-example -->/,
  )?.[1]
  assert.ok(example, 'missing executable cookbook live helper example')
  const result = binding.transformSync({
    code: example,
    filename: '/cookbook/live-helper.tsx',
    options: { strictGuarantee: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.notEqual(result.code, '')
})

test('proven primitive state passed to unknown functions stays live without S002', async () => {
  for (const [name, options] of [
    ['template', { fineGrainedDom: true }],
    ['vnode', { fineGrainedDom: false }],
  ]) {
    const compiled = await compileAndImport(
      `import { $state, $memo, $effect, render } from 'fict'
       function Counter(props) {
         let count = $state(1)
         let word = $state('ab')
         let user = $state({ name: 'Ada' })
         const derived = props.format(count + 1)
         const memo = $memo(() => props.format(word))
         $effect(() => props.observe(count))
         return <div>
           <span data-id="jsx">{props.format(count)}</span>
           <span data-id="attr" title={props.format(word + count)}>{derived}</span>
           <span data-id="memo">{memo}</span>
           <span data-id="json">{JSON.stringify(user)}{String(Array.isArray(user))}</span>
           <span data-id="field">{props.format(String(user.name))}</span>
           <button data-id="inc" onClick={() => { count++; word += 'c'; props.save(count) }}>advance</button>
           <button data-id="user" onClick={() => (user = { name: 'Bo' })}>rename</button>
         </div>
       }
       export const mount = (container, props) => render(() =>
         <Counter format={props.format} observe={props.observe} save={props.save} />, container)`,
      `primitive-arguments-${name}`,
      { options: { ...options, strictGuarantee: true, dev: false } },
    )
    const events = []
    const container = document.createElement('div')
    document.body.append(container)
    const text = id => container.querySelector(`[data-id="${id}"]`)
    let dispose
    try {
      dispose = compiled.mount(container, {
        format: value => `#${value}`,
        observe: value => events.push(['observe', value]),
        save: value => events.push(['save', value]),
      })
      const snapshot = () => [
        text('jsx').textContent,
        text('attr').title,
        text('attr').textContent,
        text('memo').textContent,
        text('json').textContent,
        text('field').textContent,
      ]
      assert.deepEqual(snapshot(), ['#1', '#ab1', '#2', '#ab', '{"name":"Ada"}false', '#Ada'])
      text('inc').click()
      text('user').click()
      await flushRuntime()
      assert.deepEqual(snapshot(), ['#2', '#abc2', '#3', '#abc', '{"name":"Bo"}false', '#Bo'])
      assert.deepEqual(events, [
        ['observe', 1],
        ['save', 2],
        ['observe', 2],
      ])
    } finally {
      dispose?.()
      container.remove()
    }
  }

  const strictCodes = code =>
    binding
      .transformSync({
        code: `import { $state } from 'fict'
               import { label, useThing, next } from 'external'
               ${code}`,
        filename: '/fixtures/state-arguments.tsx',
        options: { strictGuarantee: true },
      })
      .diagnostics.map(diagnostic => [diagnostic.code, diagnostic.help])
  for (const [source, code] of [
    // The callee could retain or mutate an object state.
    [
      `export function A() { let user = $state({ name: 'Ada' }); return <p>{label(user)}</p> }`,
      'FICT-S002',
    ],
    // An object assignment ends the primitive proof.
    [
      `export function A() { let n = $state(1); return <p onClick={() => (n = { v: 1 })}>{label(n)}</p> }`,
      'FICT-S002',
    ],
    // So does a write whose value is unknown.
    [
      `export function A() { let n = $state(1); return <p onClick={() => (n = next())}>{label(n)}</p> }`,
      'FICT-S002',
    ],
    // Stateful hook setup runs once; a primitive does not make it live.
    [
      `export function A() { let n = $state(1); const r = useThing(n + 1); return <p>{r}</p> }`,
      'FICT-S002',
    ],
    // A replacer function would receive the state's nested values.
    [
      `export function A() { let o = $state({ a: 1 }); return <p>{JSON.stringify(o, (k, v) => v)}</p> }`,
      'FICT-S002',
    ],
  ]) {
    const diagnostics = strictCodes(source)
    assert.deepEqual(
      diagnostics.map(([diagnostic]) => diagnostic),
      [code],
      source,
    )
  }
  assert.match(
    strictCodes(
      `export function A() { let user = $state({ name: 'Ada' }); return <p>{label(user)}</p> }`,
    )[0][1],
    /may retain or mutate a value that is not proven primitive; pass the primitive values it needs, for example consumer\(String\(value\.name\)\) or consumer\(Number\(value\)\)/,
  )
})

test('the documented selector source compiles under strict guarantees', () => {
  const cookbook = readFileSync(path.join(root, 'docs/strict-guarantee-cookbook.md'), 'utf8')
  const example = cookbook.match(
    /<!-- strict-example: selector-source -->\s*```tsx\n([\s\S]*?)\n```\s*<!-- \/strict-example -->/,
  )?.[1]
  assert.ok(example, 'missing executable cookbook selector example')
  const result = binding.transformSync({
    code: example,
    filename: '/cookbook/selector.tsx',
    options: { strictGuarantee: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.notEqual(result.code, '')
})

test('strict snapshots preserve call timing and remain unchanged as state updates', async () => {
  for (const [name, options] of [
    ['disabled', { optimize: false }],
    ['safe', { optimize: true, optimizeLevel: 'safe' }],
    ['full', { optimize: true, optimizeLevel: 'full' }],
  ]) {
    const compiled = await compileAndImport(
      `import { $state, untrack, render } from 'fict'
       function Counter(props) {
         let count = $state(1)
         const formatted = untrack(() => props.format(count))
         const captured = untrack(() => count)
         const alias = captured
         props.observe(alias)
         return <div>
           <span data-id="formatted">{formatted}</span>
           <span data-id="captured">{captured}</span>
           <span data-id="current">{count}</span>
           <button onClick={() => count++}>advance</button>
         </div>
       }
       export const mount = (container, props) => render(() =>
         <Counter format={props.format} observe={props.observe} />, container)`,
      `explicit-snapshot-${name}`,
      { options: { ...options, strictGuarantee: true, dev: false } },
    )
    const events = []
    const container = document.createElement('div')
    document.body.append(container)
    let dispose
    try {
      dispose = compiled.mount(container, {
        format(value) {
          events.push(['format', value])
          return `initial ${value}`
        },
        observe(value) {
          events.push(['observe', value])
        },
      })
      assert.deepEqual(events, [
        ['format', 1],
        ['observe', 1],
      ])
      for (let value = 2; value <= 3; value++) {
        container.querySelector('button').click()
        await flushRuntime()
        assert.equal(container.querySelector('[data-id="current"]').textContent, String(value))
        assert.equal(container.querySelector('[data-id="formatted"]').textContent, 'initial 1')
        assert.equal(container.querySelector('[data-id="captured"]').textContent, '1')
        assert.equal(events.length, 2)
      }
    } finally {
      dispose?.()
      container.remove()
    }
    const failure = new Error(`snapshot failure ${name}`)
    assert.throws(
      () =>
        compiled.mount(container, {
          format() {
            throw failure
          },
          observe() {
            assert.fail('observe must not run after a formatter failure')
          },
        }),
      error => error === failure,
    )
  }
})

test('strict selector import aliases track updates and dispose their owners', async () => {
  for (const [name, imports, setup, select] of [
    ['named', `import {createSelector} from 'fict'`, '', 'createSelector'],
    ['alias', `import {createSelector} from 'fict'`, 'const choose = createSelector', 'choose'],
    ['namespace', `import * as runtime from 'fict'`, '', 'runtime.createSelector'],
    [
      'namespace-alias',
      `import * as runtime from 'fict'`,
      'const choose = runtime.createSelector',
      'choose',
    ],
  ]) {
    for (const [profile, options] of [
      ['disabled', { optimize: false }],
      ['safe', { optimize: true, optimizeLevel: 'safe' }],
      ['full', { optimize: true, optimizeLevel: 'full' }],
    ]) {
      const compiled = await compileAndImport(
        `import { $state, render } from 'fict'
         ${imports}
         function Counter(props) {
           let count = $state(1)
           ${setup}
           const selected = ${select}(() => { props.read(); return count })
           return <div>
             <span data-id="one" class={selected(1) ? 'selected' : ''}>one</span>
             <span data-id="two" class={selected(2) ? 'selected' : ''}>two</span>
             <button onClick={() => count = count === 1 ? 2 : 1}>select</button>
           </div>
         }
         export const mount = (container, read) => render(() => <Counter read={read}/>, container)`,
        `selector-${name}-${profile}`,
        { options: { ...options, strictGuarantee: true, dev: false } },
      )
      let reads = 0
      const container = document.createElement('div')
      document.body.append(container)
      const dispose = compiled.mount(container, () => reads++)
      const button = container.querySelector('button')
      const classes = () => [...container.querySelectorAll('span')].map(node => node.className)
      try {
        assert.deepEqual(classes(), ['selected', ''])
        const initialReads = reads
        assert.equal(initialReads, 1, 'the tracked read also initializes the selector')
        button.click()
        await flushRuntime()
        assert.deepEqual(classes(), ['', 'selected'])
        assert.equal(reads, initialReads + 1)
        button.click()
        await flushRuntime()
        assert.deepEqual(classes(), ['selected', ''])
        assert.equal(reads, initialReads + 2)
        dispose()
        button.click()
        await flushRuntime()
        assert.equal(reads, initialReads + 2, 'disposed owner must not rerun the selector')
      } finally {
        dispose()
        container.remove()
      }
    }
  }
})

test('intact untrack aliases keep primitive snapshots unchanged', async () => {
  for (const [name, imports, setup, snapshot] of [
    ['alias', `import {untrack} from 'fict'`, 'const sample = untrack', 'sample'],
    ['namespace', `import * as runtime from 'fict'`, '', 'runtime.untrack'],
    [
      'namespace-alias',
      `import * as runtime from 'fict'`,
      'const sample = runtime.untrack',
      'sample',
    ],
  ]) {
    const compiled = await compileAndImport(
      `import {$state, render} from 'fict'
       ${imports}
       export const deferredSnapshots = []
       function Counter(props) {
         let count = $state(1)
         ${setup}
         const captured = ${snapshot}(() => count)
         props.observe(captured)
         Promise.resolve().then(() => deferredSnapshots.push(captured))
         return <button onClick={() => count++}>{captured}:{count}</button>
       }
       export const mount = (container, observe) => render(() => <Counter observe={observe}/>, container)`,
      `snapshot-host-${name}`,
      { options: { strictGuarantee: true, dev: false } },
    )
    const observed = []
    const container = document.createElement('div')
    document.body.append(container)
    const dispose = compiled.mount(container, value => observed.push(value))
    try {
      assert.equal(container.textContent, '1:1')
      container.querySelector('button').click()
      await flushRuntime()
      assert.equal(container.textContent, '1:2')
      assert.deepEqual(observed, [1])
      assert.deepEqual(compiled.deferredSnapshots, [1])
    } finally {
      dispose()
      container.remove()
    }
  }
})

test('tracks deep external storage through loop CFG backedges', () => {
  const cases = [
    [
      'classic-for-order',
      `for (let once = true; once; callbacks = holder.callbacks, once = false) {
        callbacks = { nested: {} }
      }
      callbacks.nested.run = run`,
      ['FICT-R002', 'FICT-R005'],
    ],
    [
      'while-backedge',
      `const next = holder.callbacks
      while (holder.more()) {
        callbacks.nested.run = run
        callbacks = next
      }`,
      ['FICT-R006', 'FICT-R002', 'FICT-R005'],
    ],
  ]
  for (const [name, loop, diagnosticCodes] of cases) {
    const result = binding.transformSync({
      code: `import { $state } from 'fict'
        export function App(holder) {
          const count = $state(0), run = () => count
          let callbacks = { nested: {} }
          ${loop}
          return count
        }`,
      filename: `/fixtures/deep-external-storage-${name}.tsx`,
      options: { strictGuarantee: true },
    })
    assert.deepEqual(
      result.diagnostics.map(({ code }) => code),
      diagnosticCodes,
      name,
    )
  }
})

test('tracks deep external storage across abrupt CFG edges', () => {
  const cases = [
    [
      'inner-label-break-stays-local',
      `outer: { inner: { callbacks = holder.callbacks; break inner }
        callbacks = { nested: {} }
      }
      callbacks.nested.run = run`,
      [],
    ],
    [
      'outer-label-break-stays-external',
      `outer: { inner: { callbacks = holder.callbacks; break outer }
        callbacks = { nested: {} }
      }
      callbacks.nested.run = run`,
      ['FICT-R002', 'FICT-R005'],
    ],
    [
      'labeled-continue-runs-update',
      `callbacks = holder.callbacks
      outer: for (let once = true; once; callbacks = { nested: {} }, once = false) {
        while (true) continue outer
      }
      callbacks.nested.run = run`,
      [],
    ],
    [
      'unreachable-assignment-stays-local',
      `while (true) { break; callbacks = holder.callbacks }
      callbacks.nested.run = run`,
      [],
    ],
    [
      'switch-break-isolates-cases',
      `switch (holder.kind) {
        case 0: callbacks = holder.callbacks; break
        case 1: callbacks.nested.run = run; break
      }`,
      ['FICT-R006'],
    ],
    [
      'switch-fallthrough-carries-external-origin',
      `switch (holder.kind) {
        case 0: callbacks = holder.callbacks
        case 1: callbacks.nested.run = run
      }`,
      ['FICT-R006', 'FICT-R002', 'FICT-R005'],
    ],
    [
      'finally-transforms-break-origin',
      `outer: while (true) {
        try { callbacks = holder.callbacks; break outer }
        finally { callbacks = { nested: {} } }
      }
      callbacks.nested.run = run`,
      [],
    ],
  ]
  for (const [name, body, diagnosticCodes] of cases) {
    const result = binding.transformSync({
      code: `import { $state } from 'fict'
        export function App(holder) {
          const count = $state(0), run = () => count
          let callbacks = { nested: {} }
          ${body}
          return count
        }`,
      filename: `/fixtures/deep-external-storage-${name}.tsx`,
      options: { strictGuarantee: true },
    })
    assert.deepEqual(
      result.diagnostics.map(({ code }) => code),
      diagnosticCodes,
      name,
    )
  }
})

async function exerciseCoreModule(module) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = module.mount(container)
  await flushRuntime()

  const initialRows = new Map(
    [...container.querySelectorAll('li')].map(node => [node.dataset.id, node]),
  )
  const snapshot = {
    initial: {
      button: container.querySelector('[data-id="toggle"]')?.textContent,
      effectLog: [...module.effects],
      label: container.querySelector('[data-id="label"]')?.textContent,
      mathNamespace: container.querySelector('mi')?.namespaceURI,
      rowIds: [...initialRows.keys()],
      rowText: [...initialRows.values()].map(node => node.textContent),
      svgNamespace: container.querySelector('circle')?.namespaceURI,
      tableText: container.querySelector('td')?.textContent,
    },
  }

  container.querySelector('[data-id="toggle"]')?.click()
  module.update([
    { id: 3, label: 'C2' },
    { id: 1, label: 'A2' },
    { id: 4, label: 'D' },
  ])
  await flushRuntime()

  const updatedRows = [...container.querySelectorAll('li')]
  snapshot.updated = {
    button: container.querySelector('[data-id="toggle"]')?.textContent,
    effectLog: [...module.effects],
    keyedIdentity: [
      updatedRows[0] === initialRows.get('3'),
      updatedRows[1] === initialRows.get('1'),
    ],
    label: container.querySelector('[data-id="label"]')?.textContent,
    removedRowDisconnected: initialRows.get('2')?.isConnected === false,
    rowIds: updatedRows.map(node => node.dataset.id),
    rowText: updatedRows.map(node => node.textContent),
    tableText: container.querySelector('td')?.textContent,
  }

  dispose()
  snapshot.cleanedUp = container.childNodes.length === 0
  container.remove()
  return snapshot
}

test('executes internal TypeScript import-equals aliases with runtime var semantics', async () => {
  const module = await compileAndImport(
    `
      export const before = Alias
      const Child = class { static value = 141 }
      import Alias = Child
      export const after = Alias.value
    `,
    'internal-import-equals',
  )

  assert.equal(module.before, undefined)
  assert.equal(module.after, 141)
})

test('Rust compiler output preserves Core reactive runtime behavior', async () => {
  const source = `
    import { $effect, $memo, $state, render } from 'fict'

    export const effects = []
    let replaceRows = () => {}

    function Label({ value, suffix = '!' }) {
      return <p data-id="label">{value}{suffix}</p>
    }

    function App() {
      let active = $state(false)
      let rows = $state<Array<{ id: number; label: string }>>([
        { id: 1, label: 'A' },
        { id: 2, label: 'B' },
        { id: 3, label: 'C' },
      ])
      const status = $memo(() => active ? 'on' : 'off')
      $effect(() => effects.push(status))
      replaceRows = next => {
        rows = next
      }

      return (
        <main>
          <button data-id="toggle" class={status} onClick={() => { active = !active }}>
            {status}
          </button>
          <Label value={status} />
          <ul>{rows.map(row => <li key={row.id} data-id={row.id}>{row.label}</li>)}</ul>
          <svg viewBox="0 0 10 10"><circle cx={active ? 2 : 1} cy="1" r="1" /></svg>
          <math><mi>{active ? 'y' : 'x'}</mi></math>
          <table><tbody><tr><td>{active ? '1' : '0'}</td></tr></tbody></table>
        </main>
      )
    }

    export function mount(container) {
      return render(() => <App />, container)
    }

    export function update(next) {
      replaceRows(next)
    }
  `
  const compiled = await compileAndImport(source, 'core-runtime', {
    options: { strictGuarantee: false },
    diagnosticCodes: ['FICT-R002'],
  })
  const snapshot = await exerciseCoreModule(compiled)

  assert.deepEqual(snapshot, {
    initial: {
      button: 'off',
      effectLog: ['off'],
      label: 'off!',
      mathNamespace: 'http://www.w3.org/1998/Math/MathML',
      rowIds: ['1', '2', '3'],
      rowText: ['A', 'B', 'C'],
      svgNamespace: 'http://www.w3.org/2000/svg',
      tableText: '0',
    },
    updated: {
      button: 'on',
      effectLog: ['off', 'on'],
      keyedIdentity: [true, true],
      label: 'on!',
      removedRowDisconnected: true,
      rowIds: ['3', '1', '4'],
      rowText: ['C2', 'A2', 'D'],
      tableText: '1',
    },
    cleanedUp: true,
  })
})

test('compiled and spread attributes accept the same React spellings', async () => {
  const spellings = {
    tabIndex: 'tabindex',
    crossOrigin: 'crossorigin',
    xlinkHref: 'xlink:href',
    viewBox: 'viewBox',
    gradientUnits: 'gradientUnits',
  }
  for (const name of [
    ...['alignmentBaseline', 'baselineShift', 'clipPath', 'clipRule', 'colorInterpolation'],
    ...['colorInterpolationFilters', 'dominantBaseline', 'fillOpacity', 'fillRule', 'floodColor'],
    ...['floodOpacity', 'fontFamily', 'fontSize', 'fontSizeAdjust', 'fontStretch', 'fontStyle'],
    ...['fontVariant', 'fontWeight', 'imageRendering', 'letterSpacing', 'lightingColor'],
    ...['markerEnd', 'markerMid', 'markerStart', 'maskType', 'paintOrder', 'pointerEvents'],
    ...['shapeRendering', 'stopColor', 'stopOpacity', 'strokeDasharray', 'strokeDashoffset'],
    ...['strokeLinecap', 'strokeLinejoin', 'strokeMiterlimit', 'strokeOpacity', 'strokeWidth'],
    ...['textAnchor', 'textDecoration', 'textRendering', 'transformOrigin', 'unicodeBidi'],
    ...['vectorEffect', 'wordSpacing', 'writingMode'],
  ]) {
    spellings[name] = name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
  }
  const names = Object.keys(spellings)
  const { clicks, mount } = await compileAndImport(
    `
      import { render } from 'fict'
      export const clicks = []
      const attributes = ${JSON.stringify(Object.fromEntries(names.map(name => [name, '1'])))}
      const handlers = { onDoubleClick: () => clicks.push('spread') }
      export function mount(container) {
        const value = () => '1'
        return render(() => <main>
          <svg>
            <g ${names.map(name => `${name}="1"`).join(' ')} />
            <g ${names.map(name => `${name}={value()}`).join(' ')} />
            <g {...attributes} />
          </svg>
          <button onDoubleClick={() => clicks.push('compiled')} />
          <button onDoubleClickCapture={() => clicks.push('capture')} />
          <button {...handlers} />
        </main>, container)
      }
    `,
    'react-spellings',
    { diagnosticCodes: ['FICT-J003', 'FICT-J003'] },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = mount(container)
  try {
    const groups = [...container.querySelectorAll('g')]
    assert.equal(groups.length, 3)
    for (const group of groups) {
      assert.deepEqual(
        Array.from(group.attributes, attribute => attribute.name).sort(),
        Object.values(spellings).sort(),
      )
    }
    for (const button of container.querySelectorAll('button')) {
      button.dispatchEvent(new window.Event('dblclick', { bubbles: true }))
    }
    assert.deepEqual(clicks, ['compiled', 'capture', 'spread'])
  } finally {
    dispose()
    container.remove()
  }
})

test('region-backed effect reads do not trigger E001 and rerun at runtime', async () => {
  const result = binding.transformSync({
    code: `
      import { $effect, $state, render } from 'fict'

      export const effects = []
      let increment = () => {}

      function useProbe() {
        let count = $state(0)
        let label = 'none'
        if (count > 0) label = 'many'
        $effect(() => effects.push(label))
        increment = () => count++
      }

      function App() {
        useProbe()
        return <span />
      }

      export const mount = container => render(() => <App />, container)
      export const advance = () => increment()
    `,
    filename: '/fixtures/region-backed-effect.tsx',
    options: { warningsAsErrors: true },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.match(result.code, /effects\.push\(__fict_region\(\)\.label\)/)

  const compiled = await importCompiledModule(result.code, 'region-backed-effect')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.deepEqual(compiled.effects, ['none'])

  compiled.advance()
  await flushRuntime()
  assert.deepEqual(compiled.effects, ['none', 'many'])

  dispose()
  container.remove()
})

test('later explicit JSX props keep precedence when an earlier spread reruns', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      let replaceFirst = () => {}

      function App() {
        let first = $state({ title: 'first' })
        const second = { 'data-role': 'second' }
        replaceFirst = value => (first = value)
        return <div data-testid="target" {...first} title="explicit" {...second}>x</div>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function update() {
        replaceFirst({ title: 'first-updated' })
      }
    `,
    'jsx-spread-explicit-precedence',
    {
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-J003'],
    },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const target = container.querySelector('[data-testid="target"]')
  assert.equal(target?.getAttribute('title'), 'explicit')
  assert.equal(target?.getAttribute('data-role'), 'second')

  compiled.update()
  await flushRuntime()
  assert.equal(target?.getAttribute('title'), 'explicit')
  assert.equal(target?.getAttribute('data-role'), 'second')

  dispose()
  container.remove()
})

for (const fineGrainedDom of [true, false]) {
  test(`class maps and classList keep independent tokens in both orders (DOM=${fineGrainedDom})`, async () => {
    const compiled = await compileAndImport(
      `
        import { $state, render } from 'fict'
        function App() {
          let step = $state(0)
          return <div>
            <button onClick={() => step++}>next</button>
            <i classList={{ base: true }} class={step === 1 ? null : { active: true }} />
            <i className={step === 1 ? null : { active: true }} classList={{ base: true }} />
            <i class={{ base: true }} classList={step === 1 ? null : { active: true }} />
            <i class={{ base: true }} classList={null} />
          </div>
        }
        export function mount(host) { return render(() => <App />, host) }
      `,
      'mixed-class-' + fineGrainedDom,
      { options: { fineGrainedDom } },
    )
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = compiled.mount(host)
    try {
      for (let step = 0; step < 3; step++) {
        if (step) host.querySelector('button').click()
        await flushRuntime()
        const classes = [...host.querySelectorAll('i')].map(node => [...node.classList].sort())
        const expected = step === 1 ? ['base'] : ['active', 'base']
        assert.deepEqual(classes, [expected, expected, expected, ['base']])
      }
    } finally {
      dispose()
      host.remove()
    }
  })
}

test('legacy DOM binding targets and forced prefixes update through native output', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      let updateBindings = () => {}

      function App() {
        let mode = $state(0)
        let leading = $state({
          title: 'spread-title',
          textContent: 'spread text',
          'data-active': true,
          someProp: 'spread custom',
        })
        updateBindings = () => {
          mode = 1
          leading = {
            title: 'spread-title-updated',
            textContent: 'spread text updated',
            'data-active': false,
            someProp: 'spread custom updated',
          }
        }
        return (
          <main>
            <div data-id="html" dangerouslySetInnerHTML={{ __html: mode ? '<b>on</b>' : '<i>off</i>' }} />
            <textarea data-id="default-value" defaultValue="seed" />
            <input data-id="default-checked" type="checkbox" defaultChecked indeterminate={mode} />
            <select data-id="multiple" multiple={mode}><option defaultSelected>one</option></select>
            <audio data-id="muted" defaultMuted muted={mode} />
            <div data-id="inner-text" innerText="label" />
            <div data-id="class-list" classList={{ active: mode === 1, idle: mode === 0 }} />
            <div
              data-id="forced"
              {...leading}
              attr:title={mode ? 'forced-on' : 'forced-off'}
              bool:data-active={mode}
              prop:textContent={mode ? 'forced on' : 'forced off'}
            />
            <my-widget data-id="custom" {...leading} some-prop={mode} config={{ value: mode }} />
          </main>
        )
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function update() {
        updateBindings()
      }
    `,
    'dom-binding-targets',
    {
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-J003', 'FICT-J003'],
    },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const html = container.querySelector('[data-id="html"]')
  const defaultValue = container.querySelector('[data-id="default-value"]')
  const defaultChecked = container.querySelector('[data-id="default-checked"]')
  const multiple = container.querySelector('[data-id="multiple"]')
  const muted = container.querySelector('[data-id="muted"]')
  const innerText = container.querySelector('[data-id="inner-text"]')
  const classList = container.querySelector('[data-id="class-list"]')
  const forced = container.querySelector('[data-id="forced"]')
  const custom = container.querySelector('my-widget')

  assert.equal(html?.innerHTML, '<i>off</i>')
  assert.equal(defaultValue?.defaultValue, 'seed')
  assert.equal(defaultChecked?.defaultChecked, true)
  assert.equal(defaultChecked?.indeterminate, false)
  assert.equal(multiple?.multiple, false)
  assert.equal(multiple?.querySelector('option')?.defaultSelected, true)
  assert.equal(muted?.defaultMuted, true)
  assert.equal(muted?.muted, false)
  assert.equal(innerText?.innerText, 'label')
  assert.equal(classList?.className, 'idle')
  assert.equal(forced?.getAttribute('title'), 'forced-off')
  assert.equal(forced?.hasAttribute('data-active'), false)
  assert.equal(forced?.textContent, 'forced off')
  assert.equal(custom?.getAttribute('some-prop'), '0')
  assert.deepEqual(custom?.config, { value: 0 })

  compiled.update()
  await flushRuntime()

  assert.equal(html?.innerHTML, '<b>on</b>')
  assert.equal(defaultChecked?.indeterminate, true)
  assert.equal(multiple?.multiple, true)
  assert.equal(muted?.muted, true)
  assert.equal(classList?.className, 'active')
  assert.equal(forced?.getAttribute('title'), 'forced-on')
  assert.equal(forced?.getAttribute('data-active'), '')
  assert.equal(forced?.textContent, 'forced on')
  assert.equal(custom?.getAttribute('some-prop'), '1')
  assert.deepEqual(custom?.config, { value: 1 })

  dispose()
  container.remove()
})

test('function-valued state calls preserve the authored invocation chain', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      function App() {
        let a = $state(0)
        let b = $state(() => a + 1)
        let c = $state(() => b() + 1)
        let d = $state(() => c() + 1)
        return <span data-id="value">{d()}</span>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    'function-valued-state-calls',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(container.querySelector('[data-id="value"]')?.textContent, '3')

  dispose()
  container.remove()
})

for (const [operator, assignedInitial, skippedInitial] of [
  ['||=', 0, 4],
  ['&&=', 4, 0],
  ['??=', null, 0],
]) {
  for (const kind of ['async', 'generator']) {
    test(`reactive ${operator} preserves ${kind} suspension and short circuiting`, async () => {
      const compiled = await compileAndImport(
        `
          import { $state, render } from 'fict'
          export let api
          let initial
          function App() {
            let value = $state(initial)
            api = {
              run: ${kind === 'async' ? 'async function' : 'function*'}(next) {
                return value ${operator} (${kind === 'async' ? 'await' : 'yield'} next())
              },
              read: () => value,
              write: next => value = next,
            }
            return <span>{value}</span>
          }
          export function mount(container, start) {
            initial = start
            return render(() => <App />, container)
          }
        `,
        `logical-suspension-${operator.charCodeAt(0)}-${kind}`,
      )
      for (const skipped of [true, false]) {
        const initial = skipped ? skippedInitial : assignedInitial
        const container = document.createElement('div')
        const dispose = compiled.mount(container, initial)
        try {
          let calls = 0
          let settle
          const pending = new Promise(resolve => {
            settle = resolve
          })
          const running = compiled.api.run(() => {
            calls++
            return kind === 'async' ? pending : 'paused'
          })
          if (skipped) {
            const result = kind === 'async' ? await running : running.next()
            assert.deepEqual(result, kind === 'async' ? initial : { value: initial, done: true })
            assert.equal(calls, 0)
            assert.equal(compiled.api.read(), initial)
          } else {
            if (kind === 'generator') {
              assert.deepEqual(running.next(), { value: 'paused', done: false })
            }
            assert.equal(calls, 1)
            assert.equal(compiled.api.read(), initial)
            compiled.api.write(9)
            if (kind === 'async') {
              settle(7)
              assert.equal(await running, 7)
            } else {
              assert.deepEqual(running.next(7), { value: 7, done: true })
            }
            assert.equal(compiled.api.read(), 7)
            await flushRuntime()
            assert.equal(container.textContent, '7')

            compiled.api.write(assignedInitial)
            const error = new Error('assignment interrupted')
            if (kind === 'async') {
              await assert.rejects(
                compiled.api.run(() => Promise.reject(error)),
                value => value === error,
              )
            } else {
              const interrupted = compiled.api.run(() => 'paused')
              assert.deepEqual(interrupted.next(), { value: 'paused', done: false })
              assert.throws(
                () => interrupted.throw(error),
                value => value === error,
              )
            }
            assert.equal(compiled.api.read(), assignedInitial)
          }
        } finally {
          dispose()
        }
      }
    })
  }
}

test('state accessors materialize at exact object and array container boundaries', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export const log = []
      export let snapshot

      function useObjectContainerTiming() {
        log.length = 0
        let count = $state(1)
        let source = 1
        const read = () => {
          log.push('object:' + source)
          return source
        }
        const out = {
          method() { return count },
          get current() { return count },
          set current(value) { count = value },
          arrow: () => count,
          fn: function() { return count },
          data: read(),
        }
        source = 2
        return [out.data, [...log], out.method(), out.current, out.arrow(), out.fn()]
      }

      function useArrayContainerTiming() {
        log.length = 0
        let count = $state(1)
        let source = 1
        const read = () => {
          log.push('array:' + source)
          return source
        }
        const out = [() => count, function() { return count }, read()]
        source = 2
        return [out[2], [...log], out[0](), out[1]()]
      }

      function useIifeContainerControl() {
        let count = $state(1)
        const out = { data: (() => count)() }
        return out.data
      }

      function App() {
        snapshot = {
          object: useObjectContainerTiming(),
          array: useArrayContainerTiming(),
          iife: useIifeContainerControl(),
        }
        return null
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    'state-accessor-container-boundaries',
    // The first hook has a setter, so the values that it returns can go stale.
    { options: { strictGuarantee: false }, diagnosticCodes: ['FICT-H002'] },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.deepEqual(compiled.snapshot, {
    object: [1, ['object:1'], 1, 1, 1, 1],
    array: [1, ['array:1'], 1, 1],
    iife: 1,
  })

  dispose()
  container.remove()
})

test('native template extraction preserves static HTML and live binding paths', async () => {
  const result = binding.transformSync({
    code: `
      import { $state, render } from 'fict'

      export let api

      function App() {
        let dynamic = $state('first')
        let name = $state('Ada')
        let item = $state('one')
        api = {
          update() {
            dynamic = 'second'
            name = 'Grace'
            item = 'two'
          },
        }
        return (
          <section>
            <div data-case="static" id="test" class="foo">Hello</div>
            <button data-case="boolean" disabled>Click</button>
            <div data-case="dynamic-attr" id={dynamic}></div>
            <div data-case="child">Text {name} <span>Static</span></div>
            <ul data-case="nested"><li>{item}</li></ul>
          </section>
        )
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    filename: '/fixtures/template-extractor.tsx',
    moduleId: '/fixtures/template-extractor.tsx',
    options: {},
  })
  assert.deepEqual(result.diagnostics, [])
  assert.match(result.compilerBuildId, /^fict-rust-p1-oxc0\.139\.0-m3-[0-9a-f]{64}$/)

  const template = result.code.match(/const __fict_tmpl\d+ = template\(("(?:\\.|[^"\\])*")\);/)
  assert.ok(template)
  assert.equal(
    JSON.parse(template[1]),
    '<section><div data-case="static" id="test" class="foo">Hello</div><button data-case="boolean">Click</button><div data-case="dynamic-attr"></div><div data-case="child">Text <!----> <span>Static</span></div><ul data-case="nested"><li><!----></li></ul></section>',
  )
  const paths = [
    ...result.code.matchAll(
      /\(__fictTemplatePathAvailable \? __fictTemplatePath : resolvePath\)\([^,]+,\s*(\[[\s\d,]*\]),\s*true\)/g,
    ),
  ].map(match => JSON.parse(match[1]))
  assert.deepEqual(paths, [[1], [2], [3], [3, 1], [4, 0], [4, 0, 0]])

  const compiled = await importCompiledModule(result.code, 'template-extractor')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const staticElement = container.querySelector('[data-case="static"]')
  const booleanElement = container.querySelector('[data-case="boolean"]')
  const dynamicElement = container.querySelector('[data-case="dynamic-attr"]')
  const childElement = container.querySelector('[data-case="child"]')
  const nestedElement = container.querySelector('[data-case="nested"] li')
  assert.equal(staticElement?.id, 'test')
  assert.equal(staticElement?.className, 'foo')
  assert.equal(staticElement?.textContent, 'Hello')
  assert.equal(booleanElement?.hasAttribute('disabled'), true)
  assert.equal(dynamicElement?.id, 'first')
  assert.equal(childElement?.textContent, 'Text Ada Static')
  assert.equal(childElement?.querySelector('span')?.textContent, 'Static')
  assert.equal(nestedElement?.textContent, 'one')

  compiled.api.update()
  await flushRuntime()
  assert.equal(dynamicElement?.id, 'second')
  assert.equal(childElement?.textContent, 'Text Grace Static')
  assert.equal(nestedElement?.textContent, 'two')

  dispose()
  container.remove()
})

test('authored JSX text follows standard tab and Unicode whitespace boundaries', async () => {
  const result = binding.transformSync({
    code: `
      import { render } from 'fict'

      function Child(props) {
        return <div data-case="component-surrogate" title={props.label}>{props.children}</div>
      }

      function App() {
        return (
          <section>
            <div data-case="tab">a\tb</div>
            <div data-case="entity-tab">a&#9;b</div>
            <div data-case="entity-newline">a&#10;  b</div>
            <div data-case="entity-line-space">a
              &#32;&#32;b
            </div>
            <div data-case="nbsp">
              \u00a0keep\u00a0
              next
            </div>
            <div data-case="separator">a\u2028b\u2029c</div>
            <div data-case="surrogate" title="&#xD800;">&#55296;</div>
            <Child label="&#55296;">&#xD800;</Child>
          </section>
        )
      }

      export const mount = container => render(() => <App />, container)
    `,
    filename: '/fixtures/jsx-authored-whitespace.tsx',
    moduleId: '/fixtures/jsx-authored-whitespace.tsx',
  })
  assert.deepEqual(result.diagnostics, [])

  const compiled = await importCompiledModule(result.code, 'jsx-authored-whitespace')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(container.querySelector('[data-case="tab"]')?.textContent, 'a b')
  assert.equal(container.querySelector('[data-case="entity-tab"]')?.textContent, 'a b')
  assert.equal(container.querySelector('[data-case="entity-newline"]')?.textContent, 'a b')
  assert.equal(container.querySelector('[data-case="entity-line-space"]')?.textContent, 'a b')
  assert.equal(container.querySelector('[data-case="nbsp"]')?.textContent, '\u00a0keep\u00a0 next')
  assert.equal(container.querySelector('[data-case="separator"]')?.textContent, 'a\u2028b\u2029c')
  for (const selector of ['[data-case="surrogate"]', '[data-case="component-surrogate"]']) {
    const element = container.querySelector(selector)
    assert.equal(element?.textContent, '\ud800')
    assert.equal(element?.getAttribute('title'), '\ud800')
    assert.equal(element?.textContent?.charCodeAt(0), 0xd800)
    assert.equal(element?.getAttribute('title')?.charCodeAt(0), 0xd800)
  }

  dispose()
  container.remove()
})

test('captured reactive alias writes fail closed before runtime', () => {
  const source = `
    import { $state } from 'fict'

    function App() {
      let count = $state(0)
      let alias = count

      function update() {
        alias = 2
      }

      return <button data-id="captured-alias" onClick={update}>{count}</button>
    }
  `
  const result = binding.transformSync({
    code: source,
    filename: '/fixtures/captured-alias-write.tsx',
    moduleId: '/fixtures/captured-alias-write.tsx',
    options: {
      strictGuarantee: false,
      warningLevels: { 'FICT-R-ALIAS-WRITE': 'off' },
    },
  })
  assert.equal(result.code, '')
  assert.deepEqual(
    result.diagnostics.map(({ code, guaranteeClass, severity }) => ({
      code,
      guaranteeClass,
      severity,
    })),
    [
      {
        code: 'FICT-R-ALIAS-WRITE',
        guaranteeClass: 'unsupported',
        severity: 'error',
      },
    ],
  )
  const diagnostic = result.diagnostics[0]
  assert.equal(source.slice(diagnostic.primarySpan.start, diagnostic.primarySpan.end), 'alias = 2')
})

test('projected reactive mutations preserve JavaScript evaluation semantics', async () => {
  const source = `
    import { $state, render } from 'fict'

    let readSnapshot = () => null

    function App() {
      const events = []
      const target = {
        assigned: 1,
        compound: 2,
        postfix: 4,
        prefix: 6,
        postdec: 8,
        predec: 10,
        removed: 11,
      }
      const state = $state({
        get nested() {
          events.push('root')
          return target
        },
      })
      const key = name => {
        events.push('key:' + name)
        return name
      }
      const rhs = (name, value) => {
        events.push('rhs:' + name)
        return value
      }

      function mutate() {
        const assigned = (state.nested.assigned = rhs('assigned', 3))
        const compound = (state.nested[key('compound')] += rhs('delta', 5))
        const postfix = state.nested[key('postfix')]++
        const prefix = ++state.nested[key('prefix')]
        const postdec = state.nested[key('postdec')]--
        const predec = --state.nested[key('predec')]
        const removed = delete state.nested[key('removed')]
        readSnapshot = () => ({
          events: [...events],
          results: { assigned, compound, postfix, prefix, postdec, predec, removed },
          target: { ...target },
        })
      }

      return <button data-id="projected-mutations" onClick={mutate}>mutate</button>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }

    export function read() {
      return readSnapshot()
    }
  `
  const compiled = await compileAndImport(source, 'projected-mutations', {
    options: { strictGuarantee: false },
    diagnosticCodes: [
      'FICT-M',
      'FICT-H',
      'FICT-M',
      'FICT-H',
      'FICT-M',
      'FICT-M',
      'FICT-H',
      'FICT-H',
      'FICT-M',
      'FICT-M',
      'FICT-H',
      'FICT-M',
      'FICT-H',
    ],
  })
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(compiled.read(), null)
  container.querySelector('[data-id="projected-mutations"]')?.click()
  await flushRuntime()
  assert.deepEqual(compiled.read(), {
    events: [
      'root',
      'rhs:assigned',
      'root',
      'key:compound',
      'rhs:delta',
      'root',
      'key:postfix',
      'root',
      'key:prefix',
      'root',
      'key:postdec',
      'root',
      'key:predec',
      'root',
      'key:removed',
    ],
    results: {
      assigned: 3,
      compound: 7,
      postfix: 4,
      prefix: 7,
      postdec: 8,
      predec: 9,
      removed: true,
    },
    target: {
      assigned: 3,
      compound: 7,
      postfix: 5,
      prefix: 7,
      postdec: 7,
      predec: 9,
    },
  })

  dispose()
  container.remove()
})

test('direct reactive updates preserve ToNumeric and prefix/postfix semantics', async () => {
  const result = binding.transformSync({
    code: `
      import { $state, render } from 'fict'

      let runCase = () => null

      function App() {
        let bigint = $state(1n)
        let bigintDown = $state(3n)
        let text = $state<any>('5')
        let prefix = $state<any>('5')
        let object = $state<any>({
          [Symbol.toPrimitive]() { return 8 },
        })

        runCase = () => {
          const bigintPrevious = bigint++
          const bigintDownNext = --bigintDown
          const textPrevious = text++
          const prefixNext = ++prefix
          const objectPrevious = object++
          return {
            bigintPrevious,
            bigintNext: bigint,
            bigintDownNext,
            bigintDownValue: bigintDown,
            textPrevious,
            textNext: text,
            prefixNext,
            prefixValue: prefix,
            objectPrevious,
            objectNext: object,
          }
        }
        return <span />
      }

      export const mount = container => render(() => <App />, container)
      export const run = () => runCase()
    `,
    filename: '/fixtures/reactive-update-to-numeric.tsx',
  })
  assert.deepEqual(result.diagnostics, [])
  assert.match(result.code, /__fict_value\+\+/)
  assert.match(result.code, /--__fict_value/)

  const compiled = await importCompiledModule(result.code, 'reactive-update-to-numeric')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.deepEqual(compiled.run(), {
    bigintPrevious: 1n,
    bigintNext: 2n,
    bigintDownNext: 2n,
    bigintDownValue: 2n,
    textPrevious: 5,
    textNext: 6,
    prefixNext: 6,
    prefixValue: 6,
    objectPrevious: 8,
    objectNext: 9,
  })

  dispose()
  container.remove()
})

test('projected assignment patterns rewrite dynamic reactive accessor roots', async () => {
  const source = `
    import { $state } from 'fict'
    import { __fictRender } from 'fict/internal'

    function Probe() {
      const items = $state([1, 2])
      const shuffled = [...items]
      const left = 0
      const right = 1
      ;[shuffled[left], shuffled[right]] = [shuffled[right], shuffled[left]]
      return [...shuffled]
    }

    export function probe() {
      return __fictRender({ slots: [], cursor: 0 }, Probe)
    }
  `
  const compiled = await compileAndImport(source, 'projected-pattern-mutations', {
    options: { strictGuarantee: true },
  })

  assert.deepEqual(readComponentResult(compiled.probe()), [2, 1])
})

test('reactive conditional returns preserve branch statements and local scope', async () => {
  const source = `
    import { $state, render } from 'fict'

    export const events = []
    globalThis.__fictMig004Hoisted = 'GLOBAL'
    let toggle = () => {}

    function App() {
      let show = $state(true)
      let count = $state(1)
      toggle = () => {
        show = !show
        count++
      }
      __fictMig004Hoisted = 'BEFORE'
      events.push('before:' + __fictMig004Hoisted)
      if (show) {
        {
          const label = count + 1
          var __fictMig004Hoisted = 'LOCAL'
          var { seed = 2, ...details } = { seed: 1, extra: 'REST' }
          var [first, ...tail] = [1, 2]
          var total = tail[0] + 1
          events.push(
            'on:' +
              __fictMig004Hoisted +
              ':' +
              seed +
              ':' +
              first +
              ':' +
              total +
              ':' +
              details.extra,
          )
          return (
            <p data-id="conditional-return">
              {label}:{seed}:{first}:{total}:{details.extra}
            </p>
          )
        }
      }
      const label = count + 10
      events.push(
        'off:' +
          typeof __fictMig004Hoisted +
          ':' +
          (__fictMig004Hoisted ?? 'local-undefined') +
          ':' +
          seed +
          ':' +
          first +
          ':' +
          total +
          ':' +
          details?.extra,
      )
      return <p data-id="conditional-return">{label}</p>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }

    export function update() {
      toggle()
    }

    export function globalValue() {
      return globalThis.__fictMig004Hoisted
    }
  `
  const compiled = await compileAndImport(source, 'conditional-return-statements')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(
    container.querySelector('[data-id="conditional-return"]')?.textContent,
    '2:1:1:3:REST',
  )
  assert.equal(compiled.globalValue(), 'GLOBAL')
  assert.deepEqual(compiled.events, ['before:BEFORE', 'on:LOCAL:1:1:3:REST'])

  compiled.update()
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="conditional-return"]')?.textContent, '12')
  assert.deepEqual(compiled.events, [
    'before:BEFORE',
    'on:LOCAL:1:1:3:REST',
    'off:string:LOCAL:undefined:undefined:undefined:undefined',
  ])

  compiled.update()
  await flushRuntime()
  assert.equal(
    container.querySelector('[data-id="conditional-return"]')?.textContent,
    '4:1:1:3:REST',
  )
  assert.deepEqual(compiled.events, [
    'before:BEFORE',
    'on:LOCAL:1:1:3:REST',
    'off:string:LOCAL:undefined:undefined:undefined:undefined',
    'on:LOCAL:1:1:3:REST',
  ])

  dispose()
  container.remove()
})

test('reactive switch assignments re-execute as one live region in strict builds', async () => {
  const source = `
    import { $state, render } from 'fict'

    let setMode = () => {}

    function App() {
      let mode = $state(0)
      setMode = value => { mode = value }
      let out

      switch (mode) {
        case 0:
          out = 'zero'
          break
        case 1:
          out = 'one'
          break
        default:
          out = 'many'
      }

      return <div data-id="control-region">{out}</div>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }

    export function update(value) {
      setMode(value)
    }
  `

  const compiled = await compileAndImport(source, 'control-flow-region')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const value = () => container.querySelector('[data-id="control-region"]')?.textContent
  assert.equal(value(), 'zero')
  for (const [mode, expected] of [
    [1, 'one'],
    [2, 'many'],
    [0, 'zero'],
  ]) {
    compiled.update(mode)
    await flushRuntime()
    assert.equal(value(), expected)
  }

  dispose()
  container.remove()
})

test('namespace VNode fallbacks keep control-flow region children live', async () => {
  const source = `
    import { $state, render } from 'fict'

    let increment = () => {}

    function Child() {
      let count = $state(0)
      let heading = 'none'
      if (count > 0) heading = 'many'
      increment = () => count++
      return <div data-id="region-namespace-fallback">{heading}</div>
    }

    function App() {
      return <svg><Child /></svg>
    }

    export const mount = container => render(() => <App />, container)
    export const advance = () => increment()
  `

  const transformed = binding.transformSync({
    code: source,
    filename: '/fixtures/region-namespace-fallback.tsx',
  })
  assert.deepEqual(transformed.diagnostics, [])
  assert.match(transformed.code, /children: __fictReactive\(\(\) => __fict_region\(\)\.heading\)/)

  const compiled = await importCompiledModule(transformed.code, 'region-namespace-fallback')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const value = () => container.querySelector('[data-id="region-namespace-fallback"]')?.textContent
  assert.equal(value(), 'none')
  compiled.advance()
  await flushRuntime()
  assert.equal(value(), 'many')

  dispose()
  container.remove()
})

test('reactive hook loop outputs re-execute through a live memo region', async () => {
  const source = `
    import { $state } from 'fict'
    import { __fictRender } from 'fict/internal'

    function useRun() {
      let n = $state(2)
      let out = ''
      let i = 0

      do {
        out += i
        i++
        if (i === 1) continue
      } while (i < n)

      return {
        set: next => { n = next },
        view: () => out,
      }
    }

    function Probe() {
      const result = useRun()
      const before = result.view()
      result.set(4)
      return [before, result.view()]
    }

    export function probe() {
      return __fictRender({ slots: [], cursor: 0 }, Probe)
    }
  `
  const compiled = await compileAndImport(source, 'reactive-hook-loop-region', {
    options: { strictGuarantee: false },
  })

  assert.deepEqual(readComponentResult(compiled.probe()), ['01', '0123'])
})

test('structured hook control-flow forms stay live as one region each', async () => {
  const source = `
    import { $state } from 'fict'
    import { __fictRender } from 'fict/internal'

    function useRegions() {
      let enabled = $state(false)
      let branch = 'off'
      if (enabled) branch = 'on'

      let mode = $state(0)
      let choice = 'zero'
      switch (mode) {
        case 1: choice = 'one'; break
      }

      let shape = $state({ a: 1 })
      let keys = ''
      const source = shape
      for (const key in source) keys += key

      let count = $state(2)
      let loop = ''
      let index = 0
      outer: while (index < count) {
        loop += index++
        if (index === 1) continue outer
      }

      return {
        update: () => {
          enabled = true
          mode = 1
          shape = { a: 1, b: 2 }
          count = 3
        },
        view: () => [branch, choice, keys, loop],
      }
    }

    function Probe() {
      const result = useRegions()
      const before = result.view()
      result.update()
      return [before, result.view()]
    }

    export function probe() {
      return __fictRender({ slots: [], cursor: 0 }, Probe)
    }
  `
  const compiled = await compileAndImport(source, 'reactive-hook-control-region-matrix', {
    options: { strictGuarantee: false },
  })

  assert.deepEqual(readComponentResult(compiled.probe()), [
    ['off', 'zero', 'a', '01'],
    ['on', 'one', 'ab', '012'],
  ])
})

test('inert reactive control flow stays diagnostic-free without claiming an emit capability', async () => {
  const source = `
    import { $state, render } from 'fict'

    export let update

    function App() {
      let mode = $state(0)
      update = value => { mode = value }

      if (mode) {
        'inert conditional'
      }
      switch (mode) {
        case 0:
          'inert zero'
          break
        default:
          'inert other'
      }

      return <p data-id="inert-control">{mode}</p>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }
  `
  const transformed = binding.transformSync({
    code: source,
    filename: '/fixtures/inert-reactive-control.tsx',
  })
  assert.deepEqual(transformed.diagnostics, [])
  assert.doesNotMatch(transformed.code, /createConditional|__fict_region/)

  const compiled = await importCompiledModule(transformed.code, 'inert-reactive-control')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const value = () => container.querySelector('[data-id="inert-control"]')?.textContent
  assert.equal(value(), '0')
  for (const mode of [1, 2, 0]) {
    compiled.update(mode)
    await flushRuntime()
    assert.equal(value(), String(mode))
  }

  dispose()
  container.remove()
})

test('reactive statement expressions re-execute through their declared effect capability', async () => {
  const source = `
    import { $state, render } from 'fict'

    export const events = []
    export let update

    function App() {
      let count = $state(0)
      update = value => { count = value }
      events.push('count:' + count)
      return <p data-id="statement-effect">{count}</p>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }
  `
  const transformed = binding.transformSync({
    code: source,
    filename: '/fixtures/reactive-statement-effect.tsx',
    options: { strictGuarantee: false },
  })
  // The pushed string concatenation is a primitive copy, not an escape.
  assert.deepEqual(
    transformed.diagnostics.map(({ code, severity }) => [code, severity]),
    [],
  )
  assert.match(transformed.code, /__fictUseEffect/)

  const compiled = await importCompiledModule(transformed.code, 'reactive-statement-effect')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.deepEqual(compiled.events, ['count:0'])
  compiled.update(2)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="statement-effect"]')?.textContent, '2')
  assert.deepEqual(compiled.events, ['count:0', 'count:2'])

  dispose()
  container.remove()
})

test('named function expression hooks use their public binding role', async () => {
  const source = `
    import { $state, render } from 'fict'

    const useNamed = function inner() {
      let count = $state(0)
      return typeof inner + ':' + count
    }

    function App() {
      return <p data-id="named-hook">{useNamed()}</p>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }
  `
  const compiled = await compileAndImport(source, 'named-function-expression-hook')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(container.querySelector('[data-id="named-hook"]')?.textContent, 'function:0')

  dispose()
  container.remove()
})

test('const-asserted hook tuples preserve live accessor identity', async () => {
  const source = `
    import { $state, render } from 'fict'

    let toggle = () => {}

    function useToggle() {
      let on = $state(false)
      toggle = () => { on = !on }
      return [on, toggle] as const
    }

    function App() {
      const tuple = useToggle()
      return <span data-id="const-hook">{tuple[0] ? 'on' : 'off'}</span>
    }

    export function mount(container) {
      return render(() => <App />, container)
    }

    export function update() {
      toggle()
    }
  `

  const compiled = await compileAndImport(source, 'const-asserted-hook-return')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const value = () => container.querySelector('[data-id="const-hook"]')?.textContent
  assert.equal(value(), 'off')
  compiled.update()
  await flushRuntime()
  assert.equal(value(), 'on')
  compiled.update()
  await flushRuntime()
  assert.equal(value(), 'off')

  dispose()
  container.remove()
})

test('runtime reactive creators preserve calls and enforce configurable R004', async () => {
  const compiled = await compileAndImport(
    `
      import { createMemo } from '@fictjs/runtime'
      export const memo = createMemo?.(() => 41)
      export const value = memo() + 1
    `,
    'runtime-optional-memo',
    { diagnosticCodes: ['FICT-M001'] },
  )
  assert.equal(compiled.value, 42)

  const source = `
    import { createEffect, createMemo } from '@fictjs/runtime'
    import { createSelector } from 'fict'
    export function setup(ready) {
      if (ready) createEffect(() => ready)
      if (ready) createMemo?.(() => ready)
      if (ready) createSelector(() => ready)
    }
  `
  const strict = binding.transformSync({
    code: source,
    filename: '/fixtures/runtime-reactive-control.ts',
    options: {},
  })
  assert.equal(strict.code, '')
  assert.equal(strict.diagnostics.filter(({ code }) => code === 'FICT-R004').length, 3)

  const fallback = binding.transformSync({
    code: source,
    filename: '/fixtures/runtime-reactive-control.ts',
    options: {
      strictGuarantee: false,
      warningLevels: { 'FICT-R004': 'warn' },
    },
  })
  assert.notEqual(fallback.code, '')
  const lifecycleWarnings = fallback.diagnostics.filter(({ code }) => code === 'FICT-R004')
  assert.equal(lifecycleWarnings.length, 3)
  assert.ok(lifecycleWarnings.every(({ severity }) => severity === 'warning'))

  const mutedOptions = {
    strictGuarantee: false,
    warningLevels: { 'FICT-R004': 'off' },
  }
  const muted = binding.transformSync({
    code: source,
    filename: '/fixtures/runtime-reactive-control.ts',
    options: mutedOptions,
  })
  assert.notEqual(muted.code, '')
  assert.equal(
    muted.diagnostics.some(({ code }) => code === 'FICT-R004'),
    false,
  )
  assert.equal(
    muted.diagnostics.some(({ code }) => code === 'FICT-M001'),
    true,
  )

  const analysis = binding.analyzeSync({
    code: source,
    filename: '/fixtures/runtime-reactive-control.ts',
    options: { compilerOptions: mutedOptions },
  })
  assert.equal(
    analysis.diagnostics.some(({ code }) => code === 'FICT-R004'),
    false,
  )
})

test('state method calls fail closed unless receiver mutation is ruled out', () => {
  const source = `
    import { $state, $store } from 'fict'
    export function App() {
      const map = $state(new Map())
      map.set('x', 1)
      map.get('x')
      const set = $state(new Set())
      set.add('x')
      set.has('x')
      const date = $state(new Date())
      date.setTime(0)
      date.getTime()
      const typed = $state(new Uint8Array(2))
      typed.set([1])
      typed.includes(1)
      const custom = $state({ touch() {}, get() {} })
      custom.touch()
      custom.get()
      const fn = $state(value => value)
      fn.call(null, 1)
      fn.apply(null, [2])
      fn.bind(null, 3)
      const store = $store({ values: new Map(), touch() {} })
      store.values.set('x', 1)
      store.touch()
      return map.get('x')
    }
  `
  const strict = binding.transformSync({
    code: source,
    filename: '/fixtures/state-method-policy.ts',
    options: {},
  })
  assert.equal(strict.code, '')
  // `custom.get()` has the name of a built-in method that only reads, which is a hint.
  const severities = ({ diagnostics }) =>
    diagnostics.filter(({ code }) => code === 'FICT-M').map(({ severity }) => severity)
  assert.deepEqual(severities(strict), [...Array(5).fill('error'), 'info'])

  const fallback = binding.transformSync({
    code: source,
    filename: '/fixtures/state-method-policy.ts',
    options: { strictGuarantee: false },
  })
  assert.notEqual(fallback.code, '')
  assert.deepEqual(severities(fallback), [...Array(5).fill('warning'), 'info'])
})

test('state provenance failures execute only through explicit fallback mode', async () => {
  const source = `
    import { $state, render } from 'fict'

    export function useRetained() {
      const retained = $state([{ done: false }])
      class Box {
        item = retained.at(0)
        mutate() { this.item.done = true }
      }
      const box = new Box()
      box.mutate()
      return retained[0].done
    }

    function useRest() {
      const rows = $state([{ done: false }, { done: false }])
      const [, ...rest] = rows
      const item = rest.at(0)
      item.done = true
      return rows[1].done
    }

    function useCrossFamily() {
      let collection = $state([{ done: false }])
      collection = new Map([['item', { done: false }]])
      const item = collection.get('item')
      item.done = true
      return item.done
    }

    function useClassBase() {
      const bases = $state([class Base { static marker = 'base' }])
      class Child extends bases.at(0) {}
      return Object.getPrototypeOf(Child).marker
    }

    function useComputedMethod() {
      const keys = $state(['run'])
      class Box { [keys.at(0)]() { return 'computed' } }
      return new Box().run()
    }

    function App({ flag }) {
      const branch = $state([{ done: false }, { done: false }])
      let branchItem
      if (flag) branchItem = branch.at(0)
      else branchItem = branch.at(1)
      branchItem.done = true

      const callback = $state([{ done: false }])
      callback.forEach(item => { item.done = true })

      const callbackReceiver = $state([{ done: false }])
      callbackReceiver.map((_item, _index, source) => {
        source[0].done = true
        return false
      })

      const chain = $state([{ done: false }])
      chain.map(item => item).at(0).done = true

      const retainedDone = useRetained()

      return <output data-id="state-provenance">{
        [
          branch[0].done,
          callback[0].done,
          callbackReceiver[0].done,
          chain[0].done,
          retainedDone,
          useRest(),
          useCrossFamily(),
          useClassBase(),
          useComputedMethod(),
        ].join(':')
      }</output>
    }

    export function mount(container) {
      return render(() => <App flag={true} />, container)
    }
  `

  const strict = binding.transformSync({
    code: source,
    filename: '/fixtures/state-provenance-runtime.tsx',
    options: { strictGuarantee: true },
  })
  assert.equal(strict.code, '')
  assert.ok(
    strict.diagnostics.some(
      ({ code, guaranteeClass, severity }) =>
        code === 'FICT-M' && guaranteeClass === 'fallback' && severity === 'error',
    ),
    JSON.stringify(strict.diagnostics, null, 2),
  )

  const fallback = binding.transformSync({
    code: source,
    filename: '/fixtures/state-provenance-runtime.tsx',
    moduleId: '/fixtures/state-provenance-runtime.tsx',
    options: { strictGuarantee: false },
  })
  assert.notEqual(fallback.code, '')
  // Every write is a finding of its own. Reads by a built-in name and escapes are hints.
  const provenanceDiagnostics = fallback.diagnostics
    .filter(({ code }) => ['FICT-M', 'FICT-R002'].includes(code))
    .map(({ code, guaranteeClass, severity }) => `${code} ${guaranteeClass} ${severity}`)
  assert.deepEqual(provenanceDiagnostics.sort(), [
    ...Array(2).fill('FICT-M advisory info'),
    ...Array(7).fill('FICT-M fallback warning'),
    ...Array(2).fill('FICT-R002 advisory info'),
  ])

  const compiled = await importCompiledModule(fallback.code, 'state-provenance-runtime')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.equal(
    container.querySelector('[data-id="state-provenance"]')?.textContent,
    'true:true:true:true:true:true:true:base:computed',
  )
  dispose()
  container.remove()
})

test('derived cycles fail closed even when strict guarantees are disabled', () => {
  const result = binding.transformSync({
    code: `
      import { $state } from 'fict'
      export function App() {
        let source = $state(0)
        const first = second + source
        const second = first + 1
        return <div>{first}{second}</div>
      }
    `,
    filename: '/fixtures/derived-cycle.tsx',
    options: {
      strictGuarantee: false,
      warningLevels: { 'FICT-R-CYCLE': 'off' },
    },
  })

  assert.equal(result.code, '')
  assert.deepEqual(
    result.diagnostics.map(({ code, guaranteeClass, severity }) => ({
      code,
      guaranteeClass,
      severity,
    })),
    [{ code: 'FICT-R-CYCLE', guaranteeClass: 'unsupported', severity: 'error' }],
  )
})

test('standard decorators fail closed before emitting unsupported syntax', () => {
  const result = binding.transformSync({
    code: `
      function sealed(value: unknown) { return value }
      @sealed
      export class Service {}
    `,
    filename: '/fixtures/standard-decorator.ts',
  })

  assert.equal(result.code, '')
  assert.deepEqual(
    result.diagnostics.map(({ code, help, severity }) => ({ code, help, severity })),
    [
      {
        code: 'FICT-TS-DECORATOR-STANDARD',
        help: 'lower standard decorators with a target-compatible transform, or remove them, before native Fict compilation',
        severity: 'error',
      },
    ],
  )
})

test('reserved compiler macros fail closed without direct Fict imports', () => {
  for (const [name, source, expectedCode] of [
    [
      'unbound',
      `export function App() { let value = $state(0); return value }`,
      'FICT-HIR-MACRO-UNBOUND',
    ],
    [
      'computed-namespace',
      `import * as Fict from 'fict'; export function App() { let value = Fict['$state'](0); return value }`,
      'FICT-HIR-MACRO-NAMESPACE',
    ],
  ]) {
    const result = binding.transformSync({
      code: source,
      filename: `/fixtures/${name}-macro.tsx`,
      options: { strictGuarantee: false },
    })
    assert.equal(result.code, '', name)
    assert.deepEqual(
      result.diagnostics.map(({ code, severity }) => ({ code, severity })),
      [{ code: expectedCode, severity: 'error' }],
      name,
    )
  }

  for (const [name, source] of [
    ['local', `function $state(value) { return value }; export const value = $state(1)`],
    ['other-module', `import { $state } from 'other'; export const value = $state(1)`],
    ['other-namespace', `import * as Other from 'other'; export const value = Other['$state'](1)`],
  ]) {
    const result = binding.transformSync({
      code: source,
      filename: `/fixtures/${name}-macro.ts`,
      options: { strictGuarantee: false },
    })
    assert.notEqual(result.code, '', name)
    assert.deepEqual(result.diagnostics, [], name)
  }
})

test('namespace $memo remains a reactive runtime accessor', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'
      import * as F from 'fict'

      let increment = () => {}

      function App() {
        let count = $state(1)
        const doubled = F.$memo(() => count * 2)
        increment = () => { count++ }
        return <button data-testid="value">{doubled}</button>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function advance() {
        increment()
      }
    `,
    'namespace-memo-runtime',
    { options: { strictGuarantee: false } },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(container.querySelector('[data-testid="value"]')?.textContent, '2')
  compiled.advance()
  await flushRuntime()
  assert.equal(container.querySelector('[data-testid="value"]')?.textContent, '4')

  dispose()
  container.remove()
})

test('same-module hook metadata protects structured reactive members', () => {
  const valid = binding.transformSync({
    code: `
      import { $memo, $state, $store } from 'fict'
      function useThing() {
        const count = $state(1)
        const doubled = $memo(() => count * 2)
        const state = $store({ value: 1 })
        return { count, doubled, state, plain: 1 }
      }
      export function App() {
        const thing = useThing()
        thing.count(2)
        thing.state.value = 2
        return [thing.count, thing.doubled, thing.state.value, thing.plain]
      }
    `,
    filename: '/fixtures/local-structured-hook-valid.tsx',
    options: { strictGuarantee: false },
  })
  assert.deepEqual(valid.diagnostics, [])
  assert.match(valid.code, /thing\.count\(2\)/)
  assert.doesNotMatch(valid.code, /thing\.count\(\)\(2\)/)
  assert.match(valid.code, /thing\.count\(\)/)
  assert.match(valid.code, /thing\.doubled\(\)/)
  assert.match(valid.code, /thing\.state\.value = 2/)

  for (const [name, mutation, expectedCode] of [
    ['memo-write', 'thing.doubled = 5', 'FICT-METADATA-READONLY'],
    ['memo-delete', 'delete thing.doubled', 'FICT-METADATA-READONLY'],
    ['signal-write', 'thing.count = 2', 'FICT-M'],
    ['store-replace', 'thing.state = { value: 2 }', 'FICT-METADATA-READONLY'],
  ]) {
    const result = binding.transformSync({
      code: `
        import { $memo, $state, $store } from 'fict'
        function useThing() {
          const count = $state(1)
          const doubled = $memo(() => count * 2)
          const state = $store({ value: 1 })
          return { count, doubled, state }
        }
        export function App() {
          const thing = useThing()
          ${mutation}
          return thing
        }
      `,
      filename: `/fixtures/local-structured-hook-${name}.tsx`,
      options: { strictGuarantee: false },
    })
    assert.equal(result.code, '', name)
    assert.ok(
      result.diagnostics.some(
        ({ code, severity }) => code === expectedCode && severity === 'error',
      ),
      `${name}: ${JSON.stringify(result.diagnostics)}`,
    )
  }
})

test('native metadata preserves prototype-named hooks across module boundaries', async () => {
  const dependencyRequest = {
    code: `
      import { $state } from 'fict'
      function useDirect() {
        const value = $state(1)
        return value
      }
      function useObject() {
        const value = $state(1)
        return { value }
      }
      function useArray() {
        const value = $state(1)
        return [value]
      }
      export {
        useDirect as "__proto__",
        useObject as "constructor",
        useArray as "toString",
      }
    `,
    filename: '/fixtures/prototype-hook-dependency.ts',
    moduleId: '/fixtures/prototype-hook-dependency.ts',
    options: { strictGuarantee: false },
  }

  for (const [name, transform] of [
    ['sync', request => binding.transformSync(request)],
    ['async', request => binding.transform(request)],
  ]) {
    const dependency = await transform(dependencyRequest)
    assert.deepEqual(dependency.diagnostics, [], name)
    assert.equal(Object.getPrototypeOf(dependency.moduleMetadata.hooks), Object.prototype, name)
    assert.deepEqual(
      dependency.moduleMetadata.hooks,
      {
        ['__proto__']: { directAccessor: 'signal' },
        constructor: { objectProps: { value: 'signal' } },
        toString: { arrayProps: { 0: 'signal' } },
      },
      name,
    )

    const consumer = await transform({
      code: `
        import {
          "__proto__" as useDirect,
          "constructor" as useObject,
          "toString" as useArray,
        } from './prototype-hook-dependency.js'
        export function App() {
          const direct = useDirect()
          const object = useObject()
          const array = useArray()
          return [direct, object.value, array[0]]
        }
      `,
      filename: '/fixtures/prototype-hook-consumer.ts',
      moduleId: '/fixtures/prototype-hook-consumer.ts',
      metadata: [
        {
          request: './prototype-hook-dependency.js',
          resolvedId: '/fixtures/prototype-hook-dependency.ts',
          status: 'resolved',
          metadata: dependency.moduleMetadata,
          fingerprint: 'sha256:prototype-hook-dependency',
        },
      ],
      options: { strictGuarantee: false },
    })
    assert.deepEqual(consumer.diagnostics, [], name)
    assert.match(consumer.code, /direct\(\)/, name)
    assert.match(consumer.code, /object\.value\(\)/, name)
    assert.match(consumer.code, /array\[0\]\(\)/, name)
  }
})

test('compile and analyze consume the same resolved metadata snapshot', () => {
  const code = `
    import { count, useCounter } from './dep.js'
    export function App() {
      const api = useCounter()
      return <div>{count}{api.count}</div>
    }
  `
  const metadata = [
    {
      request: './dep.js',
      resolvedId: '/fixtures/dep.js',
      status: 'resolved',
      metadata: {
        version: 1,
        exports: { count: 'signal' },
        hooks: { useCounter: { objectProps: { count: 'signal' } } },
      },
      fingerprint: 'sha256:dep',
    },
  ]
  const compilerOptions = { strictGuarantee: false }
  const compiled = binding.transformSync({
    code,
    filename: '/fixtures/metadata-consumer.tsx',
    metadata,
    options: compilerOptions,
  })
  const analyzed = binding.analyzeSync({
    code,
    filename: '/fixtures/metadata-consumer.tsx',
    metadata,
    options: { compilerOptions },
  })

  assert.deepEqual(compiled.diagnostics, [])
  assert.match(compiled.code, /count\(\)/)
  assert.match(compiled.code, /api\.count\(\)/)
  assert.deepEqual(analyzed.diagnostics, [])
  const app = analyzed.components.find(component => component.name === 'App')
  assert.ok(app)
  const dependencies = app.trace.flatMap(({ markers }) =>
    markers.flatMap(marker => marker.deps ?? []),
  )
  assert.ok(dependencies.includes('count'))
  assert.ok(dependencies.includes('api.count'))
})

test('semantic EmitIR identities preserve destructuring and authored export names', async () => {
  const destructured = await compileAndImport(
    `
      declare const ambient: number
      import { $state, render } from 'fict'

      let update = () => {}

      function App() {
        let state = $state({ count: 1, nested: { value: 2 } })
        let fallback = $state(0)
        const { count, nested: { value } } = state
        const source = {}
        const { snapshot = fallback } = source
        update = () => {
          state = { count: 3, nested: { value: 4 } }
          fallback = 5
        }
        return <p data-id="semantic-identity">{count}:{value}:{snapshot}</p>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function refresh() {
        update()
      }
    `,
    'semantic-identity-destructuring',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = destructured.mount(container)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="semantic-identity"]')?.textContent, '1:2:0')

  destructured.refresh()
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="semantic-identity"]')?.textContent, '3:4:0')
  dispose()
  container.remove()

  const exported = await compileAndImport(
    `
      import { createMemo } from '@fictjs/runtime'
      import { createSignal } from 'fict/advanced'
      const zero = createSignal(1)
      const decimal = createMemo(() => 2)
      export { zero as "0", decimal as "1.5", decimal as "00", decimal as named }
    `,
    'semantic-identity-exports',
    { diagnosticCodes: ['FICT-M001'] },
  )
  assert.equal(exported['0'](), 1)
  assert.equal(exported['1.5'](), 2)
  assert.equal(exported['00'](), 2)
  assert.equal(exported.named(), 2)

  for (const [name, source] of [
    [
      'conditional-store-destructuring',
      `
        import { $state, $store } from 'fict'
        export function App() {
          const show = $state(true)
          const store = $store({ n: 0 })
          if (show) {
            const { n } = store
            return <div>{n}</div>
          }
          return <div>OFF</div>
        }
      `,
    ],
    [
      'local-props-destructuring',
      `
        import { $effect } from 'fict'
        export function App(props) {
          const { count } = props
          $effect(() => console.log(props.count, count))
          return <div />
        }
      `,
    ],
    [
      'dangerous-export-aliases',
      `
        type Erased = { value: number }
        import { createMemo } from 'fict'
        const value = createMemo(() => 1)
        export { value as "__proto__", value as "constructor", value as "toString" }
      `,
    ],
  ]) {
    const result = binding.transformSync({
      code: source,
      filename: `/fixtures/${name}.tsx`,
      options: { strictGuarantee: false },
    })
    assert.notEqual(result.code, '', name)
    assert.deepEqual(
      result.diagnostics.filter(({ severity }) => severity === 'error'),
      [],
      name,
    )
    assert.equal(
      result.diagnostics.some(({ code }) => code.startsWith('FICT-OXC-EMIT-')),
      false,
      name,
    )
  }
})

test('derived values from destructured component props stay reactive', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      let update = () => {}

      function FunctionChild({ count }) {
        const doubled = count * 2
        return <b data-id="function-derived">{doubled}</b>
      }

      const ArrowChild = ({ count }) => {
        const tripled = count * 3
        return <i data-id="arrow-derived">{tripled}</i>
      }

      function App() {
        let count = $state(1)
        update = value => (count = value)
        return <main><FunctionChild count={count} /><ArrowChild count={count} /></main>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function refresh(value) {
        update(value)
      }
    `,
    'destructured-prop-derived',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="function-derived"]')?.textContent, '2')
  assert.equal(container.querySelector('[data-id="arrow-derived"]')?.textContent, '3')

  compiled.refresh(4)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="function-derived"]')?.textContent, '8')
  assert.equal(container.querySelector('[data-id="arrow-derived"]')?.textContent, '12')

  dispose()
  container.remove()
})

test('destructured prop defaults track current props and undefined transitions', async () => {
  const result = binding.transformSync({
    code: `
      import { $state, render } from 'fict'

      export let api

      function Child({ a, b = a * 2 }) {
        return <i data-id="prop-default">{b}</i>
      }

      function App() {
        let a = $state(5)
        let provided = $state(true)
        api = {
          setA: value => (a = value),
          setProvided: value => (provided = value),
        }
        return <Child a={a} b={provided ? 9 : undefined} />
      }

      export const mount = container => render(() => <App />, container)
    `,
    filename: '/fixtures/reactive-prop-default.tsx',
  })
  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /const __fictPropDefault/)

  const compiled = await importCompiledModule(result.code, 'reactive-prop-default')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  const text = () => container.querySelector('[data-id="prop-default"]')?.textContent

  await flushRuntime()
  assert.equal(text(), '9')

  compiled.api.setProvided(false)
  await flushRuntime()
  assert.equal(text(), '10')

  compiled.api.setA(10)
  await flushRuntime()
  assert.equal(text(), '20')

  compiled.api.setProvided(true)
  compiled.api.setA(20)
  await flushRuntime()
  assert.equal(text(), '9')

  compiled.api.setProvided(false)
  await flushRuntime()
  assert.equal(text(), '40')

  dispose()
  container.remove()
})

test('intrinsic children props become child content without leaking attributes', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export let api

      function App() {
        let text = $state('hello')
        api = { set: value => (text = value) }
        return (
          <section>
            <div data-id="static" children="static" />
            <div data-id="reactive" children={text} />
            <div data-id="array" children={['a', 'b']} />
            <div data-id="node" children={<span>node</span>} />
            <div data-id="conflict" children="ignored">explicit</div>
          </section>
        )
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    'intrinsic-children-props',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const staticElement = container.querySelector('[data-id="static"]')
  const reactiveElement = container.querySelector('[data-id="reactive"]')
  const arrayElement = container.querySelector('[data-id="array"]')
  const nodeElement = container.querySelector('[data-id="node"]')
  const conflictElement = container.querySelector('[data-id="conflict"]')

  assert.equal(staticElement?.textContent, 'static')
  assert.equal(reactiveElement?.textContent, 'hello')
  assert.equal(arrayElement?.textContent, 'ab')
  assert.equal(nodeElement?.querySelector('span')?.textContent, 'node')
  assert.equal(conflictElement?.textContent, 'explicit')
  for (const element of [
    staticElement,
    reactiveElement,
    arrayElement,
    nodeElement,
    conflictElement,
  ]) {
    assert.equal(element?.hasAttribute('children'), false)
  }

  compiled.api.set('updated')
  await flushRuntime()
  assert.equal(reactiveElement?.textContent, 'updated')

  dispose()
  container.remove()
})

test('shared derived destructuring evaluates its initializer once per revision', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export const evaluations = []
      let update = () => {}

      function makePair(value) {
        evaluations.push(value)
        return { first: value, second: value + 1 }
      }

      function App() {
        let value = $state(1)
        const { first, second } = makePair(value)
        update = next => (value = next)
        return <p data-id="shared-destructuring">{first}:{second}</p>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function refresh(value) {
        update(value)
      }
    `,
    'shared-derived-destructuring',
    {
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-S002'],
    },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="shared-destructuring"]')?.textContent, '1:2')
  assert.deepEqual(compiled.evaluations, [1])

  compiled.refresh(4)
  await flushRuntime()
  assert.equal(container.querySelector('[data-id="shared-destructuring"]')?.textContent, '4:5')
  assert.deepEqual(compiled.evaluations, [1, 4])

  dispose()
  container.remove()
})

test('raw-text and RCDATA expressions bind literal textContent', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export let api

      function App() {
        let show = $state(true)
        let css = $state('body { color: red; }')
        let draft = $state('hello')
        let color = $state('red')
        let enabled = $state(false)
        api = {
          hide: () => (show = false),
          setCss: value => (css = value),
          setDraft: value => (draft = value),
          updateMixed: value => {
            enabled = true
            color = value
          },
        }
        return (
          <section>
            <script type="application/json" data-id="script">{show && <span>code</span>}</script>
            <style data-id="style">{css}</style>
            <textarea data-id="textarea">{draft}</textarea>
            <title data-id="title">{show && <span>title</span>}</title>
            <script
              type="application/json"
              data-id="children-prop"
              children={show && <span>child</span>}
            />
            <style data-id="mixed">{'.a > .b '}{enabled && 'display:block; '}{'{'}{' color: '}{color}{null}{undefined}{false}{' }'}</style>
          </section>
        )
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    'raw-text-content',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const script = container.querySelector('[data-id="script"]')
  const style = container.querySelector('[data-id="style"]')
  const textarea = container.querySelector('[data-id="textarea"]')
  const title = container.querySelector('[data-id="title"]')
  const childrenProp = container.querySelector('[data-id="children-prop"]')
  const mixed = container.querySelector('[data-id="mixed"]')
  for (const element of [script, style, textarea, title, childrenProp, mixed]) {
    assert.equal(element?.textContent.includes('fict:slot'), false)
    assert.equal(element?.textContent.includes('<!---->'), false)
  }
  assert.equal(childrenProp?.hasAttribute('children'), false)
  assert.equal(script?.textContent, '[object HTMLSpanElement]')
  assert.equal(style?.textContent, 'body { color: red; }')
  assert.equal(textarea?.textContent, 'hello')
  assert.equal(textarea?.value, 'hello')
  assert.equal(title?.textContent, '[object HTMLSpanElement]')
  assert.equal(childrenProp?.textContent, '[object HTMLSpanElement]')
  assert.equal(mixed?.textContent, '.a > .b { color: red }')
  assert.equal(mixed?.textContent.includes('&gt;'), false)

  compiled.api.setCss('body { color: blue; }')
  compiled.api.setDraft('updated')
  compiled.api.updateMixed('blue')
  await flushRuntime()
  assert.equal(style?.textContent, 'body { color: blue; }')
  assert.equal(textarea?.textContent, 'updated')
  assert.equal(textarea?.value, 'updated')
  assert.equal(mixed?.textContent, '.a > .b display:block; { color: blue }')

  compiled.api.hide()
  await flushRuntime()
  assert.equal(script?.textContent, '')
  assert.equal(title?.textContent, '')
  assert.equal(childrenProp?.textContent, '')

  dispose()
  container.remove()
})

test('static component spreads copy enumerable own properties only', async () => {
  const compiled = await compileAndImport(
    `
      import { render } from 'fict'

      function Child(props) {
        return (
          <div
            data-id={props.id}
            data-has-secret={'secret' in props ? 'yes' : 'no'}
            data-keys={Object.keys(props).join(',')}
          >
            {String(props.secret)}
          </div>
        )
      }

      function App() {
        const prototype = { secret: 'inherited' }
        const source = Object.create(prototype)
        source.visible = 'own'
        const onlySource = Object.create(prototype)
        onlySource.id = 'only'
        onlySource.visible = 'own'
        const hidden = { id: 'hidden', visible: 'own' }
        Object.defineProperty(hidden, 'secret', { value: 'non-enumerable', enumerable: false })
        return (
          <section>
            <Child {...onlySource} />
            <Child {...hidden} />
            <Child {...source} id="single" />
            <Child id="merged" {...source} other="named" />
          </section>
        )
      }

      export function mount(container) {
        return render(() => <App />, container)
      }
    `,
    'component-spread-own-properties',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const only = container.querySelector('[data-id="only"]')
  const hidden = container.querySelector('[data-id="hidden"]')
  const single = container.querySelector('[data-id="single"]')
  const merged = container.querySelector('[data-id="merged"]')
  assert.equal(only?.getAttribute('data-has-secret'), 'no')
  assert.equal(only?.getAttribute('data-keys'), 'id,visible')
  assert.equal(only?.textContent, 'undefined')
  assert.equal(hidden?.getAttribute('data-has-secret'), 'no')
  assert.equal(hidden?.getAttribute('data-keys'), 'id,visible')
  assert.equal(hidden?.textContent, 'undefined')
  assert.equal(single?.getAttribute('data-has-secret'), 'no')
  assert.equal(single?.getAttribute('data-keys'), 'visible,id')
  assert.equal(single?.textContent, 'undefined')
  assert.equal(merged?.getAttribute('data-has-secret'), 'no')
  assert.equal(merged?.getAttribute('data-keys'), 'id,visible,other')
  assert.equal(merged?.textContent, 'undefined')

  dispose()
  container.remove()
})

test('dynamic annotation-xml children use the final live encoding namespace', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'
      import { createElement } from 'fict/internal'

      export const evaluations = []
      let updateToken = () => {}

      function makeDom(id) {
        return createElement({ type: 'mi', props: { 'data-id': id, children: id } })
      }

      function Token({ id }) {
        let label = $state(id)
        updateToken = value => (label = value)
        return <mi data-id={id} data-label={label}>{label}</mi>
      }

      function App() {
        const htmlEncoding = 'text/html'
        const mathEncoding = 'application/xml'
        const htmlAttrs = { encoding: htmlEncoding }
        const mathAttrs = { encoding: mathEncoding }
        const beforeMath = { encoding: mathEncoding }
        const show = true
        const items = ['list']
        return (
          <math>
            <annotation-xml {...beforeMath} encoding={htmlEncoding}>
              <mi data-id="html-static">static</mi>
              {makeDom('html-direct')}
              {show ? makeDom('html-conditional') : null}
              {items.map(item => makeDom('html-' + item))}
              <><mi data-id="html-fragment">fragment</mi></>
              <Token id="html-component" />
            </annotation-xml>
            <annotation-xml
              encoding={(evaluations.push('dynamic-static:first'), htmlEncoding)}
              EnCoDiNg="application/xml"
            >
              <mi data-id="dynamic-static" />
            </annotation-xml>
            <annotation-xml
              encoding="application/xml"
              ENCODING={(evaluations.push('static-dynamic:last'), htmlEncoding)}
            >
              <mi data-id="static-dynamic" />
            </annotation-xml>
            <annotation-xml
              encoding={(evaluations.push('dynamic-dynamic:first'), mathEncoding)}
              ENCODING={(evaluations.push('dynamic-dynamic:last'), htmlEncoding)}
            >
              <mi data-id="dynamic-dynamic" />
            </annotation-xml>
            <annotation-xml encoding="application/xml" {...htmlAttrs}>
              <mi data-id="spread-last" />
            </annotation-xml>
            <annotation-xml {...htmlAttrs} EnCoDiNg="application/xml">
              <mi data-id="explicit-last" />
            </annotation-xml>
            <annotation-xml {...mathAttrs} EnCoDiNg={htmlEncoding}>
              <mi data-id="dynamic-after-spread" />
            </annotation-xml>
          </math>
        )
      }

      export function mount(container) {
        evaluations.length = 0
        return render(() => <App />, container)
      }

      export function update(value) {
        updateToken(value)
      }
    `,
    'dynamic-annotation-namespace',
    {
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-J003', 'FICT-J003', 'FICT-J003', 'FICT-J003'],
    },
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const htmlNamespace = 'http://www.w3.org/1999/xhtml'
  const mathNamespace = 'http://www.w3.org/1998/Math/MathML'
  for (const id of [
    'html-static',
    'html-direct',
    'html-conditional',
    'html-list',
    'html-fragment',
    'html-component',
  ]) {
    assert.equal(container.querySelector(`[data-id="${id}"]`)?.namespaceURI, htmlNamespace, id)
  }
  for (const [id, encoding, namespace] of [
    ['dynamic-static', 'application/xml', mathNamespace],
    ['static-dynamic', 'text/html', htmlNamespace],
    ['dynamic-dynamic', 'text/html', htmlNamespace],
    ['spread-last', 'text/html', htmlNamespace],
    ['explicit-last', 'application/xml', mathNamespace],
    ['dynamic-after-spread', 'text/html', htmlNamespace],
  ]) {
    const child = container.querySelector(`[data-id="${id}"]`)
    assert.equal(child?.parentElement?.getAttribute('encoding'), encoding, `${id} encoding`)
    assert.equal(child?.namespaceURI, namespace, `${id} namespace`)
  }
  assert.deepEqual(compiled.evaluations, [
    'dynamic-static:first',
    'static-dynamic:last',
    'dynamic-dynamic:first',
    'dynamic-dynamic:last',
  ])
  const component = container.querySelector('[data-id="html-component"]')
  assert.equal(component?.getAttribute('data-label'), 'html-component')
  assert.equal(component?.textContent, 'html-component')
  compiled.update('updated')
  await flushRuntime()
  assert.equal(component?.getAttribute('data-label'), 'updated')
  assert.equal(component?.textContent, 'updated')

  dispose()
  container.remove()
})

test('native binding reports the Rust-only compiler protocol', () => {
  const info = binding.nativeCompilerInfo()
  assert.equal(info.backend, 'rust')
  assert.equal(info.compilerProtocolVersion, 1)
  assert.equal(info.metadataSchemaVersion, 3)
  assert.equal(info.oxcVersion, '0.139.0')
  assert.equal(info.compilerCapabilityManifestVersion, capabilityManifest.schemaVersion)
  assert.equal(info.compilerCapabilityManifestDigest, capabilityManifestDigest)
  assert.equal(info.compilerCapabilityPackageVersion, capabilityManifest.packageVersion)
})

test('native pipeline follows the authored runtime helper package family', () => {
  const cases = [
    [
      'fict-only',
      `import { $state } from 'fict'; export function App() { let value = $state(0); return <div>{value}</div> }`,
      'fict/internal',
    ],
    [
      'runtime-only',
      `import { render } from '@fictjs/runtime'; export function mount(node) { return render(() => <div />, node) }`,
      '@fictjs/runtime/internal',
    ],
    [
      'mixed',
      `import { $state } from 'fict'; import { render } from '@fictjs/runtime'; export function App() { let value = $state(0); return <div>{value}</div> }`,
      'fict/internal',
    ],
    ['default', `export function App() { return <div /> }`, 'fict/internal'],
    [
      'runtime-side-effect',
      `import '@fictjs/runtime/advanced'; export function App() { return <div /> }`,
      '@fictjs/runtime/internal',
    ],
  ]

  for (const [name, code, expected] of cases) {
    const result = binding.transformSync({
      code,
      filename: `/fixtures/runtime-family-${name}.tsx`,
      options: { strictGuarantee: false },
    })
    assert.deepEqual(result.diagnostics, [], name)
    assert.match(result.code, new RegExp(`from ["']${expected}["']`), name)
    const rejected = expected === 'fict/internal' ? '@fictjs/runtime/internal' : 'fict/internal'
    assert.doesNotMatch(result.code, new RegExp(`from ["']${rejected}["']`), name)
  }
})

test('program compiler-disable preserves authored Fict syntax and wins over enable', () => {
  const result = binding.transformSync({
    code: `
      'use fict-compiler'
      'use fict-compiler-disable'
      import { $state } from 'fict'
      export enum Color { Red = 1 }
      export function App() {
        const count = $state(0)
        return <div>{count}</div>
      }
    `,
    filename: '/fixtures/compiler-disabled.tsx',
  })

  assert.deepEqual(result.diagnostics, [])
  assert.match(result.code.trimStart(), /^['"]use fict-compiler['"];/)
  assert.match(result.code, /['"]use fict-compiler-disable['"];/)
  assert.match(result.code, /\$state\(0\)/)
  assert.match(result.code, /<div>\{count\}<\/div>/)
  assert.match(result.code, /export let Color/)
  assert.doesNotMatch(result.code, /__fict|template\(/)
  assert.deepEqual(result.moduleMetadata, { exports: {}, version: 1 })
})

test('fict-ignore suppressions apply before compile and analyze escalation', () => {
  const code = `
    import { $memo } from 'fict' // fict-ignore FICT-R006
    // fict-ignore-next-line FICT-M\u2028    const value = $memo(() => { console.log('side') })
  `
  const compilerOptions = {
    strictGuarantee: false,
    warningsAsErrors: true,
  }
  const compiled = binding.transformSync({
    code,
    filename: '/fixtures/suppressed.ts',
    options: compilerOptions,
  })
  assert.notEqual(compiled.code, '')
  assert.equal(
    compiled.diagnostics.some(({ code: diagnosticCode }) => diagnosticCode === 'FICT-M003'),
    false,
  )

  const analyzed = binding.analyzeSync({
    code,
    filename: '/fixtures/suppressed.ts',
    options: { compilerOptions },
    integrationDiagnostics: [
      {
        code: 'FICT-R006',
        severity: 'warning',
        message: 'integration warning',
        primarySpan: { start: code.indexOf('import'), end: code.indexOf('import') },
        secondaryLabels: [],
        help: null,
        notes: [],
        guaranteeClass: 'advisory',
      },
    ],
  })
  assert.equal(
    analyzed.diagnostics.some(({ code: diagnosticCode }) => diagnosticCode === 'FICT-M003'),
    false,
  )
  assert.equal(
    analyzed.diagnostics.some(({ code: diagnosticCode }) => diagnosticCode === 'FICT-R006'),
    false,
  )

  const integration = binding.transformSync({
    code: `export const value = 1 // fict-ignore FICT-R006`,
    filename: '/fixtures/suppressed-integration.js',
    options: compilerOptions,
    integrationDiagnostics: [
      {
        code: 'FICT-R006',
        severity: 'warning',
        message: 'integration warning',
        primarySpan: { start: 0, end: 0 },
        secondaryLabels: [],
        help: null,
        notes: [],
        guaranteeClass: 'advisory',
      },
    ],
  })
  assert.notEqual(integration.code, '')
  assert.deepEqual(integration.diagnostics, [])
})

test('analysis indexes every ECMAScript line terminator with UTF-16 columns', () => {
  const code =
    "import { $state } from 'fict';\r" +
    'export function useCounter() {\u2028' +
    '  let count = $state(0);\u2029' +
    '  return count;\r\n' +
    '}'
  const analyzed = binding.analyzeSync({
    code,
    filename: '/fixtures/mixed-lines.ts',
  })
  assert.deepEqual(analyzed.diagnostics, [])
  const hook = analyzed.components.find(component => component.name === 'useCounter')
  assert.ok(hook)
  assert.equal(hook.endLine, 5)
  assert.ok(
    hook.trace.some(
      trace =>
        trace.line === 3 &&
        trace.markers.some(marker => marker.label === 'Signal initialization runs once'),
    ),
  )

  const broken = binding.analyzeSync({
    code: "const emoji = '😀';\rconst ok = 1;\u2028export const =",
    filename: '/fixtures/mixed-lines-broken.ts',
  })
  assert.equal(broken.diagnostics[0]?.line, 3)
  assert.ok(broken.diagnostics[0]?.column > 1)
})

test('analysis labels component, hook, and reactive-scope execution accurately', () => {
  const analyzed = binding.analyzeSync({
    code: `
      import { $state } from 'fict'
      export function App() {
        const count = $state(0)
        return <div>{count}</div>
      }
      export function useCounter() {
        const count = $state(0)
        return count
      }
      renderHook(() => {
        const count = $state(0)
        return count
      })
    `,
    filename: '/fixtures/analysis-function-kinds.tsx',
    options: { compilerOptions: { reactiveScopes: ['renderHook'] } },
  })
  assert.deepEqual(analyzed.diagnostics, [])

  const setupLabels = component =>
    component.trace.flatMap(({ markers }) => markers.map(marker => marker.label))
  const app = analyzed.components.find(component => component.name === 'App')
  const hook = analyzed.components.find(component => component.name === 'useCounter')
  assert.ok(app)
  assert.ok(hook)
  assert.ok(setupLabels(app).includes('Component setup runs on mount'))
  assert.ok(setupLabels(hook).includes('Hook body runs when called'))
  assert.ok(
    analyzed.components.some(component =>
      setupLabels(component).includes('Reactive scope callback runs when invoked'),
    ),
  )
})

test('module no-memo policy reaches top-level and nested lowering', () => {
  const result = binding.transformSync({
    code: `
      'use no memo'
      import { $state } from 'fict'
      export function App() {
        let count = $state(1)
        const doubled = count * 2
        const renderNested = () => {
          const tripled = count * 3
          return <span>{tripled}</span>
        }
        return <div>{doubled}{renderNested()}</div>
      }
    `,
    filename: '/fixtures/module-no-memo.tsx',
  })

  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /__fictUseMemo/)
  assert.match(result.code, /\(\) => count\(\) \* 2/)
  assert.match(result.code, /const renderNested = \(\) => \{\s*const tripled = count\(\) \* 3/)
})

test('dev compiler mode labels authored reactive creations for DevTools', () => {
  const source = `
    import { $effect, $memo, $state } from 'fict'

    export function App() {
      let count = $state(1)
      const doubled = $memo(() => count * 2)
      $effect(() => console.log(doubled))
      return <div>{doubled}</div>
    }
  `
  const development = binding.transformSync({
    code: source,
    filename: '/fixtures/dev-option.tsx',
    options: { dev: true },
  })
  assert.deepEqual(development.diagnostics, [])
  assert.equal(development.code.match(/devToolsSource/g)?.length, 3)
  assert.match(development.code, /devToolsSource:\s*"\/fixtures\/dev-option\.tsx:5:\d+"/)
  assert.match(development.code, /devToolsSource:\s*"\/fixtures\/dev-option\.tsx:6:\d+"/)
  assert.match(development.code, /devToolsSource:\s*"\/fixtures\/dev-option\.tsx:7:\d+"/)

  const production = binding.transformSync({
    code: source,
    filename: '/fixtures/dev-option.tsx',
    options: { dev: false },
  })
  assert.deepEqual(production.diagnostics, [])
  assert.doesNotMatch(production.code, /devToolsSource/)
})

test('lazyConditional false fails closed without a conditional-return capability', () => {
  const source = `
    import { $state } from 'fict'
    export function App() {
      const count = $state(0)
      if (count > 10) return <Big />
      return <Small />
    }
  `
  const enabled = binding.transformSync({
    code: source,
    filename: '/fixtures/lazy-conditional.tsx',
  })
  assert.deepEqual(enabled.diagnostics, [])
  assert.match(enabled.code, /createConditional\(\(\) => count\(\) > 10/)

  const disabled = binding.transformSync({
    code: source,
    filename: '/fixtures/lazy-conditional.tsx',
    options: { lazyConditional: false },
  })
  assert.equal(disabled.code, '')
  assert.deepEqual(
    disabled.diagnostics.map(({ code, severity }) => [code, severity]),
    [['FICT-R006', 'error']],
  )

  const fallback = binding.transformSync({
    code: source,
    filename: '/fixtures/lazy-conditional.tsx',
    options: { lazyConditional: false, strictGuarantee: false },
  })
  assert.deepEqual(
    fallback.diagnostics.map(({ code, severity }) => [code, severity]),
    [['FICT-R006', 'warning']],
  )
  assert.doesNotMatch(fallback.code, /createConditional/)
  assert.match(fallback.code, /if \(count\(\) > 10\)/)
})

test('else-if chains and switch returns rerender reactively', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      let setElseIf = () => {}
      let setSwitch = () => {}

      function ElseIfApp() {
        let mode = $state(0)
        setElseIf = value => (mode = value)
        if (mode === 0) return <p data-id="else-if">zero</p>
        else if (mode === 1) return <p data-id="else-if">one</p>
        else return <p data-id="else-if">many</p>
      }

      function SwitchApp() {
        let mode = $state(0)
        setSwitch = value => (mode = value)
        switch (mode) {
          case 0: return <p data-id="switch">zero</p>
          case 1: return <p data-id="switch">one</p>
          default: return <p data-id="switch">many</p>
        }
      }

      function App() {
        return <main><ElseIfApp /><SwitchApp /></main>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function refresh(value) {
        setElseIf(value)
        setSwitch(value)
      }
    `,
    'compound-conditional-returns',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  for (const [mode, expected] of [
    [0, 'zero'],
    [1, 'one'],
    [2, 'many'],
    [0, 'zero'],
  ]) {
    compiled.refresh(mode)
    await flushRuntime()
    assert.equal(container.querySelector('[data-id="else-if"]')?.textContent, expected)
    assert.equal(container.querySelector('[data-id="switch"]')?.textContent, expected)
  }

  dispose()
  container.remove()
})

test('conditional-return capability covers nested and sequential branch spans', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export const nestedEvents = []
      let setNested = () => {}
      let setSequential = () => {}

      function NestedApp() {
        let mode = $state(0)
        setNested = value => (mode = value)
        if (mode >= 2) {
          if (mode % 2 === 0) nestedEvents.push('even')
          else nestedEvents.push('odd')
          return <p data-id="nested-coverage">high:{mode}</p>
        }
        nestedEvents.push('low')
        return <p data-id="nested-coverage">low:{mode}</p>
      }

      function SequentialApp() {
        let mode = $state(0)
        setSequential = value => (mode = value)
        if (mode === 0) return <p data-id="sequential-coverage">zero</p>
        if (mode === 1) return <p data-id="sequential-coverage">one</p>
        return <p data-id="sequential-coverage">many</p>
      }

      function App() {
        return <main><NestedApp /><SequentialApp /></main>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function refresh(value) {
        setNested(value)
        setSequential(value)
      }
    `,
    'conditional-return-capability-coverage',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.equal(container.querySelector('[data-id="nested-coverage"]')?.textContent, 'low:0')
  assert.equal(container.querySelector('[data-id="sequential-coverage"]')?.textContent, 'zero')
  assert.deepEqual(compiled.nestedEvents, ['low'])

  for (const [mode, nested, sequential] of [
    [2, 'high:2', 'many'],
    [3, 'high:3', 'many'],
    [1, 'low:1', 'one'],
    [0, 'low:0', 'zero'],
  ]) {
    compiled.refresh(mode)
    await flushRuntime()
    assert.equal(container.querySelector('[data-id="nested-coverage"]')?.textContent, nested)
    assert.equal(
      container.querySelector('[data-id="sequential-coverage"]')?.textContent,
      sequential,
    )
  }
  assert.deepEqual(compiled.nestedEvents, ['low', 'even', 'odd', 'low', 'low'])

  dispose()
  container.remove()
})

test('nullish conditional returns mount and dispose reactive branches', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      let setNull = () => {}
      let setUndefined = () => {}
      let setBare = () => {}
      let setVoid = () => {}
      let setExpression = () => {}

      function NullApp() {
        let visible = $state(false)
        setNull = value => (visible = value)
        if (!visible) return null
        return <p data-id="null-return">null branch</p>
      }

      function UndefinedApp() {
        let visible = $state(false)
        setUndefined = value => (visible = value)
        if (!visible) return undefined
        return <p data-id="undefined-return">undefined branch</p>
      }

      function BareApp() {
        let visible = $state(false)
        setBare = value => (visible = value)
        if (!visible) return
        return <p data-id="bare-return">bare branch</p>
      }

      function VoidApp() {
        let visible = $state(false)
        setVoid = value => (visible = value)
        if (!visible) return void 0
        return <p data-id="void-return">void branch</p>
      }

      function ExpressionApp() {
        let visible = $state(false)
        setExpression = value => (visible = value)
        return visible ? <p data-id="expression-return">expression branch</p> : null
      }

      function App() {
        return <main><NullApp /><UndefinedApp /><BareApp /><VoidApp /><ExpressionApp /></main>
      }

      export function mount(container) {
        return render(() => <App />, container)
      }

      export function update(value) {
        setNull(value)
        setUndefined(value)
        setBare(value)
        setVoid(value)
        setExpression(value)
      }
    `,
    'nullish-conditional-returns',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const ids = ['null-return', 'undefined-return', 'bare-return', 'void-return', 'expression-return']
  for (const id of ids) assert.equal(container.querySelector(`[data-id="${id}"]`), null)

  compiled.update(true)
  await flushRuntime()
  const first = ids.map(id => container.querySelector(`[data-id="${id}"]`))
  assert.deepEqual(
    first.map(node => node?.textContent),
    ['null branch', 'undefined branch', 'bare branch', 'void branch', 'expression branch'],
  )

  compiled.update(false)
  await flushRuntime()
  assert.deepEqual(
    first.map(node => node?.isConnected),
    [false, false, false, false, false],
  )
  for (const id of ids) assert.equal(container.querySelector(`[data-id="${id}"]`), null)

  compiled.update(true)
  await flushRuntime()
  const second = ids.map(id => container.querySelector(`[data-id="${id}"]`))
  assert.deepEqual(
    second.map((node, index) => node !== first[index]),
    [true, true, true, true, true],
  )

  dispose()
  container.remove()
})

test('stable conditional branches keep nested VNode values reactive', async () => {
  const compiled = await compileAndImport(
    `
      import { $state, render } from 'fict'

      export let api

      function Frame({ children }) {
        return <section data-id="frame">{children}</section>
      }

      function Modal() {
        let visible = $state(true)
        let closing = $state(false)
        let title = $state('A')
        let body = $state('one')
        api = {
          setClosing: value => (closing = value),
          setTitle: value => (title = value),
          setBody: value => (body = value),
        }

        if (!visible && !closing) return null
        return (
          <Frame>
            <article data-id="modal" className={closing ? 'closing' : ''}>
              <h2>{title}</h2>
              <main>{body}</main>
            </article>
          </Frame>
        )
      }

      export function mount(container) {
        return render(() => <Modal />, container)
      }
    `,
    'stable-conditional-nested-vnode',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  const frame = container.querySelector('[data-id="frame"]')
  const modal = container.querySelector('[data-id="modal"]')
  assert.equal(modal?.querySelector('h2')?.textContent, 'A')
  assert.equal(modal?.querySelector('main')?.textContent, 'one')
  assert.equal(modal?.className, '')

  compiled.api.setTitle('B')
  compiled.api.setBody('two')
  compiled.api.setClosing(true)
  await flushRuntime()

  assert.equal(container.querySelector('[data-id="frame"]'), frame)
  assert.equal(container.querySelector('[data-id="modal"]'), modal)
  assert.equal(modal?.querySelector('h2')?.textContent, 'B')
  assert.equal(modal?.querySelector('main')?.textContent, 'two')
  assert.equal(modal?.className, 'closing')

  dispose()
  container.remove()
})

test('getterCache controls safe repeated synchronous accessor reads', async () => {
  const source = `
    import { $memo, $state } from 'fict'
    export function useGetterCache() {
      const count = $state(1)
      const doubled = $memo(() => count * 2)
      const repeated = (__cached_count_0) => [count, count, count, __cached_count_0]
      const functionRepeated = function () { return [count, count, count] }
      const memoRepeated = () => [doubled, doubled, doubled]
      const segmented = () => [count, count, count, touch(), count, count, count]
      const branch = (ok) => ok ? count + count : 0
      const asynchronous = async () => count + count
      const generated = function* () { return count + count }
      const written = () => { count = 2; return count + count }
      return {
        repeated, functionRepeated, memoRepeated, segmented, branch,
        asynchronous, generated, written
      }
    }
  `
  const enabled = binding.transformSync({
    code: source,
    filename: '/fixtures/getter-cache.ts',
  })
  assert.deepEqual(enabled.diagnostics, [])
  const cacheName = enabled.code.match(/let (__cached_count_\d+);/)?.[1]
  assert.equal(cacheName, '__cached_count_1')
  assert.match(enabled.code, new RegExp(`${cacheName} = count\\(\\)`))
  assert.match(enabled.code, /let __cached_count_2;/)
  assert.match(enabled.code, /let __cached_count_3;/)
  assert.equal(enabled.code.match(/let __cached_count_/g)?.length, 3)
  assert.equal(enabled.code.match(/= count\(\)/g)?.length, 4)
  assert.doesNotMatch(enabled.code, /__cached_doubled_/)

  const disabled = binding.transformSync({
    code: source,
    filename: '/fixtures/getter-cache.ts',
    options: { getterCache: false },
  })
  assert.deepEqual(disabled.diagnostics, [])
  assert.doesNotMatch(disabled.code, /let __cached_count_/)

  const runtime = await compileAndImport(
    `
      import { $state, render } from 'fict'
      let runCase = () => ''
      function App() {
        let count = $state(1)
        const touch = () => { count = 2; return 'touch' }
        runCase = () => count + ':' + count + ':' + touch() + ':' + count + ':' + count
        return <span />
      }
      export const mount = container => render(() => <App />, container)
      export const run = () => runCase()
    `,
    'getter-cache-runtime',
  )
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = runtime.mount(container)
  await flushRuntime()
  assert.equal(runtime.run(), '1:1:touch:2:2')
  dispose()
  container.remove()
})

test('getterCache does not reuse reads assigned inside optional chains', async () => {
  const source = `
    import { $state, render } from 'fict'

    let runCase = () => ''
    let table

    function App() {
      let index = $state(7)
      runCase = () => {
        const view = [index, table?.[index], index]
        return 'third=' + String(view[2])
      }
      return <span />
    }

    export const mount = container => render(() => <App />, container)
    export const run = () => runCase()
  `
  const result = binding.transformSync({
    code: source,
    filename: '/fixtures/getter-cache-optional-chain.tsx',
  })
  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /table\?\.\[__cached_index_\d+ = index\(\)\]/)

  const compiled = await importCompiledModule(result.code, 'getter-cache-optional-chain')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.equal(compiled.run(), 'third=7')
  dispose()
  container.remove()
})

test('getterCache does not reuse reads assigned inside optional calls', async () => {
  const result = binding.transformSync({
    code: `
      import { $state, render } from 'fict'

      let runCase = () => ''
      let callback

      function App() {
        let count = $state(11)
        runCase = () => {
          const called = [count, callback?.(count), count]
          return 'third=' + String(called[2])
        }
        return <span />
      }

      export const mount = container => render(() => <App />, container)
      export const run = () => runCase()
    `,
    filename: '/fixtures/getter-cache-optional-call.tsx',
    options: { strictGuarantee: false },
  })
  // count is never assigned, so the optional call receives a primitive copy.
  assert.deepEqual(
    result.diagnostics.map(diagnostic => [diagnostic.code, diagnostic.severity]),
    [],
  )
  assert.doesNotMatch(result.code, /callback\?\.\(__cached_count_\d+ = count\(\)\)/)

  const compiled = await importCompiledModule(result.code, 'getter-cache-optional-call')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()
  assert.equal(compiled.run(), 'third=11')
  dispose()
  container.remove()
})

test('getterCache only materializes cache writes that have a later reuse', () => {
  const result = binding.transformSync({
    code: `
      import { $state } from 'fict'
      function App() {
        const count = $state(0)
        const touch = () => 0
        const two = () => [count, count]
        const mixed = () => [count, count, count, touch(), count, count]
        const nestedDeclaration = () => {
          function read() { return [count, count, count] }
          return read
        }
        return [two, mixed, nestedDeclaration]
      }
    `,
    filename: '/fixtures/getter-cache-consumed-writes.tsx',
  })

  assert.deepEqual(result.diagnostics, [])
  assert.equal(result.code.match(/let __cached_count_/g)?.length, 1)
  assert.equal(result.code.match(/__cached_count_\d+ = count\(\)/g)?.length, 1)
  assert.match(result.code, /const two = \(\) => \[count\(\), count\(\)\];/)
  assert.match(result.code, /touch\(\),\s+count\(\),\s+count\(\)/)
  assert.match(
    result.code,
    /function read\(\) \{\s+return \[\s+count\(\),\s+count\(\),\s+count\(\)\s+\];/,
  )
})

test('getterCache isolates class evaluation and deferred instance fields', async () => {
  const source = `
    import { $state, render } from 'fict'

    let runDeclaration = () => []
    let runExpression = () => []
    let runComplex = () => []
    let bumpComplex = () => {}
    const classInputs = {
      get key() {
        bumpComplex()
        return 'value'
      },
    }

    function App() {
      let declarationCount = $state(0)
      const bumpDeclaration = () => { declarationCount = declarationCount + 1 }
      runDeclaration = () => {
        const first = declarationCount
        const second = declarationCount
        class Snapshot {
          value = declarationCount
          read() { return declarationCount + declarationCount + declarationCount }
        }
        bumpDeclaration()
        const snapshot = new Snapshot()
        return [first, second, snapshot.value, snapshot.read()]
      }

      let expressionCount = $state(0)
      const bumpExpression = () => { expressionCount = expressionCount + 1 }
      runExpression = () => {
        const first = expressionCount
        const second = expressionCount
        const Snapshot = class { value = expressionCount }
        bumpExpression()
        return [first, second, new Snapshot().value]
      }

      let complexCount = $state(0)
      bumpComplex = () => { complexCount = complexCount + 1 }
      runComplex = () => {
        const first = complexCount
        const second = complexCount
        class Complex {
          [classInputs.key] = complexCount
          static snapshot = complexCount
          read() { return complexCount + complexCount + complexCount }
        }
        const afterFirst = complexCount
        const afterSecond = complexCount
        const instance = new Complex()
        return [
          first,
          second,
          Complex.snapshot,
          afterFirst,
          afterSecond,
          instance.value,
          instance.read(),
        ]
      }

      return <span />
    }

    export const mount = container => render(() => <App />, container)
    export const declaration = () => runDeclaration()
    export const expression = () => runExpression()
    export const complex = () => runComplex()
  `
  const result = binding.transformSync({
    code: source,
    filename: '/fixtures/getter-cache-class.tsx',
    moduleId: '/fixtures/getter-cache-class.tsx',
  })
  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /value = __cached_(?:declaration|expression|complex)Count_/)
  assert.doesNotMatch(result.code, /__cached_declarationCount_/)
  assert.doesNotMatch(result.code, /__cached_complexCount_/)

  const compiled = await importCompiledModule(result.code, 'getter-cache-class')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.deepEqual(compiled.declaration(), [0, 0, 1, 3])
  assert.deepEqual(compiled.expression(), [0, 0, 1])
  assert.deepEqual(compiled.complex(), [0, 0, 1, 1, 1, 1, 3])

  dispose()
  container.remove()

  const heritageResult = binding.transformSync({
    code: `
      import { $state, render } from 'fict'

      let runCase = () => []
      let bump = () => {}
      const inputs = {
        get Base() {
          bump()
          return class {}
        },
      }

      function App() {
        let count = $state(0)
        bump = () => { count = count + 1 }
        runCase = () => {
          const first = count
          const second = count
          class Derived extends inputs.Base {
            value = count
            static snapshot = count
          }
          return [first, second, Derived.snapshot, new Derived().value]
        }
        return <span />
      }

      export const mount = container => render(() => <App />, container)
      export const run = () => runCase()
    `,
    filename: '/fixtures/getter-cache-class-heritage.tsx',
    moduleId: '/fixtures/getter-cache-class-heritage.tsx',
  })
  assert.deepEqual(
    heritageResult.diagnostics.map(diagnostic => [diagnostic.code, diagnostic.severity]),
    [['FICT-R002', 'info']],
  )
  assert.doesNotMatch(heritageResult.code, /(?:value|snapshot) = __cached_count_/)

  const heritage = await importCompiledModule(heritageResult.code, 'getter-cache-class-heritage')
  const heritageContainer = document.createElement('div')
  document.body.append(heritageContainer)
  const disposeHeritage = heritage.mount(heritageContainer)
  await flushRuntime()
  assert.deepEqual(heritage.run(), [0, 0, 1, 1])
  disposeHeritage()
  heritageContainer.remove()
})

test('getterCache stops at implicit user-code execution boundaries', async () => {
  const source = `
    import { $state, render } from 'fict'

    let runAll = () => []
    let bump = () => {}
    const propertySource = { get value() { bump(); return 0 } }
    const coercer = { [Symbol.toPrimitive]() { bump(); return 0 } }
    const iterable = {
      [Symbol.iterator]() {
        bump()
        return [0][Symbol.iterator]()
      },
    }
    const spreadSource = { get value() { bump(); return 0 } }
    const defaultSource = { get value() { bump(); return undefined } }

    function App() {
      let count = $state(0)
      bump = () => { count = count + 1 }

      const propertyCase = () => {
        const first = count
        const second = count
        const touched = propertySource.value
        const third = count
        return [first, second, touched, third]
      }
      const binaryCase = () => {
        const first = count
        const second = count
        const converted = coercer + 0
        const third = count
        return [first, second, converted, third]
      }
      const templateCase = () => {
        const first = count
        const second = count
        const text = \`\${coercer}\${count}\`
        return [first, second, text]
      }
      const arraySpreadCase = () => {
        const first = count
        const second = count
        const values = [...iterable, count]
        return [first, second, values]
      }
      const objectSpreadCase = () => {
        const first = count
        const second = count
        const values = { ...spreadSource, count }
        return [first, second, values.count]
      }
      const destructureCase = () => {
        const first = count
        const second = count
        const { value = count } = defaultSource
        return [first, second, value]
      }

      runAll = () => [
        propertyCase(),
        binaryCase(),
        templateCase(),
        arraySpreadCase(),
        objectSpreadCase(),
        destructureCase(),
      ]
      return <span />
    }

    export const mount = container => render(() => <App />, container)
    export const run = () => runAll()
  `
  const result = binding.transformSync({
    code: source,
    filename: '/fixtures/getter-cache-implicit-effects.tsx',
    moduleId: '/fixtures/getter-cache-implicit-effects.tsx',
  })
  assert.deepEqual(result.diagnostics, [])
  assert.doesNotMatch(result.code, /const third = __cached_count_\d+;/)

  const compiled = await importCompiledModule(result.code, 'getter-cache-implicit-effects')
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = compiled.mount(container)
  await flushRuntime()

  assert.deepEqual(compiled.run(), [
    [0, 0, 0, 1],
    [1, 1, 0, 2],
    [2, 2, '03'],
    [3, 3, [0, 4]],
    [4, 4, 5],
    [5, 5, 6],
  ])

  dispose()
  container.remove()
})

test('compiler-generated names do not capture authored free identifiers', async () => {
  const runtime = await compileAndImport(
    `
      import { $state } from 'fict'

      export const helperType = typeof __fictUseSignal
      export const contextType = typeof __fictCtx
      export const templateType = typeof __fict_tmpl0
      export const cacheType = typeof __cached_count_0
      export const readMissingHelper = () => __fictUseSignal

      export function App() {
        let count = $state(0)
        return <button>{count + count}</button>
      }
    `,
    'generated-name-hygiene',
  )

  assert.equal(runtime.helperType, 'undefined')
  assert.equal(runtime.contextType, 'undefined')
  assert.equal(runtime.templateType, 'undefined')
  assert.equal(runtime.cacheType, 'undefined')
  assert.throws(runtime.readMissingHelper, ReferenceError)
})

test('every runtime helper and compiler temporary family preserves authored free identifiers', async () => {
  const runtimeHelpers = [...new Set(runtimeAbi.helpers.map(helper => helper.preferredLocal))]
  assert.equal(runtimeHelpers.length, runtimeAbi.helpers.length)
  const temporaryProbes = [
    '__cached_count_0',
    '__fictCtx',
    '__fictPropDefault',
    '__fictPropObject',
    '__fictProps',
    '__fictPropsParam',
    '__fict_await_0',
    '__fict_component0',
    '__fict_cond0',
    '__fict_cond_return',
    '__fict_dep_0',
    '__fict_destructure_0',
    '__fict_e0',
    '__fict_jsx0',
    '__fict_key',
    '__fict_list0',
    '__fict_meta_App',
    '__fict_node0',
    '__fict_r0',
    '__fict_region',
    '__fict_tmpl0',
    '__fict_v0',
    '__handler',
    '__result',
    '__scopeProps',
    'el',
    'event',
    'scopeId',
  ]
  const authoredNames = [...new Set([...runtimeHelpers, ...temporaryProbes])]
  const source = `
    import { $state } from 'fict'

    export const freeTypes = () => [${authoredNames.map(name => `typeof ${name}`).join(',')}]
    export const freeReads = [${authoredNames.map(name => `() => ${name}`).join(',')}]

    export function App({ label = 'count' }) {
      let count = $state(0)
      return <button title={label} onClick={() => count++}>{count + count}</button>
    }
  `
  const runtime = await compileAndImport(source, 'generated-name-hygiene-matrix')

  assert.deepEqual(
    runtime.freeTypes(),
    authoredNames.map(() => 'undefined'),
  )
  for (const [index, read] of runtime.freeReads.entries()) {
    assert.throws(read, ReferenceError, authoredNames[index])
  }

  const previewNames = [
    '__fict_dep_0',
    '__fict_e0',
    '__fict_meta_App',
    '__fict_r0',
    '__handler',
    '__result',
    '__scopeProps',
    'el',
    'event',
    'scopeId',
  ]
  const preview = binding.transformSync({
    code: `
      import { $state } from 'fict'
      import { invoke } from './dependency'
      export const previewTypes = [${previewNames.map(name => `typeof ${name}`).join(',')}]
      export function App({ label }) {
        let count = $state(0)
        return <button onClick$={() => {
          invoke(count)
          return [label, ${previewNames.map(name => `typeof ${name}`).join(',')}]
        }}>{count}</button>
      }
    `,
    filename: '/fixtures/generated-name-hygiene-preview.tsx',
    moduleId: '/fixtures/generated-name-hygiene-preview.tsx',
    publicModuleId: 'fict:test:generated-name-hygiene-preview',
    options: {
      preview: { resumable: true, autoExtractHandlers: false },
      strictGuarantee: false,
    },
  })
  assert.equal(
    preview.diagnostics.some(diagnostic => diagnostic.severity === 'error'),
    false,
    JSON.stringify(preview.diagnostics, null, 2),
  )
  for (const name of previewNames) assert.match(preview.code, new RegExp(`typeof ${name}\\b`))
  assert.match(preview.code, /export \{ invoke as __fict_dep_1 \}/)
  assert.match(preview.code, /export const __fict_r1\b/)
  assert.match(preview.code, /const __fict_meta_App_1\b/)
  assert.equal(preview.artifacts.length, 1)
  assert.equal(preview.artifacts[0].handler.sourceExportName, '__fict_e1')
  const artifact = preview.artifacts[0].code
  assert.match(artifact, /export default \(scopeId_1, event_1, el_1\)/)
  assert.match(artifact, /const __scopeProps_1\b/)
  assert.match(artifact, /const __handler_1\b/)
  assert.match(artifact, /const __result_1\b/)
  for (const name of previewNames) assert.match(artifact, new RegExp(`typeof ${name}\\b`))
})

test('optimizeLevel full folds proven expressions and preserves JavaScript coercion', async () => {
  const source = `
    export function probe(x, check) {
      const a = 2 + 3
      const b = a + 0
      return [b, true && x, - -x, x + 0, x * 0, check() ? 7 : 7, 0 === -0]
    }

    export function negativeZero() {
      const direct = -0
      const propagated = direct
      const product = 0 * -1
      const positive = -0 + 0
      return [
        Object.is(direct, -0),
        Object.is(propagated, -0),
        1 / propagated,
        Object.is(product, -0),
        Object.is(positive, -0),
      ]
    }

    export function coerce(value) {
      return - -value
    }

    export function shorthand() {
      const value = 2 + 3
      return { value }
    }

    export function shadowedUndefined(undefined) {
      return undefined ?? 9
    }

    export function branchEffects(select) {
      const log = []
      const left = () => { log.push('left'); return 1 }
      const right = () => { log.push('right'); return 1 }
      const value = select ? (left(), 7) : (right(), 7)
      return [value, log.join(',')]
    }

    export function switchTdz(which) {
      switch (which) {
        case 0:
          const local = 5
          return local
        case 1:
          try { return local } catch (error) { return error instanceof ReferenceError }
      }
    }
  `
  const safe = binding.transformSync({
    code: source,
    filename: '/fixtures/optimize-full.ts',
    options: { optimizeLevel: 'safe' },
  })
  assert.deepEqual(safe.diagnostics, [])
  assert.match(safe.code, /const a = 2 \+ 3/)
  assert.match(safe.code, /true && x/)
  assert.match(safe.code, /- -x/)

  const full = binding.transformSync({
    code: source,
    filename: '/fixtures/optimize-full.ts',
    options: { optimizeLevel: 'full' },
  })
  assert.deepEqual(full.diagnostics, [])
  assert.match(full.code, /const a = 5/)
  assert.match(full.code, /const b = 5/)
  assert.match(full.code, /check\(\), 7/)
  assert.match(full.code, /x \+ 0/)
  assert.match(full.code, /x \* 0/)
  assert.doesNotMatch(full.code, /true && x/)
  assert.match(full.code, /- -x/)
  assert.match(full.code, /return \{\s*value\s*\}/)
  assert.match(full.code, /return undefined \?\? 9/)
  assert.match(full.code, /select \? \(left\(\), 7\) : \(right\(\), 7\)/)
  assert.match(full.code, /case 1:[\s\S]*return local/)

  const disabled = binding.transformSync({
    code: source,
    filename: '/fixtures/optimize-full-disabled.ts',
    options: { optimize: false, optimizeLevel: 'full' },
  })
  assert.deepEqual(disabled.diagnostics, [])
  assert.match(disabled.code, /const a = 2 \+ 3/)

  const runtime = await compileAndImport(source, 'optimize-full-runtime', {
    options: { optimizeLevel: 'full' },
  })
  let checks = 0
  assert.deepEqual(
    runtime.probe(4, () => (++checks, false)),
    [5, 4, 4, 4, 0, 7, true],
  )
  assert.equal(checks, 1)
  assert.equal(runtime.coerce('4'), 4)
  assert.equal(typeof runtime.coerce('4'), 'number')
  assert.equal(runtime.coerce(true), 1)
  assert.equal(runtime.coerce(null), 0)
  assert.equal(runtime.coerce(1n), 1n)
  assert.throws(() => runtime.coerce(Symbol('value')), TypeError)
  let coercions = 0
  const coercible = {
    valueOf() {
      coercions++
      return 3
    },
  }
  assert.equal(runtime.coerce(coercible), 3)
  assert.equal(coercions, 1)
  const coercionError = new Error('coercion failed')
  assert.throws(
    () =>
      runtime.coerce({
        valueOf() {
          throw coercionError
        },
      }),
    error => error === coercionError,
  )
  assert.deepEqual(runtime.negativeZero(), [true, true, -Infinity, true, false])
  assert.deepEqual(runtime.shorthand(), { value: 5 })
  assert.equal(runtime.shadowedUndefined(3), 3)
  assert.deepEqual(runtime.branchEffects(true), [7, 'left'])
  assert.deepEqual(runtime.branchEffects(false), [7, 'right'])
  assert.equal(runtime.switchTdz(0), 5)
  assert.equal(runtime.switchTdz(1), true)

  const dynamicScope = binding.transformSync({
    code: `
      let result
      const value = 1
      with ({ value: 2, undefined: 3 }) {
        result = [value, undefined ?? 9]
      }
    `,
    filename: '/fixtures/optimize-full-with.js',
    moduleKind: 'script',
    options: { optimizeLevel: 'full' },
  })
  assert.deepEqual(dynamicScope.diagnostics, [])
  assert.match(dynamicScope.code, /result = \[\s*value,\s*undefined \?\? 9\s*\]/)
  assert.deepEqual(new Function(`${dynamicScope.code}\nreturn result`)(), [2, 3])
})

test('use pure drives DCE and CSE while preserving mutation and coercion barriers', async () => {
  const source = `
    "use pure"

    export function probe() {
      const log = []
      const object = { value: 1 }
      const read = argument => {
        log.push(object.value)
        return object.value + (argument ?? 0)
      }
      const first = read()
      const second = read()
      object.value = 99
      const third = read()
      let written = 0
      const preserved = read(written = 7)
      return [first, second, third, preserved, written, log]
    }

    export function aliasBarrier() {
      const object = { value: 1 }
      const alias = object
      const before = object.value
      alias.value = 3
      const after = object.value
      return [before, after]
    }

    export function destructuringBarrier() {
      const object = { value: 1 }
      const source = {
        get value() {
          object.value = 5
          return 0
        },
      }
      const before = object.value
      const { value } = source
      const after = object.value
      return [before, value, after]
    }

    export function coercionBarrier() {
      const value = {
        toString() {
          throw new Error('coerced')
        },
      }
      const unused = String(value)
      return 1
    }

    export function spreadBarrier() {
      const source = {
        get value() {
          throw new Error('spread getter')
        },
      }
      const unused = { ...source }
      return 1
    }
  `
  const transformed = binding.transformSync({
    code: source,
    filename: '/fixtures/function-pure-runtime.js',
  })
  assert.deepEqual(transformed.diagnostics, [])
  assert.equal(transformed.code.match(/read\(\)/g)?.length, 2)
  assert.match(transformed.code, /const second = first/)
  assert.match(transformed.code, /const preserved = read\(written = 7\)/)

  const disabled = binding.transformSync({
    code: source,
    filename: '/fixtures/function-pure-runtime-disabled.js',
    options: { optimize: false },
  })
  assert.deepEqual(disabled.diagnostics, [])
  assert.equal(disabled.code.match(/read\(\)/g)?.length, 3)

  const runtime = await compileAndImport(source, 'function-pure-runtime')
  assert.deepEqual(runtime.probe(), [1, 1, 99, 106, 7, [1, 99, 99]])
  assert.deepEqual(runtime.aliasBarrier(), [1, 3])
  assert.deepEqual(runtime.destructuringBarrier(), [1, 0, 5])
  assert.throws(() => runtime.coercionBarrier(), /coerced/)
  assert.throws(() => runtime.spreadBarrier(), /spread getter/)

  const memo = binding.transformSync({
    code: `
      import { $memo } from 'fict'
      export function probe() {
        "use pure"
        const unused = $memo(() => 1)
        return 1
      }
    `,
    filename: '/fixtures/function-pure-memo.js',
  })
  assert.deepEqual(
    memo.diagnostics.map(diagnostic => diagnostic.code),
    ['FICT-M001'],
  )
  assert.doesNotMatch(memo.code, /__fictUse(?:Memo|Context)/)
  assert.doesNotMatch(memo.code, /fict\/internal/)

  const effect = binding.transformSync({
    code: `
      import { createEffect } from '@fictjs/runtime'
      export function probe() {
        "use pure"
        const unused = createEffect(() => 1)
        return 1
      }
    `,
    filename: '/fixtures/function-pure-effect.js',
  })
  assert.deepEqual(
    effect.diagnostics.map(diagnostic => diagnostic.code),
    ['FICT-E001'],
  )
  assert.match(effect.code, /createEffect\(\(\) => 1\)/)
})

test('configured reactive scopes accept member, optional member, and global hosts', () => {
  const result = binding.transformSync({
    code: `
      import { $state } from 'fict'
      import * as utils from './host.js'

      utils.renderHook(() => {
        const member = $state(1)
        return member
      })
      utils?.renderHook(() => {
        const optional = $state(2)
        return optional
      })
      globalRenderHook(() => {
        const global = $state(3)
        return global
      })
    `,
    filename: '/fixtures/configured-reactive-scopes.js',
    options: { reactiveScopes: ['renderHook', 'globalRenderHook'] },
  })
  assert.deepEqual(result.diagnostics, [])
  assert.match(result.code, /utils\.renderHook\(\(\) =>/)
  assert.match(result.code, /utils\?\.renderHook\(\(\) =>/)
  assert.match(result.code, /globalRenderHook\(\(\) =>/)
  assert.equal(result.code.match(/__fictUseSignal\(/g)?.length, 3)
})

test('native binding honors derived memo inline policy', () => {
  const source = `
    import { $state } from 'fict'
    export function Counter() {
      let count = $state(2)
      const doubled = count * 2
      return doubled
    }
  `
  const transform = (code, inlineDerivedMemos) =>
    binding.transformSync({
      code,
      filename: '/fixtures/inline-derived.ts',
      options: { inlineDerivedMemos },
    })

  const enabled = transform(source, true)
  assert.deepEqual(enabled.diagnostics, [])
  assert.match(enabled.code, /return __fictReactive\(\(\) => count\(\) \* 2\)/)
  assert.doesNotMatch(enabled.code, /__fictUseMemo/)

  const disabled = transform(source, false)
  assert.deepEqual(disabled.diagnostics, [])
  assert.match(disabled.code, /const doubled = __fictUseMemo/)
  assert.match(disabled.code, /return __fictReactive\(\(\) => doubled\(\)\)/)

  const generated = transform(source.replaceAll('doubled', '__doubled'), false)
  assert.deepEqual(generated.diagnostics, [])
  assert.match(generated.code, /return __fictReactive\(\(\) => count\(\) \* 2\)/)
  assert.doesNotMatch(generated.code, /__fictUseMemo/)
})

test('authored JSX awaits resolve before synchronous fine-grained DOM bindings', async () => {
  const source = `
    export const calls = []
    let referenced

    async function resolveValue(kind, value) {
      calls.push(kind)
      await Promise.resolve()
      return value
    }

    export async function renderNode() {
      const node = <div
        title={await resolveValue('attribute', 'resolved title')}
        {...await resolveValue('spread', { 'data-spread': 'resolved spread' })}
        ref={await resolveValue('ref', element => { referenced = element })}
      >{await resolveValue('child', 'resolved child')}</div>
      return { node, referenced }
    }

    export async function renderConditional(flag) {
      return <section>{flag
        ? await resolveValue('consequent', 'yes')
        : await resolveValue('alternate', 'no')}</section>
    }

    export async function renderAwaitedCondition(flag) {
      return <section>{(await resolveValue('condition', flag)) ? 'yes' : 'no'}</section>
    }
  `

  for (const moduleKind of ['module', 'unambiguous']) {
    const runtime = await compileAndImport(source, `jsx-await-${moduleKind}`, {
      moduleKind,
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-J003'],
    })
    const { node, referenced } = await runtime.renderNode()

    assert.equal(node.getAttribute('title'), 'resolved title')
    assert.equal(node.getAttribute('data-spread'), 'resolved spread')
    assert.equal(node.textContent, 'resolved child')
    assert.equal(referenced, node)
    assert.deepEqual(runtime.calls, ['attribute', 'spread', 'ref', 'child'])

    runtime.calls.length = 0
    const consequent = await runtime.renderConditional(true)
    await flushRuntime()
    assert.equal(consequent.textContent, 'yes')
    assert.deepEqual(runtime.calls, ['consequent'])
    runtime.calls.length = 0
    const alternate = await runtime.renderConditional(false)
    await flushRuntime()
    assert.equal(alternate.textContent, 'no')
    assert.deepEqual(runtime.calls, ['alternate'])
    runtime.calls.length = 0
    const awaitedCondition = await runtime.renderAwaitedCondition(true)
    await flushRuntime()
    assert.equal(awaitedCondition.textContent, 'yes')
    assert.deepEqual(runtime.calls, ['condition'])
  }

  const topLevelSource = `
    export const calls = []
    export let referenced

    async function resolveValue(kind, value) {
      calls.push(kind)
      await Promise.resolve()
      return value
    }

    export const node = <div
      title={await resolveValue('attribute', 'top-level title')}
      {...await resolveValue('spread', { 'data-spread': 'top-level spread' })}
      ref={await resolveValue('ref', element => { referenced = element })}
    >{await resolveValue('child', 'top-level child')}</div>
  `

  for (const moduleKind of ['module', 'unambiguous']) {
    const runtime = await compileAndImport(topLevelSource, `jsx-await-top-level-${moduleKind}`, {
      moduleKind,
      options: { strictGuarantee: false },
      diagnosticCodes: ['FICT-J003'],
    })

    assert.equal(runtime.node.getAttribute('title'), 'top-level title')
    assert.equal(runtime.node.getAttribute('data-spread'), 'top-level spread')
    assert.equal(runtime.node.textContent, 'top-level child')
    assert.equal(runtime.referenced, runtime.node)
    assert.deepEqual(runtime.calls, ['attribute', 'spread', 'ref', 'child'])
  }
})
