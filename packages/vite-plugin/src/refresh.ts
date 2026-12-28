import { fileURLToPath } from 'node:url'

import type { ModuleReactiveMetadata } from '@fictjs/compiler'
import type { Node, Program } from 'estree'
import MagicString from 'magic-string'
import type { DevEnvironment, HotUpdateOptions, TransformResult } from 'vite'

import { composeEditMap } from './edit-map'
import { planRefresh, type RefreshPlan } from './refresh-signature'

export const refreshImport = 'virtual:fict-refresh'
const clientPath = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './refresh-client.ts' : './refresh-client.js',
    import.meta.url,
  ),
)

function range(node: Node) {
  // Both Vite parsers expose UTF-16 source offsets on ESTree nodes.
  const { start, end } = node as Node & { start: number; end: number }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new Error('Missing source range for Fict refresh')
  }
  return { start, end }
}

function instrument(result: TransformResult, filename: string, plan: RefreshPlan): TransformResult {
  const edited = new MagicString(result.code)
  const { family, signature, boundaries, mount } = plan
  edited.prepend(`import { prepare as __fictHotPrepare } from "${refreshImport}";
import * as __fictHotAPI from "${family}";
import * as __fictHotInternal from "${family}/internal";
const __fictHot = __fictHotPrepare(import.meta.hot?.data ?? {}, "${signature}", __fictHotInternal, __fictHotAPI);
`)
  for (const { view, name, version, signals } of boundaries) {
    for (const callee of signals) {
      const { start, end } = range(callee)
      edited.overwrite(start, end, '__fictHot.signal')
    }
    const { start, end } = range(view)
    const registration = `__fictHot.register(${JSON.stringify(name)}, "${version}", ${signals.length}, `
    if (view.type === 'FunctionDeclaration') {
      edited.appendLeft(end, `\n${name} = ${registration}${name});`)
    } else {
      edited.prependRight(start, registration)
      edited.appendLeft(end, ')')
    }
  }
  if (mount) edited.prependRight(range(mount).start, 'if (__fictHot.initial) ')
  edited.append(`
__fictHot.commit();
if (import.meta.hot) import.meta.hot.accept(next => { if (!next) location.reload() });
`)
  return {
    code: edited.toString(),
    map: result.map
      ? (composeEditMap(edited, filename, result.map) as TransformResult['map'])
      : null,
  }
}

export function reload(environment: DevEnvironment): [] {
  environment.hot.send({ type: 'full-reload', path: '*' })
  return []
}

export class StatePreservingHmr {
  readonly clientPath = clientPath
  private readonly plans = new WeakMap<object, Map<string, { signature: string }>>()

  transform(
    environment: { name: string },
    filename: string,
    result: TransformResult,
    parse: (code: string) => Program,
    metadata: ModuleReactiveMetadata,
  ) {
    if (environment.name !== 'client' || !/\.tsx$/i.test(filename)) return result
    let plans = this.plans.get(environment)
    if (!plans) this.plans.set(environment, (plans = new Map()))
    plans.delete(filename)
    if (result.code.includes('__fictHot') || result.code.includes('import.meta.hot')) return result
    // Ineligible output or an unsupported parser must leave the original module
    // and the ordinary full-reload policy intact.
    try {
      const plan = planRefresh(parse(result.code), metadata)
      if (!plan) return result
      const output = instrument(result, filename, plan)
      plans.set(filename, { signature: plan.signature })
      return output
    } catch {
      return result
    }
  }

  update(environment: DevEnvironment, update: HotUpdateOptions) {
    const { file, modules, type } = update
    const node = modules[0]
    const plans = this.plans.get(environment)
    const previous = plans?.get(file)
    if (
      type !== 'update' ||
      !previous ||
      modules.length !== 1 ||
      node?.id !== file ||
      node.file !== file ||
      !node.isSelfAccepting
    )
      return undefined

    // Inspect the actual new compiler output in the new metadata generation.
    // A self-accept callback runs *after* module evaluation, too late to prevent
    // an incompatible module from running new top-level side effects.
    return environment.transformRequest(node.url).then(result => {
      const next = plans?.get(file)
      if (
        !result ||
        !node.isSelfAccepting ||
        !next ||
        next === previous ||
        next.signature !== previous.signature
      ) {
        return reload(environment)
      }
      return modules
    })
  }
}
