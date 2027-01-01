import { SourceMap } from 'node:module'

import MagicString from 'magic-string'
import ts from 'typescript'
import { parseAst, type DevEnvironment, type HotUpdateOptions, type TransformResult } from 'vite'
import { describe, expect, it, vi } from 'vitest'

import { StatePreservingHmr } from '../refresh'
import { prepare } from '../refresh-client'
import { planRefresh } from '../refresh-signature'

const filename = '/project/Counter.tsx'
const metadata = { version: 1, exports: {} } as const
const count = 'let count = __fictUseSignal(ctx, 0, {name: "count", devToolsSource: "file:3:7"})'
const draft = 'let draft = __fictUseSignal(ctx, "a", {name: "draft"})'
const child = '{type: "span", props: null, __fictVNodeScope, __fictVNodeSlot: 20}'
const source = `
import { __fictUseContext, __fictUseSignal, template } from 'fict/internal'
const __fict_tmpl0 = template("<button>登录</button>")
const __fictVNodeScope = {}
export function Counter(props) {
  const ctx = __fictUseContext()
  ${count}
  ${draft}
  const bump = () => count(count() + 1)
  return __fictElementNamespaceMatches("button", "html")
    ? __fict_tmpl0()
    : { type: "button", props: {onClick: bump, children: [${child}]}, __fictVNodeScope, __fictVNodeSlot: 10 }
}`

const plan = (code: string) => planRefresh(parseAst(code), metadata)

it('isolates library documents across clients, providers and overlapping requests', () => {
  const hmr = new StatePreservingHmr()
  const client = { name: 'client' }
  expect(hmr.librariesFor({ name: 'ssr' })).toBeUndefined()
  const first = hmr.librariesFor(client)!
  const active = first.acquire(ts, 'config', '/lib')
  const next = hmr.librariesFor(client)!.acquire(ts, 'config', '/lib')
  expect(next.registry).not.toBe(active.registry)
  next.release()
  active.release()
  const reused = first.acquire(ts, 'config', '/lib')
  expect(reused.registry).toBe(next.registry)
  expect(reused.projectPrefix).not.toBe(next.projectPrefix)
  reused.release()
  const other = hmr.librariesFor({ name: 'client' })!.acquire(ts, 'config', '/lib')
  expect(other.registry).not.toBe(reused.registry)
  const alternate = first.acquire(
    { createDocumentRegistry: ts.createDocumentRegistry },
    'config',
    '/lib',
  )
  expect(alternate.registry).not.toBe(reused.registry)
})

describe('TSX refresh signatures', () => {
  it('accepts setup-free intrinsic leaves without accepting arbitrary setup or unsafe children', () => {
    const pure = `import { __fictElementNamespaceMatches, template } from "fict/internal"
      const __fictVNodeScope = {}
      const __fict_tmpl0 = template("<span>Help</span>")
      export const Hint = () => __fictElementNamespaceMatches('span', 'html') ? __fict_tmpl0() : ${child}
      export function Title() { return ${child} }`
    const current = plan(pure)!
    expect(current.boundaries.map(b => b.signals.length)).toEqual([0, 0])
    const next = plan(pure.replace('Help', 'About'))!
    expect(next.signature).toBe(current.signature)
    expect(next.boundaries[0]!.version).not.toBe(current.boundaries[0]!.version)
    expect(next.boundaries[1]!.version).toBe(current.boundaries[1]!.version)
    expect(plan(pure.replace('return ', 'onMount(init); return '))?.boundaries).toHaveLength(1)
    expect(plan(pure.replace('Title()', 'Title(p = init())'))?.boundaries).toHaveLength(1)
    expect(
      plan(pure.replace(/props: null/g, 'props: { children: props.children }')),
    ).toBeUndefined()
    expect(plan(pure.replace(/type: "span"/g, 'type: Parent'))).toBeUndefined()
    expect(plan(pure.replace('fict/internal', 'other/internal'))).toBeUndefined()
    expect(
      plan(source.replace('__fictUseSignal, template', '__fictElementNamespaceMatches, template')),
    ).toBeUndefined()
  })

  it('separates local slot identity from template, style and handler revisions', () => {
    const current = plan(source)!
    expect(current.boundaries[0]?.signals).toHaveLength(2)
    for (const next of [
      source.replace('登录', 'Log in'),
      source.replace('onClick: bump', 'onClick: bump, style: {color: "red"}'),
      source.replace('+ 1', '+ 2'),
      source.replace('onClick: bump', 'onClick: bump, devToolsSource: "authored prop"'),
    ]) {
      const updated = plan(next)!
      expect(updated.signature).toBe(current.signature)
      expect(updated.boundaries[0]?.version).not.toBe(current.boundaries[0]?.version)
    }
    const moved = plan(
      '\n' + source.replace('file:3:7', 'file:4:7').replace('Slot: 20', 'Slot: 21'),
    )!
    expect(moved.boundaries[0]?.version).toBe(current.boundaries[0]?.version)
  })

  it('accepts local scalar reads and rejects forwarded children and render callbacks', () => {
    const render = (value: string) => source.replace(child, '__fictReactive(() => ' + value + ')')
    for (const value of ['count()', 'draft()', 'count() + 1', '!count()']) {
      expect(plan(render(value)), value).toBeDefined()
    }
    for (const value of [
      'props.children',
      'props["children"]',
      'props.slot',
      'props.render()',
      'getView()',
      'children',
    ]) {
      expect(plan(render(value)), value).toBeUndefined()
    }
    const memo = render('label()').replace(
      draft,
      draft + '\n  const label = __fictUseMemo(ctx, () => count() * 2)',
    )
    expect(plan(memo)).toBeDefined()
    expect(plan(memo.replace('count() * 2', 'props.children'))).toBeUndefined()
    expect(plan(render('props.children').replace('children:', '"children":'))).toBeUndefined()
    expect(plan(render('props.children').replace('children:', '[slot]:'))).toBeUndefined()
  })

  it('requires an intrinsic result even when a render callback receives intrinsic JSX', () => {
    const replaceReturn = (value: string) =>
      source.slice(0, source.indexOf('return ')) + 'return ' + value + '}'
    expect(plan(replaceReturn(child))).toBeDefined()
    for (const value of [
      `wrap(${child})`,
      `__fictReactive(() => wrap(${child}))`,
      `[${child}, props.children]`,
      `__fictElementNamespaceMatches("span", "html") ? __fict_tmpl0() : wrap(${child})`,
    ])
      expect(plan(replaceReturn(value)), value).toBeUndefined()
  })

  it('invalidates slot order, names, initializers, props, effects, nested structure and metadata', () => {
    const signature = plan(source)!.signature
    const nested = child.replace('props: null', 'props: { children: ' + child + ' }')
    const siblings = source.replace(child, child + ', ' + child)
    expect(plan(siblings)!.signature).not.toBe(plan(source.replace(child, nested))!.signature)
    for (const next of [
      source.replace(count + '\n  ' + draft, draft + '\n  ' + count),
      source.replace(/draft/g, 'value'),
      source.replace(draft, ''),
      source.replace('ctx, 0,', 'ctx, 2,'),
      source.replace('(props)', '(props, other)'),
      source.replace(draft, draft + '\n  onMount(() => {})'),
      source.replace('type: "span"', 'type: "aside"'),
    ])
      expect(plan(next)!.signature).not.toBe(signature)
    expect(
      planRefresh(parseAst(source), { version: 3, exports: { read: 'reader' } })!.signature,
    ).not.toBe(signature)
  })

  it('rejects ambiguous ownership, impure module setup and non-local state', () => {
    for (const next of [
      source + '\ninitialize()',
      source + '\nexport const answer = 42',
      source + '\nexport { value } from "./state"',
      source + '\nfunction App() { return Counter({}) }',
      source.replace('ctx, 0,', 'ctx, [],'),
      source.replace('ctx, 0,', 'ctx, getCount(),'),
      source.replace('name: "count"', 'name: "unrelated"'),
      source.replace(draft, 'if (props.visible) { ' + draft + ' }'),
      source.replace(draft, 'const other = useExternal()'),
      source.replace(child, 'props.show ? ' + child + ' : null'),
      source.replace(child, 'props.rows.map(renderRow)'),
      source.replace(child, child.replace('"span"', 'NestedComponent')),
      source.replace(child, child.replace('props: null', 'props: null, key: 1')),
      source.replace(draft, 'const later = () => useExtra()'),
    ])
      expect(plan(next), next).toBeUndefined()
  })
})

describe('Vite refresh adapter', () => {
  const client = { name: 'client' }
  it('drops old template caches and lets stable siblings clone again', () => {
    const data = {}
    const revision = (version: string) => {
      const adapter = prepare(
        data,
        'same slots',
        {} as Parameters<typeof prepare>[2],
        {
          batch: (run: () => void) => run(),
        } as Parameters<typeof prepare>[3],
      )
      adapter.register('Counter', version, 0, () => null)
      return adapter
    }
    const first = revision('before')
    const node = {} as Node
    const create = vi.fn(() => () => node)
    const clone = first.template(create)
    first.commit()
    expect(clone()).toBe(node)
    expect(clone.cloneNode()).toBe(node)
    revision('before').commit()
    expect(clone()).toBe(node)
    expect(create).toHaveBeenCalledTimes(1)
    revision('after').commit()
    expect(clone()).toBe(node)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('preserves composed TSX offsets after non-ASCII templates and helper rewrites', () => {
    const hmr = new StatePreservingHmr()
    const map = new MagicString(source).generateMap({
      source: filename,
      hires: true,
      includeContent: true,
    }) as TransformResult['map']
    const updated = hmr.transform(client, filename, { code: source, map }, parseAst, metadata)
    expect(updated.code).toContain('import.meta.hot.accept(')
    expect(updated.code).toContain('__fictHot.template(() => template(')
    expect(updated.code.match(/__fictHot\.signal\(/g)).toHaveLength(2)
    expect(() => parseAst(updated.code)).not.toThrow()
    const locate = (value: string) => {
      const lines = value.slice(0, value.indexOf('count(count()')).split('\n')
      return [lines.length - 1, lines[lines.length - 1]!.length] as const
    }
    const [originalLine, originalColumn] = locate(source)
    const trace = new SourceMap(JSON.parse(JSON.stringify(updated.map)))
    expect(trace.findEntry(...locate(updated.code))).toMatchObject({ originalLine, originalColumn })
  })

  it('leaves other environments, syntax, hot plugins and generated name collisions alone', () => {
    const hmr = new StatePreservingHmr()
    for (const [name, id, code] of [
      ['ssr', filename, source],
      ['worker', filename, source],
      ['client', '/project/Counter.jsx', source],
      ['client', filename + '?raw', source],
      ['client', filename, source + '\nimport.meta.hot.accept()'],
      ['client', filename, source.replace(/bump/g, '__fictHot')],
      ['client', filename, 'invalid !'],
    ] as const) {
      const result = { code, map: null }
      expect(hmr.transform({ name }, id, result, parseAst, metadata)).toBe(result)
    }
  })

  it('checks overlapping saves against the live module and publishes only the latest result', async () => {
    const hmr = new StatePreservingHmr()
    const send = vi.fn()
    const file = { file: filename, id: filename, isSelfAccepting: true, url: '/Counter.tsx' }
    const options = {
      type: 'update',
      file: filename,
      modules: [file],
      read: async () => source,
    } as unknown as HotUpdateOptions
    const transformRequest = vi.fn<() => Promise<TransformResult>>()
    const env = { name: 'client', hot: { send }, transformRequest } as unknown as DevEnvironment
    const transform = (code: string) =>
      hmr.transform(env, filename, { code, map: null }, parseAst, metadata)
    transform(source)
    let resume!: () => void
    transformRequest.mockImplementationOnce(async () => {
      const stale = transform(source.replace(draft, ''))
      await new Promise<void>(resolve => {
        resume = resolve
      })
      return stale
    })
    const stale = hmr.update(env, options)
    await Promise.resolve()
    expect(transformRequest).toHaveBeenCalledTimes(1)
    transformRequest.mockImplementationOnce(async () => transform(source.replace('登录', 'Next')))
    expect(await hmr.update(env, options)).toEqual([file])
    resume()
    expect(await stale).toEqual([])
    expect(send).not.toHaveBeenCalled()

    transformRequest.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        resume = resolve
      })
      throw new Error('stale transform')
    })
    const failed = hmr.update(env, options)
    await Promise.resolve()
    expect(transformRequest).toHaveBeenCalledTimes(3)
    transformRequest.mockRejectedValueOnce(new Error('current syntax error'))
    await expect(hmr.update(env, options)).rejects.toThrow('current syntax error')
    resume()
    expect(await failed).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['', source])(
    'bounds retries when the actual module stays empty (case %#)',
    async saved => {
      const hmr = new StatePreservingHmr()
      const send = vi.fn()
      const file = { file: filename, id: filename, isSelfAccepting: true, url: '/Counter.tsx' }
      const read = vi.fn(async () => saved)
      const options = {
        type: 'update',
        file: filename,
        modules: [file],
        read,
      } as unknown as HotUpdateOptions
      const transformRequest = vi.fn(async () => {
        const check = hmr.preflightFor(env)!
        check.checkInput('/project/Other.tsx', '')
        check.checkInput(filename, '')
        return hmr.transform(env, filename, { code: '', map: null }, parseAst, metadata)
      })
      const env = { name: 'client', hot: { send }, transformRequest } as unknown as DevEnvironment
      hmr.transform(env, filename, { code: source, map: null }, parseAst, metadata)
      expect(await hmr.update(env, options)).toEqual([])
      expect(transformRequest).toHaveBeenCalledTimes(saved ? 2 : 1)
      expect(read).toHaveBeenCalledTimes(saved ? 2 : 1)
      expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'full-reload', path: '*' })
    },
  )

  it('only restores a preflight for the same published revision and module', async () => {
    const hmr = new StatePreservingHmr()
    const file = {
      file: filename,
      id: filename,
      isSelfAccepting: true,
      url: '/Counter.tsx',
      lastInvalidationTimestamp: 1,
      lastHMRTimestamp: 0,
      transformResult: null as TransformResult | null,
    }
    const updateModuleTransformResult = vi.fn()
    const getModuleById = vi.fn(() => file)
    const env = {
      name: 'client',
      moduleGraph: { getModuleById, updateModuleTransformResult },
      transformRequest: async () => {
        file.transformResult = transform()
        return file.transformResult
      },
    } as unknown as DevEnvironment
    const transform = () =>
      hmr.transform(env, filename, { code: source, map: null }, parseAst, metadata)
    transform()
    for (const change of ['none', 'module', 'file', 'update', 'cache']) {
      const timestamp = file.lastHMRTimestamp + 10
      const options = {
        type: 'update',
        file: filename,
        modules: [file],
        timestamp,
        read: async () => source,
      } as unknown as HotUpdateOptions
      expect(await hmr.update(env, options)).toEqual([file])
      const checked = file.transformResult
      // A second plugin may read this URL before Vite announces the update.
      hmr.hotRequest(env, file.url)
      expect(updateModuleTransformResult).not.toHaveBeenCalled()
      file.transformResult = null
      file.lastHMRTimestamp = timestamp
      if (change === 'file') file.lastInvalidationTimestamp++
      if (change === 'module') getModuleById.mockReturnValueOnce({ ...file })
      if (change === 'update') file.lastHMRTimestamp++
      if (change === 'cache') file.transformResult = { code: 'newer', map: null }
      hmr.hotRequest(env, file.url)
      hmr.hotRequest(env, file.url)
      if (change === 'none') {
        expect(updateModuleTransformResult).toHaveBeenCalledExactlyOnceWith(file, checked)
      } else expect(updateModuleTransformResult).not.toHaveBeenCalled()
      updateModuleTransformResult.mockClear()
    }
  })

  it('serves uncached results only to downloads of the checked notification', async () => {
    const hmr = new StatePreservingHmr()
    const file = {
      file: filename,
      id: filename,
      url: '/Counter.tsx',
      isSelfAccepting: true,
      lastInvalidationTimestamp: 1,
      lastHMRTimestamp: 0,
      transformResult: null,
    }
    const updateModuleTransformResult = vi.fn()
    const getModuleById = vi.fn(() => file)
    const transformRequest = vi.fn(async () => transform())
    const env = {
      name: 'client',
      moduleGraph: { getModuleById, updateModuleTransformResult },
      transformRequest,
    } as unknown as DevEnvironment
    const transform = (): TransformResult =>
      hmr.transform(env, filename, { code: source, map: null }, parseAst, metadata)
    transform()
    const update = {
      type: 'update',
      file: filename,
      modules: [file],
      timestamp: 2,
      read: async () => source,
    } as unknown as HotUpdateOptions
    expect(await hmr.update(env, update)).toEqual([file])
    const expected = await transformRequest.mock.results[0]!.value
    const download = async (timestamp: number) => {
      let pending: Promise<TransformResult | undefined> | undefined
      hmr.trackDownload(file.url + '?t=' + timestamp, () => {
        pending = hmr.hotRequest(env, file.url)?.pending
      })
      return pending
    }
    expect(await download(2)).toBeUndefined()
    file.lastHMRTimestamp = 2
    expect(await download(1)).toBeUndefined()
    getModuleById.mockReturnValueOnce({ ...file })
    expect(await download(2)).toBeUndefined()
    for (let i = 0; i < 2; i++) expect(await download(2)).toBe(expected)
    expect(updateModuleTransformResult).not.toHaveBeenCalled()
    hmr.update(env, { ...update, type: 'delete' })
    expect(await download(2)).toBeUndefined()
  })

  it.each(['cached', 'uncached', 'multiple modules'])(
    'isolates late downloads from a full reload (%s)',
    async kind => {
      const hmr = new StatePreservingHmr()
      const file = {
        file: filename,
        id: filename,
        url: '/Counter.tsx',
        isSelfAccepting: true,
        lastHMRTimestamp: 0,
        lastInvalidationTimestamp: 1,
        transformResult: null as TransformResult | null,
      }
      const urlToModuleMap = new Map([[file.url, file]])
      const invalidateModule = vi.fn()
      const updateModuleTransformResult = vi.fn()
      let code = source
      const transform = () => hmr.transform(env, filename, { code, map: null }, parseAst, metadata)
      const env = {
        name: 'client',
        hot: { send: vi.fn() },
        moduleGraph: {
          urlToModuleMap,
          getModuleById: () => file,
          invalidateModule,
          updateModuleTransformResult,
        },
        transformRequest: async () => {
          const result = transform()
          if (kind === 'cached') file.transformResult = result
          return result
        },
      } as unknown as DevEnvironment
      transform()
      const update = {
        type: 'update',
        file: filename,
        modules: [file],
        timestamp: 2,
        read: async () => code,
      } as unknown as HotUpdateOptions
      expect(await hmr.update(env, update)).toEqual([file])
      file.lastHMRTimestamp = 2
      file.transformResult = null
      code = 'start()'
      await hmr.update(env, {
        ...update,
        timestamp: 3,
        modules:
          kind === 'multiple modules' ? update.modules.concat(update.modules) : update.modules,
      })
      expect(invalidateModule).toHaveBeenCalledExactlyOnceWith(file, undefined, 3, true)
      if (kind === 'cached')
        expect(updateModuleTransformResult).toHaveBeenCalledExactlyOnceWith(
          file,
          file.transformResult,
        )
      else expect(updateModuleTransformResult).not.toHaveBeenCalled()
      const download = async (timestamp: number) => {
        let response: Promise<TransformResult | undefined> | undefined
        hmr.trackDownload(file.url + '?t=' + timestamp, () => {
          response = hmr.hotRequest(env, file.url)?.pending
        })
        return response
      }
      expect((await download(2))?.code).toBe('export {}')
      expect(await download(3)).toBeUndefined()
      expect(hmr.hotRequest(env, file.url)).toBeUndefined()
      urlToModuleMap.set(file.url, { ...file })
      expect(await download(2)).toBeUndefined()
    },
  )

  it('requires a new matching transform in the same client before accepting the edit', async () => {
    const hmr = new StatePreservingHmr()
    const send = vi.fn()
    const file = { file: filename, id: filename, isSelfAccepting: true, url: '/Counter.tsx' }
    const options = {
      type: 'update',
      file: filename,
      modules: [file],
      read: async () => source,
    } as unknown as HotUpdateOptions
    const module = (code: string): TransformResult => ({ code, map: null })
    const transformRequest = vi.fn(async () => module(source))
    const env = { name: 'client', hot: { send }, transformRequest } as unknown as DevEnvironment
    const transform = (code: string) =>
      hmr.transform(env, filename, module(code), parseAst, metadata)
    expect(hmr.update(env, options)).toBeUndefined()
    transform(source)
    for (const change of [
      { type: 'delete' as const },
      { modules: [] },
      { modules: [...options.modules, ...options.modules] },
    ]) {
      expect(hmr.update(env, { ...options, ...change })).toBeUndefined()
      expect(hmr.update(env, options)).toBeUndefined()
      transform(source)
    }
    transformRequest.mockImplementationOnce(async () =>
      transform(source.replace('登录', 'Continue')),
    )
    // An editor can truncate the file briefly before it writes new contents.
    // Vite's read helper waits for the completed save.
    let complete!: (source: string) => void
    const saved = new Promise<string>(resolve => {
      complete = resolve
    })
    const edit = hmr.update(env, { ...options, read: () => saved })
    await Promise.resolve()
    expect(transformRequest).not.toHaveBeenCalled()
    complete(source)
    expect(await edit).toEqual([file])
    expect(send).not.toHaveBeenCalled()
    for (const replacement of [
      () => module(source),
      () => transform(source.replace(draft, '')),
      () => transform('start()'),
    ]) {
      transform(source)
      transformRequest.mockImplementationOnce(async () => replacement())
      expect(await hmr.update(env, options)).toEqual([])
      expect(send).toHaveBeenLastCalledWith({ type: 'full-reload', path: '*' })
    }
  })
})
