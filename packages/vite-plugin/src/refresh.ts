import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'

import type { ModuleReactiveMetadata } from '@fictjs/compiler'
import type { Program } from 'estree'
import MagicString from 'magic-string'
import type { DevEnvironment, HotUpdateOptions, TransformResult } from 'vite'

import { composeEditMap, sourceRange } from './edit-map'
import { RefreshLibraries } from './refresh-libraries'
import { planRefresh, type RefreshPlan } from './refresh-signature'

export const refreshImport = 'virtual:fict-refresh'
const clientPath = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './refresh-client.ts' : './refresh-client.js',
    import.meta.url,
  ),
)

function instrument(result: TransformResult, filename: string, plan: RefreshPlan): TransformResult {
  const edited = new MagicString(result.code)
  const { family, signature, boundaries, mount } = plan
  edited.prepend(`import { prepare as __fictHotPrepare } from "${refreshImport}";
import * as __fictHotAPI from "${family}";
import * as __fictHotInternal from "${family}/internal";
const __fictHot = __fictHotPrepare(import.meta.hot?.data ?? {}, "${signature}", __fictHotInternal, __fictHotAPI);
`)
  for (const template of plan.templates) {
    const { start, end } = sourceRange(template)
    edited.prependRight(start, '__fictHot.template(() => ')
    edited.appendLeft(end, ')')
  }
  for (const { view, name, version, signals } of boundaries) {
    for (const callee of signals) {
      const { start, end } = sourceRange(callee)
      edited.overwrite(start, end, '__fictHot.signal')
    }
    const { start, end } = sourceRange(view)
    const registration = `__fictHot.register(${JSON.stringify(name)}, "${version}", ${signals.length}, `
    if (view.type === 'FunctionDeclaration') {
      edited.appendLeft(end, `\n${name} = ${registration}${name});`)
    } else {
      edited.prependRight(start, registration)
      edited.appendLeft(end, ')')
    }
  }
  if (mount) edited.prependRight(sourceRange(mount).start, 'if (__fictHot.initial) ')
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

interface Approved {
  node: HotUpdateOptions['modules'][number]
  result: TransformResult
  timestamp: number
  invalidation: number | null
}

class InterruptedSave extends Error {}

class Preflight {
  signature?: string
  superseded = false
  approved?: Approved
  private resolve?: (result?: TransformResult) => void
  private retryEmptyInput = false
  pending?: Promise<TransformResult | undefined>

  constructor(
    readonly environment: DevEnvironment,
    readonly file: string,
  ) {
    this.pending = new Promise(resolve => {
      this.resolve = resolve
    })
  }

  checkInput(id: unknown, code: unknown) {
    if (this.retryEmptyInput && id === this.file && code === '') throw new InterruptedSave()
  }

  async load(url: string, update: HotUpdateOptions) {
    // Vite waits for a truncated file to be written. A second save can
    // still empty it between this read and the actual pipeline input.
    this.retryEmptyInput = !!(await update.read())
    if (this.superseded) return
    try {
      return await this.environment.transformRequest(url)
    } catch (error) {
      if (!(error instanceof InterruptedSave) || this.superseded) throw error
    } finally {
      this.retryEmptyInput = false
    }
    // Retry the whole loader once, preserving custom loaders and source
    // maps. A consistently empty module follows the usual reload path.
    await update.read()
    if (this.superseded) return
    return this.environment.transformRequest(url)
  }

  supersede() {
    this.superseded = true
    this.finish()
  }

  finish(result?: TransformResult) {
    this.resolve?.(result)
    delete this.resolve
    delete this.pending
  }
}

export class StatePreservingHmr {
  readonly clientPath = clientPath
  private readonly libraries = new WeakMap<object, RefreshLibraries>()
  private readonly plans = new WeakMap<
    object,
    Map<string, { signature: string; pending?: Preflight; approved?: Approved }>
  >()
  private readonly preflights = new AsyncLocalStorage<Preflight>()
  private readonly downloads = new AsyncLocalStorage<number>()
  private readonly requests = new WeakMap<object, Map<string, Preflight>>()
  private readonly retired = new WeakMap<Approved['node'], number>()

  // Vite removes the update timestamp before calling transformRequest.
  trackDownload(url: string | undefined, next: () => void) {
    const timestamp = url?.match(/[?&]t=(\d+)(?:&|$)/)?.[1]
    if (timestamp) this.downloads.run(Number(timestamp), next)
    else next()
  }

  librariesFor(environment: object) {
    if (!('name' in environment) || environment.name !== 'client') return
    let libraries = this.libraries.get(environment)
    if (!libraries) this.libraries.set(environment, (libraries = new RefreshLibraries()))
    return libraries
  }

  preflightFor(environment: object) {
    const active = this.preflights.getStore()
    return active?.environment === environment ? active : undefined
  }

  hotRequest(environment: Partial<Pick<DevEnvironment, 'moduleGraph'>>, url: string) {
    const download = this.downloads.getStore()
    if (download !== undefined) {
      const node = environment.moduleGraph?.urlToModuleMap?.get(url)
      const last = node && this.retired.get(node)
      // An update import can arrive after the reload decision but before its
      // notification reaches that tab. Never run new module setup in the old page.
      if (last !== undefined && download <= last)
        return { pending: Promise.resolve({ code: 'export {}', map: null }) }
    }
    const requests = this.requests.get(environment)
    const check = requests?.get(url)
    if (!check) return
    const prior = check.approved
    if (check.pending || (prior && prior.invalidation !== prior.node.lastInvalidationTimestamp)) {
      // A later save or a detached request can invalidate the graph before
      // the browser downloads this revision. Keep the checked response for
      // each tab receiving that notification, outside Vite's shared cache.
      if (
        prior &&
        download === prior.timestamp &&
        prior.node.lastHMRTimestamp === prior.timestamp &&
        check.environment.moduleGraph.getModuleById(check.file) === prior.node
      ) {
        return { pending: Promise.resolve(prior.result) }
      }
      return check.pending ? check : undefined
    }
    if (prior) {
      const { node, result, timestamp } = prior
      // Another plugin can read the URL before Vite announces the update.
      if (node.lastHMRTimestamp < timestamp && node.transformResult === result) return check
      // Vite invalidates the transformed node when announcing the update.
      // Reading the file again could execute a later, unchecked revision.
      // Restore only Vite's own result for this exact module and invalidation.
      const graph = check.environment.moduleGraph
      if (
        node.lastHMRTimestamp === timestamp &&
        !node.transformResult &&
        node.isSelfAccepting &&
        graph.getModuleById(check.file) === node
      ) {
        graph.updateModuleTransformResult(node, result)
      }
    }
    requests?.delete(url)
    return check
  }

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
    const check = this.preflightFor(environment)
    if (check?.file === filename) delete check.signature
    else {
      const published = plans.get(filename)?.approved
      if (published) this.requests.get(environment)?.delete(published.node.url)
      plans.delete(filename)
    }
    if (result.code.includes('__fictHot') || result.code.includes('import.meta.hot')) return result
    // Ineligible output or an unsupported parser must leave the original module
    // and the ordinary full-reload policy intact.
    try {
      const plan = planRefresh(parse(result.code), metadata)
      if (!plan) return result
      const output = instrument(result, filename, plan)
      // An overlapping save must compare against the module that the browser
      // loaded. The candidate is private until the entire Vite pipeline settles.
      if (check?.file === filename) check.signature = plan.signature
      else plans.set(filename, { signature: plan.signature })
      return output
    } catch {
      return result
    }
  }

  private retireDownloads(
    environment: DevEnvironment,
    prior: Approved | undefined,
    timestamp: number,
    result?: TransformResult,
  ) {
    if (!prior || prior.timestamp >= timestamp) return
    const { node } = prior
    const graph = environment.moduleGraph
    if (!node.id || graph.getModuleById(node.id) !== node) return
    this.retired.set(node, prior.timestamp)
    // Full reloads bypass Vite's usual update invalidation. Give fresh
    // imports a distinct timestamp so they cannot reuse the old download URL.
    if (node.lastHMRTimestamp >= timestamp) return
    const cached = result && node.transformResult === result
    graph.invalidateModule(node, undefined, timestamp, true)
    if (cached) graph.updateModuleTransformResult(node, result)
  }

  update(environment: DevEnvironment, update: HotUpdateOptions) {
    const { file, modules, type, timestamp } = update
    const node = modules[0]
    const plans = this.plans.get(environment)
    const previous = plans?.get(file)
    previous?.pending?.supersede()
    let requests = this.requests.get(environment)
    if (previous?.approved) requests?.delete(previous.approved.node.url)
    if (node?.file === file) requests?.delete(node.url)
    if (
      type !== 'update' ||
      !previous ||
      modules.length !== 1 ||
      node?.id !== file ||
      node.file !== file ||
      !node.isSelfAccepting
    ) {
      if (type === 'update') this.retireDownloads(environment, previous?.approved, timestamp)
      plans?.delete(file)
      return undefined
    }

    // Inspect the actual new compiler output in the new metadata generation.
    // A self-accept callback runs *after* module evaluation, too late to prevent
    // an incompatible module from running new top-level side effects.
    const check = new Preflight(environment, file)
    if (previous.approved?.node === node) check.approved = previous.approved
    if (!requests) this.requests.set(environment, (requests = new Map()))
    requests.set(node.url, check)
    previous.pending = check
    return this.preflights.run(check, async () => {
      let accepted: TransformResult | undefined
      try {
        const result = await check.load(node.url, update)
        if (check.superseded) return []
        if (!result || !node.isSelfAccepting || check.signature !== previous.signature) {
          this.retireDownloads(environment, check.approved, timestamp, result ?? undefined)
          // A full reload may reuse this exact Vite transform from the cache.
          if (result && check.signature) plans?.set(file, { signature: check.signature })
          else plans?.delete(file)
          return reload(environment)
        }
        // Only an entry actually cached by Vite may be restored to the graph.
        // A completed transform can still serve its own announced timestamp.
        const invalidation = node.transformResult === result ? node.lastInvalidationTimestamp : null
        check.approved = { node, result, timestamp, invalidation }
        previous.approved = check.approved
        accepted = result
        return modules
      } catch (error) {
        if (check.superseded) return []
        throw error
      } finally {
        if (!accepted && requests.get(node.url) === check) requests.delete(node.url)
        check.finish(accepted)
        if (previous.pending === check) delete previous.pending
      }
    })
  }
}
