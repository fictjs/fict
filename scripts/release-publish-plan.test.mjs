import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  npmPublishArguments,
  publishIfPending,
  refreshPublishPlan,
} from './publish-native-compiler-packages.mjs'

import {
  buildAtomicPublishOrder,
  buildPublishPlan,
  fetchRegistryDocument,
  getPublishedVersions,
  normalizeRegistryDocument,
  validateAtomicNativeReleaseConfiguration,
  validateCompilerSemanticOracleProvenance,
  validateReleaseConfiguration,
  validateReleaseTag,
  validatePublishChannels,
} from './release-publish-plan.mjs'
import { NATIVE_COMPILER_TARGETS } from './native-compiler-packages.mjs'

const publicPackage = {
  name: '@fictjs/example',
  path: 'packages/example',
  version: '1.2.3',
  publishConfig: { access: 'public', provenance: true },
  repository: {
    type: 'git',
    url: 'https://github.com/fictjs/fict.git',
    directory: 'packages/example',
  },
}

test('normalizes npm 12 array-wrapped package information', () => {
  const document = [{ name: '@fictjs/example', versions: ['1.2.2', '1.2.3'] }]

  assert.deepEqual(normalizeRegistryDocument(document), document[0])
  assert.deepEqual(getPublishedVersions(document), ['1.2.2', '1.2.3'])
})

test('reads versions from npm registry packuments', () => {
  const document = { versions: { '1.2.2': {}, '1.2.3': {} } }

  assert.deepEqual(getPublishedVersions(document), ['1.2.2', '1.2.3'])
  assert.equal(
    buildPublishPlan([publicPackage], new Map([[publicPackage.name, document]]))[0]?.status,
    'already-published',
  )
})

test('distinguishes pending versions from first publications', () => {
  const pending = buildPublishPlan(
    [publicPackage],
    new Map([[publicPackage.name, { versions: { '1.2.2': {} } }]]),
  )
  const firstPublication = buildPublishPlan([publicPackage], new Map([[publicPackage.name, null]]))

  assert.equal(pending[0]?.status, 'pending')
  assert.equal(firstPublication[0]?.status, 'new-package')
})

test('orders every native compiler package before the facade', () => {
  const plan = [
    { name: '@fictjs/compiler', version: '1.2.3', status: 'pending' },
    { name: '@fictjs/runtime', version: '1.2.3', status: 'pending' },
    ...NATIVE_COMPILER_TARGETS.map(target => ({
      name: target.packageName,
      version: '1.2.3',
      status: 'pending',
    })),
  ]
  const ordered = buildAtomicPublishOrder(plan).map(entry => entry.name)
  const facadeIndex = ordered.indexOf('@fictjs/compiler')
  assert.ok(facadeIndex >= NATIVE_COMPILER_TARGETS.length)
  for (const target of NATIVE_COMPILER_TARGETS) {
    assert.ok(ordered.indexOf(target.packageName) < facadeIndex)
  }
})

test('orders workspace dependencies before their publishable consumers', () => {
  const plan = [
    { name: '@fictjs/plugin', version: '1.2.3', status: 'pending' },
    { name: '@fictjs/compiler', version: '1.2.3', status: 'pending' },
    ...NATIVE_COMPILER_TARGETS.map(target => ({
      name: target.packageName,
      version: '1.2.3',
      status: 'pending',
    })),
  ]
  const manifests = [
    { name: '@fictjs/plugin', dependencies: { '@fictjs/compiler': '1.2.3' } },
    {
      name: '@fictjs/compiler',
      optionalDependencies: Object.fromEntries(
        NATIVE_COMPILER_TARGETS.map(target => [target.packageName, '1.2.3']),
      ),
    },
  ]
  const ordered = buildAtomicPublishOrder(plan, manifests).map(entry => entry.name)
  assert.ok(ordered.indexOf('@fictjs/compiler') < ordered.indexOf('@fictjs/plugin'))
})

test('a required runtime peer publishes first and optional host peers can point back', () => {
  const manifests = [
    { name: 'adapter', peerDependencies: { runtime: '^1' } },
    {
      name: 'runtime',
      peerDependencies: { adapter: '^1' },
      peerDependenciesMeta: { adapter: { optional: true } },
    },
  ]
  assert.deepEqual(
    buildAtomicPublishOrder(manifests, manifests).map(entry => entry.name),
    ['runtime', 'adapter'],
  )
})

test('requires native packages, facade dependencies, and capability versions to be atomic', () => {
  const compiler = {
    name: '@fictjs/compiler',
    version: '1.2.3',
    optionalDependencies: Object.fromEntries(
      NATIVE_COMPILER_TARGETS.map(target => [target.packageName, 'workspace:*']),
    ),
  }
  const nativePackages = NATIVE_COMPILER_TARGETS.map(target => ({
    name: target.packageName,
    version: '1.2.3',
  }))
  const allowlist = ['@fictjs/compiler', ...nativePackages.map(pkg => pkg.name)]
  const capabilityManifest = { packageVersion: '1.2.3' }
  assert.deepEqual(
    validateAtomicNativeReleaseConfiguration(
      [compiler, ...nativePackages],
      allowlist,
      capabilityManifest,
    ),
    [],
  )

  assert.deepEqual(
    validateAtomicNativeReleaseConfiguration(
      [compiler, ...nativePackages.slice(1)],
      allowlist,
      capabilityManifest,
    ),
    [`native release matrix is missing ${nativePackages[0].name}`],
  )

  assert.deepEqual(
    validateAtomicNativeReleaseConfiguration([compiler, ...nativePackages], allowlist, {
      packageVersion: '1.2.2',
    }),
    ['compiler capability packageVersion 1.2.2 must match @fictjs/compiler@1.2.3'],
  )

  assert.deepEqual(
    validateAtomicNativeReleaseConfiguration([compiler, ...nativePackages], allowlist),
    ['compiler capability packageVersion missing must match @fictjs/compiler@1.2.3'],
  )
})

test('requires semantic oracle provenance to match released runtime packages', () => {
  const packages = [
    { name: '@fictjs/runtime', version: '1.2.3' },
    { name: '@fictjs/ssr', version: '1.2.3' },
  ]
  const semanticOracles = [
    {
      path: 'cross-module.json',
      packageFields: { sharedRuntimePackage: '@fictjs/runtime' },
      provenance: { sharedRuntimePackage: '@fictjs/runtime@1.2.3' },
    },
    {
      path: 'ssr.json',
      packageFields: {
        sharedRuntimePackage: '@fictjs/runtime',
        sharedSsrPackage: '@fictjs/ssr',
      },
      provenance: {
        sharedRuntimePackage: '@fictjs/runtime@1.2.3',
        sharedSsrPackage: '@fictjs/ssr@1.2.3',
      },
    },
  ]

  assert.deepEqual(validateCompilerSemanticOracleProvenance(packages, semanticOracles), [])

  semanticOracles[0].provenance.sharedRuntimePackage = '@fictjs/runtime@1.2.2'
  delete semanticOracles[1].provenance.sharedSsrPackage
  assert.deepEqual(validateCompilerSemanticOracleProvenance(packages, semanticOracles), [
    'cross-module.json sharedRuntimePackage @fictjs/runtime@1.2.2 must match @fictjs/runtime@1.2.3',
    'ssr.json sharedSsrPackage missing must match @fictjs/ssr@1.2.3',
  ])
})

test('retries a cached 404 with a cache-busting registry request', async () => {
  const calls = []
  const responses = [
    { ok: false, status: 404, statusText: 'Not Found' },
    {
      ok: true,
      status: 200,
      async json() {
        return { versions: { '0.26.0': {} } }
      },
    },
  ]
  const delays = []

  const document = await fetchRegistryDocument(
    'https://registry.npmjs.org',
    '@fictjs/webpack-plugin',
    {
      fetchImpl: async (url, options) => {
        calls.push({ url, options })
        return responses.shift()
      },
      now: () => 1234,
      onRetry: () => {},
      retryDelaysMs: [250],
      sleep: async delay => delays.push(delay),
    },
  )

  assert.deepEqual(document, { versions: { '0.26.0': {} } })
  assert.deepEqual(delays, [250])
  assert.equal(calls[0]?.url, 'https://registry.npmjs.org/@fictjs%2fwebpack-plugin')
  assert.deepEqual(calls[0]?.options.headers, {
    accept: 'application/vnd.npm.install-v1+json',
  })
  assert.equal(
    calls[1]?.url,
    'https://registry.npmjs.org/@fictjs%2fwebpack-plugin?fict-release-check=1234-2',
  )
  assert.deepEqual(calls[1]?.options.headers, {
    accept: 'application/vnd.npm.install-v1+json',
    'cache-control': 'no-cache',
  })
})

test('classifies a package as missing only after all 404 retries', async () => {
  let requests = 0

  const document = await fetchRegistryDocument('https://registry.npmjs.org', '@fictjs/missing', {
    fetchImpl: async () => {
      requests += 1
      return { ok: false, status: 404, statusText: 'Not Found' }
    },
    onRetry: () => {},
    retryDelaysMs: [0, 0],
    sleep: async () => {},
  })

  assert.equal(document, null)
  assert.equal(requests, 3)
})

test('requires every non-private workspace package to be allowlisted', () => {
  const failures = validateReleaseConfiguration({
    packages: [publicPackage, { name: '@fictjs/internal', path: 'packages/internal' }],
    allowedPackageNames: [publicPackage.name],
    registry: 'https://registry.npmjs.org',
  })

  assert.deepEqual(failures, [
    '@fictjs/internal is outside the npm publish allowlist and must set private: true',
  ])
})

test('rejects contradictory private package publish metadata', () => {
  const failures = validateReleaseConfiguration({
    packages: [
      publicPackage,
      {
        name: '@fictjs/internal',
        path: 'packages/internal',
        private: true,
        publishConfig: { access: 'public' },
      },
    ],
    allowedPackageNames: [publicPackage.name],
    registry: 'https://registry.npmjs.org',
  })

  assert.deepEqual(failures, ['@fictjs/internal is private and must not define publishConfig'])
})

test('binds a stable release tag to the compiler package version', () => {
  const packages = [{ name: '@fictjs/compiler', version: '1.2.3' }]
  assert.deepEqual(validateReleaseTag(null, packages), [])
  assert.deepEqual(validateReleaseTag('v1.2.3', packages), [])
  assert.deepEqual(validateReleaseTag('v1.2.2', packages), [
    'release tag v1.2.2 must equal compiler package tag v1.2.3',
  ])
})

test('public candidates use next and validate the entire pending release before publishing', () => {
  for (const suffix of ['rc.0', 'next.10']) {
    const version = `1.0.0-${suffix}`
    const compiler = { name: '@fictjs/compiler', version, status: 'pending' }
    const tag = `v${version}`
    const satellite = { name: '@fictjs/ssr', version: '0.37.0', status: 'already-published' }
    assert.deepEqual(validatePublishChannels(tag, [compiler, satellite]), [])
    assert.equal(
      validatePublishChannels(tag, [compiler, { ...satellite, status: 'pending' }]).length,
      1,
    )
    assert.deepEqual(npmPublishArguments('pkg.tgz', version).slice(-2), ['--tag', 'next'])
  }
  for (const version of ['1.0.0-dev.0', '1.0.0-rc.01', '01.0.0', '1.0.0-rc']) {
    assert.throws(() => npmPublishArguments('pkg.tgz', version), /unsupported release version/)
    assert.equal(
      validateReleaseTag(`v${version}`, [{ name: '@fictjs/compiler', version }]).length,
      1,
    )
  }
  assert.deepEqual(npmPublishArguments('pkg.tgz', '1.0.0').slice(-2), ['--tag', 'latest'])
  const stable = { name: '@fictjs/compiler', version: '1.0.0', status: 'pending' }
  assert.match(
    validatePublishChannels('v1.0.0', [{ ...stable, distTags: { latest: '1.1.0' } }])[0],
    /refusing to move latest/,
  )
  assert.equal(
    validatePublishChannels('v1.0.0', [
      stable,
      { name: 'ssr', version: '0.37.0-rc.0', status: 'already-published' },
    ]).length,
    1,
  )
  assert.equal(validatePublishChannels(null, []).length, 1)
})

test('rechecks the live release channel before a publish or retry', async () => {
  const version = '1.0.0-rc.1'
  const entry = {
    name: '@fictjs/compiler',
    version,
    status: 'pending',
    distTags: { next: '1.0.0-rc.0' },
  }
  const plan = { packages: [entry], tag: 'v' + version, registry: 'https://example.test' }
  const file = new URL(import.meta.url)
  const writes = []
  const waits = []
  const document = { versions: {}, 'dist-tags': { next: '1.0.0-rc.2' } }
  const io = {
    lookup: async (registry, name, options) => {
      assert.deepEqual([registry, name, options], [plan.registry, entry.name, { fresh: true }])
      return document
    },
    publish: (...args) => writes.push(args),
    wait: (...args) => waits.push(args),
  }
  await assert.rejects(publishIfPending(plan, entry.name, file, io), /refusing to move next/)
  document.versions[version] = { dist: { integrity: 'different' } }
  await assert.rejects(publishIfPending(plan, entry.name, file, io), /Published contents differ/)
  document.versions[version].dist.integrity =
    'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
  await publishIfPending(plan, entry.name, file, io)
  assert.deepEqual(writes, [])
  assert.deepEqual(waits, [])
  const refreshed = await refreshPublishPlan(plan, io.lookup)
  delete document.versions[version]
  document['dist-tags'].next = '1.0.0-rc.0'
  await assert.rejects(
    publishIfPending(refreshed, entry.name, file, io),
    /Previously published version is missing/,
  )
  assert.deepEqual(writes, [])
  await publishIfPending(plan, entry.name, file, io)
  assert.deepEqual(writes, [[file, version, plan.registry]])
  assert.deepEqual(waits, [[plan.registry, entry.name, version]])
})

test('blocks a partial release retry when a different package has already advanced the channel', async () => {
  const version = '1.0.0-rc.1'
  const compiler = { name: '@fictjs/compiler', version, status: 'already-published' }
  const runtime = { name: '@fictjs/runtime', version, status: 'pending' }
  const plan = {
    tag: 'v' + version,
    registry: 'https://registry.example',
    packages: [compiler, runtime],
  }
  const document = { versions: { [version]: {} }, 'dist-tags': { next: '1.0.0-rc.2' } }
  const lookup = async (_, name) =>
    name === compiler.name ? document : { versions: {}, 'dist-tags': {} }
  await assert.rejects(refreshPublishPlan(plan, lookup), /compiler: refusing to move next/)
  await assert.rejects(
    refreshPublishPlan(plan, async () => ({ versions: {}, 'dist-tags': {} })),
    /Previously published version is missing for @fictjs\/compiler/,
  )
  const completed = await refreshPublishPlan(plan, async () => document)
  assert.ok(completed.packages.every(entry => entry.status === 'already-published'))
})
