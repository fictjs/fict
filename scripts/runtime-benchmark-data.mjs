import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const npmRun = path.join(root, 'docs/benchmarks/runtime-npm-2026-12-15.json')
export const currentRun = path.join(root, 'docs/benchmarks/runtime-workspace-2026-12-16.json')
const read = async file => JSON.parse(await readFile(file, 'utf8'))
const hash = value => createHash('sha256').update(value).digest('hex')
export const target = 1.1
export const cases = [
  ['01_run1k', 'Create rows (1k)'],
  ['02_replace1k', 'Replace all rows (1k)'],
  ['03_update10th1k_x16', 'Partial update (every 10th row)'],
  ['04_select1k', 'Select row'],
  ['05_swap1k', 'Swap rows'],
  ['06_remove-one-1k', 'Remove row'],
  ['07_create10k', 'Create many rows (10k)'],
  ['08_create1k-after1k_x2', 'Append rows (1k to 1k)'],
  ['09_clear1k_x8', 'Clear rows (1k)'],
]
export const labels = ['Vue Vapor', 'Solid', 'Svelte 5', 'Fict', 'React Compiler']
export const memoryCases = [
  ['21_ready-memory', 'Ready (MiB)'],
  ['22_run-memory', 'After creating 1k rows (MiB)'],
  ['25_run-clear-memory', 'After five create/clear cycles (MiB)'],
]
export const sizeCases = [
  ['41_size-uncompressed', 'Uncompressed (KiB)'],
  ['42_size-compressed', 'Brotli (KiB)'],
  ['43_first-paint', 'First paint (ms)'],
]
export const fictIndex = labels.indexOf('Fict')
const mean = samples => samples.reduce((sum, value) => sum + value, 0) / samples.length
const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const close = (actual, expected, message) =>
  assert.ok(Math.abs(actual - expected) < 1e-10, `${message}: ${actual} != ${expected}`)

function samples(records, type, id, framework, metric, count) {
  const matching = records.filter(r => r.framework === framework.resultName && r.benchmark === id)
  const context = `${framework.label} / ${id} / ${metric}`
  assert.equal(matching.length, 1, context)
  const [record] = matching
  assert.equal(record.type, type)
  assert.equal(record.keyed, true)
  const data = record.values[metric]
  assert.equal(data.values.length, count, context)
  const allowZero = metric === 'script' || metric === 'paint'
  assert.ok(
    data.values.every(v => Number.isFinite(v) && (allowZero ? v >= 0 : v > 0)),
    context,
  )
  close(data.mean, mean(data.values), context)
  close(data.median, median(data.values), context)
  return data.values
}

function geometric(values, weights = values.map(() => 1)) {
  return Math.exp(mean(values.map((x, i) => weights[i] * Math.log(x))) / mean(weights))
}

export function scores(matrix, weights) {
  return labels.map((_, column) =>
    geometric(
      matrix.map(row => row[column] / Math.min(...row)),
      weights,
    ),
  )
}

// The September and npm archives stored round scores as arrays and pooled scores as maps.
function recordedScores(archive, group, key, index) {
  const { aggregation, rounds } = archive
  if (archive.schemaVersion === 3) return aggregation[group][key]
  if (key === 'pooled') {
    return {
      equalMean: aggregation.pooledScores,
      weightedMedian: aggregation.pooledWeightedMedian,
      targetPassed: aggregation.pooledTargetPassed,
    }
  }
  const values = key => Object.fromEntries(rounds[index].scores.map(s => [s.label, s[key]]))
  return {
    equalMean: values('score'),
    weightedMedian: values('weightedMedian'),
    targetPassed: aggregation.roundTargetsPassed[index],
  }
}

// Each group has exactly five columns. Only the Fict build changes between the groups.
function summarize(archive, group) {
  const { aggregation, rounds, schemaVersion } = archive
  const frameworks = labels.map(label =>
    archive.frameworks.find(
      item => item.label === (group === 'baseline' && label === 'Fict' ? 'Fict baseline' : label),
    ),
  )
  const weights = schemaVersion === 1 ? undefined : cases.map(([id]) => aggregation.weights[id])
  if (weights) assert.ok(weights.every(w => Number.isFinite(w) && w > 0))
  function page(batch, type, items, count) {
    return items.map(([id]) =>
      frameworks.map(f => median(samples(batch.records, type, id, f, 'DEFAULT', count))),
    )
  }
  // Pool raw samples before taking the median. Averaging the round medians can change ranks.
  function cpu(batch, statistic, metric = 'total') {
    return cases.map(([id]) =>
      frameworks.map(f =>
        statistic(
          batch.flatMap(round =>
            samples(round.results, 'cpu', id, f, metric, id === '04_select1k' ? 25 : 15),
          ),
        ),
      ),
    )
  }
  const batches = [[rounds[0]], [rounds[1]], rounds]
  const means = batches.map(batch => cpu(batch, mean))
  const medians = batches.map(batch => cpu(batch, median))
  const meanScores = means.map(rows => scores(rows))
  const weightedScores = medians.map(rows => scores(rows, weights))
  const memory = page(archive.memory, 'memory', memoryCases, 3)
  const sizes = schemaVersion === 1 ? [] : page(archive.sizes, 'size', sizeCases, 5)
  const passed = meanScores.map(row => row[fictIndex] <= target)
  assert.equal(aggregation.target, target)
  for (const [i, key] of ['a', 'b', 'pooled'].entries()) {
    const recorded = recordedScores(archive, group, key, i)
    assert.equal(recorded.targetPassed, passed[i])
    for (const [col, label] of labels.entries()) {
      const message = `${group ?? archive.date} / ${key} / ${label}`
      close(recorded.equalMean[label], meanScores[i][col], `${message} mean score`)
      if (schemaVersion !== 1)
        close(recorded.weightedMedian[label], weightedScores[i][col], `${message} weighted score`)
    }
  }
  if (schemaVersion !== 1) {
    for (const [key, rows] of [
      ['memory', memory],
      ['size', sizes],
    ]) {
      const expected =
        schemaVersion === 3
          ? aggregation[group].pooled[key]
          : archive[key === 'size' ? 'sizes' : key].scores
      scores(rows).forEach((value, i) => close(expected[labels[i]], value, key))
    }
  }
  return {
    frameworks,
    means,
    medians,
    weightedScores,
    meanScores,
    passed,
    memory,
    sizes,
    weights,
    script: cpu(rounds, median, 'script'),
    paint: cpu(rounds, median, 'paint'),
  }
}

function checkBatches(archive) {
  const { rounds, memory, sizes, frameworks, schemaVersion } = archive
  const entries = frameworks.map(f => f.entry).sort()
  assert.deepEqual(
    rounds.map(r => r.round),
    ['a', 'b'],
  )
  const order = items => items.flatMap(([id]) => entries.map(name => [`keyed/${name}`, id]))
  const batches = [
    [rounds[0], order(cases)],
    [rounds[1], order(cases).reverse()],
  ]
  for (const r of rounds) assert.equal(r.results.length, frameworks.length * cases.length)
  assert.equal(memory.records.length, frameworks.length * memoryCases.length)
  if (schemaVersion < 3) assert.equal(memory.exitCode, 0)
  assert.ok(Date.parse(memory.startedAt) >= Date.parse(rounds[1].finishedAt))
  if (schemaVersion !== 1) {
    assert.equal(sizes.records.length, frameworks.length * sizeCases.length)
    const sizeOrder = Array.from({ length: 5 }, (_, i) =>
      entries
        .slice(i)
        .concat(entries.slice(0, i))
        .map(name => [`keyed/${name}`, '40_sizes']),
    ).flat()
    batches.push([memory, order(memoryCases)], [sizes, sizeOrder])
  }
  let last = 0
  for (const [batch, expected] of batches) {
    assert.ok(
      Date.parse(batch.startedAt) >= last &&
        Date.parse(batch.finishedAt) > Date.parse(batch.startedAt),
    )
    assert.ok(batch.commands.length > 0 && batch.commands.every(c => c.exitCode === 0))
    if (schemaVersion !== 1 && (batch.round || schemaVersion === 3)) {
      assert.deepEqual(
        batch.commands.map(({ command }) => [
          command[command.indexOf('--framework') + 1],
          command[command.indexOf('--benchmark') + 1],
        ]),
        expected,
        `Command order at ${batch.startedAt}`,
      )
    }
    if (schemaVersion === 2) assert.equal(batch.commands.length, expected.length)
    if (schemaVersion === 3) {
      assert.equal(batch.startedAt, batch.commands[0].startedAt)
      assert.equal(batch.finishedAt, batch.commands.at(-1).finishedAt)
    }
    last = Date.parse(batch.finishedAt)
  }
}

function checkLegacy(archive) {
  const { frameworks, rounds } = archive
  const npm = archive.schemaVersion === 2
  assert.equal(archive.aggregation.roundTargetsPassed.length, rounds.length)
  for (const round of rounds) {
    assert.equal(round.entries.length, frameworks.length)
    for (const f of frameworks) {
      const entry = round.entries.find(item => item.label === f.label)
      assert.equal(entry.bundleSha256, f.bundleSha256)
      assert.equal(`${entry.entry}-v${entry.version}-keyed`, f.resultName)
      if (npm) {
        assert.equal(entry.entry, f.entry)
        assert.equal(entry.version, f.version)
      }
    }
  }
  const fict = frameworks.find(f => f.label === 'Fict')
  const p = fict.provenance
  assert.equal(p.compilerOptions.strictGuarantee, true)
  assert.deepEqual(p.diagnostics, [])
  assert.equal(p.bundleSha256, fict.bundleSha256)
  assert.equal(hash(fict.source), p.sourceSha256)
  assert.equal(hash(fict.compiledSource), p.compiledSha256)
  if (!npm) return
  const files = new Map(archive.artifactArchive.files.map(f => [f.file, f.sha256]))
  for (const f of frameworks)
    assert.equal(files.get(`frameworks/keyed/${f.entry}/dist/main.js`), f.bundleSha256)
  assert.equal(files.get(p.sourcePath), p.sourceSha256)
  assert.equal(files.get('evidence/fict-compiled.js'), p.compiledSha256)
  assert.equal(p.revision, archive.runtimeCompilerRevision)
  assert.equal(p.nativeBinding.sourceRevision, archive.runtimeCompilerRevision)
  for (const pkg of [
    'fict',
    '@fictjs/runtime',
    '@fictjs/compiler',
    '@fictjs/vite-plugin',
    p.nativeBinding.packageName,
  ]) {
    assert.equal(fict.packages[pkg], fict.version)
  }
}

// Read specific members on stdout so verification never unpacks or executes archived code.
function evidence(artifact) {
  const files = new Map(artifact.files.map(f => [f.file, f.sha256]))
  return name => {
    const file = `evidence/workspace/${name}`
    const bytes = execFileSync('tar', ['-xOzf', path.join(root, artifact.file), file])
    assert.equal(hash(bytes), files.get(file), file)
    return JSON.parse(bytes)
  }
}

function checkDiagnostics(diagnostics, get) {
  const observed = get('diagnostics/final-store.json').observed
  const repeated = get('diagnostics/final-keys.json').pub10
  for (const [group, label] of [
    ['baseline', 'exact0'],
    ['workspace', 'final'],
  ]) {
    const store = observed[label]
    assert.equal(store.length, 8)
    assert.equal(repeated[label].length, 8)
    for (const sample of store) {
      assert.ok(sample.observe && sample.usePublic && sample.active)
      assert.equal(sample.n, 40000)
      assert.equal(sample.total, sample.n ** 2)
    }
    assert.deepEqual(diagnostics[group], {
      subscribeMs: median(store.map(s => s.ons)),
      unsubscribeMs: median(store.map(s => s.off)),
      liveHeapBytes: median(store.map(s => s.live)),
      disposedHeapBytes: median(store.map(s => s.dead)),
      repeatMs: median(repeated[label].map(s => s.ms)),
      internalBrotliBytes: get(`diagnostics/${label}-imports.json`).internal.br,
    })
  }
}

function checkWorkspace(archive, reference) {
  const { frameworks, rounds, artifactArchive, validation, supplement } = archive
  const { file, sha256 } = reference.artifactArchive
  assert.deepEqual(archive.referenceArchive, { file, sha256 })
  assert.equal(archive.benchmarkRevision, reference.benchmarkRevision)
  assert.deepEqual(archive.aggregation.weights, reference.aggregation.weights)
  const get = evidence(artifactArchive)
  const raw = get('official/raw.json')
  const { manifest, results } = raw
  assert.equal(manifest.benchmark, archive.benchmarkRevision)
  assert.equal(manifest.fictFixture, archive.runtimeCompilerRevision)
  assert.equal(manifest.browser, archive.environment.browser)
  assert.equal(manifest.node, archive.environment.node)
  assert.equal(manifest.cpu, archive.environment.processor)
  assert.equal(`macOS ${manifest.os} ${manifest.arch}`, archive.environment.platform)
  assert.deepEqual(
    results.ids,
    [...cases, ...memoryCases, ...sizeCases].map(([id]) => id),
  )
  assert.deepEqual(
    results.weights,
    cases.map(([id]) => archive.aggregation.weights[id]),
  )
  assert.deepEqual(
    results.throttling,
    cases.map(([id]) => archive.environment.cpuSlowdownByCase[id]),
  )
  assert.deepEqual(results.counts, {
    cpu: validation.traceCount,
    memory: archive.memory.records.length * 3,
    size: archive.sizes.records.length * 5,
  })
  assert.equal(archive.recordedAt, archive.sizes.finishedAt)
  assert.equal(
    archive.date,
    new Date(archive.recordedAt).toLocaleDateString('sv-SE', { timeZone: archive.timeZone }),
  )
  assert.deepEqual(raw.checks, validation.models)
  assert.ok(validation.keyed && validation.csp)
  const files = new Map(
    [...reference.artifactArchive.files, ...artifactArchive.files].map(f => [f.file, f.sha256]),
  )
  for (const [name, digest] of Object.entries(manifest.hashes))
    assert.equal(files.get(name), digest, name)
  for (const f of frameworks) {
    const base = `frameworks/keyed/${f.entry}/`
    const entry = manifest.entries.find(e => e.directory === f.entry)
    assert.equal(entry.frameworkVersionString, f.resultName)
    assert.equal(manifest.hashes[base + 'dist/main.js'], f.bundleSha256)
    assert.deepEqual(
      raw.checks.find(c => c.framework === f.entry),
      {
        framework: f.entry,
        browser: manifest.browser.replace('Google Chrome ', ''),
        checks: 15,
        maxRows: 11000,
      },
    )
    if (!f.label.startsWith('Fict')) {
      assert.deepEqual(
        f,
        reference.frameworks.find(other => other.label === f.label),
      )
      continue
    }
    const baseline = f.label === 'Fict baseline'
    const p = f.provenance
    const npm = reference.frameworks.find(other => other.label === 'Fict')
    assert.deepEqual(p, raw.native[baseline ? 0 : 1])
    assert.equal(p.revision, baseline ? archive.baselineRevision : archive.runtimeCompilerRevision)
    assert.equal(f.revision, p.revision)
    assert.equal(f.version, npm.version)
    assert.equal(p.benchmarkRevision, manifest.benchmark)
    assert.equal(p.diff, '')
    assert.deepEqual(p.compilerOptions, { dev: false, strictGuarantee: true })
    assert.deepEqual(p.diagnostics, [])
    assert.equal(p.nativeSha256, entry.build.nativeSha256)
    assert.equal(p.version, npm.packages.vite)
    assert.equal(p.bundleSha256, f.bundleSha256)
    assert.equal(p.sourceSha256, npm.provenance.sourceSha256)
    assert.equal(p.sourceSha256, files.get(base + 'source.tsx'))
    assert.equal(p.compiledSha256, files.get(base + 'compiled.js'))
    assert.equal(files.get(base + 'index.html'), files.get('frameworks/keyed/fict/index.html'))
    if (baseline) {
      assert.equal(p.compiledSha256, npm.provenance.compiledSha256)
      assert.equal(p.bundleSha256, npm.bundleSha256)
    }
  }
  const batches = [...rounds, archive.memory, archive.sizes]
  const commands = batches.flatMap(b => b.commands)
  assert.equal(commands.length, raw.commands.length)
  for (const [index, cmd] of commands.entries()) {
    const { args, job, startedAt, finishedAt, exit } = raw.commands[index]
    assert.deepEqual(cmd, {
      cwd: 'webdriver-ts/compare/' + job.split('/')[0],
      command: ['node', ...args],
      startedAt,
      finishedAt,
      exitCode: exit,
    })
    assert.ok(finishedAt > startedAt && (!index || startedAt >= commands[index - 1].finishedAt))
  }
  for (const round of rounds) assert.deepEqual(round.results, raw.rounds[round.round])
  assert.deepEqual(archive.memory.records, raw.rounds.memory)
  for (const r of archive.sizes.records) {
    const values = [1, 2, 3, 4, 5].map(
      i =>
        raw.rounds['size' + i].find(s => s.benchmark === r.benchmark && s.framework === r.framework)
          .values.DEFAULT.values[0],
    )
    assert.deepEqual(r.values.DEFAULT.values, values)
  }
  const traces = new Map(get('trace-checks.json').map(trace => [trace.path, trace]))
  assert.equal(traces.size, validation.traceCount)
  let durations = 0
  for (const round of rounds)
    for (const r of round.results) {
      for (const i of r.values.total.values.keys()) {
        const name = `${round.round}/traces/${r.framework}_${r.benchmark}_${i}.json`
        const trace = traces.get(name)
        assert.match(trace.sha256, /^[a-f0-9]{64}$/)
        for (const metric of ['total', 'script', 'paint']) {
          assert.equal(Number(trace.metrics[metric].toFixed(1)), r.values[metric].values[i], name)
          durations++
        }
        traces.delete(name)
      }
    }
  assert.equal(traces.size, 0)
  assert.equal(durations, validation.durationsVerified)
  assert.deepEqual(supplement.heap, get('fict-before-fict-final-heap.json'))
  assert.deepEqual(supplement.sizeLimit.baseline, get('base-sizes.json'))
  assert.deepEqual(supplement.sizeLimit.workspace, get('final-sizes.json'))
  for (const item of supplement.sizeLimit.workspace)
    assert.ok(item.passed && item.size <= item.sizeLimit, item.name)
  const bootstrap = get('robust.json')
  assert.deepEqual(supplement.bootstrap, {
    ...bootstrap,
    raw: 'evidence/workspace/' + bootstrap.raw,
  })
  checkDiagnostics(supplement.diagnostics, get)
}

// Ratios of two independently normalized five-way scores can use different denominators.
function checkRatios(archive, workspace, baseline) {
  const { ratios } = archive.aggregation
  function compare(key, after, before, weights) {
    const row = ratios[key]
    const values = after.map((r, i) => r[fictIndex] / before[i][fictIndex])
    assert.equal(row.ratio.length, values.length)
    values.forEach((v, i) => close(row.ratio[i], v, key))
    close(row.overall, geometric(values, weights), key)
  }
  for (const [i, key] of ['a', 'b', 'pooled'].entries()) {
    compare(key, workspace.medians[i], baseline.medians[i], workspace.weights)
    compare(key + 'EqualMeans', workspace.means[i], baseline.means[i])
  }
  for (const key of ['script', 'paint'])
    compare(key, workspace[key], baseline[key], workspace.weights)
  compare('memory', workspace.memory, baseline.memory)
  compare('size', workspace.sizes, baseline.sizes)
}

async function readArchive(file) {
  const archive = await read(file)
  const { schemaVersion, frameworks, artifactArchive } = archive
  assert.ok([1, 2, 3].includes(schemaVersion))
  const paired = schemaVersion === 3
  assert.deepEqual(
    frameworks.map(f => f.label).sort(),
    (paired ? [...labels, 'Fict baseline'] : [...labels]).sort(),
  )
  assert.equal(hash(await readFile(path.join(root, artifactArchive.file))), artifactArchive.sha256)
  for (const f of frameworks) assert.match(f.bundleSha256, /^[0-9a-f]{64}$/)
  checkBatches(archive)
  return archive
}

function legacyResults(archive) {
  checkLegacy(archive)
  return { archive, results: summarize(archive) }
}

export async function loadBenchmark(file = currentRun) {
  const archive = await readArchive(file)
  if (archive.schemaVersion !== 3) return legacyResults(archive)
  const reference = await readArchive(npmRun)
  assert.equal(reference.schemaVersion, 2)
  const npm = legacyResults(reference)
  checkWorkspace(archive, npm.archive)
  const results = summarize(archive, 'workspace')
  const baseline = summarize(archive, 'baseline')
  checkRatios(archive, results, baseline)
  return { archive, results, baseline, npm }
}
