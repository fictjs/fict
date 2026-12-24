import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { onDestroy } from 'fict'

// A missing ESM require would silently disable even an installed canvas peer.
let lookedUpCanvas = false
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'canvas') lookedUpCanvas = true
    return next(specifier, context)
  },
})
const { createSSRDocument, renderToString } = await import('@fictjs/ssr')
hooks.deregister()
assert.ok(lookedUpCanvas, 'Node ESM did not try the optional canvas peer')

const require = createRequire(import.meta.url)
const fromPackage = name => createRequire(require.resolve(name)).resolve('@fictjs/runtime')
for (const satellite of ['@fictjs/ssr', '@fictjs/router']) {
  assert.equal(fromPackage(satellite), fromPackage('fict'), satellite)
}

// Exercise the external parser, selectors, dataset and stylesheet imports in
// both builds of the packed DOM implementation.
for (const parse of [createSSRDocument, require('@fictjs/ssr').createSSRDocument]) {
  const { document } = parse(
    '<html><head><style>p{color:green}</style></head><body><p data-user-id="42">A &amp; B</p></body></html>',
  )
  const paragraph = document.querySelector('body > p[data-user-id]')
  assert.equal(paragraph.dataset.userId, '42')
  assert.equal(paragraph.textContent, 'A & B')
  assert.equal(document.querySelector('style').sheet.cssRules[0].selectorText, 'p')
  // These consumers install no canvas peer. Both module formats must still work.
  const canvas = document.createElement('canvas')
  canvas.width = 2
  canvas.height = 3
  assert.equal(canvas.width, 2)
  assert.equal(canvas.height, 3)
  assert.equal(canvas.getContext('2d'), null)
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
