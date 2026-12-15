#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'

const root = path.resolve(import.meta.dirname, '..')
const { values } = parseArgs({
  options: {
    archive: {
      type: 'string',
      default: path.join(root, 'docs/benchmarks/runtime-npm-2026-12-15.json'),
    },
    'check-readme': { type: 'boolean', default: false },
  },
})
const archive = JSON.parse(await readFile(values.archive, 'utf8'))
assert.ok([1, 2].includes(archive.schemaVersion))
const npmArchive = archive.schemaVersion === 2
assert.equal(archive.rounds.length, 2)
assert.deepEqual(
  archive.rounds.map(round => round.round),
  ['a', 'b'],
)
for (const round of archive.rounds) {
  assert.ok(Date.parse(round.finishedAt) > Date.parse(round.startedAt))
  assert.ok(round.commands.length > 0)
  assert.ok(round.commands.every(command => command.exitCode === 0))
}
assert.ok(Date.parse(archive.rounds[1].startedAt) >= Date.parse(archive.rounds[0].finishedAt))
const cases = [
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
const labels = ['Vue Vapor', 'Solid', 'Svelte 5', 'Fict', 'React Compiler']
assert.deepEqual(archive.frameworks.map(framework => framework.label).sort(), [...labels].sort())
const frameworks = labels.map(label => archive.frameworks.find(item => item.label === label))
for (const round of archive.rounds) {
  assert.equal(round.results.length, frameworks.length * cases.length)
  assert.equal(round.entries.length, frameworks.length)
  if (npmArchive) {
    const entries = frameworks.map(f => f.entry).sort()
    const order = cases.flatMap(([id]) => entries.map(entry => [`keyed/${entry}`, id]))
    assert.deepEqual(
      round.commands.map(({ command }) => [
        command[command.indexOf('--framework') + 1],
        command[command.indexOf('--benchmark') + 1],
      ]),
      round.round === 'a' ? order : order.reverse(),
      `Framework and case order in round ${round.round}`,
    )
  }
}
const hash = value => createHash('sha256').update(value).digest('hex')
for (const framework of frameworks) {
  assert.match(framework.bundleSha256, /^[0-9a-f]{64}$/)
  for (const round of archive.rounds) {
    const entry = round.entries.find(item => item.label === framework.label)
    assert.ok(entry)
    assert.equal(entry.bundleSha256, framework.bundleSha256)
    assert.equal(`${entry.entry}-v${entry.version}-keyed`, framework.resultName)
    if (npmArchive) {
      assert.equal(entry.entry, framework.entry)
      assert.equal(entry.version, framework.version)
    }
  }
}
const fict = frameworks.find(framework => framework.label === 'Fict')
assert.equal(fict.provenance.compilerOptions.strictGuarantee, true)
assert.deepEqual(fict.provenance.diagnostics, [])
assert.equal(fict.provenance.bundleSha256, fict.bundleSha256)
assert.equal(hash(fict.source), fict.provenance.sourceSha256)
assert.equal(hash(fict.compiledSource), fict.provenance.compiledSha256)
assert.equal(
  hash(await readFile(path.join(root, archive.artifactArchive.file))),
  archive.artifactArchive.sha256,
)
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

// Pool samples before taking a median. Averaging the two medians can change the ranking.
function cpuMatrix(rounds, statistic, metric = 'total') {
  return cases.map(([id]) =>
    frameworks.map(framework =>
      statistic(
        rounds.flatMap(round =>
          samples(round.results, 'cpu', id, framework, metric, id === '04_select1k' ? 25 : 15),
        ),
      ),
    ),
  )
}

function scores(matrix, weights = matrix.map(() => 1)) {
  return frameworks.map((_, column) =>
    Math.exp(
      mean(matrix.map((row, i) => weights[i] * Math.log(row[column] / Math.min(...row)))) /
        mean(weights),
    ),
  )
}

const memoryCases = [
  ['21_ready-memory', 'Ready (MiB)'],
  ['22_run-memory', 'After creating 1k rows (MiB)'],
  ['25_run-clear-memory', 'After five create/clear cycles (MiB)'],
]
const sizeCases = [
  ['41_size-uncompressed', 'Uncompressed (KiB)'],
  ['42_size-compressed', 'Brotli (KiB)'],
  ['43_first-paint', 'First paint (ms)'],
]
function pageMatrix(batch, type, items, count) {
  assert.equal(batch.records.length, frameworks.length * items.length)
  const matrix = items.map(([id]) =>
    frameworks.map(framework =>
      median(samples(batch.records, type, id, framework, 'DEFAULT', count)),
    ),
  )
  if (npmArchive) {
    scores(matrix).forEach((value, i) => close(batch.scores[labels[i]], value, type))
  }
  return matrix
}

assert.equal(archive.memory.exitCode, 0)
assert.ok(Date.parse(archive.memory.startedAt) >= Date.parse(archive.rounds[1].finishedAt))
const memory = pageMatrix(archive.memory, 'memory', memoryCases, 3)
const { aggregation } = archive
const weights = npmArchive ? cases.map(([id]) => aggregation.weights[id]) : undefined
if (npmArchive) {
  assert.ok(weights.every(w => Number.isFinite(w) && w > 0))
  assert.ok(Date.parse(archive.sizes.startedAt) >= Date.parse(archive.memory.finishedAt))
  for (const [batch, count] of [
    [archive.memory, 15],
    [archive.sizes, 25],
  ]) {
    assert.ok(Date.parse(batch.finishedAt) > Date.parse(batch.startedAt))
    assert.equal(batch.commands.length, count)
    assert.ok(batch.commands.every(command => command.exitCode === 0))
  }
  const files = new Map(archive.artifactArchive.files.map(file => [file.file, file.sha256]))
  for (const framework of frameworks) {
    assert.equal(
      files.get(`frameworks/keyed/${framework.entry}/dist/main.js`),
      framework.bundleSha256,
    )
  }
  assert.equal(files.get(fict.provenance.sourcePath), fict.provenance.sourceSha256)
  assert.equal(files.get('evidence/fict-compiled.js'), fict.provenance.compiledSha256)
  assert.equal(fict.provenance.revision, archive.runtimeCompilerRevision)
  assert.equal(fict.provenance.nativeBinding.sourceRevision, archive.runtimeCompilerRevision)
  for (const pkg of [
    'fict',
    '@fictjs/runtime',
    '@fictjs/compiler',
    '@fictjs/vite-plugin',
    fict.provenance.nativeBinding.packageName,
  ]) {
    assert.equal(fict.packages[pkg], fict.version)
  }
}
const sizes = npmArchive ? pageMatrix(archive.sizes, 'size', sizeCases, 5) : []
const batches = [...archive.rounds.map(round => [round]), archive.rounds]
const meanScores = batches.map(rounds => scores(cpuMatrix(rounds, mean)))
const weightedScores = batches.map(rounds => scores(cpuMatrix(rounds, median), weights))
const pooledMeans = cpuMatrix(archive.rounds, mean)
const pooledMedians = cpuMatrix(archive.rounds, median)
const script = cpuMatrix(archive.rounds, median, 'script')
const paint = cpuMatrix(archive.rounds, median, 'paint')
for (const [i, label] of labels.entries()) {
  close(aggregation.pooledScores[label], meanScores[2][i], 'pooled score')
  if (npmArchive)
    close(aggregation.pooledWeightedMedian[label], weightedScores[2][i], 'pooled weighted score')
  for (const [j, round] of archive.rounds.entries()) {
    const recorded = round.scores.find(score => score.label === label)
    close(recorded.score, meanScores[j][i], `${round.round} score`)
    if (npmArchive)
      close(recorded.weightedMedian, weightedScores[j][i], `${round.round} weighted score`)
  }
}
const fictIndex = labels.indexOf('Fict')
const target = 1.1
assert.equal(aggregation.target, target)
const passed = meanScores.map(row => row[fictIndex] <= target)
assert.deepEqual([...aggregation.roundTargetsPassed, aggregation.pooledTargetPassed], passed)

const row = (label, numbers, digits) =>
  `| ${label} | ${numbers.map(value => value.toFixed(digits)).join(' | ')} |`
function table(title, rows, columns = labels) {
  return [
    `| ${title} | ${columns.join(' | ')} |`,
    `| :--- | ${'---: | '.repeat(columns.length).trim()}`,
    ...rows,
  ].join('\n')
}
const meanRow = row('**Equal-weight score (means)**', meanScores[2], 3)
const meanTable = table('Mean total time (ms)', [
  ...cases.map(([, label], i) => row(label, pooledMeans[i], 2)),
  meanRow,
])
if (!npmArchive) {
  assert.ok(!values['check-readme'], 'The current README requires the npm benchmark archive')
  console.log(meanTable)
  console.log(
    'Fict scores (A, B, pooled)',
    meanScores.map(scores => scores[fictIndex]),
  )
  console.log('Target passed (A, B, pooled)', passed)
  process.exit(0)
}

const weightedRow = row('**Weighted score (medians)**', weightedScores[2], 3)
const cpuTable = table('Median total time (ms)', [
  ...cases.map(([, label], i) => row(label, pooledMedians[i], 2)),
  weightedRow,
  meanRow,
])
const summaryTable = table('Keyed benchmark', [
  weightedRow,
  row('Page memory with 1k rows (MiB)', memory[1], 3),
  row('Brotli (KiB)', sizes[1], 1),
  row('First paint (ms)', sizes[2], 1),
])
const roundTable = table(
  'CPU score',
  ['A', 'B', 'Pooled'].flatMap((name, i) => [
    row(`${name} · weighted medians`, weightedScores[i], 6),
    row(`${name} · equal-weight means`, meanScores[i], 6),
  ]),
)
const solid = labels.indexOf('Solid')
const splitTable = table(
  'Median time (ms)',
  cases.map(([, label], i) =>
    row(label, [script[i][fictIndex], script[i][solid], paint[i][fictIndex], paint[i][solid]], 2),
  ),
  ['Fict script', 'Solid script', 'Fict paint', 'Solid paint'],
)
const pageTables = [
  table('Page memory', [
    ...memoryCases.map(([, label], i) => row(label, memory[i], 3)),
    row('**Memory score**', scores(memory), 3),
  ]),
  table('Size and first paint', [
    ...sizeCases.map(([, label], i) => row(label, sizes[i], 1)),
    row('**Size and first paint score**', scores(sizes), 3),
  ]),
]
const versionLine =
  frameworks
    .map(f => {
      if (f.label === 'React Compiler')
        return `React ${f.version} with babel-plugin-react-compiler ${f.packages['babel-plugin-react-compiler']}`
      return `${f.label === 'Svelte 5' ? 'Svelte' : f.label} ${f.version}`
    })
    .join(' · ') + '.'
const revisionLine = `The npm build uses Fict revision \`${fict.provenance.revision.slice(0, 8)}\` and benchmark revision \`${archive.benchmarkRevision.slice(0, 8)}\`.`
const resultLine = `Fict's weighted scores were **${weightedScores[0][fictIndex].toFixed(6)}** and **${weightedScores[1][fictIndex].toFixed(6)}** across the two rounds.`
const pooledLine = `Pooling the samples gave a weighted score of **${weightedScores[2][fictIndex].toFixed(6)}**.`
const targetLine = `The pooled equal-weight score of **${meanScores[2][fictIndex].toFixed(6)}** ${passed[2] ? 'met' : 'missed'} Fict's **≤1.10** target.`
const memoryLine = `With 1,000 rows, the Fict page used **${memory[1][fictIndex].toFixed(3)} MiB** after garbage collection.`
const cycleLine = `The median was **${memory[0][fictIndex].toFixed(3)} MiB** at startup and **${memory[2][fictIndex].toFixed(3)} MiB** after five cycles of creating and clearing 1,000 rows.`
const sizeLine = `The server sent **${sizes[1][fictIndex].toFixed(1)} KiB** of HTML and JavaScript with Brotli enabled.`
const creationLine = `Creating 10,000 rows took **${script[6][fictIndex].toFixed(2)} ms** of script time in Fict and **${script[6][solid].toFixed(2)} ms** in Solid. Median paint times were **${paint[6][fictIndex].toFixed(2)} ms** and **${paint[6][solid].toFixed(2)} ms**, respectively.`
const blocks = [
  [
    'README.md',
    [cpuTable],
    [
      versionLine,
      revisionLine,
      resultLine,
      pooledLine,
      targetLine,
      creationLine,
      memoryLine,
      sizeLine,
    ],
  ],
  [
    'packages/runtime/README.md',
    [],
    [`published Fict ${fict.version}`, pooledLine, targetLine, memoryLine, cycleLine],
  ],
  ['docs/runtime-benchmark.md', [roundTable, meanTable, splitTable, ...pageTables], []],
  ['docs/framework-comparison.md', [summaryTable], []],
]
if (values['check-readme']) {
  const rows = text =>
    text
      .split('\n')
      .filter(line => line.startsWith('|'))
      .map(line =>
        line
          .split('|')
          .slice(1, -1)
          .map(cell => cell.trim()),
      )
      .filter(cells => !cells.every(cell => /^:?-+:?$/.test(cell)))
  for (const [file, tables, lines] of blocks) {
    const doc = await readFile(path.join(root, file), 'utf8')
    const block = doc.match(
      /<!-- runtime-benchmark:start -->([\s\S]*?)<!-- runtime-benchmark:end -->/,
    )?.[1]
    assert.ok(block, `Missing benchmark block in ${file}`)
    assert.deepEqual(rows(block), rows(tables.join('\n')), `Benchmark tables in ${file}`)
    for (const line of lines)
      assert.ok(block.replace(/\s+/g, ' ').includes(line), `${file} must report ${line}`)
  }
  console.log(
    'Verified both CPU rounds, both scoring methods, target, memory, size, first paint and build provenance.',
  )
} else {
  for (const [file, tables, lines] of blocks) console.log([file, ...tables, ...lines].join('\n\n'))
}
