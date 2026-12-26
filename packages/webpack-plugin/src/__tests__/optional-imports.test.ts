import { rm } from 'node:fs/promises'
import path from 'node:path'

import { FictWebpackPlugin } from '../index'

import { createFixture, runApp, runCompiler } from './fixture'

describe('@fictjs/webpack-plugin optional runtime imports', () => {
  it.each([
    ['5.61.0', 'javascript/auto', true],
    ['5.70.0', 'javascript/esm', true],
    ['5.71.0', 'javascript/esm', false],
  ] as const)(
    'preserves optional reads and method receivers on Webpack %s',
    async (version, type, legacy) => {
      const root = await createFixture({
        'entry.js': `
        import { read } from './runtime/view.js'
        import { host, start } from './runtime/state.js'
        export function App() {
          if (read() !== 0 || host?.value) throw new Error('expected an absent host')
          start()
          return read()
        }
      `,
        'runtime/package.json': JSON.stringify({ name: '@fictjs/runtime' }),
        'runtime/state.js': `
        export let host
        export const increment = 2
        export function start() {
          host = { value: 20, add(n) { return this.value + n } }
        }
      `,
        'runtime/view.js': `
        import { host, increment } from './state.js'
        function value(local) { return local?.value ?? 0 }
        export function read() {
          return (host?.value ?? 0) + (host?.add(increment) ?? 0) + value()
        }
      `,
      })
      const unhandled: string[] = []
      try {
        await runCompiler({
          context: root,
          mode: 'development',
          target: 'node',
          entry: './entry.js',
          module: { rules: [{ test: /\.js$/, type }] },
          output: {
            path: path.join(root, 'dist'),
            filename: 'bundle.cjs',
            library: { type: 'commonjs2' },
          },
          plugins: [
            compiler => {
              // Keep the installed parser and observe which chains reach Webpack's default walker.
              const webpack = Object.create(compiler.webpack, { version: { value: version } })
              new FictWebpackPlugin().apply(
                Object.create(compiler, { webpack: { value: webpack } }),
              )
              compiler.hooks.normalModuleFactory.tap('ObserveChains', factory => {
                factory.hooks.parser.for(type).tap('ObserveChains', parser => {
                  parser.hooks.optionalChaining.tap('ObserveChains', () => {
                    unhandled.push(path.basename(parser.state.module.resource))
                  })
                })
              })
            },
          ],
        })

        expect(runApp(root)).toBe(42)
        expect(unhandled.sort()).toEqual(
          legacy ? ['entry.js', 'view.js'] : ['entry.js', 'view.js', 'view.js', 'view.js'],
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
