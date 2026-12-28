#!/usr/bin/env node

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { chromium } from '@playwright/test'

import fict from '../packages/vite-plugin/dist/index.js'

const repo = path.resolve(import.meta.dirname, '..')
const fromPlugin = createRequire(path.join(repo, 'packages/vite-plugin/package.json'))
const { createServer, createLogger, version } = await import(
  pathToFileURL(fromPlugin.resolve('vite')).href
)
const nativeCompilerPath = path.resolve(
  process.env.FICT_COMPILER_NATIVE_PATH ??
    path.join(repo, 'target/release/fict_compiler_napi.node'),
)
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-tsx-hmr-')))
const formPath = path.join(root, 'Form.tsx')
// Preloads receive a filesystem path. The browser encodes this URL on its own.
const hintPath = path.join(root, '提示 Hint.tsx')
const hint = `
  export const Hint = () => <small id="hint">Search here</small>
  export function Heading() { return <h1>Filters</h1> }
`
const framePath = path.join(root, 'Frame.tsx')
const appPath = path.join(root, 'app.tsx')
const form = `
  import { $state, $effect, $memo, onCleanup, onMount } from 'fict'
  export default function Form(this: void, props: { id: string }) {
    let count = $state(0)
    let draft = $state('seed')
    const label = $memo(() => count * 2)
    const bump = () => { count += 1 }
    onMount(() => {
      window.receivers.push(typeof this)
      window.events.push('mount:' + props.id)
    })
    onCleanup(() => { window.events.push('dispose:' + props.id) })
    $effect(() => {
      window.events.push('run:' + props.id + ':' + count)
      return () => { window.events.push('stop:' + props.id) }
    })
    return <section id={props.id} class="v1" style={{color: 'red'}}>
      <input value={draft} onInput={event => draft = event.target.value} />
      <button onClick={bump}>Count: {count}</button>
      <output>{draft} - {label}</output>
    </section>
  }
`
const frame = `
  import { $state } from 'fict'
  export default function Frame(props) {
    let clicks = $state(0)
    return <aside><button id="frame" onClick={() => clicks++}>Frame {clicks}</button>{props.children}</aside>
  }
`
const app = `
  import { $state, render } from 'fict'
  import Form from './Form'
  import { Hint, Heading } from './提示 Hint'
  import Frame from './Frame'
  const Badge = () => {
    let visits = $state(0)
    let details = $state(null)
    return <button id="badge" title={String(details)} onClick={() => visits++}
      onContextMenu={event => { event.preventDefault(); details = { visits } }}>Visits: {visits}</button>
  }
  function App() {
    let visible = $state(true)
    return <main><Heading /><Hint /><Form id="a" />{visible && <Form id="b" />}<Frame><Badge /></Frame>
      <button id="remove" onClick={() => visible = false}>Remove</button>
    </main>
  }
  render(() => <App />, document.getElementById('root')!)
`

let server
let browser
const failures = []
const blocked = Promise.withResolvers()
const resume = Promise.withResolvers()
const checkingSetup = Promise.withResolvers()
const allowSetup = Promise.withResolvers()
const withinTimeout = promise => Promise.race([promise, delay(12_000, null, { ref: false })])
let laterRevision = false
let interruptedSave = false
const logger = createLogger('error')
const logError = logger.error.bind(logger)
logger.error = (message, options) => {
  failures.push(message)
  logError(message, options)
}

try {
  await mkdir(path.join(root, 'node_modules'))
  await symlink(path.join(repo, 'packages/fict'), path.join(root, 'node_modules/fict'), 'junction')
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'fict', target: 'ES2020' },
    }),
  )
  await writeFile(formPath, form)
  await writeFile(hintPath, hint)
  await writeFile(framePath, frame)
  await writeFile(appPath, app)
  await writeFile(
    path.join(root, 'index.html'),
    `
    <div id="root"></div>
    <script>
      window.loads = Number(sessionStorage.loads ?? 0) + 1
      sessionStorage.loads = window.loads
      window.events = []
      window.receivers = []
    </script>
    <script type="module" src="/app.tsx"></script>
  `,
  )

  server = await createServer({
    root,
    configFile: false,
    customLogger: logger,
    plugins: [
      fict({ nativeCompilerPath, statePreservingHmr: true }),
      {
        name: 'control-tsx-revisions',
        enforce: 'post',
        load(id) {
          if (interruptedSave && id === formPath && this.environment.name === 'client') {
            interruptedSave = false
            return ''
          }
        },
        async transform(code, id) {
          if (id !== formPath || this.environment.name !== 'client') return
          if (laterRevision) return code + '\nwindow.uncheckedRevision = true'
          // A detached request can settle and invalidate the graph while
          // the new result is still in the pipeline. Vite won't cache it.
          if (code.includes('Sum:')) this.environment.moduleGraph.invalidateAll()
          if (code.includes('sessionStorage.sideEffects')) {
            checkingSetup.resolve(true)
            await allowSetup.promise
          }
          if (!code.includes('Intermediate edit')) return
          blocked.resolve(true)
          await resume.promise
        },
      },
    ],
    server: {
      host: '127.0.0.1',
      port: 0,
      fs: { allow: [root, repo] },
      // macOS can report both truncation and completion as separate changes.
      // Poll the finished writes so each edit has one expected notification.
      watch: { usePolling: true, interval: 25 },
    },
  })
  await server.listen()
  const address = server.httpServer.address()
  assert.ok(address && typeof address !== 'string')
  const ssr = await server.environments.ssr.transformRequest('/Form.tsx')
  assert.ok(ssr?.code)
  assert.doesNotMatch(ssr.code, /__fictHot|refresh-client/)

  browser = await chromium.launch()
  const page = await browser.newPage()
  page.setDefaultTimeout(12_000)
  page.on('pageerror', error => failures.push(error.message))
  page.on('console', event => {
    if (event.type() === 'error') failures.push(event.text())
  })
  const notifications = []
  page.on('websocket', socket =>
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString())
      if (message.type === 'update' || message.type === 'full-reload')
        notifications.push(message.type)
    }),
  )

  const read = () =>
    page.evaluate(() => ({
      loads: window.loads,
      values: Array.from(document.querySelectorAll('input'), el => el.value),
      outputs: Array.from(document.querySelectorAll('output'), el => el.textContent),
      badge: document.querySelector('#badge').textContent,
    }))
  const events = () => page.evaluate(() => window.events.splice(0))
  const edit = async (file, code) => {
    // Avoid Chokidar's 50 ms throttle on successive writes to the same file.
    await new Promise(resolve => setTimeout(resolve, 100))
    writeFileSync(file, code)
  }
  await page.goto(`http://127.0.0.1:${address.port}/`)
  const badge = page.locator('#badge')
  const first = page.locator('#a button')
  await badge.click()
  const oldBadge = await badge.elementHandle()
  await page.locator('#a input').fill('typed')
  await first.click()
  await first.click()
  await page.locator('#b button').click()
  const before = {
    loads: 1,
    values: ['typed', 'seed'],
    outputs: ['typed - 4', 'seed - 2'],
    badge: 'Visits: 1',
  }
  assert.deepEqual(await read(), before)
  assert.deepEqual(await page.evaluate(() => window.receivers.splice(0)), [
    'undefined',
    'undefined',
  ])
  await events()

  // Pure JSX leaves have no slots of their own, but their siblings do.
  const control = await page.locator('#a input').elementHandle()
  await edit(hintPath, hint.replace('Search here', 'Choose one').replace('Filters', 'Settings'))
  await page.locator('#hint', { hasText: 'Choose one' }).waitFor()
  await page.locator('h1', { hasText: 'Settings' }).waitFor()
  assert.deepEqual(await read(), before)
  assert.ok(await page.locator('#a input').evaluate((el, old) => el === old, control))
  assert.deepEqual(await events(), [])
  assert.equal(
    await page.evaluate(async () => {
      const { Hint } = await import('/提示 Hint.tsx')
      return Hint().textContent
    }),
    'Choose one',
  )

  const styled = form
    .replace('Count: ', 'Total: ')
    .replace('"v1"', '"v2"')
    .replace("'red'", "'blue'")
  await control.evaluate(field => {
    field.focus()
    field.setSelectionRange(1, 4, 'backward')
  })
  // Hold an intermediate edit after compilation and start a concurrent module
  // request. The latest save must win even when the older hook finishes last.
  await edit(formPath, form.replace('Count: ', 'Intermediate edit: '))
  assert.ok(await withinTimeout(blocked.promise))
  const client = server.environments.client
  const [module] = client.moduleGraph.getModulesByFile(formPath)
  const concurrent = client.transformRequest(module.url)
  try {
    await edit(formPath, styled)
    await page.locator('#a.v2 button', { hasText: 'Total: 2' }).waitFor()
    const latest = await withinTimeout(concurrent)
    assert.match(latest?.code, /Total:/)
  } finally {
    resume.resolve()
  }
  assert.equal(await page.locator('#a').evaluate(el => el.style.color), 'blue')
  assert.deepEqual(
    await page
      .locator('#a input')
      .evaluate(field => [
        document.activeElement === field,
        field.selectionStart,
        field.selectionEnd,
        field.selectionDirection,
      ]),
    [true, 1, 4, 'backward'],
  )
  assert.deepEqual(await page.evaluate(() => window.receivers.splice(0)), [
    'undefined',
    'undefined',
  ])
  assert.deepEqual(await read(), before)
  assert.ok(await badge.evaluate((el, old) => el === old, oldBadge))
  const log = await events()
  for (const id of ['a', 'b']) {
    for (const event of ['stop', 'dispose', 'mount', 'run']) {
      assert.equal(
        log.filter(line => line.split(':').slice(0, 2).join(':') === event + ':' + id).length,
        1,
        log.join(','),
      )
    }
    assert.ok(log.indexOf('dispose:' + id) < log.indexOf('mount:' + id))
  }

  // A different field must not inherit focus or selection.
  const named = styled.replace('<input value=', '<input name="query" value=')
  // Simulate a pipeline change between Vite's update notification and the
  // browser import. Only the previously checked module may run on this page.
  await page.route(
    /\/Form\.tsx\?t=\d+/,
    route => {
      laterRevision = true
      return route.continue()
    },
    { times: 1 },
  )
  await edit(formPath, named)
  await page.locator('#a input[name=query]').waitFor()
  assert.ok(laterRevision)
  laterRevision = false
  assert.equal(await page.evaluate(() => window.uncheckedRevision), undefined)
  assert.equal(await page.locator('input:focus').count(), 0)
  // Never copy an uncommitted DOM edit into the new input.
  await page.locator('#a input').evaluate(field => {
    field.focus()
    field.value = 'uncommitted'
  })
  // The next save can truncate the file between Vite's initial read and
  // the actual load. A reload here would drop both form drafts.
  interruptedSave = true
  await edit(formPath, named.replace('"v2"', '"v3"'))
  await page.locator('#a.v3 input').waitFor()
  assert.equal(interruptedSave, false)
  assert.equal(await page.locator('input:focus').count(), 0)
  assert.deepEqual(await read(), before)
  // Respect a focus change made by the new revision's mount hook.
  await page.locator('#a input').focus()
  await edit(
    formPath,
    named.replace(
      'window.receivers.push',
      'document.getElementById("badge")!.focus(); window.receivers.push',
    ),
  )
  await page.locator('#badge:focus').waitFor()
  assert.deepEqual(await read(), before)

  await edit(formPath, styled.replace('let draft =', 'let draft +'))
  await page.waitForFunction(() => !!document.querySelector('vite-error-overlay'))
  assert.deepEqual(await read(), before)
  const changed = styled
    .replace('+= 1', '+= 3')
    .replace('* 2', '* 5')
    .replace("'run:'", "'updated:'")
  await edit(formPath, changed)
  await page.locator('#a output', { hasText: 'typed - 10' }).waitFor()
  assert.equal(await page.locator('vite-error-overlay').count(), 0)
  await events()
  await first.click()
  assert.deepEqual(await read(), { ...before, outputs: ['typed - 25', 'seed - 5'] })
  assert.deepEqual(await events(), ['stop:a', 'updated:a:5'])

  // A component defined beside render() must not execute the entry point again.
  const currentForm = await page.locator('#a').elementHandle()
  await edit(appPath, app.replace('Visits:', 'Seen:'))
  await page.locator('#badge', { hasText: 'Seen: 1' }).waitFor()
  assert.ok(await page.locator('#a').evaluate((el, old) => el === old, currentForm))
  assert.deepEqual(await read(), {
    ...before,
    badge: 'Seen: 1',
    outputs: ['typed - 25', 'seed - 5'],
  })
  assert.deepEqual(await events(), [])

  // An incompatible edit must be rejected before the incoming module evaluates.
  const renamed = changed.replaceAll('count', 'points')
  await edit(formPath, renamed)
  await page.waitForFunction(() => window.loads === 2 && document.querySelector('#b input'))
  assert.deepEqual(await read(), {
    loads: 2,
    values: ['seed', 'seed'],
    outputs: ['seed - 0', 'seed - 0'],
    badge: 'Seen: 0',
  })
  await page.locator('#remove').click()
  await page.locator('#b').waitFor({ state: 'detached' })
  await first.click()
  await events()
  // Keep an announced import in flight until a newer, incompatible edit
  // reaches the server. Only the new document may evaluate that setup.
  const downloading = Promise.withResolvers()
  await page.route(/\/Form\.tsx\?t=\d+/, route => downloading.resolve(route), { times: 1 })
  await edit(formPath, renamed.replace('Total:', 'Sum:'))
  const download = await withinTimeout(downloading.promise)
  assert.ok(download)
  const announcedUrl = download.request().url()
  await edit(
    formPath,
    'sessionStorage.sideEffects = Number(sessionStorage.sideEffects ?? 0) + 1;\n' + renamed,
  )
  assert.ok(await withinTimeout(checkingSetup.promise))
  await download.continue()
  await page.locator('#a button', { hasText: 'Sum: 3' }).waitFor()
  assert.equal(await page.locator('#b').count(), 0)
  assert.ok((await events()).every(event => event.split(':')[1] !== 'b'))
  assert.equal(await page.evaluate(() => sessionStorage.sideEffects), undefined)
  allowSetup.resolve()
  await page.waitForFunction(() => window.loads === 3 && document.querySelector('#b input'))
  assert.equal(await page.evaluate(() => sessionStorage.sideEffects), '1')
  // A second tab can request the earlier update after the server has
  // decided to reload but before that tab receives the notification.
  const late = await page.request.get(announcedUrl)
  assert.ok(late.ok())
  assert.doesNotMatch(await late.text(), /sessionStorage\.sideEffects/)
  // A scalar initializer cannot guarantee a scalar value at refresh time.
  await badge.click({ button: 'right' })
  assert.equal(await badge.getAttribute('title'), '[object Object]')
  await edit(appPath, app.replace('Visits:', 'Reset:'))
  await page.waitForFunction(() => window.loads === 4 && document.querySelector('#badge'))
  assert.equal(await badge.getAttribute('title'), 'null')
  // Forwarded children can contain other stateful views. Do not accept
  // this parent and silently reset the existing child's state.
  await badge.click()
  await page.locator('#frame').click()
  assert.equal(await badge.textContent(), 'Reset: 1')
  await edit(framePath, frame.replace('>Frame ', '>Updated '))
  await page.locator('#frame', { hasText: 'Updated' }).waitFor()
  assert.equal((await read()).loads, 5)
  assert.equal(await badge.textContent(), 'Reset: 0')

  // A direct cross-module invocation has no live owner. Reject a subsequent
  // edit to that module even though the server accepts its static signature.
  await page.evaluate(async () => {
    const { Hint } = await import('/提示 Hint.tsx')
    Hint()
  })
  await edit(hintPath, hint.replace('Search here', 'Another tip'))
  await page.waitForFunction(
    () => window.loads === 6 && document.querySelector('#hint')?.textContent === 'Another tip',
  )

  assert.deepEqual(notifications, [
    'update',
    'update',
    'update',
    'update',
    'update',
    'update',
    'update',
    'full-reload',
    'update',
    'full-reload',
    'update',
    'full-reload',
    'update',
  ])
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ vite: version, browser: 'chromium', notifications }))
} finally {
  resume.resolve()
  allowSetup.resolve()
  await browser?.close()
  await server?.close()
  await rm(root, { recursive: true, force: true })
}
