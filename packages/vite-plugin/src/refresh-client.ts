// Served only by the client dev server. Use the same runtime imports as the
// transformed module, including any project aliases and Vite deduplication.
type Component = (props: object) => unknown
type Read = () => unknown
type Template = () => Node

interface Internal {
  __fictUseContext(): object
  __fictUseSignal(context: object, initial: unknown, options: { name: string }): Read
  __fictIsHydrating(): boolean
  __fictIsSSR(): boolean
  createSignal(initial: boolean): { (): boolean; (next: boolean): void }
  reactive(read: Read): unknown
}

interface Runtime {
  onDestroy(callback: () => void): void
  batch(callback: () => void): void
  untrack<T>(read: () => T): T
}

interface Instance {
  signals: Map<string, Read>
  saved?: Map<string, unknown> | undefined
  mount: ReturnType<Internal['createSignal']>
  root?: Element | undefined
}

interface Entry {
  view: Component
  implementation: Component
  version: string
  stateCount: number
  instances: Set<Instance>
}

interface Registry {
  signature: string
  entries: Map<string, Entry>
  rendering: WeakMap<object, Instance>
  templates: WeakMap<() => Template, Template>
  blocked: boolean
}

function createEntry(
  name: string,
  implementation: Component,
  version: string,
  stateCount: number,
  registry: Registry,
  internal: Internal,
  runtime: Runtime,
): Entry {
  const instances = new Set<Instance>()
  const entry: Entry = { view, implementation, version, stateCount, instances }

  // Match the runtime's plain component call. The registry entry must never
  // become the receiver of a function declaration or one of its closures.
  function render(props: object) {
    const component = entry.implementation
    return component(props)
  }

  function view(props: object) {
    if (internal.__fictIsHydrating() || internal.__fictIsSSR()) {
      registry.blocked = true
      return render(props)
    }
    if (!stateCount) {
      // A stateless export can also be called directly from another module.
      // Without a renderer there is no owner to refresh or dispose it.
      try {
        internal.__fictUseContext()
      } catch {
        registry.blocked = true
        return render(props)
      }
    }

    // One stable owner per mount. Its reactive child owns the entire revision,
    // so normal replacement tears down listeners, effects and descendant roots.
    const instance: Instance = {
      signals: new Map(),
      mount: internal.createSignal(true),
    }
    instances.add(instance)
    runtime.onDestroy(() => instances.delete(instance))
    return internal.reactive(() => {
      if (!instance.mount()) return null
      function renderRevision() {
        const ctx = internal.__fictUseContext()
        registry.rendering.set(ctx, instance)
        instance.signals.clear()
        try {
          const result = render(props)
          instance.root = result instanceof Element ? result : undefined
          return result
        } catch (error) {
          registry.blocked = true
          throw error
        } finally {
          registry.rendering.delete(ctx)
          instance.saved = undefined
        }
      }
      Object.defineProperty(renderRevision, 'name', { value: name })
      return { type: renderRevision, props: null }
    })
  }

  Object.defineProperty(view, 'name', { value: name })
  return entry
}

function snapshot(instance: Instance): Map<string, unknown> | undefined {
  const values = new Map<string, unknown>()
  for (const [name, read] of instance.signals) {
    const value = read()
    if (
      value !== null &&
      !['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)
    ) {
      return
    }
    values.set(name, value)
  }
  return values
}

function textControl(node: Element | null): node is HTMLInputElement | HTMLTextAreaElement {
  return node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
}

// Restore the cursor only within the same instance. No DOM value is copied
// into the replacement. State must already have restored the field's value.
function captureSelection(instance: Instance) {
  const root = instance.root
  if (!root?.isConnected) return
  const doc = root.ownerDocument
  const active = doc.activeElement
  if (!textControl(active) || !root.contains(active)) return
  const { id, name, type, value, selectionStart, selectionEnd, selectionDirection } = active
  if (selectionStart === null || selectionEnd === null) return

  function uniqueField(container: Element) {
    let match: HTMLInputElement | HTMLTextAreaElement | undefined
    const fields = textControl(container)
      ? [container]
      : container.querySelectorAll('input,textarea')
    for (const field of fields) {
      if (!textControl(field) || field.id !== id || field.name !== name || field.type !== type)
        continue
      if (match) return
      match = field
    }
    return match
  }

  if (uniqueField(root) !== active) return
  return () => {
    const next = instance.root
    if (
      !next?.isConnected ||
      next.ownerDocument !== doc ||
      active.isConnected ||
      doc.activeElement !== doc.body
    )
      return
    const field = uniqueField(next)
    if (!field || field.value !== value) return
    field.focus({ preventScroll: true })
    // A focus handler can replace the field, change its type or edit it.
    if (doc.activeElement === field && field.type === type && field.value === value)
      field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined)
  }
}

export function prepare(
  data: { fict?: Registry },
  signature: string,
  internal: Internal,
  runtime: Runtime,
) {
  const initial = !data.fict
  const registry: Registry = (data.fict ??= {
    signature,
    entries: new Map(),
    rendering: new WeakMap(),
    templates: new WeakMap(),
    blocked: false,
  })
  const updates = new Map<Entry, { implementation: Component; version: string }>()

  return {
    initial,
    // Browsers retain each imported module URL. Keep the parsed DOM bases
    // in the live registry so an old URL retains only its source factory.
    template(create: () => Template) {
      const clone = () => {
        let factory = registry.templates.get(create)
        if (!factory) registry.templates.set(create, (factory = create()))
        return factory()
      }
      return Object.assign(clone, { cloneNode: clone })
    },
    register(name: string, version: string, stateCount: number, implementation: Component) {
      const entry = registry.entries.get(name)
      if (entry) {
        if (entry.version !== version) updates.set(entry, { implementation, version })
        return entry.view
      }
      const next = createEntry(
        name,
        implementation,
        version,
        stateCount,
        registry,
        internal,
        runtime,
      )
      registry.entries.set(name, next)
      return next.view
    },
    signal(context: object, initial: unknown, options: { name: string }) {
      const instance = registry.rendering.get(context)
      const restored = instance?.saved?.has(options.name)
        ? instance.saved.get(options.name)
        : initial
      const signal = internal.__fictUseSignal(context, restored, options)
      instance?.signals.set(options.name, signal)
      return signal
    },
    commit() {
      if (initial) return
      if (registry.signature !== signature) return location.reload()
      // Vite may evaluate the same dependency via /@fs/ and a root-relative
      // URL after an importer changes. No revision needs replacing in it.
      if (!updates.size) return
      if (registry.blocked) return location.reload()
      // Read all live values before replacing any instance. Never share an old
      // signal, effect, callback, memo or hook context with the next revision.
      const pending = new Map<Instance, Map<string, unknown>>()
      let restoreSelection: (() => void) | undefined
      for (const entry of updates.keys()) {
        for (const instance of entry.instances) {
          if (instance.signals.size !== entry.stateCount) return location.reload()
          const values = runtime.untrack(() => snapshot(instance))
          if (!values) return location.reload()
          pending.set(instance, values)
          restoreSelection ??= captureSelection(instance)
        }
      }
      // A normal replacement prepares the next tree before disposing its
      // predecessor. Here the old subscriptions must stop before setup runs.
      runtime.batch(() => {
        for (const instance of pending.keys()) instance.mount(false)
      })
      registry.templates = new WeakMap()
      runtime.batch(() => {
        for (const [entry, update] of updates) Object.assign(entry, update)
        for (const entry of updates.keys()) {
          for (const instance of entry.instances) {
            const values = pending.get(instance)
            if (!values) continue
            instance.saved = values
            instance.mount(true)
          }
        }
      })
      updates.clear()
      restoreSelection?.()
    },
  }
}
