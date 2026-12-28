import path from 'node:path'

import type { DocumentRegistry } from 'typescript'

interface TypeScript {
  createDocumentRegistry(): DocumentRegistry
}

export function isStandardLibrary(filename: string, directory: string): boolean {
  return (
    path.dirname(path.normalize(filename)) === directory &&
    /^lib(?:\.[\w.-]+)?\.d\.ts$/.test(path.basename(filename))
  )
}

function createRegistry(ts: TypeScript, directory: string) {
  const registry = ts.createDocumentRegistry()
  if (!Object.getOwnPropertyDescriptor(registry, 'acquireDocumentWithKey')?.writable)
    return registry
  const acquire = registry.acquireDocumentWithKey.bind(registry)
  const pinned = new Set<string>()
  registry.acquireDocumentWithKey = (...args) => {
    const [filename, id] = args
    // TypeScript releases the service's references when it is disposed.
    // Hold one extra reference only for each bundled library declaration.
    if (!pinned.has(id) && isStandardLibrary(filename, directory)) {
      acquire(...args)
      pinned.add(id)
    }
    return acquire(...args)
  }
  return registry
}

/** A single idle document registry per dev client. Each new language service
 * gets its own project, resolver, checker and set of watched paths. */
export class RefreshLibraries {
  private generation = 0
  private entry?: {
    ts: TypeScript
    configHash: string
    directory: string
    registry: DocumentRegistry
    idle: boolean
  }

  acquire(ts: TypeScript, configHash: string, directory: string) {
    const previous = this.entry
    // A detached request may still use its old project. Never lend its
    // registry to a new generation, even if both configs are identical.
    const registry =
      previous?.idle &&
      previous.ts === ts &&
      previous.configHash === configHash &&
      previous.directory === directory
        ? previous.registry
        : createRegistry(ts, directory)
    const entry = { ts, configHash, directory, registry, idle: false }
    this.entry = entry
    return {
      registry,
      // Application versions start at zero in each new project. Keep them
      // distinct even if a failed type check left an acquired document behind.
      projectPrefix: `${++this.generation}:`,
      release: () => {
        entry.idle = true
      },
    }
  }
}
