import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { decodedMappings, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'

// Follow the application's generated segments through the package maps. These
// are approximate minified byte counts. Only whole emitted assets are gzipped.
export async function runtimeSourceBytes(chunks, directories) {
  const totals = new Map()
  for (const { map, code } of chunks) {
    assert.ok(map, 'Expected a hidden application source map')
    const bundle = new TraceMap(map)
    const packages = await Promise.all(
      bundle.sources.map(async source => {
        const match = source?.match(/\/(runtime|fict)\/dist\/([\w-]+\.js)$/)
        if (!match) return
        const [, pkg, file] = match
        if (!directories[pkg]) return
        const json = await readFile(path.join(directories[pkg], file + '.map'), 'utf8')
        return { pkg, trace: new TraceMap(JSON.parse(json)) }
      }),
    )
    const lines = code.split('\n')
    for (const [index, segments] of decodedMappings(bundle).entries()) {
      const text = lines[index]
      for (const [i, [start, id, line, column]] of segments.entries()) {
        const entry = packages[id]
        if (!entry) continue
        const origin = originalPositionFor(entry.trace, { line: line + 1, column })
        if (!origin.source) continue
        const name = entry.pkg + '/' + path.basename(origin.source)
        const end = segments[i + 1]?.[0] ?? text.length
        totals.set(name, (totals.get(name) ?? 0) + Buffer.byteLength(text.slice(start, end)))
      }
    }
  }
  assert.ok(totals.get('runtime/signal.ts'), 'Missing distributed runtime source mappings')
  return Object.fromEntries([...totals].sort((a, b) => b[1] - a[1]))
}
