import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import semver from 'semver'
import { isolatedNpmEnvironment } from './npm-smoke-environment.mjs'

const exec = promisify(execFile)

// Exercise npm's peer placement with two installable versions of the actual runtime.
export async function verifyNpmRuntimeIdentity(archives, tempRoot) {
  const packages = new Map(archives.map(archive => [archive.manifest.name, archive]))
  const runtime = packages.get('@fictjs/runtime')
  const original = runtime.manifest.version
  const newer = semver.inc(original, semver.prerelease(original) ? 'prerelease' : 'patch')
  const stage = path.join(tempRoot, 'second-runtime')
  const consumer = path.join(tempRoot, 'npm-consumer')
  await mkdir(stage)
  await mkdir(consumer)
  await exec('tar', ['-xzf', runtime.tarballPath, '-C', stage])
  const second = { ...runtime.manifest, version: newer }
  await writeFile(path.join(stage, 'package/package.json'), JSON.stringify(second))
  const secondTarball = path.join(stage, 'second.tgz')
  await exec('tar', ['-czf', secondTarball, '-C', stage, 'package'])
  const tarballs = new Map([
    [original, await readFile(runtime.tarballPath)],
    [newer, await readFile(secondTarball)],
  ])
  const versions = {}
  const server = createServer((req, res) => {
    const id = decodeURIComponent(req.url.slice(1))
    if (id === runtime.manifest.name) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ name: id, versions, 'dist-tags': { latest: newer, next: newer } }))
    } else if (tarballs.has(id)) {
      res.end(tarballs.get(id))
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const registry = `http://127.0.0.1:${server.address().port}`
    for (const manifest of [runtime.manifest, second]) {
      const { version } = manifest
      const integrity =
        'sha512-' + createHash('sha512').update(tarballs.get(version)).digest('base64')
      versions[version] = { ...manifest, dist: { tarball: `${registry}/${version}`, integrity } }
    }
    const dependencies = Object.fromEntries(
      ['fict', '@fictjs/ssr', '@fictjs/router'].map(name => [
        name,
        'file:' + packages.get(name).tarballPath,
      ]),
    )
    await writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify({ private: true, dependencies }),
    )
    const configPath = path.join(tempRoot, 'npm-consumer.npmrc')
    await writeFile(configPath, `@fictjs:registry=${registry}\n`)
    const fixture = await readFile(new URL('../fixtures/ssr-lifecycle.mjs', import.meta.url))
    await writeFile(path.join(consumer, 'ssr-lifecycle.mjs'), fixture)
    const options = { cwd: consumer, env: isolatedNpmEnvironment(process.env, configPath) }
    // Start with npm's default placement, then change versions in the existing lockfile.
    for (const pin of [undefined, original, newer]) {
      const args = ['install', '--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund']
      if (pin) args.push('--save-exact', `${runtime.manifest.name}@${pin}`)
      await exec('npm', args, options)
      await exec(process.execPath, ['ssr-lifecycle.mjs'], { cwd: consumer })
      const lock = JSON.parse(await readFile(path.join(consumer, 'package-lock.json')))
      // This npm install has no workspace overrides. Check the resolved
      // parser tree, including nested copies under a different major.
      for (const [location, pkg] of Object.entries(lock.packages)) {
        if (location.endsWith('node_modules/domutils')) {
          assert.ok(semver.gte(pkg.version, '4.1.0'), `${location} still resolves ${pkg.version}`)
        }
      }
      const runtimePaths = Object.keys(lock.packages).filter(name =>
        name.endsWith('node_modules/@fictjs/runtime'),
      )
      assert.deepEqual(runtimePaths, ['node_modules/@fictjs/runtime'])
      assert.equal(lock.packages[runtimePaths[0]].version, pin ?? newer)
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}
