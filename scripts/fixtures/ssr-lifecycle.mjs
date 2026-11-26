import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { onDestroy } from 'fict'
import { renderToString } from '@fictjs/ssr'

const require = createRequire(import.meta.url)
const fromPackage = name => createRequire(require.resolve(name)).resolve('@fictjs/runtime')
for (const satellite of ['@fictjs/ssr', '@fictjs/router']) {
  assert.equal(fromPackage(satellite), fromPackage('fict'), satellite)
}
const events = []
const html = renderToString(() => {
  events.push('render')
  onDestroy(() => events.push('cleanup'))
  events.push('return')
  return 'ok'
})
assert.match(html, /ok/)
assert.deepEqual(events, ['render', 'return', 'cleanup'])
