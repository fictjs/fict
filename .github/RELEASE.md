# Release Process

This document describes the release process for the Fict monorepo.

## Workflow Overview

### 1. Development Phase

- Make changes to packages
- Create changesets for your changes:
  ```bash
  pnpm changeset
  ```
- Commit and push to a feature branch
- Create a Pull Request

### 2. Version management

A maintainer runs `pnpm run version` on the release branch with its pending
changesets. This updates package versions, changelogs, the lockfile, compiler
capability bindings and the release identities used for corpus replay. It then
runs the frozen Rust corpus and the native runtime and semantic oracles. Keep
the recorded historical source revisions, audit digests, and expected outputs.
Review and commit the generated changes together after verification passes.

### 3. Release Phase (Manual)

#### Step 1: Verify the release unit

Use the exact compiler package version as the tag in the verification steps.
The fixed Core group and independently versioned satellites can have different
versions in the same release.

#### Step 2: Run Release Verification

```bash
# Verify the full release gate locally before tagging.
# BENCH_OUTPUT captures the raw optimizer benchmark JSON used as release evidence.
export BENCH_OUTPUT="${TMPDIR:-/tmp}/fict-optimizer-bench.json"
pnpm release:verify:clean

# Compare every allowlisted package version with the public registry. This must
# report no `new-package` entries before a tag is pushed.
pnpm release:plan --tag v0.27.0 --require-existing-packages
```

`release:verify:clean` refuses tracked or untracked changes, creates a detached
temporary worktree at `HEAD`, installs the frozen lockfile, and runs the complete
`release:verify` gate there. That gate includes the pinned Rust workspace
format, Clippy, test, and boundary checks; the SSR runtime matrix; browser E2E;
the focused repository-review regression suite; and install-and-consume checks
for the actual package tarballs in Node ESM, generic ESM targets shadowed by
`node` conditions, CJS, and TypeScript projects.
Only pnpm's content-addressed download store is shared;
`node_modules`, build output, and Turbo output remain isolated. The temporary
checkout is always removed. The inner gate runs with `CI=true`, so Playwright
starts fresh fixture servers instead of reusing local listeners, forbids focused
tests, and uses the same retry and worker behavior as CI.

Manual dispatches and tag pushes both run the clean gate on Ubuntu 24.04 with Chromium.
The tag publisher requires this job and the native certification job to pass.

Do not export `FICT_STRICT_GUARANTEE` around either verification command. The
root release scripts scope it to the compiler contract, build, and bundler gates
so behavior-first test suites keep their documented non-strict configuration.

### Public release candidates

Before consuming the pending changesets, run `pnpm changeset pre enter rc` and
`pnpm run version` on a release branch. Commit the resulting versions and
check the exact tag with `pnpm release:plan --offline --tag v1.0.0-rc.0`.
A candidate tag runs the same verification and native certification as a stable
release. Every pending package must have a candidate version. The publisher uses
the npm `next` dist-tag and creates a GitHub prerelease. Stable companions already
available in npm are reused. In the candidate branch run `pnpm changeset pre exit`
and `pnpm run version` to prepare the corresponding stable versions.

### Rust compiler rollout evidence

The `compiler-rollout` CI job first uploads raw privacy-safe shadow,
performance/RSS, runtime parity, native package clean-install/size, and
rollback-drill evidence. The `compiler-rollout-finalize` job can seal and upload
the `compiler-rollout-candidate` artifact only after every required native,
integration, lint, typecheck, strict-guarantee, performance, test, browser,
real-app, SSR, opt-out, and build job passes. Candidate schema v5 binds all five
evidence digests plus the canonical finalizer identity, workflow event/ref,
compiled Git revision, and the exact required-job result map. Every evidence
producer must report the revision embedded in its native binary, and it must
equal the workflow source revision. Schema v4 and older candidates restart the
chain. Pull-request and scheduled candidates remain useful diagnostics but
record zero promotion-eligible builds. A successful main-branch run chains the
previous green candidate digest when one exists. The chain is fail-closed: the
immediately preceding main-branch push must be completed with an overall
workflow conclusion of `success` and an unexpired candidate artifact. A failed
or artifact-less intervening run resets the count instead of allowing CI to
skip backward to an older green run. If the immediately preceding push is
still running, the newer run also starts a fresh count rather than racing its
unfinished evidence.

Before changing the Vite default to Rust, download the latest candidate and
confirm `consecutiveGreenCandidates >= 2`. Copy the reviewed candidate record
to the candidate path named by `.github/compiler-rollout-state.json`. Manually
dispatch `release.yml` for that exact candidate source revision, download its
`fict-native-certification-<sha>` artifact, and copy the JSON record to the
state's Rust-default certification path. That checked-in historical path must be
`.github/compiler-native-certifications/v<packageVersion>-<compilerBuildRevision>.json`;
there is no generic checked-in current-certification path. The certification
digest, source revision,
compiler build ID, 16 raw-evidence digests, and recorded Node versions must
remain intact, and the source/build must match the candidate. Then
have a maintainer bind every item in `.github/compiler-rollout-review.json` to
both the exact `candidateDigest` and `nativeCertificationDigest`.
`node scripts/compiler-rollout-readiness.mjs --require-default-ready` MUST pass
before the state may enter `rust-default`. Review schema v3 includes an explicit
`nativePackageSizeBudget` approval; the two bound digests make that approval
cover both the candidate host measurement and the exact size gates for all
eight release bundles.
Rollout evidence/review paths are restricted to the repository, and CI validates
the exact pending/approved checklist shape even during beta. Do not stage a
partial approval: update both digests, reviewer, status, and all areas
atomically. The state schema is v5; older state or review documents fail closed.

Do not manufacture a second candidate by running the sealer twice locally.
Controlled CI and release builds embed `github.sha`; a local binary without an
embedded revision cannot be sealed. Injecting a value during a local contract
smoke still does not turn that output into canonical CI evidence. Only distinct
CI runs from committed source count. Likewise, a locally assembled native
certification cannot replace the retained 8×2 Release workflow artifact. Raw
benchmark values remain in CI artifacts and are not copied into release prose.

Legacy removal is a later release operation, not part of candidate approval.
Immediately after each Rust-default, compatibility, and final-legacy release is
public and its tag workflow has succeeded, record its external evidence from
the public GitHub and npm APIs:

```bash
pnpm release:evidence:compiler --version 0.29.0
```

Commit each generated `.github/compiler-release-evidence/vX.Y.Z.json` in its
own release-evidence commit. The collector fails unless the tag resolves to the
successful Release workflow commit, the stable GitHub Release contains the
three exact uploaded assets with sha256 digests, and the npm compiler version
has integrity plus SLSA provenance metadata.

After the subsequent compatibility minor is public, validate it in a separate,
public real project without workspace links or an explicit compiler backend.
The project workflow must install its own frozen lockfile and run its compiler
smoke, typecheck, and production build on the default branch. Record the exact
successful commit and workflow run:

```bash
pnpm release:evidence:consumer \
  --version 0.30.0 \
  --repository fictjs/shadcn \
  --commit <40-character-commit> \
  --workflow .github/workflows/ci.yml \
  --project apps/v4
```

Commit `.github/compiler-consumer-evidence/v0.30.0.json` separately. The
collector requires the Core `fict`, runtime, Vite plugin, and compiler packages
at the exact compatibility release. It also requires SSR at one exact published
Satellite version without forcing it into Core lockstep. Every declared version
is bound to its npm integrity and lockfile resolution; legacy, shadow, backend
overrides, and local links are rejected. The record also binds file digests and
the successful GitHub Actions run. M9 must embed the matching release,
repository, commit, status, and evidence digest rather than a manual claim.

Prerelease versions use the stricter schema-v2 candidate profile. Before a
candidate can be called externally validated, the independent project must pin
the exact Core prerelease, pin one exact SSR version, and resolve the Ubuntu x64
GNU native compiler package from npm. Its default-branch workflow must perform a
frozen install and run all of `verify:compiler`, `typecheck`, `build`,
`test:unit`, `test:e2e`, `test:ssr`, and `test:hmr`. Record it with the same
collector, for example:

```bash
pnpm release:evidence:consumer \
  --version 0.32.0-next.0 \
  --repository fictjs/shadcn \
  --commit <40-character-commit> \
  --workflow .github/workflows/ci.yml \
  --project apps/v4
```

The project must also commit `compiler-candidate-coverage.json` at its project
root. Schema 1 names repository-relative files for every required feature
(`customHooks`, `collections`, `propsDestructuring`, `wrapperRegistry`,
`keyedLists`, `ssrResume`, `sourceMaps`, and `hmr`) and validation
(`unit`, `browserE2E`, `ssrHydration`, and `devHmr`). The collector fetches every
referenced file at the exact consumer commit and binds its digest. A local
tarball run is useful prepublication evidence, but it cannot create this record:
missing npm integrity, an unpublished native tarball, or a CI run that predates
publication fails closed.

Before entering `legacy-removal`, update the four exact stable release fields
in `.github/compiler-rollout-state.json`, replace the exact pending document in
`.github/compiler-legacy-removal-evidence.json` with one digest-bound passing
record, and complete `.github/compiler-legacy-removal-review.json`. The evidence
record must identify the published Rust-default, compatibility, and final
legacy tags, commits, Release workflow runs, GitHub Releases and their evidence
asset digests, npm integrity and provenance; it also binds the final 8x2 native
certification, real-consumer validation, rollback/source-map/performance
artifacts, migration-guide digest, and final preset publication. The schema-v2
removal review must approve that exact evidence digest and the same four release
versions. The readiness check requires a completed subsequent `x.y.0`
compatibility release and a final legacy release. A pre-1.0 migration may
remove legacy only in the immediately following stable minor at patch zero;
after 1.0, removal requires a later breaking major at `x.0.0`. Each embedded
publication record must exactly match its
previously committed per-release evidence file. It also rejects retained
preset/legacy-IR paths, `./legacy`
exports, production Babel or legacy-subpath imports, Vite shadow and dual-backend
selectors or harnesses, old Webpack cache readers, and a compiler root missing
the Rust request API, plus stale scope, maturity, Changesets, publish allowlist,
CI, and API-boundary references.

For an emergency reversal, follow
`docs/operations/runbooks/compiler-backend-rollback.md`. Roll back the whole
build, purge compiler/metadata/bundler/generated caches, and retain the failing
candidate artifact.

#### Step 3: Create and Push a Tag

```bash
# Pull the latest main branch
git checkout main
git pull origin main

# Create a version tag (e.g., v0.1.0)
git tag v0.1.0

# Push the tag to GitHub
git push origin v0.1.0
```

#### Step 4: Automatic Publishing

- Pushing the tag triggers the Release workflow
- Eight native compiler packages are built and certified on Node 22.18/24
- Native packages are published first; the facade and remaining packages follow
- After every pending npm package is visible, an idempotent GitHub Release is
  created for the exact tag revision. The native certification, final npm
  publish plan, and checksummed release-artifact manifest are attached.

## Important Notes

- ✅ **Push commit** → Only runs CI tests
- ✅ **Merge commit** → Runs CI tests + Creates Version PR
- ✅ **Push tag** → Triggers release and publishes to NPM
- ❌ **NO automatic release** on normal commits
- CI and release workflows upload the raw optimizer benchmark JSON as an artifact
  (`optimizer-benchmark-*` / `release-optimizer-benchmark-*`).

## Changeset Commands

```bash
# Add a changeset for your changes
pnpm changeset

# Preview version bumps
pnpm changeset status

# Apply pending changesets and verify the resulting release unit
pnpm run version
```

## Security

NPM publishing uses Trusted Publishing through GitHub Actions OIDC. Do not add a
long-lived NPM publishing token to the workflow.

Every external GitHub Action in CI and release is pinned to a reviewed full
commit SHA; the adjacent exact-version comment is required for auditability.
Dependabot may propose upgrades, but both the SHA and version comment must move
together. `pnpm test:release-verification` rejects mutable, unknown, mismatched,
or unannotated action references.

Rust dependency auditing uses pinned `cargo-audit 0.22.2` and scans both the
root `Cargo.lock` and the independent `fuzz/Cargo.lock` with `--deny warnings`.
The workflows cache only the version-checked auditor binary; every invocation
fetches current RustSec advisories. Do not add advisory ignores or stale-database
acceptance to unblock a release. For the equivalent local gate, install the
pinned tool with `cargo install cargo-audit --version 0.22.2 --locked`, then run
`pnpm security:audit:rust`.

The release workflow pins npm `11.18.0`. Changesets 2.x reads
`npm info --json` as an object, while npm 12 returns an array and causes already
published versions to be misclassified as pending. Do not upgrade the release
npm major until the publish-plan regression test and Changesets both support the
new output contract.

The authoritative public-package allowlist is
`.github/npm-publish-packages.json`. Every workspace package outside that list
must set `private: true` and must not define `publishConfig`. The release plan
queries the registry directly, records `already-published`, `pending`, and
`new-package` states, and runs both before and immediately after the full release
gate.

### Native compiler release unit

`@fictjs/compiler` and its eight `@fictjs/compiler-<target>` optional packages
are one release unit. Their versions must match exactly. The release workflow:

1. builds every ADR-0002 target on its native OS and architecture, using a
   native Linux host plus an Alpine container for musl runtime evidence;
2. emits a package-local SPDX 2.3 SBOM for the locked, target-filtered Cargo
   build closure, binds it to the binary digest and source revision, and ships
   it inside the npm tarball beside both checksums;
3. signs GitHub/Sigstore provenance attestations for each native binary and
   tarball plus an SBOM attestation for each binary; retained offline bundles
   are parsed locally and independently verified through `gh attestation`;
4. installs each tarball with lifecycle scripts disabled and no Rust toolchain,
   then executes ESM/CJS and sync/async compiler calls on Node 22.18 and 24;
5. aggregates all 16 runtime evidence documents and rejects missing or duplicate
   target/Node pairs, mixed compiler build IDs or source revisions, and Node
   lanes that did not execute the exact same target tarball; every evidence
   hash, SBOM, attestation bundle, byte count, version, and size result must
   match the eight downloaded bundles that will be published; the certification
   job regenerates the Cargo closure from the lockfile and runs for both manual
   dispatches and tag pushes;
6. preflights all eight artifacts before any npm publish;
7. publishes every pending tarball in dependency order, waiting for registry
   visibility after each package; all native packages precede `@fictjs/compiler`.

The macOS arm64 build job keeps its runner for both Node versions to avoid
two additional waits for scarce hosted runners. Each version installs the
signed tarball in a fresh consumer project. The two JSON records share the
`fict-native-evidence-darwin-arm64` artifact. The other seven targets run
separate jobs for each Node version. Certification still requires all 16 records.

An accepted `npm publish` does not mean the version is already installable.
[npm's publish-time scanning](https://github.blog/changelog/2026-07-28-npm-publish-time-malware-scanning-and-dual-use-metadata/)
can delay availability by 15 minutes or longer. The publisher waits up to
30 minutes per package, including request time, with cache bypass, a
30-second request timeout, and retries at most one minute apart. It logs the
last registry observation and elapsed time, retries transient network/429/5xx
failures, and stops immediately for permanent registry client errors. The
target version must appear in the registry's version list before publication
continues; a successful upload or dist-tag alone is insufficient.

If this deadline expires, check whether npm is still scanning the accepted
upload and wait for the version to become visible before resuming the original
release run. Increasing retries cannot resolve a package held for manual review.

Npm has no multi-package transaction. Fict's atomicity guarantee therefore
means complete preflight plus native-first, resumable publication. If a native
publish succeeds and a later one fails, rerun the failed workflow: already
published platform versions are skipped and missing ones resume. If the facade
is visible while a same-version platform package is missing, automation fails
closed; publish the missing certified tarball, confirm registry visibility, and
only then rerun. Never move the tag or publish a different binary under the same
version.

The `fict-native-package-*`, `fict-native-evidence-*`, and
`fict-native-certification-*` workflow artifacts are retained for 90 days.
Preserve them with the release plan when investigating a registry-side partial
publication. The publishing job runs only after certification proves that all
16 documents embed `GITHUB_SHA`, share one compiler build ID and package
version, and the two Node lanes for each target report identical bundle hashes
and size measurements that match the downloaded release bundle.

Before tagging a release, make sure each publishable NPM package is configured
on npmjs.com with:

- Publisher: GitHub Actions
- Organization/repository: `fictjs/fict`
- Workflow filename: `release.yml`
- Allowed action: `npm publish`
- Environment: leave blank unless the release job also declares the same GitHub
  environment

The Release workflow grants `id-token: write` so npm can exchange the GitHub OIDC
identity for short-lived publish credentials. Package provenance is enabled by
the workflow and each package's `publishConfig.provenance`.

Consumers can independently verify a downloaded native binary and inspect its
signed SBOM:

```bash
gh attestation verify fict_compiler_napi.node -R fictjs/fict \
  --predicate-type https://slsa.dev/provenance/v1
gh attestation verify fict_compiler_napi.node -R fictjs/fict \
  --predicate-type https://spdx.dev/Document/v2.3 --format json
```

### First publication of a new package

Trusted publishing cannot create a package: npm requires the package to exist
before a trusted publisher can be configured. Bootstrap a new allowlisted
package once with an authenticated maintainer account before pushing the release
tag:

```bash
# npm trust requires npm 11.15 or newer; use the same pinned toolchain as CI.
npm install -g npm@11.18.0

# Build the package and all local workspace dependencies.
pnpm --filter @fictjs/webpack-plugin... build

# Run from the package directory while logged in to npm with 2FA. The one-time
# bootstrap cannot carry CI provenance, so override the manifest setting only
# for this first publish.
cd packages/webpack-plugin
npm publish --access public --provenance=false

# After the package exists, configure the normal tokenless release workflow.
npm trust github @fictjs/webpack-plugin \
  --file release.yml \
  --repo fictjs/fict \
  --allow-publish
```

Return to the repository root and rerun:

```bash
pnpm release:plan --require-existing-packages
```

The public registry may briefly serve a cached `404` after the first publish.
The release planner retries missing packages with cache-busting requests before
classifying them as `new-package`, but the local command above must still pass
before a tag is pushed. If a tag was pushed during that visibility window, wait
until the local plan reports the package as `pending` or `already-published`,
then rerun the failed workflow.

Do not push or move the release tag until the new package is no longer reported
as `new-package` and its trusted publisher is configured.

For the eight native compiler packages, use a successful manual `release.yml`
run whose facade version is **already published**. Do not bootstrap artifacts at
the version of a pending release: those binaries would not be built from the
future tag revision. Download its `fict-native-certification-<sha>` and all eight
`fict-native-package-*` artifacts into one directory, preserving each artifact
subdirectory. The repository command requires an explicit `--certification`
artifact and validates the certification digest, exact
revision, 16 runtime records, eight bundle hashes, size gates, package versions,
and registry state before publishing anything:

```bash
# Dry run first. Use the SHA embedded by that successful manual workflow.
pnpm release:bootstrap-native \
  --artifacts /path/to/native-artifacts \
  --certification /path/to/native-certification.json \
  --expected-revision <40-character-workflow-sha>

# npm trust requires npm >=11.15.0. Log in with a maintainer account and 2FA,
# then explicitly publish missing names and configure release.yml trust.
pnpm release:bootstrap-native \
  --artifacts /path/to/native-artifacts \
  --certification /path/to/native-certification.json \
  --expected-revision <40-character-workflow-sha> \
  --publish
```

Run the publishing command from an interactive terminal. The bootstrap keeps npm's stdin and
stdout attached for each publish/trust mutation so npm can complete WebAuth or an authenticator
OTP challenge; registry reads remain non-interactive and fail closed.

The bootstrap publishes with `--provenance=false` only for names that do not
exist, verifies any safely resumed version against the certified npm integrity,
waits up to ten minutes for npm's new-package security processing and metadata to become visible, and
configures `release.yml` trusted publishing for all eight packages. It
rejects a certification version whose compiler facade is not already on npm,
which prevents bootstrap from consuming the version reserved for a future tag.
Run `pnpm release:plan --require-existing-packages` only after all eight names
are visible. A partial bootstrap is not sufficient to tag a release.
