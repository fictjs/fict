function linkStarExports(target, entries) {
  const marker = Symbol.for('fict.cjs.export-bindings')
  const aliases = new Map(entries)
  const stars = new Map()
  const dependents = new Set()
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
      dependents,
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
    const metadata = source[marker]
    function link(key, pending) {
      if (key === 'default') return
      const compatibilityName = key === '__esModule'
      if (compatibilityName && !source[Symbol.for('fict.cjs.es-module')]) return
      if (!stars.has(key) && Object.prototype.hasOwnProperty.call(target, key)) {
        // An authored enumerable export takes precedence over star bindings.
        if (!compatibilityName || Object.prototype.propertyIsEnumerable.call(target, key)) return
      }
      const next = origin(source, key)
      if (stars.has(key)) {
        const previous = stars.get(key)
        if (!previous || (next && previous[0] === next[0] && previous[1] === next[1])) return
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
      for (const dependent of dependents) pending.push(dependent)
    }
    // A cyclic require can return a namespace before its own stars have linked.
    // Propagate each addition or ambiguity until the entire graph agrees.
    metadata?.dependents?.add(link)
    for (const key of new Set([...Object.keys(source), ...(metadata?.stars.keys() ?? [])])) {
      const pending = [link]
      while (pending.length) pending.pop()(key, pending)
    }
  }
}
