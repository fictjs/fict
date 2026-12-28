import type { Program, VariableDeclaration } from 'estree'
import MagicString from 'magic-string'
import type { Rollup, TransformResult } from 'vite'

import { composeEditMap, sourceRange } from './edit-map'

type Context = Pick<Rollup.PluginContext, 'resolve' | 'load' | 'parse'>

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
    resolved.external ||
    resolved.syntheticNamedExports ||
    resolved.id === importer ||
    resolved.id.startsWith('\0') ||
    !/\.m?js$/.test(resolved.id) ||
    !isArtifact(resolved.id)
  )
    return undefined
  const info = await ctx.load({ ...resolved, resolveDependencies: true })
  if (!info || info.id !== resolved.id || info.isExternal || info.syntheticNamedExports)
    return undefined
  return info
}

async function runtimeExports(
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
  return info.exports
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
  const names = await runtimeExports(ctx, probes.source, id, isArtifact)
  if (!names || !probes.pairs.every(pair => names.includes(pair.name))) return result
  const edited = new MagicString(result.code)
  for (const { name, local, flag, first, second } of probes.pairs) {
    edited.overwrite(
      sourceRange(first).start,
      sourceRange(second).end,
      `const ${local} = ${probes.namespace}.${name};\nconst ${flag} = true;`,
    )
  }
  return {
    code: edited.toString(),
    map: result.map ? (composeEditMap(edited, id, result.map) as TransformResult['map']) : null,
  }
}
