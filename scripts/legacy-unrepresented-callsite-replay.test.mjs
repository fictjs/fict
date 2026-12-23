import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const repositoryRoot = path.resolve(import.meta.dirname, '..')
const replayPath = path.join(
  repositoryRoot,
  'crates/fict-compiler/tests/legacy_unrepresented_callsite_replay.json',
)
const replayText = readFileSync(replayPath, 'utf8')
const replay = JSON.parse(replayText)
const packageJson = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'))
const rustCodegenCorpus = JSON.parse(
  readFileSync(
    path.join(repositoryRoot, 'crates/fict-compiler/tests/rust_frozen_codegen_corpus.json'),
    'utf8',
  ),
)
const rustDeviationPolicies = new Map(
  rustCodegenCorpus.fixtures
    .filter(fixture => fixture.deviationPolicy)
    .map(fixture => [fixture.id, fixture.deviationPolicy]),
)
const sha256Pattern = /^[0-9a-f]{64}$/
// Strict builds accept code that hands a reactive value or closure to other code.
const valueEscapeHints = [
  '019c88d77f41f6a3b089',
  '06c2e70dbcd48438ce26',
  '0a0f3b8e7cfc8ed03b52',
  '0c7936de1c6d9f83e042',
  '120ccda119f7b9d6f108',
  '169e6f7a763849982c8d',
  '1eb9d19f24b6addbff0c',
  '1efd0bb29fe3e8088837',
  '206074cde27b6b73b52a',
  '2351d45967ab7a8baf89',
  '23903268b493225d6666',
  '23a912bd2399140bc327',
  '2b8ff77afafa70f5004b',
  '2dd4f6221b66a781ec01',
  '36594f8147a0e84731e1',
  '3d15d76d4ef93f1ab9ea',
  '3e3fc35e94aef3256115',
  '4776df6e6f8a95220dbb',
  '48fdfdefca2614de1594',
  '5360508f880f847bb025',
  '561a8f19726eadb30488',
  '577e0610ca4afaa15d36',
  '59039c044407a0ffbb3f',
  '6a5ad34518d82b83760a',
  '756bd1c2888367cb1163',
  '8970576564cea5a835d9',
  '92bb16f103ccaad1504f',
  '95fa0cd212b2c9e2d46c',
  'a1e447f367d70928d2fe',
  'a288de53d8ee04687caf',
  'a7fc206f84a7de9a0383',
  'ae2241b0b2da0a141b14',
  'b0a37ec90962911adf80',
  'b692fac5542df33ce4fc',
  'be3664af2399afdd0c5f',
  'c8393420bbf2e9f1d090',
  'd0ad04b52771ede301c1',
  'dc5eff78ab417d61498b',
  'dd5b07e441680bd1d4e6',
  'de1eb34792d91c583f06',
  'e3359203495d57975298',
  'e3d8c4803af488e27619',
  'e672bfada89fe6b7a2b8',
  'e6c533be5469a99e9a89',
  'f3d5c2b1f84029fe00fd',
]
const transitionPolicies = new Map([
  ['legacy-unrepresented-dbc30f8ee530ce6f2090', 'genuine-capability-expansion'],
  ['legacy-unrepresented-c36a27df7666939c89e3', 'genuine-capability-expansion'],
  ['legacy-unrepresented-47a46cf8dadcce6306e5', 'genuine-capability-expansion'],
  ['legacy-unrepresented-67773c2164e083f1ef24', 'hook-placement-fail-closed'],
  ['legacy-unrepresented-6e82369889e70002e074', 'html-tree-construction'],
  ['legacy-unrepresented-2aa7b182a33eb4d0e0d8', 'hook-placement-fail-closed'],
  ['legacy-unrepresented-eca9abd414e1b7eb1a45', 'structured-hook-return'],
  ['legacy-unrepresented-0c0dd70cc25cf882e0de', 'genuine-capability-expansion'],
  ['legacy-unrepresented-89ad8d469c7325eab972', 'structured-hook-return'],
  ['legacy-unrepresented-d6ea61baf1cd3c5034bf', 'intentional-runtime-error'],
  ['legacy-unrepresented-245ae804ee6c86996d04', 'proven-primitive-argument'],
  ['legacy-unrepresented-e077fa8cb940c8291ba7', 'proven-primitive-argument'],
  ['legacy-unrepresented-eafc4c46f10e2c1461f9', 'proven-primitive-argument'],
  ['legacy-unrepresented-cc6c76c4ce2c807bb015', 'native-spread-hint'],
  ...valueEscapeHints.map(id => [`legacy-unrepresented-${id}`, 'value-escape-hint']),
])
const zeroInvocationPolicies = new Map([
  ['packages/compiler/test/spec-advanced.test.ts:23:18:transform', 'unused-helper-body'],
  [
    'packages/compiler/test/transform.test.ts:807:18:transform',
    'babel-parser-rejection-before-plugin',
  ],
])

test('the unrepresented legacy callsite replay is complete and policy reviewed', () => {
  assert.match(
    packageJson.scripts['test:compiler:compatibility-corpus'],
    /legacy-unrepresented-callsite-replay\.test\.mjs/,
  )
  assert.match(
    packageJson.scripts['test:compiler:compatibility-corpus'],
    /--features preview --test legacy_unrepresented_callsite_replay/,
  )
  assert.match(
    packageJson.scripts['guardrails:rust-crates'],
    /legacy-unrepresented-callsite-replay\.test\.mjs/,
  )
  assert.equal(replay.schemaVersion, 1)
  assert.deepEqual(Object.keys(replay).sort(), [
    'callsites',
    'claimBoundary',
    'fixtures',
    'provenance',
    'schemaVersion',
    'selectedFiles',
    'transitionCounts',
  ])
  assert.deepEqual(replay.claimBoundary, {
    unit: 'runtime-compiler-invocation-associated-with-static-callsite',
    legacyAssertionsExecuted: true,
    legacyGeneratedOutputCompared: false,
    semanticAssertionParityProven: false,
    hostCallbacksCrossNativeBoundary: false,
    ephemeralFileUrlsNormalized: true,
    statusTransitionsPolicyReviewed: true,
    description: replay.claimBoundary.description,
  })
  assert.match(replay.claimBoundary.description, /selected legacy tests execute unchanged/)
  assert.match(replay.claimBoundary.description, /explicit missing metadata snapshots/)
  assert.doesNotMatch(replayText, /file:\/\/\/(?:private\/)?var\/folders\//)
  assert.doesNotMatch(replayText, /file:\/\/\/tmp\//)
  assert.doesNotMatch(replayText, /\/fict-legacy-unrepresented-[^"\s]*\/fict-0\.28\.0\//)

  assert.equal(replay.provenance.sourceSuiteRelease, '0.28.0')
  assert.equal(replay.provenance.sourceSuiteRevision, 'b99ff5b185e3eed701e2d4f3521832dac67c979f')
  for (const field of [
    'legacyCompilerSourceSha256',
    'legacyCompilerIndexSha256',
    'legacyLockfileSha256',
    'legacyTestSourceSha256',
    'assertionInventorySha256',
    'rustCodegenCorpusSha256',
    'generatorSha256',
    'captureConfigSha256',
  ]) {
    assert.match(replay.provenance[field], sha256Pattern, field)
  }
  assert.equal(replay.provenance.selectedTestFiles, 29)
  assert.equal(replay.provenance.selectedTests, 1917)
  assert.equal(replay.provenance.capturedCompilerInvocations, 2327)
  assert.equal(replay.provenance.staticCallsites, 214)
  assert.equal(replay.provenance.executedCallsites, 212)
  assert.equal(replay.provenance.zeroInvocationCallsites, 2)
  assert.equal(replay.provenance.matchedCallsiteExecutions, 1444)
  assert.equal(replay.provenance.replayFixtures, 1222)
  assert.match(replay.provenance.reviewedRevision, /^[0-9a-f]{40}$/)
  assert.match(
    replay.provenance.reviewedCompilerBuildId,
    /^fict-rust-p1-oxc0\.139\.0-m2-[0-9a-f]{64}$/,
  )
  assert.equal(replay.selectedFiles.length, 29)
  assert.deepEqual([...replay.selectedFiles].sort(), replay.selectedFiles)

  assert.equal(replay.callsites.length, 214)
  assert.equal(new Set(replay.callsites.map(callsite => callsite.id)).size, 214)
  assert.equal(replay.callsites.filter(callsite => callsite.runtimeInvocations > 0).length, 212)
  assert.equal(
    replay.callsites.reduce((sum, callsite) => sum + callsite.runtimeInvocations, 0),
    1444,
  )
  const reviewedZeroInvocations = new Map(
    replay.callsites
      .filter(callsite => callsite.runtimeInvocations === 0)
      .map(callsite => {
        assert.deepEqual(callsite.variants, [], callsite.id)
        assert.ok(callsite.zeroInvocationReview?.evidence, callsite.id)
        return [callsite.id, callsite.zeroInvocationReview.disposition]
      }),
  )
  assert.deepEqual(reviewedZeroInvocations, zeroInvocationPolicies)

  assert.equal(replay.fixtures.length, 1222)
  const fixtureIds = new Set(replay.fixtures.map(fixture => fixture.id))
  assert.equal(fixtureIds.size, 1222)
  const referencedFixtureIds = new Set()
  const callsiteVariants = new Map()
  for (const callsite of replay.callsites) {
    assert.equal(
      callsite.variants.reduce((sum, variant) => sum + variant.executions, 0),
      callsite.runtimeInvocations,
      callsite.id,
    )
    const variants = new Set()
    for (const variant of callsite.variants) {
      assert.equal(fixtureIds.has(variant.fixtureId), true, callsite.id)
      assert.ok(variant.executions > 0, callsite.id)
      assert.equal(variants.has(variant.fixtureId), false, callsite.id)
      variants.add(variant.fixtureId)
      referencedFixtureIds.add(variant.fixtureId)
    }
    callsiteVariants.set(callsite.id, variants)
  }
  assert.deepEqual(referencedFixtureIds, fixtureIds)

  const observedTransitions = new Map()
  let missingMetadataInputs = 0
  for (const fixture of replay.fixtures) {
    assert.match(fixture.id, /^legacy-unrepresented-[0-9a-f]{20}$/)
    assert.ok(fixture.origins.length > 0, fixture.id)
    assert.deepEqual([...fixture.origins].sort(), fixture.origins, fixture.id)
    for (const origin of fixture.origins) {
      assert.equal(callsiteVariants.get(origin)?.has(fixture.id), true, `${fixture.id}: ${origin}`)
    }
    assert.match(fixture.request.filename, /^\/fixtures\/legacy-unrepresented\/[0-9a-f]{16}\//)
    assert.match(fixture.expected.codeSha256, sha256Pattern, fixture.id)
    assert.match(fixture.expected.deterministicResultSha256, sha256Pattern, fixture.id)
    const expectedTransition =
      fixture.legacy.status === fixture.expected.status
        ? null
        : `${fixture.legacy.status}-to-${fixture.expected.status}`
    assert.equal(fixture.statusTransition, expectedTransition, fixture.id)
    if (expectedTransition) {
      assert.equal(fixture.transitionPolicy?.releaseDisposition, 'allow', fixture.id)
      assert.equal(fixture.transitionPolicy?.policy, transitionPolicies.get(fixture.id), fixture.id)
      const reference = fixture.transitionPolicy.reviewReference
      if (reference.startsWith('scripts/native-compiler-bug-regressions.test.mjs#')) {
        const [file, anchor] = reference.split('#')
        assert.ok(
          readFileSync(path.join(repositoryRoot, file), 'utf8').includes(anchor.replace('-', ' ')),
        )
        const code = {
          'bug-17': 'FICT-PLACEMENT-HOOK-CONTROL',
          'bug-18': 'FICT-H002',
          'memo-slots': 'FICT-PLACEMENT-MEMO-CONTROL',
        }[anchor]
        assert.ok(fixture.expected.diagnostics.some(d => d.code === code && d.severity === 'error'))
      } else if (reference.startsWith('scripts/native-compiler-runtime.test.mjs#')) {
        const [file, title] = reference.split('#')
        assert.ok(
          readFileSync(path.join(repositoryRoot, file), 'utf8').includes(`test('${title}'`),
          fixture.id,
        )
        assert.equal(fixture.transitionPolicy.policy, 'proven-primitive-argument', fixture.id)
        assert.deepEqual(fixture.expected.diagnostics, [], fixture.id)
      } else if (reference.startsWith('scripts/native-compiler-strict-acceptance.test.mjs#')) {
        const [file, title] = reference.split('#')
        assert.ok(
          readFileSync(path.join(repositoryRoot, file), 'utf8').includes(`test('${title}'`),
          fixture.id,
        )
        assert.match(fixture.transitionPolicy.policy, /^(?:value-escape|native-spread)-hint$/)
        assert.ok(fixture.expected.diagnostics.length > 0, fixture.id)
        assert.ok(
          fixture.expected.diagnostics.every(d => d.severity === 'info'),
          fixture.id,
        )
      } else {
        assert.equal(
          rustDeviationPolicies.get(reference),
          fixture.transitionPolicy.policy,
          fixture.id,
        )
      }
      assert.ok(fixture.transitionPolicy.evidence, fixture.id)
      assert.ok(fixture.transitionPolicy.reviewReference, fixture.id)
      observedTransitions.set(fixture.id, fixture.transitionPolicy.policy)
    } else {
      assert.equal(fixture.transitionPolicy, null, fixture.id)
      assert.equal(transitionPolicies.has(fixture.id), false, fixture.id)
    }
    for (const metadata of fixture.request.metadata ?? []) {
      if (metadata.status !== 'missing') continue
      missingMetadataInputs += 1
      assert.equal(metadata.resolvedId, null, fixture.id)
      assert.equal(metadata.metadata, null, fixture.id)
      assert.match(metadata.fingerprint, /^missing:[0-9a-f]{64}$/, fixture.id)
    }
  }
  assert.equal(missingMetadataInputs, 44)
  assert.deepEqual(observedTransitions, transitionPolicies)
  assert.deepEqual(replay.transitionCounts, { 'ok-to-error': 5, 'error-to-ok': 54 })
})
