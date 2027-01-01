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
  const impl = {
    id: runtime,
    importedIds: [],
    exports: helpers,
    syntheticNamedExports: false,
    code: '',
  }
  const resolve = vi.fn(async (name: string) => ({
    id: name === 'fict/internal' ? bridge : runtime,
    external: false,
  }))
  const load = vi.fn(async ({ id }: { id: string }) => (id === bridge ? entry : impl))
  const parse = vi.fn((code: string) => parseAst(code))
  const ctx = { resolve, load, parse } as unknown as Parameters<typeof bindTemplateExports>[0]
  const bind = (input: TransformResult = result) =>
    bindTemplateExports(ctx, importer, input, id => id === bridge || id === runtime)
  return { bind, resolve, load, entry, impl, parse }
}

describe('production template imports', () => {
  it('follows only the runtime used by the bridge and preserves collisions and source locations', async () => {
    const { bind, resolve } = fixture()
    const map = new MagicString(source).generateMap({
      source: importer,
      hires: true,
      includeContent: true,
    }) as TransformResult['map']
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

  it('selects the existing fallback for a helper absent from an older ESM runtime', async () => {
    const { bind, impl, parse } = fixture()
    impl.exports = ['__fictTemplatePath']
    impl.code = 'import { path } from "./paths.js"; export { path as __fictTemplatePath }'
    const output = await bind()
    expect(output.code).toContain('const __fictInsertScalar_ = void 0;')
    expect(output.code).toContain('const __fictInsertScalarAvailable_ = false;')
    expect(output.code).toContain('const __fictTemplatePathAvailable = true;')
    expect(output.code).not.toContain('__fictTemplates_.__fictInsertScalar')
    expect(() => parseAst(output.code)).not.toThrow()
    expect((await bind()).code).toBe(output.code)
    expect(parse.mock.calls.filter(([code]) => code === impl.code)).toHaveLength(1)
    impl.exports = ['anotherName']
    expect(await bind()).toBe(result)
    impl.exports = ['__fictTemplatePath']
    impl.code = 'const __fictInsertScalar = fn; ' + impl.code + '; export { __fictInsertScalar }'
    expect(await bind()).toBe(result)
    impl.exports = helpers
    expect((await bind()).code).toContain('const __fictInsertScalarAvailable_ = true;')
  })

  it('keeps optional probes for a partial, synthetic or indirect namespace', async () => {
    const { bind, impl } = fixture()
    impl.exports = ['__fictTemplatePath']
    const named = 'const __fictTemplatePath = 1; export { __fictTemplatePath };'
    for (const code of [
      'module.exports = require("./compat.cjs")',
      'export {',
      'export { __fictTemplatePath } from "./other.js"',
      named + 'export /* helpers */ * from "./other.js"',
      named + 'export const __fictInsertScalar = 1',
      named + 'export default {}',
    ]) {
      impl.code = code
      expect(await bind()).toBe(result)
    }
    impl.code = named
    impl.syntheticNamedExports = true
    expect(await bind()).toBe(result)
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
