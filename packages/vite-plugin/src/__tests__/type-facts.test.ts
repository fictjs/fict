import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import ts from 'typescript'
import { expect, it } from 'vitest'

import { typeFacts } from '../type-facts'

const none = { arrayReceiverSpans: [], primitiveValueSpans: [] }
const textOf = (source: string, spans: [number, number][]) =>
  spans.map(([start, end]) => Buffer.from(source).subarray(start, end).toString())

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
    const facts = typeFacts(ts, build(), file, source)
    expect(textOf(source, facts.arrayReceiverSpans)).toEqual(['fields', 'config.entries'])
    expect(typeFacts(ts, build(), file, source + ' ')).toEqual(none)
    writeFileSync(
      types,
      'export type Fields<T> = {entries?: {map(f: Function): T; find(f: Function): T}; opaque:any}',
    )
    expect(typeFacts(ts, build(), file, source).arrayReceiverSpans).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('certifies JavaScript parameters that a JSDoc @param tag declares', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fict-jsdoc-receivers-'))
  try {
    const file = path.join(root, 'app.jsx')
    const source = `/** @param {{ items: number[], prefix: string }} props */
      export function List({ items, prefix }) { return items.map(i => prefix + i) }
      /** @param {{ rows: string[] }} props */
      export function Rows(props) { return props.rows.map(r => r) }
      /** @param {any} loose */
      export function Loose(loose) { return loose.map(x => x) }
      export function Untyped({ items }) { return items.map(i => i) }
      /** @param {number[]} items */
      export const Inferred = (items, other = items) => other.map(i => i)`
    writeFileSync(file, source)
    const program = ts.createProgram([file], { allowJs: true, jsx: ts.JsxEmit.Preserve })
    const facts = typeFacts(ts, program, file, source)
    expect(textOf(source, facts.arrayReceiverSpans)).toEqual(['items', 'props.rows'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('ignores JSDoc parameter tags in TypeScript modules', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fict-jsdoc-ts-receivers-'))
  try {
    const file = path.join(root, 'app.ts')
    const source = `/** @param {number[]} items */
      export function List(items) { return items.map(i => i) }`
    writeFileSync(file, source)
    expect(typeFacts(ts, ts.createProgram([file], {}), file, source)).toEqual(none)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('certifies primitive arguments, receivers and indexed values', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fict-primitive-values-'))
  try {
    const file = path.join(root, 'app.ts')
    const source = `// 价格
      type UserId = string & { readonly brand: 'UserId' }
      interface Props<K extends string> {
        price: number; name?: string; id: UserId; key: K; rows: string[]; user: { name: string }
        loose: any; either: string | string[]
      }
      declare function use(...values: unknown[]): void
      export function View<K extends string>(p: Props<K>, index: number) {
        use(p.price, p.name, p.id, p.key, p.rows, p.user, p.user.name, p.loose, p.either, 'text', () => 1)
        new Set([p.name]).add((p.name ?? '')!)
        return [p.price.toFixed(2), p.rows.join(), p.name![index], p.rows[index], (p.loose as string).trim()]
      }`
    writeFileSync(file, source)
    const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ES2020 })
    const facts = typeFacts(ts, program, file, source)
    expect(textOf(source, facts.primitiveValueSpans)).toEqual([
      'p.price',
      'p.name',
      'p.id',
      'p.key',
      'p.user.name',
      "p.name ?? ''",
      'p.price',
      'p.name',
    ])
    expect(textOf(source, facts.arrayReceiverSpans)).toEqual(['p.rows'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
