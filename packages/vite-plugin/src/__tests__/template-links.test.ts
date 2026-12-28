import type { ResolvedMetadataInput, TemplateExports } from '@fictjs/compiler'
import { parseAst } from 'vite'
import { expect, it, vi } from 'vitest'

import { TemplateLinks } from '../template-links'

const importer = '/src/main.tsx'
const view = '/src/view.tsx'
const api = '/node_modules/@fictjs/runtime/dist/index.js'
const helpers = '/node_modules/@fictjs/runtime/dist/internal.js'
const proof: TemplateExports = { runtime: '@fictjs/runtime', depths: { View: 0 } }
const source = 'export function View() { return template("a b") }'

function fixture() {
  const environment = {}
  const graph = new TemplateLinks()
  graph.record(view, environment, source, proof)
  const component: ResolvedMetadataInput = {
    request: './view',
    resolvedId: view,
    status: 'resolved',
    metadata: { version: 3, exports: {} },
    fingerprint: 'view',
  }
  const requests = [component, { ...component, request: proof.runtime, resolvedId: api }]
  const info = {
    id: view,
    exports: ['View'],
    code: source.replace('return', '\n  return'),
    importedIds: [helpers],
    syntheticNamedExports: false,
  }
  const target = { id: view, external: false }
  const runtime = { id: helpers, exports: ['__fictRenderTemplate'] }
  const load = vi.fn(async () => runtime)
  const resolve = vi.fn(async (request: string, from: string) => {
    if (request === './view') return target
    if (request === proof.runtime) return { id: api }
    return { id: from === view ? info.importedIds[0] : helpers }
  })
  const ctx = { getModuleInfo: () => info, environment, parse: parseAst, resolve, load }
  const link = () =>
    graph.resolve(
      ctx as unknown as Parameters<TemplateLinks['resolve']>[0],
      importer,
      requests,
      id => id === api || id === helpers,
    )
  return { graph, component, info, target, runtime, load, link, ctx }
}

it('accepts reprinting but rejects a changed literal, missing export or replacement module', async () => {
  const { graph, info, target, link, ctx, load } = fixture()
  expect(await link()).toEqual({ './view': proof })
  expect(load).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledWith(expect.objectContaining({ id: helpers }))
  info.code = source.replace('a b', 'ab')
  expect(await link()).toBeUndefined()
  info.code = source
  info.exports = []
  expect(await link()).toBeUndefined()
  info.exports = ['View']
  target.id = '/elsewhere.tsx'
  expect(await link()).toBeUndefined()
  target.id = view
  graph.record(view, ctx.environment, source, undefined)
  expect(await link()).toBeUndefined()
})

it('compares decoded strings and keeps raw template segments and regular expressions', async () => {
  const { graph, info, link, ctx } = fixture()
  info.code = source.replace('"a b"', "'a b'")
  expect(await link()).toEqual({ './view': proof })
  info.code = source.replace('"a b"', '`a\\x20b`')
  expect(await link()).toEqual({ './view': proof })
  info.code = source.replace('"a b"', '`a${" "}b`')
  expect(await link()).toBeUndefined()
  info.code = source.replace('"a b"', '`a  b`')
  expect(await link()).toBeUndefined()
  info.code = source.replace('"a b"', "'a  b'")
  expect(await link()).toBeUndefined()
  for (const [left, right] of [
    ['tag`a b`', 'tag`a\\x20b`'],
    ['/one/i', '/two/i'],
    ['{raw:"one"}', '{raw:"two"}'],
  ] as const) {
    graph.record(view, ctx.environment, source.replace('"a b"', left), proof)
    info.code = source.replace('"a b"', right)
    expect(await link()).toBeUndefined()
  }
})

it('compares bigint literals without serializing the number through JSON', async () => {
  const { graph, info, link, ctx } = fixture()
  const original = source.replace('"a b"', '9007199254740992n')
  graph.record(view, ctx.environment, original, proof)
  info.code = original.replace('return', '\n  return')
  expect(await link()).toEqual({ './view': proof })
  for (const replacement of ['9007199254740993n', '9007199254740992', '"9007199254740992"']) {
    info.code = source.replace('"a b"', replacement)
    expect(await link()).toBeUndefined()
  }
})

it('does not reuse a proof across environments, cycles or incomplete metadata', async () => {
  const { graph, component, link, ctx } = fixture()
  const original = ctx.environment
  ctx.environment = {}
  expect(await link()).toBeUndefined()
  ctx.environment = original
  component.status = 'incompleteCycle'
  expect(await link()).toBeUndefined()
  component.status = 'resolved'
  expect(await link()).toBeDefined()
  graph.skipCycle([view])
  graph.record(view, original, source, proof)
  expect(await link()).toBeUndefined()
  const other = fixture()
  other.graph.skipCycle([importer])
  expect(await other.link()).toBeUndefined()
})

it('keeps the general renderer for external, synthetic, older or split runtimes', async () => {
  const { target, runtime, info, link } = fixture()
  target.external = true
  expect(await link()).toBeUndefined()
  target.external = false
  info.syntheticNamedExports = true
  expect(await link()).toBeUndefined()
  info.syntheticNamedExports = false
  runtime.exports = ['template']
  expect(await link()).toBeUndefined()
  runtime.exports = ['__fictRenderTemplate']
  info.importedIds = ['/nested/internal.js', helpers]
  expect(await link()).toBeUndefined()
})
