// Keep the subprocess independent of the test runner and DOM fixtures. A
// rejected parse must leave this same native binding usable for the next call.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { generatedCode } from './native-generated-code-fixtures.mjs'

const [nativePath, api, kind, rawSize] = process.argv.slice(2)
const native = createRequire(import.meta.url)(nativePath)
const result = await native[api]({
  code: generatedCode(kind, Number(rawSize)),
  filename: '/deep.tsx',
})
assert.ok(
  result.diagnostics.some(diagnostic => diagnostic.code === 'FICT-RESOURCE-LIMIT'),
  JSON.stringify(result.diagnostics),
)
assert.ok(result.diagnostics.every(diagnostic => diagnostic.message.includes('syntax depth limit')))
assert.equal(result.internalError ?? null, null)
const next = native.transformSync({ code: 'export const healthy = 42', filename: '/healthy.ts' })
assert.deepEqual(next.diagnostics, [])
assert.ok(next.code.includes('42'))
console.log('depth rejected; compiler still usable')
