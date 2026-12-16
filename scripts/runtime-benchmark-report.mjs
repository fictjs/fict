#!/usr/bin/env node
import assert from 'node:assert/strict'
import console from 'node:console'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
  cases,
  currentRun,
  fictIndex,
  labels,
  loadBenchmark,
  memoryCases,
  scores,
  sizeCases,
  target,
} from './runtime-benchmark-data.mjs'

const root = path.resolve(import.meta.dirname, '..')
const { values } = parseArgs({
  options: {
    archive: { type: 'string', default: currentRun },
    'check-readme': { type: 'boolean' },
    'write-tables': { type: 'boolean' },
  },
})
const { archive, results, baseline, npm } = await loadBenchmark(values.archive)
const doc = 'docs/runtime-benchmark.md'
const solid = labels.indexOf('Solid')
const num = (x, p = 2) => x.toFixed(p)
const pct = ratio => `${ratio > 1 ? '+' : ''}${num(100 * (ratio - 1), 1)}%`
const bytes = x => x.toLocaleString('en-US')
const cellRow = (label, cells) => `| ${label} | ${cells.join(' | ')} |`
const row = (label, numbers, digits) =>
  cellRow(
    label,
    numbers.map(x => num(x, digits)),
  )
function table(title, rows, columns = labels) {
  return [
    cellRow(title, columns),
    cellRow(
      ':---',
      columns.map(() => '---:'),
    ),
    ...rows,
  ].join('\n')
}
function tables(data, precision = 3) {
  const { means, medians, weightedScores, meanScores, memory, sizes, script, paint } = data
  const meanRow = row('**Equal-weight score (means)**', meanScores[2], precision)
  const weightedRow = row('**Weighted score (medians)**', weightedScores[2], precision)
  const meanTable = table('Mean total time (ms)', [
    ...cases.map(([, label], i) => row(label, means[2][i], 2)),
    meanRow,
  ])
  if (!sizes.length) return { meanTable }
  const cpuTable = table('Median total time (ms)', [
    ...cases.map(([, label], i) => row(label, medians[2][i], 2)),
    weightedRow,
    meanRow,
  ])
  const summaryTable = table('Keyed benchmark', [
    weightedRow,
    meanRow,
    row('Page memory with 1k rows (MiB)', memory[1], 3),
    row('Brotli (KiB)', sizes[1], 1),
    row('First paint (ms)', sizes[2], 1),
  ])
  const roundTable = table(
    'CPU score',
    ['A', 'B', 'Pooled'].flatMap((key, i) => [
      row(`${key} · weighted medians`, weightedScores[i], 6),
      row(`${key} · equal-weight means`, meanScores[i], 6),
    ]),
  )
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
      row('**Memory score**', scores(memory), precision),
    ]),
    table('Size and first paint', [
      ...sizeCases.map(([, label], i) => row(label, sizes[i], 1)),
      row('**Size and first paint score**', scores(sizes), precision),
    ]),
  ]
  return { cpuTable, summaryTable, roundTable, meanTable, splitTable, pageTables }
}

function comparisons(before, after) {
  const { ratios } = archive.aggregation
  const { bootstrap, heap, sizeLimit, diagnostics } = archive.supplement
  const cpu = table(
    'Median total (ms)',
    cases.map(([key, label], i) =>
      cellRow(label, [
        num(before.medians[2][i][fictIndex]),
        num(after.medians[2][i][fictIndex]),
        pct(ratios.pooled.ratio[i]),
        bootstrap.rows[key].bounds.map(pct).join(' to '),
      ]),
    ),
    ['0.37.0 baseline', 'Workspace', 'Change', '95% resampling interval'],
  )
  const overall = table(
    'Summary',
    [
      ['CPU · weighted medians', before.weightedScores[2], after.weightedScores[2], ratios.pooled],
      [
        'CPU · equal-weight means',
        before.meanScores[2],
        after.meanScores[2],
        ratios.pooledEqualMeans,
      ],
      ['Page memory', scores(before.memory), scores(after.memory), ratios.memory],
      ['Size and first paint', scores(before.sizes), scores(after.sizes), ratios.size],
    ].map(([name, a, b, change]) =>
      cellRow(name, [num(a[fictIndex], 6), num(b[fictIndex], 6), pct(change.overall)]),
    ),
    ['Baseline score', 'Workspace score', 'Direct change'],
  )
  const compare = (name, a, b, format) => cellRow(name, [format(a), format(b), pct(b / a)])
  const columns = ['0.37.0 baseline', 'Workspace', 'Change']
  const page = table(
    'Page measurements',
    [
      ...memoryCases.map(([, name], i) =>
        compare(name, before.memory[i][fictIndex], after.memory[i][fictIndex], x => num(x, 3)),
      ),
      ...sizeCases.map(([, name], i) =>
        compare(name, before.sizes[i][fictIndex], after.sizes[i][fictIndex], x => num(x, 1)),
      ),
    ],
    columns,
  )
  const heapTable = table(
    'JS heap after GC (MB)',
    [
      ['create', 'Create 1k rows'],
      ['replace', 'Replace 1k rows'],
      ['large', 'Create 10k rows'],
      ['shrink', 'Replace 10k rows with 1k'],
      ['reset', 'Clear again'],
    ].map(([id, name]) => {
      const get = data => {
        const f = data.frameworks[fictIndex]
        const item = heap.find(x => x.step === id && x.hash === f.bundleSha256)
        return item.usedSize / 1e6
      }
      return compare(name, get(before), get(after), x => num(x, 3))
    }),
    columns,
  )
  const bundle = table(
    'Application JS only (bytes)',
    [
      ['bytes', 'Uncompressed'],
      ['brotli', 'Brotli'],
      ['gzip', 'gzip'],
    ].map(([key, label]) =>
      compare(
        label,
        before.frameworks[fictIndex].provenance[key],
        after.frameworks[fictIndex].provenance[key],
        bytes,
      ),
    ),
    columns,
  )
  const budgets = table(
    'Package import (Brotli bytes)',
    sizeLimit.workspace.map(({ name, size, sizeLimit: limit }) => {
      const old = sizeLimit.baseline.find(v => v.name === name)
      return cellRow(name.replace(/^Fict package /, '').replace(/^\(/, 'Full entry ('), [
        old ? bytes(old.size) : '—',
        bytes(size),
        old ? pct(size / old.size) : '—',
        bytes(limit),
      ])
    }),
    [...columns, 'Current limit'],
  )
  const mb = value => num(value / 1e6, 3)
  const tradeoffs = table(
    'Separate Node diagnostics',
    [
      ['subscribeMs', 'Observe 40k keys (ms)', num],
      ['unsubscribeMs', 'Dispose the effect (ms)', num],
      ['liveHeapBytes', 'Heap increase while observing (MB)', mb],
      ['disposedHeapBytes', 'Heap increase after disposal (MB)', mb],
      ['repeatMs', '20k subscribe/dispose cycles, 10 keys (ms)', num],
      ['internalBrotliBytes', 'Full internal entry (Brotli bytes)', bytes],
    ].map(([key, name, format]) =>
      compare(name, diagnostics.baseline[key], diagnostics.workspace[key], format),
    ),
    columns,
  )
  return { cpu, overall, page, heapTable, bundle, budgets, tradeoffs }
}

function versionLine(data) {
  return (
    data.frameworks
      .map(f => {
        if (f.label === 'React Compiler')
          return `React ${f.version} with babel-plugin-react-compiler ${f.packages['babel-plugin-react-compiler']}`
        if (f.label === 'Fict' && f.revision) return `Fict workspace \`${f.revision.slice(0, 8)}\``
        return `${f.label === 'Svelte 5' ? 'Svelte' : f.label} ${f.version}`
      })
      .join(' · ') + '.'
  )
}

const blocks = []
function block(file, tables, lines = [], id = 'runtime-benchmark') {
  blocks.push({ file, tables, lines, id })
}
if (archive.schemaVersion === 1) {
  assert.ok(
    !values['check-readme'] && !values['write-tables'],
    'This archive predates the current tables',
  )
  console.log(tables(results).meanTable)
  console.log(
    'Fict scores (A, B, pooled)',
    results.meanScores.map(row => row[fictIndex]),
  )
  console.log('Target passed (A, B, pooled)', results.passed)
  process.exit(0)
}
const historical = npm ?? { archive, results }
const previous = tables(historical.results)
block(
  doc,
  [
    previous.cpuTable,
    previous.roundTable,
    previous.meanTable,
    previous.splitTable,
    ...previous.pageTables,
  ],
  [
    historical.archive.date,
    versionLine(historical.results),
    historical.archive.runtimeCompilerRevision,
    historical.archive.benchmarkRevision.slice(0, 8),
    path.basename(historical.archive.artifactArchive.file),
  ],
  'runtime-benchmark-npm',
)

if (baseline) {
  const { weightedScores, meanScores, memory, sizes, script, paint, passed } = results
  const { cpuTable, summaryTable, roundTable, meanTable, splitTable, pageTables } = tables(
    results,
    4,
  )
  const { cpu, overall, page, heapTable, bundle, budgets, tradeoffs } = comparisons(
    baseline,
    results,
  )
  const revision = `\`${archive.runtimeCompilerRevision.slice(0, 8)}\``
  const filename = path.basename(currentRun)
  const weighted = `**${num(weightedScores[2][fictIndex], 6)}**`
  const equal = `**${num(meanScores[2][fictIndex], 6)}**`
  const targetLine = `${equal} ${passed[2] ? 'met' : 'missed'} Fict's **≤${num(target)}** target`
  const mem = `**${num(memory[1][fictIndex], 3)} MiB**`
  const transfer = `**${num(sizes[1][fictIndex], 1)} KiB**`
  const { ratios } = archive.aggregation
  const reduction = ratio => `**${num(100 * (1 - ratio), 1)}%**`
  const gain = reduction(ratios.pooled.overall)
  const memoryGain = reduction(ratios.memory.ratio[1])
  const versions = versionLine(results)
  const rank = values =>
    ['first', 'second', 'third', 'fourth', 'fifth'][
      values.filter(x => x < values[fictIndex]).length
    ]
  const ranks = `${rank(weightedScores[2])} by weighted medians and ${rank(meanScores[2])} by equal-weight means`
  const before = baseline.memory[1][fictIndex]
  const memoryLine = `from ${num(before, 3)} MiB to ${mem}`
  const scriptLine = `from ${num(baseline.script[6][fictIndex])} ms to ${num(script[6][fictIndex])} ms`
  const paintLine = `from ${num(baseline.paint[6][fictIndex])} ms to ${num(paint[6][fictIndex])} ms`
  const interval = archive.supplement.bootstrap.rows.weightedMedian.bounds.map(pct).join(' to ')
  block(
    'README.md',
    [cpuTable],
    [
      archive.runtimeCompilerRevision,
      archive.date,
      versions,
      filename,
      weighted,
      targetLine,
      memoryLine,
      transfer,
      gain,
      memoryGain,
      ranks,
    ],
  )
  block(
    doc,
    [
      overall,
      cpu,
      roundTable,
      meanTable,
      splitTable,
      ...pageTables,
      page,
      heapTable,
      bundle,
      budgets,
      tradeoffs,
    ],
    [
      archive.date,
      archive.runtimeCompilerRevision,
      archive.baselineRevision,
      archive.benchmarkRevision,
      versions,
      filename,
      interval,
      gain,
      memoryGain,
      scriptLine,
      paintLine,
      pct(ratios.script.overall),
      pct(ratios.paint.overall),
      `\`${archive.baselineRevision.slice(0, 8)}\``,
      `\`${archive.benchmarkRevision.slice(0, 8)}\``,
      path.basename(archive.artifactArchive.file),
      ...meanScores.map(x => num(x[fictIndex], 6)),
    ],
  )
  block('docs/framework-comparison.md', [summaryTable], [revision, filename, ranks])
  block(
    'packages/runtime/README.md',
    [],
    [
      revision,
      filename,
      weighted,
      targetLine,
      mem,
      `${num(memory[0][fictIndex], 3)} MiB`,
      `${num(memory[2][fictIndex], 3)} MiB`,
    ],
  )
  block('packages/fict/README.md', [], [revision, transfer, '0.37.0'])
  block(
    'packages/docs-site/docs/guide/performance.md',
    [],
    [
      revision,
      scriptLine,
      paintLine,
      '0.37.0',
      num(baseline.medians[2][6][fictIndex]) + ' ms',
      num(results.medians[2][6][fictIndex]) + ' ms',
    ],
  )
  block('docs/README.md', [], [revision, filename, path.basename(archive.artifactArchive.file)])
}

const tablePattern = /^\|[^\r\n]*\|(?:\r?\n\|[^\r\n]*\|)*/gm
function cells(text) {
  // Prettier pads each separator to the width of its column.
  return text.split('\n').map((line, i) =>
    line
      .split('|')
      .slice(1, -1)
      .map(cell => (i === 1 ? cell.trim().replace(/-+/, '---') : cell.trim())),
  )
}
const compact = text => text.replace(/\s+/g, ' ')
const updates = new Map()
for (const { file, tables, lines, id } of blocks) {
  if (!values['check-readme'] && !values['write-tables']) {
    console.log([file, ...tables, ...lines].join('\n\n'))
    continue
  }
  const dest = path.join(root, file)
  const source = updates.get(dest) ?? (await readFile(dest, 'utf8'))
  const start = `<!-- ${id}:start -->`
  const end = `<!-- ${id}:end -->`
  const from = source.indexOf(start) + start.length
  const to = source.indexOf(end)
  assert.ok(
    source.includes(start) &&
      to > from &&
      source.lastIndexOf(start) === from - start.length &&
      source.lastIndexOf(end) === to,
    `Expected one ${id} block in ${file}`,
  )
  const content = source.slice(from, to)
  const actual = content.match(tablePattern) ?? []
  assert.equal(actual.length, tables.length, `Table count in ${file}`)
  if (values['write-tables'] && tables.length) {
    const { format } = await import('prettier')
    const formatted = await Promise.all(tables.map(t => format(t, { parser: 'markdown' })))
    let index = 0
    const updated = content.replace(tablePattern, () => formatted[index++].trim())
    updates.set(dest, source.slice(0, from) + updated + source.slice(to))
  } else {
    assert.deepEqual(actual.map(cells), tables.map(cells), `Benchmark tables in ${file}`)
  }
  const prose = compact(content.replace(tablePattern, ''))
  for (const line of lines) assert.ok(prose.includes(line), `${file} must report ${line}`)
}
for (const [file, text] of updates) await writeFile(file, text)
if (values['check-readme'] || values['write-tables']) {
  console.log(
    `${updates.size ? 'Updated' : 'Verified'} benchmark tables, scores, targets, samples and build provenance for ${archive.date}.`,
  )
}
