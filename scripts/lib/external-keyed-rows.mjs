import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const sources = {
  signal: {
    declaration: 'const records = createSignal([...data(0, false)])',
    read: 'records()',
    update: 'records([...data(round, false)])',
    reorder: swapped => `records([...data(round, ${swapped})])`,
  },
  store: {
    declaration: 'const state = $store({records:[...data(0, false)]})',
    read: 'state.records',
    update: 'for (let i=0; i<1000; i+=10) state.records[i].label=String(round)',
    reorder: swapped => `state.records = [...data(round, ${swapped})]`,
  },
  state: {
    declaration: 'let records = $state([...data(0, false)])',
    read: 'records',
    update: 'records = [...data(round, false)]',
    reorder: swapped => `records = [...data(round, ${swapped})]`,
  },
}

export async function measureKeyedRows(vite, plugin, browser, root, names = Object.keys(sources)) {
  await mkdir(root, { recursive: true })
  await writeFile(
    path.join(root, 'index.html'),
    '<div id="app"></div><script type="module" src="/main.tsx"></script>',
  )
  const report = []
  for (const name of names) {
    const source = sources[name]
    const code = `import {render,$state,$store} from 'fict';import {createSignal} from 'fict/advanced'
      function data(round, swapped) {
        const rows = Array.from({length:1000},(_,id)=>({id,label:id%10===0?String(round):'other'}))
        if (swapped) [rows[1],rows[998]]=[rows[998],rows[1]]
        return rows
      }
      function Table(){ ${source.declaration};let round=0
        return <main><button id="update" onClick={()=>{round++; ${source.update}}}>Update</button>
          <button id="swap" onClick={()=>{${source.reorder(true)}}}>Swap</button>
          <button id="restore" onClick={()=>{${source.reorder(false)}}}>Restore</button>
          <ul>{${source.read}.map(row=><li key={row.id} data-id={row.id}><span>{row.label}</span><input/></li>)}</ul></main>
      }render(()=> <Table/>,document.getElementById('app'))`
    await writeFile(path.join(root, 'main.tsx'), code)
    const config = {
      root,
      configFile: false,
      mode: 'production',
      plugins: [plugin({})],
      logLevel: 'warn',
      preview: { port: 0, host: '127.0.0.1' },
    }
    await vite.build(config)
    const server = await vite.preview(config)
    let page
    try {
      page = await browser.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(server.resolvedUrls.local[0])
      await page.waitForFunction(() => document.querySelectorAll('li').length === 1000)
      const stats = await page.evaluate(async () => {
        const rows = () => Array.from(document.querySelectorAll('li'))
        const originals = new Map(rows().map(node => [node.dataset.id, node]))
        const field = originals.get('999').querySelector('input')
        field.focus()
        field.value = 'in progress'
        const samples = []
        // The first two updates warm this application. Timings end after the DOM update and microtask flush.
        for (let round = 1; round <= 13; round++) {
          const start = performance.now()
          document.getElementById('update').click()
          await new Promise(queueMicrotask)
          const elapsed = performance.now() - start
          if (round > 2) samples.push(elapsed)
          if (document.querySelector('li span').textContent !== String(round))
            throw Error('stale first row on update ' + round)
        }
        const changed = rows().filter(row => row.querySelector('span').textContent === '13').length
        const retained = () => rows().filter(node => originals.get(node.dataset.id) === node).length
        const retainedAfterUpdate = retained()
        document.getElementById('swap').click()
        await new Promise(queueMicrotask)
        const ordered = rows()
        const draft =
          field.isConnected && field === document.activeElement && field.value === 'in progress'
        // Move each edited row itself, in both directions. Programmatic actions
        // keep focus on the editor so blur and selection loss are observable.
        for (const [id, action] of [
          ['1', 'restore'],
          ['998', 'swap'],
        ]) {
          const editor = originals.get(id).querySelector('input')
          editor.focus()
          editor.value = 'editing'
          editor.setSelectionRange(1, 4, 'backward')
          let blurred = false
          editor.addEventListener(
            'blur',
            () => {
              blurred = true
            },
            { once: true },
          )
          document.getElementById(action).click()
          await new Promise(queueMicrotask)
          if (
            rows()[action === 'restore' ? 1 : 998] !== originals.get('1') ||
            blurred ||
            document.activeElement !== editor ||
            editor.value !== 'editing' ||
            editor.selectionStart !== 1 ||
            editor.selectionEnd !== 4 ||
            editor.selectionDirection !== 'backward'
          ) {
            throw Error('lost the active editor while moving row ' + id)
          }
        }
        return {
          samplesMs: samples,
          medianMs: [...samples].sort((a, b) => a - b)[5],
          changed,
          retainedAfterUpdate,
          retainedAfterSwap: retained(),
          swappedIds: [ordered[1].dataset.id, ordered[998].dataset.id],
          draft,
        }
      })
      report.push({ name, ...stats, errors })
    } finally {
      await page?.close()
      await server.close()
    }
  }
  return report
}

export function verifyKeyedRows(report) {
  for (const row of report) {
    assert.equal(row.changed, 100, row.name)
    assert.equal(row.retainedAfterUpdate, 1000, row.name)
    assert.equal(row.retainedAfterSwap, 1000, row.name)
    assert.deepEqual(row.swappedIds, ['998', '1'], row.name)
    assert.equal(row.draft, true, row.name)
    assert.deepEqual(row.errors, [], row.name)
  }
}
