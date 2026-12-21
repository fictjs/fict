import { rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import webpack, { type Stats } from 'webpack'

import {
  backdateFixtureInputs,
  buildAssetMatches,
  buildAssetSource,
  builtFixtureFiles,
  closeWatching,
  createBuildQueue,
  createFixture,
  createWebpackConfiguration,
  fixtureWatchOptions,
  replaceWatchedFile,
  runApp,
  runCompiler,
  waitForWatchingReady,
} from './fixture'

const signalHook = (value: number): string => `
  import { $state } from 'fict'
  export function useCounter() {
    const count = $state(${value})
    return count
  }
`

const plainHook = (value: number): string => `
  export function useCounter() {
    return ${value}
  }
`

const entrySource = `
  import { useCounter } from './use-counter'
  export function App() {
    const count = useCounter()
    return count * 2
  }
`

describe('@fictjs/webpack-plugin incremental metadata', () => {
  it('rebuilds unchanged importers across signal ↔ plain watch transitions', async () => {
    const root = await createFixture({
      'entry.ts': entrySource,
      'use-counter.ts': signalHook(1),
    })
    const hookPath = path.join(root, 'use-counter.ts')
    const compiler = webpack(createWebpackConfiguration(root))
    const builds = createBuildQueue()
    const firstBuild = builds.next()
    const watching = compiler.watch(fixtureWatchOptions, (error, stats) => {
      builds.push(error, stats)
      // Model a trailing duplicate callback so each transition must select its own build result.
      builds.push(error, stats)
    })!

    try {
      await firstBuild
      expect(runApp(root)).toBe(2)
      await waitForWatchingReady(watching)

      const plainBuild = builds.nextMatching(
        stats => buildAssetMatches(stats, /\bcount\s*\*\s*2/),
        {
          description: 'the plain-hook runtime bundle',
        },
      )
      await writeFile(hookPath, plainHook(3))
      const plainStats = await plainBuild
      expect(runApp(root)).toBe(6)
      expect(builtFixtureFiles(plainStats, root)).toContain(path.join(root, 'entry.ts'))
      await waitForWatchingReady(watching)

      const signalBuild = builds.nextMatching(
        stats => buildAssetMatches(stats, /count\(\)\s*\*\s*2/),
        {
          description: 'the signal-hook runtime bundle',
        },
      )
      await writeFile(hookPath, signalHook(2))
      const signalStats = await signalBuild
      expect(runApp(root)).toBe(4)
      expect(builtFixtureFiles(signalStats, root)).toContain(path.join(root, 'entry.ts'))
    } finally {
      await closeWatching(watching, compiler)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('hydrates metadata from filesystem cache across Compiler instances', async () => {
    const root = await createFixture({
      'entry.ts': entrySource,
      'use-counter.ts': signalHook(1),
    })
    const cache = {
      type: 'filesystem' as const,
      cacheDirectory: path.join(root, '.webpack-cache'),
    }
    const entryPath = path.join(root, 'entry.ts')
    const hookPath = path.join(root, 'use-counter.ts')

    try {
      await backdateFixtureInputs([entryPath, hookPath])
      await runCompiler(createWebpackConfiguration(root, { cache }))
      expect(runApp(root)).toBe(2)

      const cachedStats = await runCompiler(createWebpackConfiguration(root, { cache }))
      expect(runApp(root)).toBe(2)
      expect(builtFixtureFiles(cachedStats, root)).toEqual([])

      await writeFile(hookPath, plainHook(4))
      const changedStats = await runCompiler(createWebpackConfiguration(root, { cache }))
      expect(runApp(root)).toBe(8)
      expect(builtFixtureFiles(changedStats, root)).toContain(entryPath)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers watch output across rapid edits, compiler errors, and delete/recreate', async () => {
    const root = await createFixture({
      'entry.ts': entrySource,
      'use-counter.ts': signalHook(1),
    })
    const entryPath = path.join(root, 'entry.ts')
    const hookPath = path.join(root, 'use-counter.ts')
    const compiler = webpack(createWebpackConfiguration(root, { devtool: 'source-map' }))
    const builds = createBuildQueue()
    const firstBuild = builds.next()
    const watching = compiler.watch(fixtureWatchOptions, (error, stats) => {
      builds.push(error, stats)
    })!

    const readSourceMap = (stats: Stats) =>
      JSON.parse(buildAssetSource(stats, 'bundle.cjs.map')) as {
        mappings: string
        sources: string[]
        sourcesContent: (string | null)[]
      }

    const nextSignalBuild = (value: number, description: string) =>
      builds.nextMatching(
        stats => {
          const map = readSourceMap(stats)
          const hook = map.sources.findIndex(source => /use-counter\.ts$/.test(source))
          return (
            map.sourcesContent[hook] === signalHook(value) &&
            buildAssetMatches(stats, /count\(\)\s*\*\s*2/)
          )
        },
        { description },
      )

    const assertSourceMap = (stats: Stats): void => {
      const sourceMap = readSourceMap(stats)
      expect(sourceMap.mappings).toEqual(expect.any(String))
      expect(sourceMap.mappings).not.toBe('')
      expect(sourceMap.sources).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/entry\.ts$/),
          expect.stringMatching(/use-counter\.ts$/),
        ]),
      )
    }

    // Let the queue buffer callbacks during the edit, then attach the rejection assertion
    // as soon as we start waiting. Skip any successful builds left over from earlier edits.
    const nextFailedBuild = (description: string) =>
      builds.nextMatching(() => false, { description })

    try {
      const initialStats = await firstBuild
      expect(runApp(root)).toBe(2)
      assertSourceMap(initialStats)
      await waitForWatchingReady(watching, { files: [entryPath, hookPath] })

      // A redundant invalidation may leave an earlier signal build waiting in the queue.
      await new Promise<void>((resolve, reject) => {
        watching.invalidate(error => (error ? reject(error) : resolve()))
      })

      const rapidBuild = nextSignalBuild(5, 'the final signal-hook output after rapid edits')
      await replaceWatchedFile(hookPath, plainHook(6))
      await replaceWatchedFile(hookPath, signalHook(5))
      const rapidStats = await rapidBuild
      expect(runApp(root)).toBe(10)
      // Polling may coalesce both writes and never observe the transient plain hook. The explicit
      // transition test above owns importer invalidation; this path requires the final edit itself.
      expect(builtFixtureFiles(rapidStats, root)).toContain(hookPath)
      assertSourceMap(rapidStats)
      await waitForWatchingReady(watching, { files: [entryPath, hookPath] })

      await replaceWatchedFile(hookPath, 'export function useCounter( {')
      await expect(nextFailedBuild('the syntax error from the invalid hook')).rejects.toThrow(
        /FICT-PARSE|Module build failed|Unexpected token/,
      )
      await waitForWatchingReady(watching)

      const recoveredBuild = nextSignalBuild(4, 'the compiler-error recovery output')
      await replaceWatchedFile(hookPath, signalHook(4))
      const recoveredStats = await recoveredBuild
      expect(runApp(root)).toBe(8)
      assertSourceMap(recoveredStats)
      await waitForWatchingReady(watching, { files: [entryPath, hookPath] })

      await unlink(hookPath)
      await expect(nextFailedBuild('the missing hook after deletion')).rejects.toThrow(
        /FICT-H003|Module build failed|Module not found/,
      )

      const recreatedBuild = nextSignalBuild(7, 'the delete/recreate recovery output')
      await replaceWatchedFile(hookPath, signalHook(7))
      const recreatedStats = await recreatedBuild
      expect(runApp(root)).toBe(14)
      expect(builtFixtureFiles(recreatedStats, root)).toContain(entryPath)
      assertSourceMap(recreatedStats)
    } finally {
      await closeWatching(watching, compiler)
      await rm(root, { recursive: true, force: true })
    }
  })
})
