import type { HotUpdateOptions } from 'vite'

type Update = Pick<HotUpdateOptions, 'type' | 'file' | 'modules'>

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
