import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  nativeCompilerCorpusReplayInvocation,
  packageCommandInvocation,
  relativeFileDependency,
  removeNativeSmokeTemporaryDirectory,
} from './native-compiler-package-smoke.mjs'
import {
  COMPILER_CAPABILITY_MANIFEST_VERSION,
  NATIVE_COMPILER_BINARY,
  NATIVE_COMPILER_NODE_LANES,
  NATIVE_COMPILER_PROVENANCE_ATTESTATION,
  NATIVE_COMPILER_SBOM,
  NATIVE_COMPILER_SBOM_ATTESTATION,
  NATIVE_COMPILER_TARGETS,
  assembleNativePackage,
  assertCheckoutRevision,
  bundleNativePackage,
  copyNativeCompilerBinary,
  createNativeCompilerSbom,
  evaluateNativePackageSize,
  loadNativePackageSizeBudget,
  nativeArtifactName,
  nativeBuildArgs,
  nativeBuildMatrix,
  nativeHostTarget,
  nativeNodeVersionMatchesLane,
  nativeRuntimeMatrix,
  npmInvocation,
  validateNativePackageConfiguration,
  validateNativeRuntimeEvidenceMatrix,
  validateOxcVersionAlignment,
  verifyNativeBundle,
  verifyNativePackageArtifact,
} from './native-compiler-packages.mjs'
import {
  NATIVE_PUBLISH_VISIBILITY_TIMEOUT_MS,
  collectNativePublishActions,
  validateNativePublishPlan,
  waitForPublishedVersion,
} from './publish-native-compiler-packages.mjs'
import { prepareReleaseArtifacts, validateReleasePublishPlan } from './publish-release-packages.mjs'

const RUNTIME_REVISION = 'a'.repeat(40)
const RUNTIME_BUILD_ID = `fict-rust-p1-oxc0.139.0-m2-${'b'.repeat(64)}`
const CAPABILITY_MANIFEST_DIGEST = `sha256:${'c'.repeat(64)}`
const COMPATIBILITY_CORPUS = {
  schemaVersion: 1,
  corpusSchemaVersion: 5,
  corpusSha256: `sha256:${'d'.repeat(64)}`,
  fixtures: 1_950,
  reviewedRevision: 'e'.repeat(40),
  reviewedCompilerBuildId: `fict-rust-p1-oxc0.139.0-m1-${'f'.repeat(64)}`,
}

function nativeRuntimeEvidenceFixture(nativeBundles = new Map()) {
  const hashCharacters = '123456789abcdef0'
  return NATIVE_COMPILER_TARGETS.flatMap((target, targetIndex) => {
    const releaseBundle = nativeBundles.get(target.target)
    const binarySha256 = releaseBundle?.binarySha256 ?? hashCharacters[targetIndex].repeat(64)
    const tarballSha256 = releaseBundle?.tarballSha256 ?? hashCharacters[targetIndex + 8].repeat(64)
    const tarballBytes = releaseBundle?.tarballBytes ?? 1_000 + targetIndex
    const unpackedBytes = releaseBundle?.unpackedBytes ?? 2_000 + targetIndex
    const supplyChainHash = label =>
      createHash('sha256').update(`${target.target}:${label}`).digest('hex')
    const sizeGate = releaseBundle?.sizeGate ?? {
      schemaVersion: 1,
      target: target.target,
      profile: 'ci',
      tarballBytes,
      unpackedBytes,
      maximumTarballBytes: 10_000,
      maximumUnpackedBytes: 20_000,
      passed: true,
      violations: [],
    }
    return NATIVE_COMPILER_NODE_LANES.map(nodeLane => ({
      schemaVersion: 4,
      target: target.target,
      rustTarget: target.rustTarget,
      nodeLane,
      node: nodeLane === '22.18.0' ? 'v22.18.0' : 'v24.7.0',
      platform: target.platform,
      arch: target.arch,
      libc: target.libc,
      packageName: target.packageName,
      packageVersion: releaseBundle?.packageVersion ?? '1.2.3',
      binarySha256,
      sourceRevision: releaseBundle?.sourceRevision ?? RUNTIME_REVISION,
      sbomSha256: releaseBundle?.sbomSha256 ?? supplyChainHash('sbom'),
      tarballSha256,
      tarballBytes,
      unpackedBytes,
      sizeGate: structuredClone(sizeGate),
      provenanceAttestationSha256:
        releaseBundle?.provenanceAttestationSha256 ?? supplyChainHash('provenance-attestation'),
      sbomAttestationSha256:
        releaseBundle?.sbomAttestationSha256 ?? supplyChainHash('sbom-attestation'),
      compilerBuildId: RUNTIME_BUILD_ID,
      compilerBuildRevision: RUNTIME_REVISION,
      compilerCapabilityManifestVersion: COMPILER_CAPABILITY_MANIFEST_VERSION,
      compilerCapabilityManifestDigest: CAPABILITY_MANIFEST_DIGEST,
      compilerCapabilityPackageVersion: releaseBundle?.packageVersion ?? '1.2.3',
      compatibilityCorpus: structuredClone(COMPATIBILITY_CORPUS),
      formats: ['esm', 'cjs'],
      syncAndAsync: true,
      rustToolchainRequired: false,
    }))
  })
}

function nativeBundleIdentitiesFixture(documents) {
  return new Map(
    NATIVE_COMPILER_TARGETS.map(target => {
      const evidence = documents.find(candidate => candidate.target === target.target)
      return [
        target.target,
        {
          packageVersion: evidence.packageVersion,
          binarySha256: evidence.binarySha256,
          sourceRevision: evidence.sourceRevision,
          sbomSha256: evidence.sbomSha256,
          tarballSha256: evidence.tarballSha256,
          tarballBytes: evidence.tarballBytes,
          unpackedBytes: evidence.unpackedBytes,
          sizeGate: structuredClone(evidence.sizeGate),
          provenanceAttestationSha256: evidence.provenanceAttestationSha256,
          sbomAttestationSha256: evidence.sbomAttestationSha256,
        },
      ]
    }),
  )
}

function writeSigstoreBundle(filePath, statement) {
  writeFileSync(
    filePath,
    `${JSON.stringify({
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: { certificate: { rawBytes: 'test-certificate' } },
      dsseEnvelope: {
        payload: Buffer.from(JSON.stringify(statement)).toString('base64'),
        payloadType: 'application/vnd.in-toto+json',
        signatures: [{ sig: 'test-signature' }],
      },
    })}\n`,
  )
}

function attachNativeAttestationFixtures({ target, bundleDirectory, sourceRevision }) {
  const bundle = verifyNativeBundle({ target, bundleDirectory })
  writeSigstoreBundle(path.join(bundleDirectory, NATIVE_COMPILER_PROVENANCE_ATTESTATION), {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [
      { name: NATIVE_COMPILER_BINARY, digest: { sha256: bundle.sha256 } },
      { name: path.basename(bundle.tarballPath), digest: { sha256: bundle.tarballSha256 } },
    ],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        resolvedDependencies: [
          {
            uri: 'git+https://github.com/fictjs/fict',
            digest: { gitCommit: sourceRevision },
          },
        ],
      },
    },
  })
  writeSigstoreBundle(path.join(bundleDirectory, NATIVE_COMPILER_SBOM_ATTESTATION), {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: NATIVE_COMPILER_BINARY, digest: { sha256: bundle.sha256 } }],
    predicateType: 'https://spdx.dev/Document/v2.3',
    predicate: bundle.sbom,
  })
  return verifyNativeBundle({ target, bundleDirectory, requireAttestations: true })
}

test('defines eight blocking native targets and two Node runtime lanes', () => {
  assert.equal(NATIVE_COMPILER_TARGETS.length, 8)
  assert.deepEqual(NATIVE_COMPILER_NODE_LANES, ['22.18.0', '24'])
  const builds = nativeBuildMatrix().include
  const runtimes = nativeRuntimeMatrix().include
  assert.equal(builds.length, 8)
  const onBuild = builds.filter(entry => entry.certifyOnBuild).map(entry => entry.target)
  assert.deepEqual(onBuild, ['darwin-arm64'])
  const scheduledPairs = [
    ...onBuild.flatMap(target => NATIVE_COMPILER_NODE_LANES.map(node => `${target}:${node}`)),
    ...runtimes.map(entry => `${entry.target}:${entry.node}`),
  ]
  const requiredPairs = NATIVE_COMPILER_TARGETS.flatMap(({ target }) =>
    NATIVE_COMPILER_NODE_LANES.map(node => `${target}:${node}`),
  )
  assert.deepEqual(scheduledPairs.sort(), requiredPairs.sort())

  assert.equal(nativeNodeVersionMatchesLane('v22.18.0', '22.18.0'), true)
  assert.equal(nativeNodeVersionMatchesLane('v22.18.1', '22.18.0'), false)
  assert.equal(nativeNodeVersionMatchesLane('v24.7.0', '24'), true)
  assert.equal(nativeNodeVersionMatchesLane('v25.0.0', '24'), false)
})

test('binds native bundle assembly to one clean checkout revision', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-revision-test-'))
  const git = args =>
    spawnSync('git', args, {
      cwd: tempRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  try {
    assert.equal(git(['init', '--quiet']).status, 0)
    writeFileSync(path.join(tempRoot, 'tracked.txt'), 'candidate\n')
    assert.equal(git(['add', 'tracked.txt']).status, 0)
    assert.equal(
      git([
        '-c',
        'user.name=Fict Test',
        '-c',
        'user.email=fict-test@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'candidate',
      ]).status,
      0,
    )
    const revision = git(['rev-parse', 'HEAD']).stdout.trim()
    assert.equal(assertCheckoutRevision(revision, tempRoot), revision)
    assert.throws(() => assertCheckoutRevision('f'.repeat(40), tempRoot), /does not match checkout/)

    writeFileSync(path.join(tempRoot, 'tracked.txt'), 'changed\n')
    assert.throws(() => assertCheckoutRevision(revision, tempRoot), /tracked changes/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('retries transient native smoke cleanup failures', () => {
  const calls = []
  removeNativeSmokeTemporaryDirectory('native-smoke-temp', (directory, options) => {
    calls.push({ directory, options })
  })
  assert.deepEqual(calls, [
    {
      directory: 'native-smoke-temp',
      options: {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      },
    },
  ])
})

test('replays the installed native corpus in a child process before cleanup', () => {
  assert.deepEqual(
    nativeCompilerCorpusReplayInvocation('native-smoke-consumer', {
      executable: 'node-under-test',
      scriptPath: 'native-smoke-script.mjs',
    }),
    {
      command: 'node-under-test',
      args: ['native-smoke-script.mjs', '--replay-consumer', 'native-smoke-consumer'],
    },
  )
})

test('certifies one complete revision-bound native runtime evidence matrix', () => {
  const documents = nativeRuntimeEvidenceFixture()
  const result = validateNativeRuntimeEvidenceMatrix(documents, {
    expectedRevision: RUNTIME_REVISION,
    nativeBundles: nativeBundleIdentitiesFixture(documents),
  })
  assert.deepEqual(
    (({
      schemaVersion,
      status,
      targets,
      nodeLanes,
      certifications,
      bundles,
      packageVersion,
      compilerBuildId,
      compilerBuildRevision,
      compilerCapabilityManifestVersion,
      compilerCapabilityManifestDigest,
      compilerCapabilityPackageVersion,
      compatibilityCorpus,
    }) => ({
      schemaVersion,
      status,
      targets,
      nodeLanes,
      certifications,
      bundles,
      packageVersion,
      compilerBuildId,
      compilerBuildRevision,
      compilerCapabilityManifestVersion,
      compilerCapabilityManifestDigest,
      compilerCapabilityPackageVersion,
      compatibilityCorpus,
    }))(result),
    {
      schemaVersion: 4,
      status: 'pass',
      targets: 8,
      nodeLanes: ['22.18.0', '24'],
      certifications: 16,
      bundles: 8,
      packageVersion: '1.2.3',
      compilerBuildId: RUNTIME_BUILD_ID,
      compilerBuildRevision: RUNTIME_REVISION,
      compilerCapabilityManifestVersion: COMPILER_CAPABILITY_MANIFEST_VERSION,
      compilerCapabilityManifestDigest: CAPABILITY_MANIFEST_DIGEST,
      compilerCapabilityPackageVersion: '1.2.3',
      compatibilityCorpus: COMPATIBILITY_CORPUS,
    },
  )
  assert.equal(result.certifiedPairs.length, 16)
  assert.equal(new Set(result.certifiedPairs).size, 16)
  assert.equal(result.runtimeEvidence.length, 16)
  assert.deepEqual(
    result.runtimeEvidence.map(evidence => evidence.pair),
    result.certifiedPairs,
  )
  assert.ok(
    result.runtimeEvidence.every(evidence => /^sha256:[0-9a-f]{64}$/.test(evidence.evidenceDigest)),
  )
  assert.equal(result.releaseBundles.length, 8)
  assert.match(result.certificationDigest, /^sha256:[0-9a-f]{64}$/)
  const { certificationDigest, ...payload } = result
  assert.equal(
    certificationDigest,
    `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`,
  )
  assert.deepEqual(
    result.releaseBundles.map(bundle => bundle.target),
    NATIVE_COMPILER_TARGETS.map(target => target.target),
  )
})

test('verifies downloaded native runtime evidence through the release CLI', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-evidence-test-'))
  const evidenceDirectory = path.join(tempRoot, 'runtime-evidence')
  const artifactsDirectory = path.join(tempRoot, 'native-artifacts')
  const certificationPath = path.join(tempRoot, 'native-certification.json')
  mkdirSync(evidenceDirectory)
  try {
    const nativeBundles = new Map()
    for (const target of NATIVE_COMPILER_TARGETS) {
      const binaryPath = path.join(tempRoot, `${target.target}.node`)
      writeFileSync(binaryPath, `native-runtime-evidence-test:${target.target}`)
      const bundle = bundleNativePackage({
        target: target.target,
        binaryPath,
        outputDirectory: path.join(artifactsDirectory, nativeArtifactName(target.target)),
        sourceRevision: RUNTIME_REVISION,
      })
      const verified = attachNativeAttestationFixtures({
        target: target.target,
        bundleDirectory: path.join(artifactsDirectory, nativeArtifactName(target.target)),
        sourceRevision: RUNTIME_REVISION,
      })
      nativeBundles.set(target.target, {
        packageVersion: bundle.packageVersion,
        binarySha256: bundle.binarySha256,
        sourceRevision: bundle.sourceRevision,
        sbomSha256: bundle.sbomSha256,
        tarballSha256: bundle.tarballSha256,
        tarballBytes: bundle.tarballBytes,
        unpackedBytes: bundle.unpackedBytes,
        sizeGate: bundle.sizeGate,
        provenanceAttestationSha256: verified.attestations.provenanceSha256,
        sbomAttestationSha256: verified.attestations.sbomAttestationSha256,
      })
    }
    for (const evidence of nativeRuntimeEvidenceFixture(nativeBundles)) {
      writeFileSync(
        path.join(evidenceDirectory, `${evidence.target}-node-${evidence.nodeLane}.json`),
        `${JSON.stringify(evidence)}\n`,
      )
    }
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./native-compiler-packages.mjs', import.meta.url)),
        'verify-runtime-evidence',
        '--evidence',
        evidenceDirectory,
        '--artifacts',
        artifactsDirectory,
        '--revision',
        RUNTIME_REVISION,
        '--attestations',
        'required',
        '--sbom-closure',
        'true',
        '--output',
        certificationPath,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    const certification = JSON.parse(result.stdout)
    assert.deepEqual(JSON.parse(readFileSync(certificationPath, 'utf8')), certification)
    assert.deepEqual(
      (({ certifications, bundles }) => ({ certifications, bundles }))(certification),
      { certifications: 16, bundles: 8 },
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('rejects incomplete, duplicate, mixed-build, and mixed-bundle runtime evidence', () => {
  const complete = nativeRuntimeEvidenceFixture()
  const nativeBundles = nativeBundleIdentitiesFixture(complete)
  const validate = documents =>
    validateNativeRuntimeEvidenceMatrix(documents, {
      expectedRevision: RUNTIME_REVISION,
      nativeBundles,
    })

  assert.throws(() => validate(complete.slice(1)), /missing certification for/)
  assert.throws(
    () => validate([...complete, structuredClone(complete[0])]),
    /duplicate certification/,
  )

  const mixedRevision = structuredClone(complete)
  mixedRevision[0].compilerBuildRevision = 'c'.repeat(40)
  assert.throws(() => validate(mixedRevision), /must equal release source revision/)

  const mixedPackagedRevision = structuredClone(complete)
  mixedPackagedRevision[0].sourceRevision = 'c'.repeat(40)
  assert.throws(() => validate(mixedPackagedRevision), /sourceRevision must equal/)

  const mixedBuild = structuredClone(complete)
  mixedBuild[0].compilerBuildId = `${RUNTIME_BUILD_ID}-different`
  assert.throws(() => validate(mixedBuild), /must report one compiler build ID/)

  const mixedCapability = structuredClone(complete)
  mixedCapability[0].compilerCapabilityManifestDigest = `sha256:${'0'.repeat(64)}`
  assert.throws(() => validate(mixedCapability), /one compiler capability manifest/)

  const mixedCorpus = structuredClone(complete)
  mixedCorpus[0].compatibilityCorpus.corpusSha256 = `sha256:${'0'.repeat(64)}`
  assert.throws(() => validate(mixedCorpus), /one frozen compatibility corpus/)

  const mixedBundle = structuredClone(complete)
  mixedBundle[1].binarySha256 = 'd'.repeat(64)
  assert.throws(() => validate(mixedBundle), /Node lanes must certify the same bundle/)

  const mismatchedReleaseBundles = new Map(nativeBundles)
  mismatchedReleaseBundles.set('darwin-arm64', {
    ...mismatchedReleaseBundles.get('darwin-arm64'),
    tarballSha256: 'e'.repeat(64),
  })
  assert.throws(
    () =>
      validateNativeRuntimeEvidenceMatrix(complete, {
        expectedRevision: RUNTIME_REVISION,
        nativeBundles: mismatchedReleaseBundles,
      }),
    /runtime evidence does not match the release bundle/,
  )
})

test('preserves symbol stripping for size-optimized host, release and Zig builds', () => {
  const base = ['--release', '-p', 'fict-compiler-napi']
  const sizeOptimized = new Set(['linux-x64-gnu', 'linux-x64-musl', 'win32-x64-msvc'])
  for (const { target, rustTarget } of NATIVE_COMPILER_TARGETS) {
    const overrides = target === 'win32-x64-msvc' ? ['--config', 'profile.release.opt-level=2'] : []
    if (sizeOptimized.has(target)) {
      overrides.push('--config', 'profile.release.package.fict-compiler-napi.opt-level="s"')
      overrides.push('--config', 'profile.release.package.fict-compiler-napi.strip="symbols"')
    }
    assert.deepEqual(nativeBuildArgs({ hostTarget: target }), ['build', ...base, ...overrides])
    const command = target.endsWith('-musl') ? 'zigbuild' : 'build'
    assert.deepEqual(nativeBuildArgs({ target }), [
      command,
      ...base,
      '--target',
      rustTarget,
      ...overrides,
    ])
  }
  assert.throws(() => nativeBuildArgs({ target: 'unknown' }), /Unsupported/)
})

test('maps supported development hosts to their release package target', () => {
  assert.equal(nativeHostTarget({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64')
  assert.equal(
    nativeHostTarget({
      platform: 'linux',
      arch: 'x64',
      report: { header: { glibcVersionRuntime: '2.39' } },
    }),
    'linux-x64-gnu',
  )
  assert.equal(
    nativeHostTarget({ platform: 'linux', arch: 'arm64', report: { header: {} } }),
    'linux-arm64-musl',
  )
  assert.throws(
    () => nativeHostTarget({ platform: 'freebsd', arch: 'x64' }),
    /Unsupported Fict native compiler host/,
  )
})

test('invokes npm through the Windows command interpreter for native package assembly', () => {
  const args = ['pack', 'D:\\a\\fict package', '--json']
  assert.deepEqual(
    npmInvocation(args, {
      platform: 'win32',
      commandInterpreter: 'C:\\Windows\\System32\\cmd.exe',
    }),
    {
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'npm.cmd', ...args],
    },
  )
  assert.deepEqual(npmInvocation(args, { platform: 'linux' }), {
    command: 'npm',
    args,
  })
  assert.throws(() => npmInvocation(['pack', 1], { platform: 'win32' }), /must be strings/)
})

test('canonicalizes symlinked temp roots before creating local package dependencies', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-file-dependency-test-'))
  try {
    const physicalTempRoot = path.join(tempRoot, 'private', 'var')
    const aliasedTempRoot = path.join(tempRoot, 'var')
    const physicalConsumer = path.join(physicalTempRoot, 'folders', 'consumer')
    const aliasedConsumer = path.join(aliasedTempRoot, 'folders', 'consumer')
    const tarball = path.join(tempRoot, 'Users', 'runner', 'native-package.tgz')
    mkdirSync(physicalConsumer, { recursive: true })
    mkdirSync(path.dirname(tarball), { recursive: true })
    writeFileSync(tarball, 'native package')
    symlinkSync(physicalTempRoot, aliasedTempRoot, 'dir')

    const dependency = relativeFileDependency(aliasedConsumer, tarball)
    const resolvedByPackageManager = path.resolve(
      realpathSync(aliasedConsumer),
      dependency.slice('file:'.length),
    )

    assert.equal(realpathSync(resolvedByPackageManager), realpathSync(tarball))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('invokes smoke package managers through the Windows command interpreter', () => {
  const args = ['--dir', 'D:\\a\\fict package', 'pack']
  const commandInterpreter = 'C:\\Windows\\System32\\cmd.exe'
  assert.deepEqual(
    packageCommandInvocation('pnpm', args, { platform: 'win32', commandInterpreter }),
    {
      command: commandInterpreter,
      args: ['/d', '/s', '/c', 'pnpm.cmd', ...args],
    },
  )
  assert.deepEqual(
    packageCommandInvocation('npm.cmd', args, { platform: 'win32', commandInterpreter }),
    {
      command: commandInterpreter,
      args: ['/d', '/s', '/c', 'npm.cmd', ...args],
    },
  )
  assert.deepEqual(packageCommandInvocation('node.exe', args, { platform: 'win32' }), {
    command: 'node.exe',
    args,
  })
  assert.deepEqual(packageCommandInvocation('pnpm', args, { platform: 'linux' }), {
    command: 'pnpm',
    args,
  })
  assert.throws(
    () => packageCommandInvocation('pnpm', ['install', 1], { platform: 'win32' }),
    /must be strings/,
  )
})

test('keeps facade optional dependencies, package manifests, allowlist, and Changesets aligned', () => {
  assert.deepEqual(validateNativePackageConfiguration(), [])
})

test('keeps the npm helper runtime aligned with the exact Rust OXC release', () => {
  const aligned = {
    cargoManifest:
      'oxc = { version = "=0.139.0", default-features = false }\noxc_traverse = "=0.139.0"\n',
    adapterSource: 'pub const OXC_VERSION: &str = "0.139.0";\n',
    loaderSource: "const EXPECTED_OXC_VERSION = '0.139.0'\n",
    compilerManifest: { dependencies: { '@oxc-project/runtime': '0.139.0' } },
  }
  assert.deepEqual(validateOxcVersionAlignment(aligned), [])
  assert.deepEqual(
    validateOxcVersionAlignment({
      ...aligned,
      compilerManifest: { dependencies: { '@oxc-project/runtime': '0.137.0' } },
    }),
    ['@oxc-project/runtime must match OXC 0.139.0; found 0.137.0'],
  )
})

test('enforces compressed and unpacked native package size budgets', () => {
  const budget = loadNativePackageSizeBudget()
  const withinBudget = evaluateNativePackageSize({
    target: 'darwin-arm64',
    tarballBytes: budget.maximumTarballBytes,
    unpackedBytes: budget.maximumUnpackedBytes,
    budget,
  })
  assert.equal(withinBudget.passed, true)
  assert.deepEqual(withinBudget.violations, [])

  const oversized = evaluateNativePackageSize({
    target: 'darwin-arm64',
    tarballBytes: budget.maximumTarballBytes + 1,
    unpackedBytes: budget.maximumUnpackedBytes + 1,
    budget,
  })
  assert.equal(oversized.passed, false)
  assert.equal(oversized.violations.length, 2)
  assert.match(oversized.violations[0], /tarball .* exceeds/)
  assert.match(oversized.violations[1], /unpacked package .* exceeds/)
})

test('keeps Cargo checksum evidence stable across lockfile line endings', () => {
  const registrySource = 'registry+https://github.com/rust-lang/crates.io-index'
  const rootPackage = {
    id: 'path+file:///workspace/crates/fict-compiler-napi#0.0.0',
    name: 'fict-compiler-napi',
    version: '0.0.0',
    source: null,
    license: 'MIT',
  }
  const dependencyPackage = {
    id: `${registrySource}#checksum-fixture@1.2.3`,
    name: 'checksum-fixture',
    version: '1.2.3',
    source: registrySource,
    license: 'MIT',
  }
  const cargoMetadata = {
    version: 1,
    packages: [rootPackage, dependencyPackage],
    resolve: {
      nodes: [
        {
          id: rootPackage.id,
          deps: [{ pkg: dependencyPackage.id, dep_kinds: [{ kind: null, target: null }] }],
        },
        { id: dependencyPackage.id, deps: [] },
      ],
    },
  }
  const checksum = 'a'.repeat(64)
  const cargoLockSource = `[[package]]\nname = "checksum-fixture"\nversion = "1.2.3"\nsource = "${registrySource}"\nchecksum = "${checksum}"\n`
  const packageManifest = {
    name: '@fictjs/compiler-win32-arm64-msvc',
    version: '0.32.0',
  }
  const options = {
    target: 'win32-arm64-msvc',
    packageManifest,
    binarySha256: 'b'.repeat(64),
    sourceRevision: RUNTIME_REVISION,
    cargoMetadata,
    createdAt: '2026-08-16T00:00:00Z',
  }
  const lfSbom = createNativeCompilerSbom({ ...options, cargoLockSource })
  const crlfSbom = createNativeCompilerSbom({
    ...options,
    cargoLockSource: cargoLockSource.replaceAll('\n', '\r\n'),
  })

  assert.deepEqual(crlfSbom, lfSbom)
  assert.deepEqual(
    crlfSbom.packages.find(entry => entry.name === dependencyPackage.name)?.checksums,
    [{ algorithm: 'SHA256', checksumValue: checksum }],
  )
})

test('reuses unchanged native images and preserves open images when replacing changed binaries', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-image-test-'))
  let loadedImage
  try {
    const source = path.join(tempRoot, 'compiler.dylib')
    const destination = path.join(tempRoot, 'compiler.node')
    writeFileSync(source, 'first native image')
    copyNativeCompilerBinary(source, destination)
    loadedImage = openSync(destination, 'r')
    const initial = fstatSync(loadedImage)

    copyNativeCompilerBinary(source, destination)
    const unchanged = statSync(destination)
    assert.equal(unchanged.ino, initial.ino)
    assert.equal(unchanged.mtimeMs, initial.mtimeMs)

    writeFileSync(source, 'newer native image')
    copyNativeCompilerBinary(source, destination)
    assert.equal(readFileSync(destination, 'utf8'), 'newer native image')
    assert.equal(readFileSync(loadedImage, 'utf8'), 'first native image')
    assert.notEqual(statSync(destination).ino, initial.ino)
  } finally {
    if (loadedImage !== undefined) closeSync(loadedImage)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('assembles and verifies deterministic binary metadata and checksums', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-package-test-'))
  try {
    const binaryPath = path.join(tempRoot, 'compiler.node')
    const packageDirectory = path.join(tempRoot, 'package')
    writeFileSync(binaryPath, 'native-test-binary')
    assembleNativePackage({
      target: 'darwin-arm64',
      binaryPath,
      outputDirectory: packageDirectory,
      sourceRevision: RUNTIME_REVISION,
    })
    const artifact = verifyNativePackageArtifact({
      target: 'darwin-arm64',
      packageDirectory,
      verifySbomClosure: true,
    })
    assert.equal(artifact.bindingManifest.rustTarget, 'aarch64-apple-darwin')
    assert.equal(artifact.bindingManifest.sourceRevision, RUNTIME_REVISION)
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/)
    assert.match(artifact.sbomSha256, /^[0-9a-f]{64}$/)
    assert.equal(artifact.sbom.spdxVersion, 'SPDX-2.3')
    assert.ok(artifact.sbom.packages.some(entry => entry.name === 'fict-compiler-napi'))
    assert.doesNotMatch(JSON.stringify(artifact.sbom), /path\+file:\/\//)

    writeFileSync(artifact.binaryPath, 'tampered')
    assert.throws(
      () => verifyNativePackageArtifact({ target: 'darwin-arm64', packageDirectory }),
      /binding-manifest\.json does not match/,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('packs a complete native bundle with a tarball checksum', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-bundle-test-'))
  try {
    const binaryPath = path.join(tempRoot, 'compiler.node')
    const bundleDirectory = path.join(tempRoot, 'bundle')
    writeFileSync(binaryPath, 'native-test-binary')
    const evidence = bundleNativePackage({
      target: 'darwin-arm64',
      binaryPath,
      outputDirectory: bundleDirectory,
      sourceRevision: RUNTIME_REVISION,
    })
    const verified = verifyNativeBundle({
      target: 'darwin-arm64',
      bundleDirectory,
      verifySbomClosure: true,
    })
    assert.equal(evidence.tarballSha256, verified.tarballSha256)
    assert.equal(evidence.schemaVersion, 3)
    assert.equal(evidence.sourceRevision, RUNTIME_REVISION)
    assert.equal(evidence.sbom, NATIVE_COMPILER_SBOM)
    assert.equal(evidence.sbomSha256, verified.sbomSha256)
    assert.equal(evidence.sizeGate.passed, true)
    assert.deepEqual(evidence.sizeGate, verified.buildEvidence.sizeGate)
    assert.match(
      readFileSync(`${verified.tarballPath}.sha256`, 'utf8'),
      new RegExp(`^${verified.tarballSha256}  `),
    )
    const secondEvidence = bundleNativePackage({
      target: 'darwin-arm64',
      binaryPath,
      outputDirectory: path.join(tempRoot, 'second-bundle'),
      sourceRevision: RUNTIME_REVISION,
    })
    assert.equal(secondEvidence.sbomSha256, evidence.sbomSha256)
    assert.equal(secondEvidence.tarballSha256, evidence.tarballSha256)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('binds offline Sigstore bundles to the binary, tarball, SBOM, and revision', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-attestation-test-'))
  try {
    const binaryPath = path.join(tempRoot, 'compiler.node')
    const bundleDirectory = path.join(tempRoot, 'bundle')
    writeFileSync(binaryPath, 'native-attestation-test-binary')
    bundleNativePackage({
      target: 'darwin-arm64',
      binaryPath,
      outputDirectory: bundleDirectory,
      sourceRevision: RUNTIME_REVISION,
    })
    const verified = attachNativeAttestationFixtures({
      target: 'darwin-arm64',
      bundleDirectory,
      sourceRevision: RUNTIME_REVISION,
    })
    assert.match(verified.attestations.provenanceSha256, /^[0-9a-f]{64}$/)
    assert.match(verified.attestations.sbomAttestationSha256, /^[0-9a-f]{64}$/)

    writeFileSync(path.join(bundleDirectory, NATIVE_COMPILER_PROVENANCE_ATTESTATION), '{}\n')
    assert.throws(
      () =>
        verifyNativeBundle({
          target: 'darwin-arm64',
          bundleDirectory,
          requireAttestations: true,
        }),
      /signed Sigstore DSSE bundle/,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('refuses to certify a native bundle that exceeds its package budget', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-size-gate-test-'))
  try {
    const binaryPath = path.join(tempRoot, 'compiler.node')
    const budgetPath = path.join(tempRoot, 'budget.json')
    writeFileSync(binaryPath, 'native-test-binary')
    writeFileSync(
      budgetPath,
      `${JSON.stringify({
        schemaVersion: 1,
        profiles: {
          ci: {
            maximumNativeTarballBytes: 1,
            maximumNativeUnpackedBytes: 1,
          },
        },
      })}\n`,
    )
    assert.throws(
      () =>
        bundleNativePackage({
          target: 'darwin-arm64',
          binaryPath,
          outputDirectory: path.join(tempRoot, 'bundle'),
          budgetPath,
        }),
      /exceeds the ci size budget/,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('refuses a partial or facade-first native publication', () => {
  const packages = [
    { name: '@fictjs/compiler', version: '1.2.3', status: 'pending' },
    ...NATIVE_COMPILER_TARGETS.map(target => ({
      name: target.packageName,
      version: '1.2.3',
      status: 'pending',
    })),
  ]
  const valid = {
    packages,
    publishOrder: [
      ...NATIVE_COMPILER_TARGETS.map(target => target.packageName),
      '@fictjs/compiler',
    ],
  }
  assert.deepEqual(validateNativePublishPlan(valid), [])
  assert.equal(collectNativePublishActions(valid).length, 8)

  const facadeFirst = {
    ...valid,
    publishOrder: ['@fictjs/compiler', ...valid.publishOrder.slice(0, -1)],
  }
  assert.equal(validateNativePublishPlan(facadeFirst).length, 8)

  const partial = structuredClone(valid)
  partial.packages[0].status = 'already-published'
  assert.equal(validateNativePublishPlan(partial).length, 8)
})

test('waits through npm new-package propagation with cache bypass', async () => {
  const urls = []
  const delays = []
  const messages = []
  let nowMs = 123
  await waitForPublishedVersion(
    'https://registry.npmjs.org',
    '@fictjs/compiler-darwin-arm64',
    '1.2.3',
    {
      delaysMs: [10, 20],
      now: () => nowMs,
      onProgress: message => messages.push(message),
      sleep: async delay => {
        delays.push(delay)
        nowMs += delay
      },
      fetchImpl: async (url, options) => {
        urls.push(url)
        assert.equal(options.headers['cache-control'], 'no-cache')
        assert.ok(options.signal instanceof AbortSignal)
        return {
          ok: urls.length > 1,
          status: urls.length === 1 ? 404 : 200,
          json: async () => ({ versions: urls.length === 3 ? { '1.2.3': {} } : {} }),
        }
      },
    },
  )
  assert.deepEqual(delays, [10, 20])
  assert.equal(urls.length, 3)
  assert.ok(
    urls.every((url, attempt) =>
      url.endsWith(`?fict-native-publish=${[123, 133, 153][attempt]}-${attempt}`),
    ),
  )
  assert.match(messages[0], /registry returned 404/)
  assert.match(messages[1], /registry returned 200 without version 1\.2\.3/)
  assert.match(messages[2], /is visible/)
})

test('waits for accepted npm uploads that remain unavailable beyond sixteen minutes', async () => {
  // The 0.34.0 darwin-x64 upload took about 16m15s to become visible.
  const availableAtMs = 16 * 60_000 + 15_000
  let nowMs = 0
  let attempts = 0
  const delays = []
  await waitForPublishedVersion(
    'https://registry.npmjs.org',
    '@fictjs/compiler-darwin-x64',
    '0.34.0',
    {
      now: () => nowMs,
      onProgress: () => {},
      sleep: async delay => {
        delays.push(delay)
        nowMs += delay
      },
      fetchImpl: async () => {
        attempts += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({
            versions: nowMs >= availableAtMs ? { '0.33.0': {}, '0.34.0': {} } : { '0.33.0': {} },
          }),
        }
      },
    },
  )
  assert.ok(nowMs >= availableAtMs)
  assert.ok(nowMs <= availableAtMs + 60_000)
  assert.ok(attempts > 11)
  assert.ok(delays.every(delay => delay <= 60_000))
})

test('retries transient registry errors inside the same publication visibility deadline', async () => {
  let nowMs = 0
  let attempts = 0
  const messages = []
  await waitForPublishedVersion(
    'https://registry.npmjs.org',
    '@fictjs/compiler-darwin-x64',
    '1.2.3',
    {
      delaysMs: [10],
      timeoutMs: 100,
      now: () => nowMs,
      onProgress: message => messages.push(message),
      sleep: async delay => {
        nowMs += delay
      },
      fetchImpl: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('temporary network failure')
        if (attempts === 2) return { ok: false, status: 503, statusText: 'Service Unavailable' }
        if (attempts === 3) return { ok: false, status: 429, statusText: 'Too Many Requests' }
        return { ok: true, status: 200, json: async () => ({ versions: { '1.2.3': {} } }) }
      },
    },
  )
  assert.equal(attempts, 4)
  assert.equal(nowMs, 30)
  assert.match(messages[0], /temporary network failure/)
  assert.match(messages[1], /503 Service Unavailable/)
  assert.match(messages[2], /429 Too Many Requests/)
})

test('fails immediately on registry authentication errors after an accepted publication', async () => {
  let attempts = 0
  await assert.rejects(
    waitForPublishedVersion('https://registry.npmjs.org', '@fictjs/compiler-darwin-x64', '1.2.3', {
      onProgress: () => assert.fail('permanent registry errors must not be retried'),
      sleep: async () => assert.fail('permanent registry errors must not be retried'),
      fetchImpl: async () => {
        attempts += 1
        return { ok: false, status: 403, statusText: 'Forbidden' }
      },
    }),
    /403 Forbidden/,
  )
  assert.equal(attempts, 1)
})

test('bounds publication visibility by a deadline even if an unrelated version is visible', async () => {
  let nowMs = 0
  const messages = []
  await assert.rejects(
    waitForPublishedVersion('https://registry.npmjs.org', '@fictjs/compiler-darwin-x64', '1.2.3', {
      now: () => nowMs,
      onProgress: message => messages.push(message),
      sleep: async delay => {
        nowMs += delay
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ 'dist-tags': { latest: '1.2.3' }, versions: { '1.2.2': {} } }),
      }),
    }),
    /within 1800s: registry returned 200 without version 1\.2\.3.*original release workflow/,
  )
  assert.equal(nowMs, NATIVE_PUBLISH_VISIBILITY_TIMEOUT_MS)
  assert.ok(messages.length > 11)
})

test('counts registry request time against the publication deadline and aborts a stalled request', async () => {
  let nowMs = 0
  const delays = []
  let attempts = 0
  // Keep the event loop active while AbortSignal.timeout's unref'ed timer fires.
  const keepAlive = setInterval(() => {}, 1_000)
  try {
    await assert.rejects(
      waitForPublishedVersion(
        'https://registry.npmjs.org',
        '@fictjs/compiler-darwin-x64',
        '1.2.3',
        {
          timeoutMs: 20,
          requestTimeoutMs: 5,
          delaysMs: [10],
          now: () => nowMs,
          onProgress: () => {},
          sleep: async delay => {
            delays.push(delay)
            nowMs += delay
          },
          fetchImpl: async (_url, { signal }) => {
            attempts += 1
            await new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  nowMs += 15
                  reject(signal.reason)
                },
                { once: true },
              )
            })
          },
        },
      ),
      /was not visible.*within 1s/,
    )
  } finally {
    clearInterval(keepAlive)
  }
  assert.equal(attempts, 1)
  assert.deepEqual(delays, [5])
  assert.equal(nowMs, 20)
})

test('requires dependency-topological publication after the native packages', () => {
  const packages = [
    { name: '@fictjs/compiler', version: '1.2.3', status: 'pending' },
    { name: '@fictjs/plugin', version: '1.2.3', status: 'pending' },
    ...NATIVE_COMPILER_TARGETS.map(target => ({
      name: target.packageName,
      version: '1.2.3',
      status: 'pending',
    })),
  ]
  const nativeNames = NATIVE_COMPILER_TARGETS.map(target => target.packageName)
  const manifests = new Map([
    ...nativeNames.map(name => [name, {}]),
    [
      '@fictjs/compiler',
      { optionalDependencies: Object.fromEntries(nativeNames.map(name => [name, '1.2.3'])) },
    ],
    ['@fictjs/plugin', { dependencies: { '@fictjs/compiler': '1.2.3' } }],
  ])
  const valid = {
    packages,
    publishOrder: [...nativeNames, '@fictjs/compiler', '@fictjs/plugin'],
  }
  assert.deepEqual(validateReleasePublishPlan(valid, manifests), [])

  const invalid = {
    ...valid,
    publishOrder: [...nativeNames, '@fictjs/plugin', '@fictjs/compiler'],
  }
  assert.deepEqual(validateReleasePublishPlan(invalid, manifests), [
    '@fictjs/compiler must publish before dependent @fictjs/plugin',
  ])
})

test('preflights all eight native bundles before creating release artifacts', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'fict-native-release-test-'))
  try {
    const nativeArtifactsRoot = path.join(tempRoot, 'native-artifacts')
    const version = JSON.parse(
      readFileSync(new URL('../packages/compiler/package.json', import.meta.url), 'utf8'),
    ).version
    for (const target of NATIVE_COMPILER_TARGETS) {
      const binaryPath = path.join(tempRoot, `${target.target}.node`)
      writeFileSync(binaryPath, `native-test-binary:${target.target}`)
      bundleNativePackage({
        target: target.target,
        binaryPath,
        outputDirectory: path.join(nativeArtifactsRoot, nativeArtifactName(target.target)),
      })
    }

    const nativeEntries = NATIVE_COMPILER_TARGETS.map(target => ({
      name: target.packageName,
      path: target.packageDirectory,
      version,
      status: 'already-published',
    }))
    const plan = {
      registry: 'https://registry.npmjs.org',
      packages: [
        {
          name: '@fictjs/compiler',
          path: 'packages/compiler',
          version,
          status: 'already-published',
        },
        ...nativeEntries,
      ],
      publishOrder: [...nativeEntries.map(entry => entry.name), '@fictjs/compiler'],
    }
    const prepared = prepareReleaseArtifacts({
      plan,
      nativeArtifactsRoot,
      outputDirectory: path.join(tempRoot, 'release'),
    })
    assert.equal(prepared.artifacts.length, 9)
    assert.ok(prepared.artifacts.every(artifact => artifact.tarball === null))
    assert.match(prepared.planFingerprint, /^[0-9a-f]{64}$/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
