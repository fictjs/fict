import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium } from '@playwright/test'

import devTools from '../packages/devtools/dist/vite/index.js'

const root = path.resolve(import.meta.dirname, '..')
const requireVite = createRequire(
  path.resolve(process.argv[2] ?? path.join(root, 'packages/devtools/package.json')),
)
const vite = await import(pathToFileURL(requireVite.resolve('vite')))
const fixture = await mkdtemp(path.join(os.tmpdir(), 'fict-devtools-vite-'))
let server
let browser
try {
  await mkdir(path.join(fixture, 'node_modules/@fictjs'), { recursive: true })
  await symlink(
    path.join(root, 'packages/devtools'),
    path.join(fixture, 'node_modules/@fictjs/devtools'),
    'junction',
  )
  await writeFile(
    path.join(fixture, 'index.html'),
    '<script type="module" src="/main.js"></script>',
  )
  await writeFile(
    path.join(fixture, 'main.js'),
    "import {attachDevTools} from 'virtual:fict-devtools'; attachDevTools()",
  )
  server = await vite.createServer({
    root: fixture,
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, fs: { allow: [root, fixture] } },
    plugins: devTools({ enabled: true, port: 0, openInEditor: false, liveTrace: false }),
  })
  await server.listen()
  browser = await chromium.launch()
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = server.resolvedUrls.local[0]
  await page.goto(origin)
  await page.waitForFunction(
    () => typeof window.__FICT_DEVTOOLS_HOOK__?.devtools?.protocolVersion === 'number',
  )
  await page.goto(new URL('__fict-devtools__/', origin).href)
  for (const [asset, type] of [
    ['index.js', /^(application|text)\/javascript\b/],
    ['styles.css', /^text\/css\b/],
  ]) {
    const result = await page.request.get(new URL('__fict-devtools__/' + asset, origin).href)
    assert.equal(result.status(), 200, asset)
    assert.match(result.headers()['content-type'] ?? '', type, asset)
    assert.ok((await result.body()).length > 100, asset)
  }
  await page.getByRole('heading', { name: /Fict DevTools/ }).waitFor({ state: 'visible' })
  assert.deepEqual(errors, [])
  console.log('Vite ' + vite.version + ' served the DevTools panel, assets, and browser hook.')
} finally {
  await browser?.close()
  await server?.close()
  await rm(fixture, { recursive: true, force: true })
}
