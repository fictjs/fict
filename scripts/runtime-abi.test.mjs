import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const root = new URL('..', import.meta.url).pathname

test('every manifest helper is exported by its runtime ABI subpath', async () => {
  const manifest = JSON.parse(
    await readFile(join(root, 'packages/runtime/runtime-abi.json'), 'utf8'),
  )
  const sources = {
    internal: await readFile(join(root, 'packages/runtime/src/internal.ts'), 'utf8'),
    list: await readFile(join(root, 'packages/runtime/src/internal/list.ts'), 'utf8'),
  }

  for (const helper of manifest.helpers) {
    assert.match(
      sources[helper.module],
      new RegExp(`\\b${escapeRegExp(helper.export)}\\b`),
      `${helper.key} (${helper.export}) is absent from ${helper.module}`,
    )
  }
})

test('v1 compiler output and v1 runtimes share the frozen Core imports in both directions', async () => {
  const read = async file => JSON.parse(await readFile(join(root, file), 'utf8'))
  const baseline = await read('scripts/fixtures/runtime-abi-v1.json')
  const manifest = await read('packages/runtime/runtime-abi.json')
  assert.equal(manifest.version, baseline.version)
  assert.deepEqual(manifest.families, baseline.families)
  const coreImports = manifest.helpers
    .filter(helper => helper.stability === 'core')
    .map(helper => `${helper.module}/${helper.export}`)
    .sort()
  assert.deepEqual(coreImports, baseline.coreImports)
})

test('the v1 freeze describes the implemented macro, hook and DOM call signatures', async () => {
  const document = await readFile(join(root, 'docs/api-freeze-v1.md'), 'utf8')
  const declarations = Array.from(
    document.matchAll(/```typescript\n([\s\S]*?)\n```/g),
    match => match[1],
  ).join('\n')
  function signatures(text) {
    const ast = ts.createSourceFile('api.ts', text, ts.ScriptTarget.Latest, true)
    const compact = node => node?.getText(ast).replace(/\s+/g, '')
    const result = new Map()
    for (const fn of ast.statements.filter(ts.isFunctionDeclaration)) {
      if (!fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue
      const name = fn.name?.text
      const overloads = result.get(name) ?? []
      // A function with overloads exposes only the declarations above its body.
      if (fn.body && overloads.length) continue
      overloads.push({
        generics: fn.typeParameters?.map(compact) ?? [],
        parameters: fn.parameters.map(parameter => ({
          type:
            compact(parameter.type) ??
            ([ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.TrueKeyword].includes(
              parameter.initializer?.kind,
            )
              ? 'boolean'
              : undefined),
          optional: !!(parameter.questionToken || parameter.initializer),
          rest: !!parameter.dotDotDotToken,
        })),
        result: compact(fn.type),
      })
      result.set(name, overloads)
    }
    return result
  }
  const documented = signatures(declarations)
  const contracts = {
    'hooks.ts': [
      '__fictUseContext',
      '__fictPushContext',
      '__fictPopContext',
      '__fictResetContext',
      '__fictRender',
    ],
    'hook-slots.ts': [
      '__fictUseSignal',
      '__fictUseMemo',
      '__fictUseAsyncMemo',
      '__fictUseEffect',
      '__fictUsePostEffect',
    ],
    'props.ts': ['__fictProp', 'mergeProps', 'keyed', 'prop'],
    'props-copy.ts': ['__fictPropsRest'],
    'suspense.ts': ['createSuspenseToken'],
    'async-memo.ts': ['createAsyncMemo'],
    'async-effect.ts': ['createAsyncEffect'],
    'memo.ts': ['createMemo'],
    'effect.ts': ['createEffect', 'createPostEffect', 'createRenderEffect'],
    'compiled-bindings.ts': ['bindText', 'bindAttribute', 'bindProperty'],
    'compiled-children.ts': ['insert', 'createConditional'],
    'compiled-props.ts': ['spread'],
    'internal.ts': ['assign'],
    'constants.ts': ['getPropAlias'],
    'node-ops.ts': ['toNodeArray', 'insertNodesBefore'],
    'list-helpers.ts': ['createKeyedList', 'moveNodesBefore'],
    'reconcile.ts': ['reconcileArrays'],
    'binding.ts': [
      'bindClass',
      'bindStyle',
      'bindEvent',
      'bindRef',
      'callEventHandler',
      'createPortal',
      'delegateEvents',
      'clearDelegatedEvents',
      'addEventListener',
      'classList',
      'createShow',
      'createTextBinding',
      'createChildBinding',
      'createAttributeBinding',
      'createStyleBinding',
      'createClassBinding',
    ],
  }
  async function compare(file, names) {
    const implemented = signatures(await readFile(join(root, file), 'utf8'))
    for (const name of names) {
      assert.ok(documented.has(name) && implemented.has(name), `${file}: ${name}`)
      assert.deepEqual(documented.get(name), implemented.get(name), name)
    }
  }
  for (const [file, names] of Object.entries(contracts)) {
    await compare(`packages/runtime/src/${file}`, names)
  }
  for (const file of ['index.ts', 'slim.ts']) {
    await compare(`packages/fict/src/${file}`, ['$state', '$effect', '$async'])
  }
})

test('manifest keys and exports are unique', async () => {
  const manifest = JSON.parse(
    await readFile(join(root, 'packages/runtime/runtime-abi.json'), 'utf8'),
  )
  assert.equal(new Set(manifest.helpers.map(helper => helper.key)).size, manifest.helpers.length)
  const exported = manifest.helpers.map(helper => `${helper.module}:${helper.export}`)
  assert.equal(new Set(exported).size, exported.length)
})

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
