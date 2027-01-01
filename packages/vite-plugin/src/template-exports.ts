import MagicString from 'magic-string'
import type { Rollup, TransformResult } from 'vite'

import { composeEditMap, sourceRange } from './edit-map'

type Context = Pick<Rollup.PluginContext, 'resolve' | 'load' | 'parse'> & { environment?: object }
type Program = ReturnType<Context['parse']>
type VariableDeclaration = Extract<Program['body'][number], { type: 'VariableDeclaration' }>

// Check Rollup's extra flags when available. Rolldown omits them.
export function isExternalOrSynthetic(module: Rollup.ResolvedId | Rollup.ModuleInfo) {
  return (
    ('external' in module && !!module.external) ||
    ('isExternal' in module && !!module.isExternal) ||
    ('syntheticNamedExports' in module && !!module.syntheticNamedExports)
  )
}

function constant(node: VariableDeclaration) {
  return node.kind === 'const' && node.declarations.length === 1 ? node.declarations[0] : undefined
}

function probe(first: VariableDeclaration, second: VariableDeclaration, namespace: string) {
  const read = constant(first)
  const check = constant(second)
  if (
    read?.init?.type !== 'Identifier' ||
    read.init.name !== namespace ||
    read.id.type !== 'ObjectPattern' ||
    read.id.properties.length !== 1 ||
    check?.id.type !== 'Identifier' ||
    check.init?.type !== 'BinaryExpression' ||
    check.init.operator !== 'in' ||
    check.init.right.type !== 'Identifier' ||
    check.init.right.name !== namespace ||
    check.init.left.type !== 'Literal'
  )
    return undefined

  const member = read.id.properties[0]
  if (
    member?.type !== 'Property' ||
    member.computed ||
    member.key.type !== 'Identifier' ||
    member.value.type !== 'Identifier'
  )
    return undefined
  const name = member.key.name
  if (
    !/^__fict[A-Z]\w+$/.test(name) ||
    check.init.left.value !== name ||
    member.value.name.replace(/_+$/, '') !== name ||
    check.id.name.replace(/_+$/, '') !== name + 'Available'
  )
    return undefined
  return { name, local: member.value.name, flag: check.id.name, first, second }
}

function templateProbes({ body }: Program) {
  for (const [index, statement] of body.entries()) {
    if (statement.type !== 'ImportDeclaration' || statement.specifiers.length !== 1) continue
    const spec = statement.specifiers[0]
    const source = statement.source.value
    if (
      spec?.type !== 'ImportNamespaceSpecifier' ||
      !/^__fictTemplates_*$/.test(spec.local.name) ||
      (source !== 'fict/internal' && source !== '@fictjs/runtime/internal')
    )
      continue
    const namespace = spec.local.name
    const pairs = []
    for (let i = index + 1; i < body.length; i += 2) {
      const first = body[i]
      const second = body[i + 1]
      if (first?.type !== 'VariableDeclaration' || second?.type !== 'VariableDeclaration') break
      const pair = probe(first, second, namespace)
      if (!pair) break
      pairs.push(pair)
    }
    if (pairs.length) return { namespace, source, pairs }
  }
  return undefined
}

// Use the actual resolved and transformed exports. A package version or a
// workspace path cannot establish which runtime a consuming build will bundle.
async function runtimeModule(
  ctx: Context,
  source: string,
  importer: string,
  isArtifact: (id: string) => boolean,
) {
  const resolved = await ctx.resolve(source, importer, { skipSelf: true })
  if (
    !resolved ||
    isExternalOrSynthetic(resolved) ||
    resolved.id === importer ||
    resolved.id.startsWith('\0') ||
    !/\.m?js$/.test(resolved.id) ||
    !isArtifact(resolved.id)
  )
    return undefined
  const info = await ctx.load({ ...resolved, resolveDependencies: true })
  if (!info || info.id !== resolved.id || isExternalOrSynthetic(info)) return undefined
  return info
}

export async function runtimeEntry(
  ctx: Context,
  source: string,
  importer: string,
  isArtifact: (id: string) => boolean,
) {
  let info = await runtimeModule(ctx, source, importer, isArtifact)
  if (!info) return undefined
  // The public fict/internal bridge contains just one star re-export.
  // Never assume a custom barrel has an equivalent namespace.
  if (source === 'fict/internal' && info.code && info.importedIds.length === 1) {
    const statements = ctx
      .parse(info.code)
      .body.filter(
        item =>
          !(
            item.type === 'ExportNamedDeclaration' &&
            !item.declaration &&
            !item.source &&
            !item.specifiers.length
          ),
      )
    const [star] = statements
    if (
      statements.length === 1 &&
      star?.type === 'ExportAllDeclaration' &&
      !star.exported &&
      star.source.value === '@fictjs/runtime/internal'
    ) {
      const target = await runtimeModule(ctx, star.source.value, info.id, isArtifact)
      if (!target || target.id !== info.importedIds[0]) return undefined
      info = target
    }
  }
  return info
}

function localExports(ctx: Context, code: string) {
  const declared = new Set<string>()
  let program: Program
  try {
    program = ctx.parse(code)
  } catch {
    return
  }
  for (const item of program.body) {
    if (item.type === 'ExportAllDeclaration' || item.type === 'ExportDefaultDeclaration') return
    if (item.type !== 'ExportNamedDeclaration') continue
    if (item.source || item.declaration) return
    for (const { exported } of item.specifiers) {
      if (exported.type !== 'Identifier') return
      declared.add(exported.name)
    }
  }
  return declared
}

// A missing name in ModuleInfo alone may be supplied by a star re-export.
// Older runtime builds have an explicit list of local exports. Parse that
// module once per environment and compare with each resolution's live names.
const previousRuntime = new WeakMap<object, { code: string; names: Set<string> | undefined }>()

function completeNamedExports(ctx: Context, code: string | null, names: string[]) {
  if (!code || !names.length) return false
  const key = ctx.environment ?? ctx
  let previous = previousRuntime.get(key)
  if (previous?.code !== code) {
    previous = { code, names: localExports(ctx, code) }
    previousRuntime.set(key, previous)
  }
  const declared = previous.names
  return declared?.size === names.length && names.every(name => declared.has(name))
}

/** Rolldown materializes the entire namespace on destructuring, including
 * hydration and Preview. Only fold the compiler's exact optional probes in
 * final application builds. Unproven helpers keep the original v1 fallback. */
export async function bindTemplateExports(
  ctx: Context,
  id: string,
  result: TransformResult,
  isArtifact: (id: string) => boolean,
): Promise<TransformResult> {
  if (!result.code.includes('import * as __fictTemplates')) return result
  const probes = templateProbes(ctx.parse(result.code))
  if (!probes) return result
  const entry = await runtimeEntry(ctx, probes.source, id, isArtifact)
  if (!entry?.exports) return result
  const names = entry.exports
  if (
    probes.pairs.some(pair => !names.includes(pair.name)) &&
    !completeNamedExports(ctx, entry.code, names)
  )
    return result
  const edited = new MagicString(result.code)
  for (const { name, local, flag, first, second } of probes.pairs) {
    const available = names.includes(name)
    const value = available ? `${probes.namespace}.${name}` : 'void 0'
    edited.overwrite(
      sourceRange(first).start,
      sourceRange(second).end,
      `const ${local} = ${value};\nconst ${flag} = ${available};`,
    )
  }
  return {
    code: edited.toString(),
    map: result.map ? (composeEditMap(edited, id, result.map) as TransformResult['map']) : null,
  }
}
