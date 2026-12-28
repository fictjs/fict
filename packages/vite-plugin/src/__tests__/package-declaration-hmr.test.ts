import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createServer } from 'vite'
import { expect, it, vi } from 'vitest'

import fict from '../index'

it.each([
  { usePolling: false, statePreservingHmr: false },
  { usePolling: true, statePreservingHmr: false },
  { usePolling: false, statePreservingHmr: true },
])('reloads generated package types %o', async ({ usePolling, statePreservingHmr }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fict-type-package-'))
  const pkg = path.join(root, 'node_modules', 'fields')
  const declaration = path.join(pkg, 'generated', 'types', 'index.d.ts')
  const arrayFields = 'export interface Fields { items: string[]; prefix: string }'
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    // The declared type only decides about a hint, so ask for an error.
    plugins: [fict({ statePreservingHmr, warningsAsErrors: ['FICT-R005'] })],
    // Exercise the non-recursive watcher used on Linux, including on a macOS host.
    server: { port: 0, host: '127.0.0.1', watch: { useFsEvents: false, usePolling } },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  try {
    await mkdir(pkg, { recursive: true })
    await symlink(
      path.resolve(import.meta.dirname, '../../../fict'),
      path.join(root, 'node_modules/fict'),
      'junction',
    )
    await writeFile(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'fields',
        types: './generated/types/index.d.ts',
        main: './index.js',
      }),
    )
    await writeFile(path.join(pkg, 'index.js'), 'export {}')
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'Bundler' },
      }),
    )
    await writeFile(
      path.join(root, 'view.tsx'),
      `import type {Fields} from 'fields'
      export function View(props:Fields){const prefix=props.prefix;return <div>{props.items.map(x=><li key={x}>{prefix}{x}</li>)}</div>}`,
    )
    await server.listen()
    const transform = () => server.transformRequest('/view.tsx')
    const waitForArray = () =>
      vi.waitFor(async () => expect((await transform())?.code).toBeTruthy(), { timeout: 10000 })
    const waitForUnknown = () =>
      vi.waitFor(async () => expect(transform()).rejects.toThrow('FICT-R005'), { timeout: 10000 })
    await expect(transform()).rejects.toThrow('FICT-R005')
    await mkdir(path.dirname(declaration), { recursive: true })
    await writeFile(declaration, arrayFields)
    await waitForArray()
    await writeFile(
      declaration,
      'export interface Fields { items: { map(fn: (value: string) => unknown): unknown }; prefix: string }',
    )
    await waitForUnknown()
    await writeFile(declaration, arrayFields)
    await waitForArray()
    await rm(declaration)
    await waitForUnknown()
    // The parent now exists. Recreating the same file must also recheck the consumer.
    await writeFile(declaration, arrayFields)
    await waitForArray()
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})
