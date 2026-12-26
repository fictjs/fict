import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { build, resolveConfig, type UserConfig } from 'vite'
import { expect, it } from 'vitest'

import fict from '..'

async function installRuntime(parent: string, label: string) {
  const dir = path.join(parent, 'node_modules/@fictjs/runtime')
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@fictjs/runtime',
      type: 'module',
      exports: { '.': './index.js', './internal': './internal.js' },
    }),
  )
  await writeFile(path.join(dir, 'index.js'), `export const runtime = '${label}-public'`)
  await writeFile(path.join(dir, 'internal.js'), `export const helper = '${label}-internal'`)
}

it.each(['nested', 'root', 'workspace'])(
  'builds with the %s runtime visible to fict',
  async location => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'fict-runtime-resolution-')))
    try {
      const root = path.join(workspace, 'app')
      const app = path.join(root, 'app.js')
      const pkg = path.join(root, 'node_modules/fict')
      await installRuntime(pkg, 'nested')
      if (location === 'root') await installRuntime(root, 'root')
      if (location === 'workspace') await installRuntime(workspace, 'workspace')
      await writeFile(
        path.join(pkg, 'package.json'),
        JSON.stringify({ name: 'fict', type: 'module', exports: './index.js' }),
      )
      await writeFile(
        path.join(pkg, 'index.js'),
        "export { runtime } from '@fictjs/runtime'\nexport { helper } from '@fictjs/runtime/internal'",
      )
      await writeFile(app, "export { runtime, helper } from 'fict'")
      await build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [fict({ include: ['**/*.tsx'] })],
        build: {
          lib: { entry: app, formats: ['es'], fileName: () => 'app.js' },
          minify: false,
        },
      })
      const output = await readFile(path.join(root, 'dist/app.js'), 'utf8')
      expect(output).toContain(`${location}-public`)
      expect(output).toContain(`${location}-internal`)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  },
)

it('lets Vite prebundle testing-library and its CommonJS dependencies without the runtime', async () => {
  const adapter = '@fictjs/testing-library'
  const runtime = '@fictjs/runtime'
  const resolve = async (options: UserConfig = {}) => {
    const config = await resolveConfig(
      { configFile: false, logLevel: 'silent', plugins: [fict()], ...options },
      'serve',
    )
    return config.optimizeDeps
  }

  const defaults = await resolve()
  expect(defaults.exclude).not.toContain(adapter)
  expect(defaults.exclude).toEqual(
    expect.arrayContaining([runtime, runtime + '/internal', runtime + '/advanced']),
  )
  const explicit = await resolve({
    optimizeDeps: { include: [adapter, runtime], noDiscovery: true },
  })
  expect(explicit.include).toEqual([adapter])
  expect(explicit.noDiscovery).toBe(true)
  const excluded = await resolve({ optimizeDeps: { exclude: [adapter] } })
  expect(excluded.exclude).toContain(adapter)
})
