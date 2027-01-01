import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createServer } from 'vite'
import { expect, it, vi } from 'vitest'

import fict from '../index'

it.each([
  { cacheDir: 'node_modules/.vite', linked: false },
  { cacheDir: '.custom-cache', linked: true },
])(
  'keeps optimized package metadata across restarts with cacheDir $cacheDir',
  async ({ cacheDir, linked }) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-optimized-')))
    const installed = path.join(root, 'node_modules', 'counter-lib')
    const pkg = linked ? path.join(root, 'packages', 'counter-lib') : installed
    const request = 'counter-lib/state'
    const metadata = path.join(pkg, 'state.fict.meta.v3.json')
    const compilerCache = path.join(root, '.fict-cache')
    const memo = /\btwice\s*=\s*__fictUseMemo\(/
    const writeMetadata = (signal: boolean) =>
      writeFile(
        metadata,
        JSON.stringify({
          version: 3,
          exports: {},
          hooks: signal ? { useCounter: { objectProps: { count: 'signal' } } } : {},
        }),
      )

    async function transform() {
      const observed = new Set<string>()
      const server = await createServer({
        root,
        cacheDir,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          fict({
            useTypeScriptProject: false,
            cache: { persistent: true, dir: compilerCache },
            onModuleMetadataDependency: file => observed.add(path.normalize(file)),
          }),
        ],
        server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
        optimizeDeps: { include: [request], noDiscovery: true, holdUntilCrawlEnd: false },
      })
      try {
        await server.listen()
        // The failure depends on the file being present, even on the first launch.
        const bundle = await vi.waitFor(
          async () => {
            const dep = server.environments.client.depsOptimizer?.metadata.optimized[request]
            expect(dep?.src && path.normalize(dep.src)).toBe(path.join(pkg, 'state.js'))
            return { file: dep!.file, mtime: (await stat(dep!.file)).mtimeMs }
          },
          { timeout: 10000 },
        )
        const result = await server.transformRequest('/view.tsx')
        expect(result?.code).toContain('/deps/' + path.basename(bundle.file))
        expect(observed).toContain(path.join(pkg, 'package.json'))
        expect(observed).toContain(metadata)
        return { code: result!.code, mtime: bundle.mtime }
      } finally {
        await server.close()
      }
    }

    try {
      await mkdir(path.dirname(installed), { recursive: true })
      await mkdir(pkg, { recursive: true })
      if (linked) await symlink(pkg, installed, 'junction')
      await symlink(
        path.resolve(import.meta.dirname, '../../../fict'),
        path.join(root, 'node_modules/fict'),
        'junction',
      )
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'consumer' }))
      await writeFile(
        path.join(pkg, 'package.json'),
        JSON.stringify({
          name: 'counter-lib',
          type: 'module',
          exports: { './state': './state.js' },
          fict: { exportsV3: { './state': './state.fict.meta.v3.json' } },
        }),
      )
      await writeFile(
        path.join(pkg, 'state.js'),
        'export function useCounter() { return { count: () => 0 } }',
      )
      await writeFile(
        path.join(root, 'view.tsx'),
        `import { useCounter } from 'counter-lib/state'
         export function View() {
           const counter = useCounter()
           const twice = counter.count() * 2
           return <p>{twice}</p>
         }`,
      )
      await writeMetadata(true)
      const cold = await transform()
      expect(cold.code).toMatch(memo)
      const files = await readdir(compilerCache)
      expect(files.length).toBeGreaterThan(0)
      const warm = await transform()
      expect(warm.mtime).toBe(cold.mtime)
      expect(warm.code).toMatch(memo)
      expect((await readdir(compilerCache)).sort()).toEqual(files.sort())

      // Keep both disk caches and edit only the package's declaration.
      await writeMetadata(false)
      const changed = await transform()
      expect(changed.mtime).toBe(cold.mtime)
      expect(changed.code).not.toMatch(memo)
      expect(changed.code).toMatch(/\btwice\s*=\s*counter\.count\(\)\s*\*\s*2/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
