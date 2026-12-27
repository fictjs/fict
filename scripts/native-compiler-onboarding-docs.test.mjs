import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import ts from 'typescript'

const root = path.resolve(import.meta.dirname, '..')
const guide = 'docs-site/docs/guide'

function example(document, marker) {
  const contents = readFileSync(path.join(root, 'packages', document), 'utf8')
  const blocks = [...contents.matchAll(/^```tsx?\n([\s\S]*?)\n```/gm)]
    .map(match => match[1])
    .filter(code => code.includes(marker))
  assert.equal(blocks.length, 1, `Expected one ${marker} example in ${document}`)
  return blocks[0]
}

test('getting-started examples typecheck and run with the documented Vite configuration', t => {
  const parent = path.join(root, 'test-results')
  mkdirSync(parent, { recursive: true })
  const cwd = mkdtempSync(path.join(parent, 'onboarding-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(path.join(cwd, 'node_modules', '@fictjs'), { recursive: true })
  for (const name of ['fict', 'runtime', 'router', 'testing-library', 'vite-plugin']) {
    const target = name === 'fict' ? name : `@fictjs/${name}`
    symlinkSync(
      path.join(root, 'packages', name),
      path.join(cwd, 'node_modules', target),
      'junction',
    )
  }
  writeFileSync(path.join(cwd, 'package.json'), '{"private":true,"type":"module"}')
  const sources = {
    'vitest.config.ts': example(`${guide}/testing.md`, 'defineConfig'),
    'save.tsx': example(`${guide}/async.md`, 'function SaveButton'),
    'transition.test.tsx': `
      import {render, fireEvent} from '@fictjs/testing-library'
      import {expect, it, vi} from 'vitest'
      import {SaveButton} from './save'

      it('blocks duplicate saves and recovers after a failed request', async () => {
        let rejectSave!: (error: Error) => void
        const save = vi.fn(() => Promise.resolve())
          .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectSave = reject }))
        const view = render(() => <SaveButton saveDraft={save} />)
        const button = view.getByRole('button', {name: 'Save'})
        fireEvent.click(button)
        expect(button.hasAttribute('disabled')).toBe(true)
        expect(button.textContent).toBe('Saving…')
        rejectSave(new Error('offline'))
        fireEvent.click(await view.findByRole('button', {name: 'Retry'}))
        expect((await view.findByRole('button', {name: 'Save'})).hasAttribute('disabled')).toBe(false)
        expect(save).toHaveBeenCalledTimes(2)
      })
    `,
    'effect.test.tsx': example('testing-library/README.md', "it('observes the last update'"),
    'deferred.test.tsx': example('testing-library/README.md', "it('observes a deferred update'"),
    'async.test.tsx': example('testing-library/README.md', "it('loads data asynchronously'"),
    'hook.test.tsx': example(`${guide}/testing.md`, 'function useCounter'),
    'readme-hook.test.tsx': example('testing-library/README.md', 'function useCounter'),
    'signal-hook.test.tsx': example('testing-library/README.md', "it('handles state updates'"),
    'modal.tsx': example('docs-site/docs/api/render.md', 'function Modal'),
    'portal.test.tsx': `
      import {render, fireEvent} from '@fictjs/testing-library'
      import {$state} from 'fict'
      import {expect, it} from 'vitest'
      import {Modal} from './modal'

      function App() {
        let open = $state(false)
        return <><button onClick={() => { open = !open }}>Toggle</button>
          <Modal open={open}>Details</Modal></>
      }

      it('opens and closes in the target and removes an open portal on unmount', () => {
        const view = render(() => <App />)
        const toggle = view.getByRole('button')
        const modal = () => document.body.querySelector('.modal')
        expect(modal()).toBeNull()
        fireEvent.click(toggle)
        expect(modal()?.textContent).toBe('Details')
        expect(view.container.querySelector('.modal')).toBeNull()
        fireEvent.click(toggle)
        expect(modal()).toBeNull()
        fireEvent.click(toggle)
        expect(modal()?.textContent).toBe('Details')
        view.unmount()
        expect(modal()).toBeNull()
      })
    `,
    'counter.ts': example(`${guide}/strict-guarantees.md`, '// counter.ts'),
    'App.tsx': example(`${guide}/strict-guarantees.md`, '// App.tsx'),
    'strict.test.tsx': `
      import {render, fireEvent} from '@fictjs/testing-library'
      import {expect, it} from 'vitest'
      import {App} from './App'

      it('keeps JSX and memo reads live and the explicit snapshot stable', () => {
        const view = render(() => <App />)
        const values = () => Array.from(view.container.querySelectorAll('span'), el => el.textContent)
        expect(values()).toEqual(['0', '0', '0'])
        fireEvent.click(view.getByRole('button'))
        expect(values()).toEqual(['1', '1', '0'])
      })
    `,
    'router.tsx': example(`${guide}/router.md`, 'function Layout'),
    'quick-start.tsx': example('router/README.md', 'function Layout'),
    'router.test.tsx': `
      import {render, cleanup, fireEvent} from '@fictjs/testing-library'
      import {afterEach, expect, it} from 'vitest'
      import {App as Guide} from './router'
      import {App as Readme} from './quick-start'

      afterEach(cleanup)
      for (const App of [Guide, Readme]) {
        it('navigates to a parameterized route', async () => {
          window.history.replaceState(null, '', '/')
          const view = render(() => <App />)
          const link = await view.findByRole('link', {name:'User 42'})
          expect(link.getAttribute('href')).toBe('/users/42')
          fireEvent.click(link)
          expect(await view.findByRole('heading', {name:'User 42'})).toBeTruthy()
        })
      }
    `,
  }
  const files = Object.entries(sources).map(([name, code]) => {
    const filename = path.join(cwd, name)
    writeFileSync(filename, code + '\n')
    return filename
  })
  const program = ts.createProgram(files, {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    jsxImportSource: 'fict',
  })
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(
    errors.length,
    0,
    ts.formatDiagnostics(errors, {
      getCanonicalFileName: name => name,
      getCurrentDirectory: () => cwd,
      getNewLine: () => '\n',
    }),
  )
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1'],
    { cwd, encoding: 'utf8', timeout: 60000 },
  )
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
