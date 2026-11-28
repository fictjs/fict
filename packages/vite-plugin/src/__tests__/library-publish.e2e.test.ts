import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import type { ResolvedConfig } from 'vite'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'

import fict from '..'

const execFileAsync = promisify(execFile)

interface NpmPackEntry {
  filename: string
  files: { path: string }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseNpmPackEntry(stdout: string): NpmPackEntry {
  const output: unknown = JSON.parse(stdout)
  const entries = Array.isArray(output) ? output : isRecord(output) ? Object.values(output) : []

  if (entries.length !== 1) {
    throw new Error(`Expected npm pack to return exactly one package, received ${entries.length}`)
  }

  const [entry] = entries
  if (!isRecord(entry) || typeof entry.filename !== 'string' || !Array.isArray(entry.files)) {
    throw new Error('Unexpected npm pack JSON output')
  }

  const files = entry.files.map(file => {
    if (!isRecord(file) || typeof file.path !== 'string') {
      throw new Error('Unexpected npm pack file entry')
    }
    return { path: file.path }
  })

  return { filename: entry.filename, files }
}

const mockBuildConfig = {
  command: 'build',
  mode: 'production',
  root: '/project',
  base: '/',
  build: { ssr: false },
  resolve: { alias: [] },
} as unknown as ResolvedConfig

describe('npm pack JSON compatibility', () => {
  const entry: NpmPackEntry = {
    filename: 'fict-hook-lib-0.0.0-e2e.tgz',
    files: [{ path: 'dist/index.js' }, { path: 'package.json' }],
  }

  it.each([
    ['npm 11 array output', [entry]],
    ['npm 12 package-keyed output', { 'fict-hook-lib': entry }],
  ])('reads %s', (_label, output) => {
    expect(parseNpmPackEntry(JSON.stringify(output))).toEqual(entry)
  })

  it('rejects output that does not describe exactly one package', () => {
    expect(() => parseNpmPackEntry('{}')).toThrow(
      'Expected npm pack to return exactly one package, received 0',
    )
  })
})

describe('vite-plugin library publishing e2e', () => {
  it('packs generated metadata and lets an installed consumer recover hook reactivity', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fict-library-publish-e2e-'))
    const libraryRoot = path.join(root, 'library')
    const consumerRoot = path.join(root, 'consumer')
    const packDir = path.join(root, 'pack')
    const npmUserConfig = path.join(root, 'npm-userconfig')
    const npmEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith('npm_config_')),
    )
    npmEnvironment.NPM_CONFIG_USERCONFIG = npmUserConfig

    try {
      await mkdir(path.join(libraryRoot, 'src'), { recursive: true })
      await mkdir(path.join(consumerRoot, 'src'), { recursive: true })
      await mkdir(packDir, { recursive: true })
      await writeFile(npmUserConfig, '')

      await writeFile(
        path.join(libraryRoot, 'package.json'),
        JSON.stringify({
          name: 'fict-hook-lib',
          version: '0.0.0-e2e',
          type: 'module',
          files: ['dist'],
          exports: {
            '.': {
              import: './dist/index.js',
              require: './dist/index.cjs',
            },
          },
        }),
      )
      await writeFile(
        path.join(libraryRoot, 'src', 'index.ts'),
        `
          import { $state } from 'fict'
          import { resource } from 'fict/plus'
          export const records = resource({ fetch: async (_ctx, key) => key })
          export { records as entries }

          /** @fictReturn { directAccessor: "signal" } */
          export function useCounter() {
            const count = $state(0)
            return count
          }
        `,
      )

      const buildLibrary = () =>
        build({
          root: libraryRoot,
          logLevel: 'silent',
          plugins: [fict({ library: true, useTypeScriptProject: false, cache: false })],
          build: {
            emptyOutDir: true,
            outDir: 'dist',
            lib: {
              entry: path.join(libraryRoot, 'src', 'index.ts'),
              formats: ['es', 'cjs'],
              fileName: format => (format === 'es' ? 'index.js' : 'index.cjs'),
            },
            rollupOptions: {
              external: id => id === 'fict' || id.startsWith('fict/'),
            },
          },
        })

      await buildLibrary()
      const libraryPkg = JSON.parse(await readFile(path.join(libraryRoot, 'package.json'), 'utf8'))
      expect(libraryPkg.fict).toEqual({
        metadata: './dist/index.fict.meta.json',
        exportsV2: { '.': './dist/index.fict.meta.v2.json' },
        exportsV3: { '.': './dist/index.fict.meta.v3.json' },
      })
      const legacy = JSON.parse(
        await readFile(path.join(libraryRoot, libraryPkg.fict.metadata), 'utf8'),
      )
      const current = JSON.parse(
        await readFile(path.join(libraryRoot, libraryPkg.fict.exportsV2['.']), 'utf8'),
      )
      const origins = JSON.parse(
        await readFile(path.join(libraryRoot, libraryPkg.fict.exportsV3['.']), 'utf8'),
      )
      expect(origins).toMatchObject({
        version: 3,
        origins: { entries: ['', 'records'] },
        exports: { entries: 'resource', records: 'resource' },
      })
      expect(current).not.toHaveProperty('origins')
      expect(legacy.version).toBe(1)
      expect(legacy.exports).not.toHaveProperty('records')
      expect(legacy.hooks.useCounter).toEqual({ directAccessor: 'signal' })
      expect(current).toMatchObject({
        version: 2,
        exports: { records: 'resource' },
        hooks: legacy.hooks,
      })

      const packResult = await execFileAsync(
        'npm',
        ['pack', libraryRoot, '--json', '--pack-destination', packDir],
        {
          env: npmEnvironment,
        },
      )
      const packedPackage = parseNpmPackEntry(packResult.stdout)
      expect(packedPackage.files.map(file => file.path).sort()).toEqual(
        expect.arrayContaining([
          'dist/index.cjs',
          'dist/index.fict.meta.json',
          'dist/index.fict.meta.v2.json',
          'dist/index.fict.meta.v3.json',
          'dist/index.js',
          'package.json',
        ]),
      )

      const tarballPath = path.join(packDir, packedPackage.filename)
      await writeFile(
        path.join(consumerRoot, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          private: true,
          type: 'module',
        }),
      )
      await execFileAsync(
        'npm',
        [
          'install',
          tarballPath,
          '--ignore-scripts',
          '--package-lock=false',
          '--no-audit',
          '--no-fund',
        ],
        {
          cwd: consumerRoot,
          env: npmEnvironment,
        },
      )

      const plugin = fict({ useTypeScriptProject: false, cache: false }) as any
      if (typeof plugin.configResolved === 'function') {
        plugin.configResolved({ ...mockBuildConfig, root: consumerRoot })
      }
      const transform = plugin.transform
      if (!transform) throw new Error('Expected transform hook')

      const appSource = `
        import { useCounter, records } from 'fict-hook-lib'

        export function App(props) {
          const row = records.read(props.id)
          const count = useCounter()
          const doubled = count * 2
          return <div>{doubled}{row.data}</div>
        }
      `
      const context = {
        error(error: unknown): never {
          throw error instanceof Error ? error : new Error(String(error))
        },
        warn(error: unknown): void {
          throw error instanceof Error ? error : new Error(String(error))
        },
        emitFile(): string {
          return 'asset-id'
        },
      }
      const result =
        typeof transform === 'function'
          ? await transform.call(context, appSource, path.join(consumerRoot, 'src', 'App.tsx'))
          : await transform.handler.call(
              context,
              appSource,
              path.join(consumerRoot, 'src', 'App.tsx'),
            )

      expect(result?.code).toContain('__fictReadLive')
      expect(result && typeof result === 'object').toBe(true)
      expect(result && typeof result === 'object' && 'code' in result ? result.code : '').toMatch(
        /count\(\) \* 2/,
      )

      // Removing the resource must clear the versioned mapping on the next build.
      await writeFile(path.join(libraryRoot, 'src', 'index.ts'), 'export const records = 1')
      await buildLibrary()
      const rebuilt = JSON.parse(await readFile(path.join(libraryRoot, 'package.json'), 'utf8'))
      expect(rebuilt.fict).toEqual({ metadata: './dist/index.fict.meta.json' })
      expect(
        JSON.parse(await readFile(path.join(libraryRoot, rebuilt.fict.metadata), 'utf8')),
      ).toEqual({
        version: 1,
        exports: {},
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
