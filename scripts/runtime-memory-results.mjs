// Recompute a workspace qualification without a browser or a native build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  cases,
  fictIndex,
  labels,
  memoryCases,
  scores,
  sizeCases,
  target,
} from './runtime-benchmark-data.mjs'

const directory = path.resolve(import.meta.dirname, '../docs/benchmarks')
const { values: flags, positionals } = parseArgs({
  options: { 'check-docs': { type: 'boolean' }, replay: { type: 'boolean' } },
  allowPositionals: true,
})
assert.ok(positionals.length <= 1, 'Pass one archive date')
const current = '2026-12-21'
const date = positionals[0] ?? current
if (flags.replay)
  assert.equal(date, current, 'Replay data is available only for the current archive')
if (flags['check-docs'])
  assert.equal(date, current, 'Only the latest archive feeds the current tables')
const legacy = date === '2026-12-19'
const expected = new Map([
  ['2026-12-19', '8b13c3dff7df46cac04b53948926a79b4bdd23d0a22034451a92a03fd1253cbc'],
  ['2026-12-20', 'aaf8793a622c9219089e7a9e9072b948ee6e5720701dcdc096b7aa5e94653703'],
  ['2026-12-21', '7a51ac7d9e0ce4115850b8d387f0d1eb5d4b7a12148ed0efb471a721deb3c8ea'],
])
assert.ok(expected.has(date), 'Choose 2026-12-19, 2026-12-20 or 2026-12-21')
const archive = path.join(directory, `runtime-memory-${date}.tar.gz`)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const extract = (file, member) => execFileSync('tar', ['-xOzf', file, member])
assert.equal(hash(readFileSync(archive)), expected.get(date))

// The replay reuses the exact applications and runner, with fresh browser
// processes and a fresh install. It has its own readings and job timestamps.
const run = flags.replay ? path.join(directory, `runtime-memory-replay-${date}.tar.gz`) : archive
if (flags.replay)
  assert.equal(
    hash(readFileSync(run)),
    '854dde11463f904774fae3a5116b4da9b6f081fbd7e96c0aff2438dcadc8f4c6',
  )
const evidence = (part, file = run) =>
  JSON.parse(extract(file, `evidence/memory-${date}/${part}.json`))
const { environment, jobs } = evidence('samples')
if (flags.replay) {
  const original = evidence('samples', archive)
  assert.deepEqual(original.environment, environment)
  const order = entries => entries.map(({ round, entry, case: id }) => [round, entry, id])
  assert.deepEqual(order(jobs), order(original.jobs))
  assert.ok(Date.parse(jobs[0].start) > Date.parse(original.jobs.at(-1).end))
}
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
  assert.equal(build.sourceSha256, sourceHash)
  assert.equal(build.bytes, extract(archive, `${prefix}/dist/main.js`).length)
  if (!legacy) assert.deepEqual(JSON.parse(extract(archive, `${prefix}/provenance.json`)), build)
}

const samples = new Map()
const key = (round, id, entry) => [round, id, entry].join('/')
const mean = xs => xs.reduce((sum, n) => sum + n, 0) / xs.length
function median(xs) {
  const sorted = xs.toSorted((a, b) => a - b)
  const middle = Math.floor(xs.length / 2)
  return xs.length % 2 ? sorted[middle] : mean(sorted.slice(middle - 1, middle + 1))
}
let lastEnd = 0
for (const job of jobs) {
  const begin = Date.parse(job.start),
    end = Date.parse(job.end)
  assert.ok(begin >= lastEnd && end > begin)
  lastEnd = end
  assert.ok(job.systemCpu >= 0 && job.systemCpu <= 1)
  const name = key(job.round, job.case, job.entry)
  assert.ok(!samples.has(name), name)
  const delivery = job.round.startsWith('size')
  const count =
    delivery || job.round.startsWith('memory') ? 3 : job.case === '04_select1k' ? 25 : 15
  assert.equal(job.values.length, count, name)
  assert.ok(
    job.values.every(v => Number.isFinite(v) && v > 0),
    name,
  )
  if (delivery) {
    assert.equal(job.case, '40_sizes')
    assert.deepEqual(
      environment.sizeMetrics,
      sizeCases.map(([id]) => id),
    )
    for (const [i, [id]] of sizeCases.entries()) {
      const subkey = key(job.round, id, job.entry)
      assert.ok(!samples.has(subkey), subkey)
      samples.set(subkey, [job.values[i]])
    }
  } else samples.set(name, job.values)
}
assert.equal(jobs.length, legacy ? 501 : 681)
assert.equal(samples.size, legacy ? 501 : 741)
assert.equal(
  jobs.reduce((sum, job) => sum + job.values.length, 0),
  legacy ? 5869 : 6409,
)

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
const memory = Array.from({ length: legacy ? 10 : 20 }, (_, i) => `memory-${i + 1}`)

// Primary runs are exact reversals. In every group of five repeats, each
// implementation must occupy each position once for each operation.
const ordered = round => jobs.filter(j => j.round === round).map(j => [j.case, j.entry])
assert.deepEqual(ordered('a'), ordered('b').reverse())
function checkOrder(rounds, tasks) {
  const expected = Object.keys(environment.frameworks)
    .filter(f => f !== 'fict-control')
    .sort()
  for (let start = 0; start < rounds.length; start += expected.length) {
    const block = rounds.slice(start, start + expected.length).map(ordered)
    for (const [operation] of tasks) {
      const runs = block.map(group => group.filter(([id]) => id === operation))
      for (const position of expected.keys())
        assert.deepEqual(runs.map(r => r[position][1]).sort(), expected)
    }
  }
}
checkOrder(memory, memoryCases)
checkOrder(cpu, cases)

const page = {}
function checkMemory(rounds, description) {
  const values = matrix(rounds, memoryCases, median)
  const result = scores(values)
  if (legacy)
    assert.ok(
      rank(result) <= 3 && result[fictIndex] < result[labels.indexOf('Vue Vapor')],
      description ?? rounds[0],
    )
  // Individual memory blocks can fluctuate. Apply the target to the pooled groups.
  if (!legacy && description)
    assert.ok(
      rank(result) <= 2 && result[fictIndex] < result[labels.indexOf('Svelte 5')],
      description,
    )
  if (description) {
    memoryCases.forEach(([, label], i) => {
      page[`${description} / ${label}`] = display(values[i])
    })
  }
  page[description ?? rounds[0]] = { ...display(result), rank: rank(result) }
  return result
}
page['Memory control'] = display(scores(matrix(['memory'], memoryCases, median, 'fict-control')))
checkMemory(['memory'], 'Primary')
for (const round of memory) checkMemory([round])
if (!legacy) {
  const { byBlock, halves, pooled, fictWins } = evidence('replication')
  function verifySeries(rounds, reference) {
    const rows = matrix(rounds, memoryCases, median)
    assert.deepEqual(reference.rows, rows)
    const score = scores(rows)
    assert.ok(score.every((value, i) => Math.abs(value - reference.score[i]) < 1e-12))
    return score
  }
  assert.equal(byBlock.length, memory.length)
  let wins = 0
  for (const [i, round] of memory.entries()) {
    const score = verifySeries([round], byBlock[i])
    if (score[fictIndex] < score[labels.indexOf('Svelte 5')]) wins++
  }
  assert.equal(wins, fictWins)
  for (const [i, rounds] of [memory.slice(0, 10), memory.slice(10)].entries()) {
    const score = verifySeries(rounds, halves[i])
    page[`Repeat half ${i + 1}`] = { ...display(score), rank: rank(score) }
  }
  verifySeries(memory, pooled)
}
checkMemory(memory, 'Repeat')
console.table(page)

// Resample complete blocks with replacement. Keep each job's three pages
// together, and use the same block indices for every operation and framework.
function verifyIntervals({
  names,
  ids,
  blocks,
  pageMeasurements,
  bootstrapTrials,
  seed,
  pairedBlockBootstrap95,
}) {
  const paired = evidence('paired-memory')
  assert.deepEqual(names, ['vue-vapor', 'solid', 'svelte', 'fict-main', 'react-compiler-hooks'])
  assert.deepEqual(
    ids,
    memoryCases.map(([id]) => id),
  )
  assert.equal(blocks, memory.length)
  assert.equal(pageMeasurements, blocks * names.length * ids.length * 3)
  assert.equal(bootstrapTrials, 20000)
  assert.equal(seed, 20261220)
  assert.equal(paired.draws, bootstrapTrials)
  assert.equal(paired.seed, seed)
  assert.equal(paired.pairedBlocks, blocks)
  const namesByCase = ids.map(id =>
    names.map(name => memory.map(round => samples.get(key(round, id, name)))),
  )
  const pooled = matrix(memory, memoryCases, median)
  const perBlock = memory.map(round => matrix([round], memoryCases, median))
  const references = names.flatMap((_, i) => (i === fictIndex ? [] : [i]))
  const results = references.map(() => Array.from({ length: ids.length + 1 }, () => []))
  function ratios(rows, i) {
    const r = rows.map(row => row[fictIndex] / row[i])
    return [...r, Math.exp(mean(r.map(v => Math.log(v))))]
  }
  // Park-Miller, with all integer products below Number.MAX_SAFE_INTEGER.
  let state = seed
  function draw() {
    state = (state * 48271) % 2147483647
    return Math.floor((state * blocks) / 2147483647)
  }
  for (let iteration = 0; iteration < bootstrapTrials; iteration++) {
    const group = Array.from({ length: blocks }, draw)
    const rows = namesByCase.map(row => row.map(trials => median(group.flatMap(j => trials[j]))))
    references.forEach((i, k) => {
      ratios(rows, i).forEach((v, c) => results[k][c].push(v))
    })
  }
  const report = []
  function percentile(sorted, fraction) {
    const position = fraction * (sorted.length - 1)
    const lower = Math.floor(position)
    return sorted[lower] + (position - lower) * (sorted[lower + 1] - sorted[lower])
  }
  for (const [k, i] of references.entries()) {
    const point = ratios(pooled, i),
      relative = perBlock.map(rows => ratios(rows, i))
    for (const [c, metric] of [...ids, 'overall'].entries()) {
      const actual = paired.metrics[names[i]][c]
      const wins = relative.filter(r => r[c] < 1).length
      assert.equal(actual.metric, metric)
      assert.equal(actual.wins, wins)
      assert.ok(Math.abs(actual.ratio - point[c]) < 1e-12)
      const sorted = results[k][c].sort((a, b) => a - b)
      const bounds = [percentile(sorted, 0.025), percentile(sorted, 0.975)]
      for (const [j, bound] of bounds.entries())
        assert.ok(Math.abs(bound - actual.bounds95[j]) < 1e-12)
      if (names[i] === 'svelte' && metric === 'overall')
        assert.deepEqual(pairedBlockBootstrap95, actual.bounds95)
      const pct = x => ((x - 1) * 100).toFixed(3) + '%'
      report.push({
        reference: labels[i],
        metric,
        wins,
        difference: pct(point[c]),
        low: pct(bounds[0]),
        high: pct(bounds[1]),
      })
    }
  }
  console.log('Fict versus reference, paired bootstrap 95% intervals')
  console.table(report)
}
if (!legacy) verifyIntervals(evidence('replication'))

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
if (!legacy) {
  console.table(
    environment.builds.map(({ revision, bytes, brotli, gzip }) => ({
      revision,
      bytes,
      brotli,
      gzip,
    })),
  )
  const medians = matrix(cpu, cases, median)
  console.log('Click to render, repeat medians in milliseconds')
  console.table(Object.fromEntries(cases.map(([, label], i) => [label, display(medians[i])])))
}
const sizeRuns = Array.from({ length: 5 }, (_, i) => 'size' + (i + 1))
if (!legacy) {
  const sizes = matrix(sizeRuns, sizeCases, median)
  const report = Object.fromEntries(sizeCases.map(([, label], i) => [label, display(sizes[i])]))
  report['Size and first paint'] = display(scores(sizes))
  console.table(report)
  const baseline = matrix(sizeRuns, sizeCases, median, 'fict-control')
  console.table(
    sizeCases.map(([, measurement], i) => ({
      measurement,
      control: baseline[i][fictIndex],
      candidate: sizes[i][fictIndex],
    })),
  )
}

// Whole-page samples use the browser's UA memory metric. Report V8 heap
// deltas independently so they can never influence the five-way rankings.
function checkHeaps() {
  const { steps, extended, weak, summary } = evidence('heap')
  const names = Object.keys(environment.frameworks)
  const compact = ['fict-control', 'fict-main', 'vue-vapor']
  const browser = environment.browser.replace('Google Chrome ', 'Chrome/')
  function values(rows, set, expected, count) {
    const result = {}
    const stages = expected.split(' ')
    assert.equal(rows.length, set.length * stages.length * count)
    for (const name of set) {
      const medians = (result[name] = {})
      for (const step of stages) {
        const points = rows.filter(row => row.name === name && row.step === step)
        assert.deepEqual(
          points.map(p => p.round).sort((x, y) => x - y),
          Array.from({ length: count }, (_, i) => i),
        )
        for (const point of points) {
          assert.equal(point.digest, environment.frameworks[name].sha256)
          assert.equal(point.browser, browser)
          assert.equal(point.jit, true)
        }
        const metrics = (medians[step] = {})
        for (const field of ['usedSize', 'embedderHeapUsedSize', 'nodes', 'jsEventListeners']) {
          const samples = points.map(point => point[field])
          assert.ok(samples.every(v => Number.isFinite(v) && v >= 0))
          metrics[field] = median(samples)
        }
      }
      if (medians.large) medians.slope = (medians.large.usedSize - medians.create.usedSize) / 9000
    }
    return result
  }
  const ordinary = values(steps, names, 'ready create large shrink clear 5', 8)
  const long = values(
    extended,
    legacy ? compact : names,
    'ready 1 5 50 200 500 1000 2000 idle3000',
    legacy ? 3 : 6,
  )
  assert.deepEqual(ordinary, summary.steps)
  assert.deepEqual(long, summary.extended)
  const report = {}
  for (const name of names) {
    const row = ordinary[name],
      stress = long[name]
    report[name] = {
      'JS bytes per row': row.slope.toFixed(2),
      '1k to 10k to 1k': row.shrink.usedSize,
      '2,000 cycles': stress?.[2000].usedSize,
      'After idle': stress?.idle3000.usedSize,
    }
  }
  console.table(report)
  const trials = weak.filter(r => r.name === 'fict-main')
  assert.equal(trials.length, 30)
  for (let round = 0; round < 5; round++) {
    const observations = trials.filter(r => r.round === round)
    assert.deepEqual(
      observations.map(r => r.step),
      ['initial', 'replaced', 'shrunk', 'clear', 'cycles', 'idle'],
    )
    for (const { digest, version, step, groups } of observations) {
      assert.equal(digest, environment.frameworks['fict-main'].sha256)
      assert.equal(version, browser)
      for (const [stage, group] of Object.entries(groups)) {
        assert.deepEqual(Object.keys(group.counts).sort(), ['anchors', 'delegates', 'rows', 'text'])
        for (const [type, count] of Object.entries(group.counts)) {
          assert.equal(count, stage === 'replaced' ? 10000 : 1000)
          if (step === stage) assert.equal(group[type], count)
          if (['clear', 'cycles', 'idle'].includes(step)) assert.equal(group[type], 0)
        }
      }
      if (step === 'idle')
        assert.deepEqual(Object.keys(groups).sort(), ['initial', 'last', 'replaced', 'shrunk'])
    }
  }
  assert.deepEqual(summary.weak, { runs: 5, each: 52000, remainingAtIdle: 0 })
  if (flags.replay) return
  const { candidate, control } = evidence('packages')
  assert.equal(control.length, 6)
  assert.equal(candidate.length, 6)
  candidate.forEach(({ name, size, sizeLimit, passed }, i) => {
    assert.equal(control[i].name, name)
    assert.equal(control[i].sizeLimit, sizeLimit)
    assert.ok(size > 0 && size <= sizeLimit && passed, name)
  })
  console.table(
    candidate.map(({ name, size, sizeLimit }, i) => ({
      name,
      control: control[i].size,
      candidate: size,
      limit: sizeLimit,
    })),
  )
}
checkHeaps()

// Source-only probes hold one side of each lifetime past the other.
// Keep the deltas separate from UA page memory and distributed packages.
const lifetimes = { held: [], timed: [], kept: [] }
function verifyProbe(name, control, scenarios) {
  const { browser, esbuild, builds, jobs, count, cases: sizes, records } = evidence(name)
  const revision = environment.builds[1].revision
  assert.equal(environment.browser, 'Google Chrome ' + browser)
  assert.equal(esbuild, '0.27.0')
  assert.deepEqual(
    builds.map(build => build.revision),
    [control, revision],
  )
  for (const build of builds) assert.match(build.sha256, /^[0-9a-f]{64}$/)
  assert.equal(jobs, 7)
  if (name === 'retained') assert.equal(count, 1200)
  else assert.deepEqual(sizes, scenarios)
  assert.equal(records.length, Object.keys(scenarios).length * 2 * jobs)
  const report = []
  const costs = []
  let cursor = 0
  for (const [mode, n] of Object.entries(scenarios)) {
    const timing = [[], []]
    const during = [[], []],
      after = [[], []]
    let wins = 0
    for (let round = 0; round < jobs; round++) {
      for (const index of round % 2 ? [1, 0] : [0, 1]) {
        const r = records[cursor++]
        assert.equal(r.mode, mode)
        assert.equal(r.round, round)
        assert.equal(r.index, index)
        assert.ok([r.start, r.held, r.end].every(value => Number.isSafeInteger(value) && value > 0))
        if (name === 'teardown') {
          assert.equal(r.slots, mode === 'groups' ? (index === 1 ? 1 : 2 * n + 1) : 0)
          assert.equal(r.live, mode === 'rows' && index === 0 ? 2 * n : 0)
          assert.equal(r.released, 0)
        }
        if (name === 'stores') {
          assert.equal(r.live, 80)
          assert.equal(r.released, 0)
        }
        if (name === 'async') {
          const slots = mode === 'partialMemos' ? n / 2 : mode === 'both' ? 2 * n : n
          assert.equal(r.slots, slots)
          assert.equal(r.released, 0)
          if (index === 0 && (mode === 'return' || mode === 'both')) assert.equal(r.live, 2 * n)
          else if (index === 0 && mode === 'next')
            assert.ok(Number.isSafeInteger(r.live) && r.live > 0 && r.live <= n)
          else assert.equal(r.live, 0)
        }
        if (name === 'transitions') {
          const pending = mode === 'pending'
          assert.equal(r.finished, n === 20000 && !pending ? n : 0)
          assert.equal(r.live, index === 0 || pending ? n : 0)
          assert.equal(r.released, 0)
        }
        if (name === 'partial') assert.equal(r.slots, n / 2)
        if (name === 'roots' || name === 'roots-intermediate') {
          assert.equal(r.released, 0)
          assert.equal(r.live, mode === 'kept' ? n : 0)
          if (mode === 'kept') assert.equal(r.times, undefined)
          else {
            assert.equal(r.times.length, 7)
            assert.ok(r.times.every(v => Number.isFinite(v) && v > 0))
            timing[index].push(median(r.times))
          }
        }
        during[index].push(r.held - r.start)
        after[index].push(r.end - r.start)
      }
      if (during[1][round] < during[0][round]) wins++
    }
    if (timing[0].length) {
      const [before, after] = timing.map(median)
      const faster = timing[1].filter((time, i) => time < timing[0][i]).length
      lifetimes.timed.push({ before, after, faster })
      costs.push({ mode, n, controlMs: before.toFixed(2), candidateMs: after.toFixed(2), faster })
      continue
    }
    const [heldControl, heldCandidate] = during.map(median)
    const [releasedControl, releasedCandidate] = after.map(median)
    report.push({ mode, n, heldControl, heldCandidate, wins, releasedControl, releasedCandidate })
  }
  if (costs.length) {
    console.table(costs)
    lifetimes.kept.push(...report)
  } else lifetimes.held.push(...report)
  console.log(name, 'JS heap deltas in bytes against', control)
  console.table(report)
}
const repeatCases = (n, names) => Object.fromEntries(names.split(' ').map(name => [name, n]))
if (!legacy && !flags.replay)
  verifyProbe(
    'retained',
    environment.builds[0].revision,
    repeatCases(1200, 'token reset read prefetch signal settled shared'),
  )
if (date === '2026-12-21' && !flags.replay) {
  const roots = {
    standalone: 30000,
    boundary: 30000,
    public: 30000,
    clear: 100000,
    linked: 30000,
    kept: 16000,
  }
  verifyProbe('roots', environment.builds[0].revision, roots)
  verifyProbe('roots-intermediate', '93310d5c9fab88038d04b4e15a939407b8a78a93', roots)
  verifyProbe('teardown', '2e6dd56af7a6da8b4e9ca89633c7d3356aec0cf7', { rows: 1000, groups: 20000 })
  verifyProbe(
    'queues',
    '56e61cc7f31cf78ccdd91a23b7349f46f1457c9e',
    repeatCases(40000, 'forward reverse drain queue transition snapshots combined'),
  )
  verifyProbe('partial', '98fadd67e5ec29bb80b74da16cc431982a053947', {
    effects: 40000,
    listeners: 16000,
  })
  verifyProbe(
    'stores',
    'f53c7b59bd229b8f6b84fcb9091b911c00521e98',
    repeatCases(40000, 'row public internal map method multi keys iteration'),
  )
  verifyProbe('async', '3706c6a898d873d9b6060ab420d7e8b85162c23a', {
    ...repeatCases(20000, 'callbacks leases handles memos partialMemos'),
    ...repeatCases(1200, 'return next both'),
  })
  verifyProbe('transitions', 'c2c7c8c083f0f982ef13ae2f0c2a6fa1d8b5a71c', {
    ...repeatCases(20000, 'withdrawn resolved cancelled pending'),
    ...repeatCases(1200, 'task thenable mounted controls'),
  })
}

// Guard the current summary against mixing a primary run, a prior build or
// the other CPU weighting into the independently measured comparison.
function verifyDocs() {
  const read = name => readFileSync(path.resolve(directory, '../..', name), 'utf8')
  function tableLines(file) {
    return read(file)
      .split(/\r?\n/)
      .map(line =>
        line
          .split('|')
          .slice(1, -1)
          .map(cell => cell.trim().replaceAll('**', '')),
      )
  }
  function checkTable(file, header, rows) {
    const lines = tableLines(file)
    const start = lines.findIndex(row => row.join('|') === header)
    assert.ok(start >= 0, `Missing table in ${file}: ${header}`)
    const first = start + 2
    assert.deepEqual(lines.slice(first, first + rows.length), rows, file)
    assert.equal(lines[first + rows.length]?.length ?? 0, 0, file)
  }
  const pages = matrix(memory, memoryCases, median)
  const totals = scores(pages)
  const equal = scores(matrix(cpu, cases, mean))
  const weighted = scores(matrix(cpu, cases, median), environment.benchmarkWeights)
  const byMemory = labels.map((_, i) => i).sort((a, b) => totals[a] - totals[b])
  const grid = byMemory.map(i => [
    labels[i],
    totals[i].toFixed(5),
    equal[i].toFixed(6),
    weighted[i].toFixed(6),
  ])
  if (!flags.replay)
    for (const file of ['README.md', 'docs/framework-comparison.md'])
      checkTable(file, 'Framework|Page memory|CPU equal|CPU default', grid)

  const report = `docs/runtime-memory-${date}.md`
  checkTable(
    report,
    (flags.replay ? 'Replay framework' : 'Framework') +
      '|Ready (MiB)|1,000 rows (MiB)|After five cycles (MiB)|Memory score',
    byMemory.map(i => [labels[i], ...pages.map(row => row[i].toFixed(5)), totals[i].toFixed(5)]),
  )
  const percent = ratio => {
    const change = (ratio - 1) * 100
    const sign = change > 0 ? '+' : change < 0 ? '−' : ''
    return sign + Math.abs(change).toFixed(2) + '%'
  }
  const reference = evidence('paired-memory').metrics.svelte
  checkTable(
    report,
    (flags.replay ? 'Replay vs Svelte 5' : 'Fict vs Svelte 5') +
      '|Relative difference|Paired 95% interval|Lower in',
    ['Ready', '1,000 rows', 'Five cycles', 'Memory score'].map((label, i) => {
      const { ratio, bounds95, wins } = reference[i]
      return [label, percent(ratio), bounds95.map(percent).join(' to '), wins + '/' + memory.length]
    }),
  )
  checkTable(
    report,
    [flags.replay ? 'Replay round' : 'Round', ...labels].join('|'),
    [...primary, ...cpu].map(round => [
      round.startsWith('cpu-')
        ? round.replace('cpu-', 'Repeat ')
        : 'Primary ' + round.toUpperCase(),
      ...scores(matrix([round], cases, mean)).map(score => score.toFixed(6)),
    ]),
  )
  // Keep the small control-versus-candidate run separate from the much
  // larger five-way repeats. Each build gets its own fastest denominators.
  const { steps, extended } = evidence('heap').summary
  const control = 'fict-control'
  const candidate = 'fict-main'
  function measurements(build) {
    const rows = matrix(['memory'], memoryCases, median, build)
    return [
      scores(rows)[fictIndex],
      ...rows.map(row => row[fictIndex]),
      scores(matrix(primary, cases, mean, build))[fictIndex],
      scores(matrix(primary, cases, median, build), environment.benchmarkWeights)[fictIndex],
      steps[build].slope,
      extended[build][2000].usedSize,
    ]
  }
  const before = measurements(control)
  const after = measurements(candidate)
  const fields = [
    [flags.replay ? 'Memory score' : 'Primary memory score', 5],
    ['Ready (MiB)', 5],
    ['1,000 rows (MiB)', 5],
    ['After five cycles (MiB)', 5],
    [flags.replay ? 'Equal CPU score' : 'Primary equal CPU score', 6],
    [flags.replay ? 'Default CPU score' : 'Primary default CPU score', 6],
  ]
  if (!flags.replay)
    fields.push(['Heap bytes per extra row', 2], ['Heap bytes after 2,000 cycles', 0])
  const compare = (label, a, b, digits) => [
    label,
    a.toFixed(digits),
    b.toFixed(digits),
    percent(b / a),
  ]
  checkTable(
    report,
    (flags.replay ? 'Replay primary measurement' : 'Measure') + '|Control|Candidate|Change',
    fields.map(([label, digits], i) => compare(label, before[i], after[i], digits)),
  )
  if (flags.replay) {
    checkTable(report, 'Framework|Replay memory|Replay equal|Replay default', grid)
    console.log('Verified repeated measurements from the restored archive.')
    return
  }
  const bytes = n => n.toLocaleString('en-US')
  // The lifetime report has one row per workload, followed by both root
  // timing comparisons and the two sets of retained handles.
  const lifetimeFile = `docs/runtime-lifetime-${date}.md`
  const measured = tableLines(lifetimeFile)
    .filter(row => row.some(cell => /^\d+\/7$/.test(cell)))
    .map(row => row.slice(1))
  const heapValues = row => [
    bytes(row.heldControl),
    bytes(row.heldCandidate),
    percent(row.heldCandidate / row.heldControl),
    row.wins + '/7',
    bytes(row.releasedControl),
    bytes(row.releasedCandidate),
  ]
  assert.deepEqual(
    measured,
    [
      ...lifetimes.held.map(heapValues),
      ...lifetimes.timed.map(({ before, after, faster }) => [
        before.toFixed(2),
        after.toFixed(2),
        percent(after / before),
        faster + '/7',
      ]),
      ...lifetimes.kept.map(heapValues),
    ],
    lifetimeFile,
  )
  checkTable(
    report,
    'Fict application JS|Raw (B)|Gzip (B)|Brotli (B)',
    environment.builds.map(build => [
      build.revision.slice(0, 8),
      bytes(build.bytes),
      bytes(build.gzip),
      bytes(build.brotli),
    ]),
  )
  const operations = [
    'Create 1,000',
    'Replace 1,000',
    'Update every tenth row',
    'Select one row',
    'Swap two rows',
    'Remove one row',
    'Create 10,000',
    'Append 1,000',
    'Clear 1,000',
  ]
  const controlTimes = matrix(primary, cases, median, control)
  const candidateTimes = matrix(primary, cases, median)
  checkTable(
    report,
    'Case|Control (ms)|Candidate (ms)|Change',
    operations.map((label, i) =>
      compare(label, controlTimes[i][fictIndex], candidateTimes[i][fictIndex], 2),
    ),
  )
  checkTable(
    report,
    ['Median time (ms)', 'Slowdown', ...labels].join('|'),
    matrix(cpu, cases, median).map((row, i) => [
      operations[i],
      environment.cpuSlowdown[i] + '×',
      ...row.map(x => x.toFixed(2)),
    ]),
  )
  const delivery = matrix(sizeRuns, sizeCases, median)
  checkTable(report, ['Metric', ...labels].join('|'), [
    ...['Uncompressed (KiB)', 'Brotli (KiB)', 'First paint (ms)'].map((label, i) => [
      label,
      ...delivery[i].map(value => value.toFixed(1)),
    ]),
    ['Size and first paint score', ...scores(delivery).map(value => value.toFixed(4))],
  ])
  const packages = evidence('packages')
  checkTable(
    report,
    'Entry point|Control (B)|Candidate (B)|Change (B)|Budget (B)',
    ['Full ESM', 'Full CommonJS', 'Async memo', 'Sync memo', 'Store and batch', 'Resource'].map(
      (label, i) => {
        const { size, sizeLimit } = packages.candidate[i]
        const previous = packages.control[i].size
        const delta = (size - previous)
          .toLocaleString('en-US', { signDisplay: 'always' })
          .replace('-', '−')
        return [label, bytes(previous), bytes(size), delta, bytes(sizeLimit)]
      },
    ),
  )
  const entries = ['vue-vapor', 'solid', 'svelte', 'fict-main', 'react-compiler-hooks']
  const heapRow = (section, step, label) => [
    label,
    ...entries.map(name => bytes(section[name][step].usedSize)),
  ]
  checkTable(report, ['V8 heap bytes', ...labels].join('|'), [
    heapRow(steps, 'ready', 'Ready'),
    heapRow(steps, 'create', '1,000 rows'),
    heapRow(steps, 'large', '10,000 rows'),
    ['Bytes per extra row', ...entries.map(name => steps[name].slope.toFixed(2))],
    heapRow(steps, 'shrink', 'Back to 1,000'),
    heapRow(steps, 'clear', 'Cleared'),
    ...[5, 50, 500, 1000, 2000].map(n => heapRow(extended, n, bytes(n) + ' cycles')),
    heapRow(extended, 'idle3000', 'Then idle for 3 s'),
  ])
  const primaryEqual = scores(matrix(primary, cases, mean))
  const primaryDefault = scores(matrix(primary, cases, median), environment.benchmarkWeights)
  checkTable(
    report,
    'Framework|Primary equal|Repeat equal|Primary default|Repeat default',
    labels
      .map((_, i) => i)
      .sort((a, b) => equal[a] - equal[b])
      .map(i => [
        labels[i],
        ...[primaryEqual, equal, primaryDefault, weighted].map(row => row[i].toFixed(6)),
      ]),
  )
  const revision = environment.builds[1].revision.slice(0, 8)
  for (const file of [
    'README.md',
    'docs/README.md',
    'docs/framework-comparison.md',
    'docs/runtime-benchmark.md',
    'packages/docs-site/docs/guide/performance.md',
    'packages/fict/README.md',
    'packages/runtime/README.md',
  ]) {
    const source = read(file)
    assert.ok(source.includes(revision), file)
    assert.ok(source.includes(path.basename(report)), file)
    if (file !== 'docs/README.md') assert.ok(source.includes(totals[fictIndex].toFixed(5)), file)
  }
  console.log(`Verified workspace memory and CPU tables for ${revision}.`)
}
if (flags['check-docs']) verifyDocs()
