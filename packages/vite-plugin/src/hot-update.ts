import type { HotUpdateOptions } from 'vite'

type Update = Pick<HotUpdateOptions, 'type' | 'file' | 'modules'>

// Chokidar suppresses changes to the same path for 50 ms. A fast transform
// can publish the first save before the last, suppressed write. Check once
// after that window without delaying the first update.
const changeWindow = 50

async function readChange(update: HotUpdateOptions) {
  try {
    return await update.read()
  } catch {
    // Deletion, renames and read failures follow Vite's ordinary hooks.
    return undefined
  }
}

export class TrailingChanges {
  private readonly timers = new Map<string, NodeJS.Timeout>()

  observe(update: HotUpdateOptions, check: boolean) {
    const { file, server, type } = update
    clearTimeout(this.timers.get(file))
    this.timers.delete(file)
    if (!check || type !== 'update' || !server?.watcher || server.config.server.watch === null)
      return
    const { usePolling, interval } = server.watcher.options
    if (usePolling && (interval ?? 100) >= changeWindow) return
    const initial = readChange(update)
    const timer = setTimeout(async () => {
      const before = await initial
      if (this.timers.get(file) !== timer) return
      const after = before === undefined ? undefined : await readChange(update)
      if (this.timers.get(file) !== timer) return
      this.timers.delete(file)
      // Run a missed save through Vite's normal invalidation and HMR hooks.
      if (after !== undefined && after !== before) server.watcher.emit('change', file)
    }, changeWindow)
    this.timers.set(file, timer.unref())
  }

  clear() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}

// A CSS import in JS normally has a JS module node. Vite can replace its
// style in place only when every representation accepts the update itself.
function acceptsStyleUpdate({ type, file, modules }: Update): boolean {
  return (
    type === 'update' &&
    /\.css$/i.test(file) &&
    !/\.module\.css$/i.test(file) &&
    modules.length > 0 &&
    modules.every(
      node =>
        node.isSelfAccepting === true &&
        node.file === file &&
        (node.id === file || node.id === file + '?direct'),
    )
  )
}

export function affectsFictImporter(
  update: Update,
  shouldCompile: (id: string) => boolean,
): boolean {
  if (acceptsStyleUpdate(update)) return false

  // A Set visits newly added importers too, once per module even in cycles.
  const pending = new Set(update.modules)
  for (const node of pending) {
    if (node?.id && shouldCompile(node.id)) return true
    for (const importer of node?.importers ?? []) pending.add(importer)
  }
  return false
}
