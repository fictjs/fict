import { SourceMap } from 'node:module'

import MagicString from 'magic-string'
import { parseAst, type TransformResult } from 'vite'
import { describe, expect, it, vi } from 'vitest'

import { bindTemplateExports } from '../template-exports'

const importer = '/app/Counter.tsx'
const bridge = '/app/node_modules/fict/dist/internal.js'
const runtime = '/app/node_modules/@fictjs/runtime/dist/internal.js'
const source = `/* 计数器 🪴 */ import * as __fictTemplates_ from "fict/internal";
const { __fictInsertScalar: __fictInsertScalar_ } = __fictTemplates_;
const __fictInsertScalarAvailable_ = "__fictInsertScalar" in __fictTemplates_;
const { __fictTemplatePath } = __fictTemplates_;
const __fictTemplatePathAvailable = "__fictTemplatePath" in __fictTemplates_;
export const get = () => __fictInsertScalarAvailable_ ? __fictInsertScalar_ : fallback;`
const helpers = ['__fictInsertScalar', '__fictTemplatePath']
const result = { code: source, map: null }

function fixture() {
  const entry = {
    id: bridge,
    code: 'export * from "@fictjs/runtime/internal"; export {}',
    importedIds: [runtime],
    exports: [],
  }
  const impl = { id: runtime, importedIds: [], exports: helpers, syntheticNamedExports: false }
  const resolve = vi.fn(async (name: string) => ({
    id: name === 'fict/internal' ? bridge : runtime,
    external: false,
  }))
  const load = vi.fn(async ({ id }: { id: string }) => (id === bridge ? entry : impl))
  const ctx = { resolve, load, parse: parseAst } as unknown as Parameters<
    typeof bindTemplateExports
  >[0]
  const bind = (input: TransformResult = result) =>
    bindTemplateExports(ctx, importer, input, id => id === bridge || id === runtime)
  return { bind, resolve, load, entry, impl }
}

describe('production template imports', () => {
  it('follows only the runtime used by the bridge and preserves collisions and source locations', async () => {
    const { bind, resolve } = fixture()
    const map = new MagicString(source).generateMap({
      source: importer,
      hires: true,
      includeContent: true,
    })
    const output = await bind({ code: source, map })
    expect(resolve).toHaveBeenCalledWith('@fictjs/runtime/internal', bridge, { skipSelf: true })
    expect(output.code).toContain(
      'const __fictInsertScalar_ = __fictTemplates_.__fictInsertScalar;',
    )
    expect(output.code).toContain('const __fictInsertScalarAvailable_ = true;')
    expect(output.code).toContain('const __fictTemplatePathAvailable = true;')
    expect(() => parseAst(output.code)).not.toThrow()
    const trace = new SourceMap(JSON.parse(JSON.stringify(output.map)))
    expect(trace.findEntry(5, 0)).toMatchObject({ originalLine: 5, originalColumn: 0 })
    expect(result.code).toBe(source)
  })

  it('rechecks the bundled helpers for the same cached output', async () => {
    const { bind, impl } = fixture()
    const input = { code: source.replace('fict/internal', '@fictjs/runtime/internal'), map: null }
    expect((await bind(input)).code).toContain('const __fictTemplatePathAvailable = true;')
    impl.exports = ['__fictTemplatePath']
    expect(await bind(input)).toBe(input)
    impl.exports = helpers
    impl.syntheticNamedExports = true
    expect(await bind(input)).toBe(input)
  })

  it('does not preload external dependencies or aliases to application code', async () => {
    for (const resolved of [
      { id: runtime, external: true },
      { id: '/app/alias.js', external: false },
      { id: '\0virtual.js', external: false },
      { id: importer, external: false },
    ]) {
      const { resolve, load, bind } = fixture()
      resolve.mockResolvedValueOnce(resolved)
      expect(await bind()).toBe(result)
      expect(load).not.toHaveBeenCalled()
    }
  })

  it('does not infer exports from custom or mismatched dependency graphs', async () => {
    const { entry, bind } = fixture()
    entry.importedIds = ['/other/internal.js']
    expect(await bind()).toBe(result)
    entry.importedIds = [runtime]
    entry.code = entry.code.replace('export *', 'export * as nested')
    expect(await bind()).toBe(result)
    entry.code = 'export * from "@fictjs/runtime/internal"; export * from "other"'
    expect(await bind()).toBe(result)
  })

  it('ignores lookalike code and author expressions', async () => {
    const { bind, resolve } = fixture()
    for (const code of [
      '/* ' + source.slice(source.indexOf('import *')) + ' */',
      source.replace('__fictInsertScalarAvailable_', 'check'),
      source.replace('"__fictInsertScalar"', '"unused"'),
      source.replace('__fictInsertScalar_ }', '__fictInsertScalar_ = fallback }'),
      source.replace('fict/internal', 'other/internal'),
      source.replace('= "__fictInsertScalar"', '= sideEffect() || "__fictInsertScalar"'),
    ]) {
      const input = { code, map: null }
      expect(await bind(input)).toBe(input)
    }
    expect(resolve).not.toHaveBeenCalled()
  })
})
