import type { ResolvedMetadataInput, TemplateExports } from '@fictjs/compiler'
import type { Node } from 'estree'
import type { Rollup } from 'vite'

import { runtimeEntry } from './template-exports'

type Context = Pick<Rollup.PluginContext, 'resolve' | 'load' | 'getModuleInfo' | 'parse'> & {
  environment?: object
}

interface Producer {
  environment: object
  code: string
  exports: TemplateExports
}

// Vite 7 reprints TypeScript modules after pre transforms. In particular
// template("<div class=\"x\">") can become template('<div class="x">').
// Compare decoded strings while keeping observable raw tagged templates.
function programField(this: { type?: string; value?: unknown }, key: string, value: unknown) {
  if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') return
  // Rollup exposes the actual bigint. Keep its type and full precision.
  if (typeof value === 'bigint') return { bigint: value.toString() }
  if (key === 'raw' && this.type === 'Literal' && typeof this.value === 'string') return
  // A string containing both quote characters may be printed with backticks.
  // Only a plain untagged template without substitutions is a string literal.
  const node = value as Node | undefined
  if (
    node?.type === 'TemplateLiteral' &&
    this.type !== 'TaggedTemplateExpression' &&
    !node.expressions.length
  ) {
    const text = node.quasis[0]?.value.cooked
    if (typeof text === 'string') return { type: 'Literal', value: text }
  }
  return value
}

function sameOutput(ctx: Context, emitted: string, loaded: string) {
  if (emitted === loaded) return true
  try {
    return (
      JSON.stringify(ctx.parse(emitted), programField) ===
      JSON.stringify(ctx.parse(loaded), programField)
    )
  } catch {
    return false
  }
}

async function sharedRuntime(
  ctx: Context,
  id: string,
  runtime: string,
  isArtifact: (id: string) => boolean,
) {
  const internal = runtime + '/internal'
  const [api, helpers] = await Promise.all(
    [runtime, internal].map(source => ctx.resolve(source, id, { skipSelf: true })),
  )
  if (
    !api ||
    !helpers ||
    api.external ||
    helpers.external ||
    api.syntheticNamedExports ||
    helpers.syntheticNamedExports ||
    !isArtifact(api.id) ||
    !isArtifact(helpers.id) ||
    !api.id.endsWith('/index.js') ||
    helpers.id !== api.id.slice(0, -'index.js'.length) + 'internal.js'
  )
    return undefined
  const entry = await runtimeEntry(ctx, internal, id, isArtifact)
  return entry?.exports?.includes('__fictRenderTemplate') ? helpers.id : undefined
}

/** One client build. Only finished local transforms can publish contracts.
 * Never start or wait for an application transform from the linker. */
export class TemplateLinks {
  private readonly producers = new Map<string, Producer>()
  private readonly cycles = new Set<string>()

  skipCycle(ids: string[]) {
    for (const id of ids) {
      this.cycles.add(id)
      this.producers.delete(id)
    }
  }

  record(id: string, environment: object, code: string, exports?: TemplateExports) {
    if (exports?.depths && Object.keys(exports.depths).length && !this.cycles.has(id)) {
      this.producers.set(id, { environment, code, exports })
    } else this.producers.delete(id)
  }

  async resolve(
    ctx: Context,
    id: string,
    dependencies: ResolvedMetadataInput[],
    isArtifact: (id: string) => boolean,
  ): Promise<Record<string, TemplateExports> | undefined> {
    if (!this.producers.size || this.cycles.has(id)) return
    const imports = new Map<string, TemplateExports>()
    const runtimes = new Map<string, string | undefined>()
    for (const { request, resolvedId, status } of dependencies) {
      if (status !== 'resolved' || !resolvedId || resolvedId === id || /[?#\0]/.test(request))
        continue
      const producer = this.producers.get(resolvedId)
      if (!producer || producer.environment !== ctx.environment) continue
      const { runtime, depths } = producer.exports
      if (!dependencies.some(dep => dep.request === runtime)) continue

      const resolved = await ctx.resolve(request, id, { skipSelf: true })
      if (
        !resolved ||
        resolved.external ||
        resolved.syntheticNamedExports ||
        resolved.id !== resolvedId
      )
        continue
      const info = ctx.getModuleInfo(resolvedId)
      if (
        !info?.code ||
        info.id !== resolvedId ||
        info.isExternal ||
        info.syntheticNamedExports ||
        !Object.keys(depths).every(name => info.exports?.includes(name)) ||
        !sameOutput(ctx, producer.code, info.code)
      )
        continue
      if (!runtimes.has(runtime)) {
        runtimes.set(runtime, await sharedRuntime(ctx, id, runtime, isArtifact))
      }
      const helpers = runtimes.get(runtime)
      if (!helpers || !info.importedIds.includes(helpers)) continue
      const origin = await ctx.resolve(runtime + '/internal', resolvedId, { skipSelf: true })
      if (origin?.id === helpers && !origin.external && !origin.syntheticNamedExports) {
        imports.set(request, producer.exports)
      }
    }
    return imports.size ? Object.fromEntries(imports) : undefined
  }
}
