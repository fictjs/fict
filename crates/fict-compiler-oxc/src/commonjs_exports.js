function linkStarExports(target, entries) {
  const marker = Symbol.for('fict.cjs.export-bindings')
  const aliases = new Map(entries)
  const stars = new Map()
  function origin(source, key) {
    const raw = Symbol.for('fict.cjs.namespace-source')
    if (Object.prototype.hasOwnProperty.call(source, raw)) source = source[raw]
    if (key === null) return [source, key]
    const metadata = source[marker]
    return metadata ? metadata.resolve(key) : [source, key]
  }
  Object.defineProperty(target, marker, {
    value: {
      stars,
      resolve(key) {
        if (stars.has(key)) return stars.get(key)
        if (!aliases.has(key)) return [target, key]
        const [source, name] = aliases.get(key)(target)
        return source === target ? [source, name] : origin(source, name)
      },
    },
  })
  return source => {
    // Ambiguous names remain ambiguous through a second barrel even though
    // they are deliberately absent from its enumerable properties.
    const names = new Set([...Object.keys(source), ...(source[marker]?.stars.keys() ?? [])])
    for (const key of names) {
      if (key === 'default' || key === '__esModule') continue
      if (!stars.has(key) && Object.prototype.hasOwnProperty.call(target, key)) continue
      const next = origin(source, key)
      if (stars.has(key)) {
        const previous = stars.get(key)
        if (previous && next && previous[0] === next[0] && previous[1] === next[1]) continue
        stars.set(key, null)
        delete target[key]
      } else {
        stars.set(key, next)
        if (next)
          Object.defineProperty(target, key, {
            enumerable: true,
            configurable: true,
            get: () => source[key],
          })
      }
    }
  }
}
