// Update release identities and their dependent file digest while preserving frozen behavior and review history.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

import { compilerSemanticOracleSpecifications } from './release-publish-plan.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const updates = new Map()
const read = file => updates.get(file) ?? readFileSync(resolve(root, file), 'utf8')
const readJson = file => JSON.parse(read(file))

function updateIdentity(file, fields, section) {
  const original = read(file)
  const expected = JSON.parse(original)
  const record = section ? expected[section] : expected
  const changed = Object.entries(fields).filter(([field, value]) => record[field] !== value)
  if (!changed.length) return
  const ast = ts.parseJsonText(file, original)
  function property(object, key) {
    assert.ok(ts.isObjectLiteralExpression(object), file)
    const matches = object.properties.filter(
      item => ts.isPropertyAssignment(item) && item.name.text === key,
    )
    assert.equal(matches.length, 1, `${file} must declare one ${key}`)
    return matches[0].initializer
  }
  const document = ast.statements[0].expression
  const object = section ? property(document, section) : document
  const replacements = changed.map(([field, value]) => {
    const literal = property(object, field)
    assert.ok(ts.isStringLiteral(literal), `${file} must declare a string ${field}`)
    record[field] = value
    return { start: literal.getStart(ast), end: literal.end, text: JSON.stringify(value) }
  })
  let next = original
  for (const edit of replacements.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end)
  }
  assert.deepEqual(JSON.parse(next), expected)
  if (next !== original) updates.set(file, next)
}

const versions = new Map(
  ['compiler', 'runtime', 'ssr'].map(directory => {
    const { name, version } = readJson(`packages/${directory}/package.json`)
    return [name, version]
  }),
)
const compiler = versions.get('@fictjs/compiler')
updateIdentity('packages/compiler/compiler-capabilities.json', { packageVersion: compiler })
const corpus = 'crates/fict-compiler/tests/rust_frozen_codegen_corpus.json'
const digest = text => createHash('sha256').update(text).digest('hex')
const oldCorpusHash = digest(read(corpus))
updateIdentity(corpus, { rustAuditRelease: compiler }, 'provenance')
const corpusHash = digest(read(corpus))
for (const { path, packageFields } of compilerSemanticOracleSpecifications) {
  const fields = Object.fromEntries(
    Object.entries(packageFields).map(([field, name]) => {
      assert.ok(versions.has(name), `unknown oracle package ${name}`)
      return [field, `${name}@${versions.get(name)}`]
    }),
  )
  const provenance = readJson(path).provenance
  if ('rustCodegenCorpusSha256' in provenance) {
    assert.equal(
      provenance.rustCodegenCorpusSha256,
      oldCorpusHash,
      `${path} must match the existing frozen corpus before versioning`,
    )
    fields.rustCodegenCorpusSha256 = corpusHash
  }
  updateIdentity(path, fields, 'provenance')
}
if (process.argv.includes('--check')) {
  assert.equal(updates.size, 0, `release identities are stale in ${[...updates.keys()].join(', ')}`)
} else {
  for (const [file, text] of updates) writeFileSync(resolve(root, file), text)
}
