import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import ts from 'typescript'
import { expect, it } from 'vitest'

import { arrayReceiverSpans } from '../array-receiver-spans'

it('certifies standard methods through imported generic props with OXC byte positions', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fict-typed-receivers-'))
  try {
    const types = path.join(root, 'types.ts')
    const file = path.join(root, 'app.ts')
    writeFileSync(
      types,
      'export type Fields<T> = { entries?: readonly T[]; opaque: {map(fn: Function): number} }',
    )
    const source = `import type {Fields} from './types'
      // 字段
      export function List({config}: {config: Fields<string>}, opaque: unknown) {
        const fields = config.entries ?? []
        const forged = opaque as string[]
        return [fields.map(f=>f), config.entries?.find(f=>f), config.opaque.map(f=>f), forged.map(f=>f)]
      }`
    writeFileSync(file, source)
    const build = () =>
      ts.createProgram([file, types], { strict: true, target: ts.ScriptTarget.ES2020 })
    const spans = arrayReceiverSpans(ts, build(), file, source)
    expect(
      spans.map(([start, end]) => Buffer.from(source).subarray(start, end).toString()),
    ).toEqual(['fields', 'config.entries'])
    expect(arrayReceiverSpans(ts, build(), file, source + ' ')).toEqual([])
    writeFileSync(
      types,
      'export type Fields<T> = {entries?: {map(f: Function): T; find(f: Function): T}; opaque:any}',
    )
    expect(arrayReceiverSpans(ts, build(), file, source)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
