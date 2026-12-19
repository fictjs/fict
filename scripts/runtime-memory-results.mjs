// Recompute the December 19 workspace qualification without a browser or a native build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { cases, fictIndex, labels, memoryCases, scores, target } from './runtime-benchmark-data.mjs'

const directory = path.resolve(import.meta.dirname, '../docs/benchmarks')
const archive = path.join(directory, 'runtime-memory-2026-12-19.tar.gz')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const extract = (file, member) => execFileSync('tar', ['-xOzf', file, member])
assert.equal(
  hash(readFileSync(archive)),
  '8b13c3dff7df46cac04b53948926a79b4bdd23d0a22034451a92a03fd1253cbc',
)
const { environment, jobs } = JSON.parse(
  extract(archive, 'evidence/memory-2026-12-19/samples.json'),
)
const reference = path.join(directory, environment.referenceArchive.file)
assert.equal(hash(readFileSync(reference)), environment.referenceArchive.sha256)
assert.equal(
  hash(extract(reference, 'webdriver-ts/dist/benchmarkRunner.js')),
  environment.runnerSha256,
)
for (const [entry, { sha256 }] of Object.entries(environment.frameworks)) {
  const input = entry.startsWith('fict-') ? archive : reference
  assert.equal(hash(extract(input, `frameworks/keyed/${entry}/dist/main.js`)), sha256, entry)
}
const sourceHash = hash(extract(reference, 'frameworks/keyed/fict/src/main.tsx'))
for (const [i, entry] of ['fict-control', 'fict-main'].entries()) {
  const build = environment.builds[i]
  const prefix = `frameworks/keyed/${entry}`
  assert.equal(hash(extract(archive, `${prefix}/source.tsx`)), sourceHash)
  assert.equal(hash(extract(archive, `${prefix}/compiled.js`)), build.compiledSha256)
  assert.equal(build.bundleSha256, environment.frameworks[entry].sha256)
  assert.deepEqual(build.compilerOptions, { dev: false, strictGuarantee: true })
  assert.deepEqual(build.diagnostics, [])
}

const samples = new Map()
const key = (round, id, entry) => [round, id, entry].join('/')
const mean = xs => xs.reduce((sum, n) => sum + n, 0) / xs.length
function median(xs) {
  const sorted = xs.toSorted((a, b) => a - b)
  const middle = Math.floor(xs.length / 2)
  return xs.length % 2 ? sorted[middle] : mean(sorted.slice(middle - 1, middle + 1))
}
for (const job of jobs) {
  const name = key(job.round, job.case, job.entry)
  assert.ok(!samples.has(name), name)
  const count = job.round.startsWith('memory') ? 3 : job.case === '04_select1k' ? 25 : 15
  assert.equal(job.values.length, count, name)
  assert.ok(
    job.values.every(v => Number.isFinite(v) && v > 0),
    name,
  )
  samples.set(name, job.values)
}
assert.equal(samples.size, 501)

// Keep the control out of the candidate's denominators. Pool observations before
// reducing each cell, even for the median of an even number of measurements.
function matrix(rounds, tasks, stat, fict = 'fict-main') {
  const entries = ['vue-vapor', 'solid', 'svelte', fict, 'react-compiler-hooks']
  function cell(id, entry) {
    const values = rounds.flatMap(round => {
      const name = key(round, id, entry)
      assert.ok(samples.has(name), name)
      return samples.get(name)
    })
    return stat(values)
  }
  return tasks.map(([id]) => entries.map(entry => cell(id, entry)))
}
const rank = row => 1 + row.filter(v => v < row[fictIndex]).length
const display = row => Object.fromEntries(labels.map((label, i) => [label, row[i].toFixed(5)]))
const primary = ['a', 'b']
const cpu = Array.from({ length: 5 }, (_, i) => `cpu-${i + 1}`)
const memory = Array.from({ length: 10 }, (_, i) => `memory-${i + 1}`)

const page = {}
function checkMemory(rounds, description) {
  const values = matrix(rounds, memoryCases, median)
  const result = scores(values)
  assert.ok(
    rank(result) <= 3 && result[fictIndex] < result[labels.indexOf('Vue Vapor')],
    description ?? rounds[0],
  )
  if (description) {
    memoryCases.forEach(([, label], i) => {
      page[`${description} / ${label}`] = display(values[i])
    })
  }
  page[description ?? rounds[0]] = display(result)
}
page['Memory control'] = display(scores(matrix(['memory'], memoryCases, median, 'fict-control')))
checkMemory(['memory'], 'Primary')
for (const round of memory) checkMemory([round])
checkMemory(memory, 'Repeat')
console.table(page)

const timings = {}
timings['Control equal'] = display(scores(matrix(primary, cases, mean, 'fict-control')))
timings['Control default'] = display(
  scores(matrix(primary, cases, median, 'fict-control'), environment.benchmarkWeights),
)
for (const [name, rounds] of Object.entries({ Primary: primary, Repeat: cpu })) {
  for (const round of rounds) {
    const result = scores(matrix([round], cases, mean))
    assert.ok(result[fictIndex] <= target, round)
    timings[round] = display(result)
  }
  const result = scores(matrix(rounds, cases, mean))
  assert.ok(result[fictIndex] <= target, name)
  timings[`${name} equal`] = display(result)
  timings[`${name} default`] = display(
    scores(matrix(rounds, cases, median), environment.benchmarkWeights),
  )
}
console.table(timings)
