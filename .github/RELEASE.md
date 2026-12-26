# Release Process

Merging to `main` runs [CI](workflows/ci.yml). A maintainer prepares the
version changes. Only a `v*` tag push can publish through the
[Release workflow](workflows/release.yml). A manual dispatch verifies the
checkout and certifies native packages without publishing them.

## Prepare the versions

Run `pnpm changeset` for each user-facing change and include the resulting file
in the pull request. On the release branch, check the proposed versions with
`pnpm exec changeset status` **before** applying them. The fixed Core group
includes the compiler and all eight native packages. Satellites have independent
versions, though a peer dependency can still cause a major bump in a dependent.

For Core 1.0, check that the proposal contains `@fictjs/compiler@1.0.0`.
If it still targets a 0.x minor, prepare and review a major Changeset for
both `fict` and `@fictjs/runtime` describing the stability commitment and
migration. Changesets checks peers before it aligns the fixed group. Naming
only `fict` can temporarily put the runtime on a 0.x prerelease and trigger
an unintended major for `@fictjs/testing-library`. Review each Satellite on
its own release schedule. A tag cannot change versions in the manifests.

- To start a candidate train, run `pnpm exec changeset pre enter rc` **before**
  consuming the pending Changesets. Keep `.changeset/pre.json` and the pending
  Changesets in the candidate commit.
- To prepare another candidate, add its Changesets in the active train.
- To promote the tested candidate, start from that train's committed state and
  run `pnpm exec changeset pre exit`.

Run `pnpm exec changeset status` again after entering prerelease mode and
before each candidate. Compare the versions with the regular proposal.
`pnpm run version` stops before writing if the candidate adds an unplanned
major for a public package. Review the indicated Changesets and peer ranges,
then rerun the checks. An unchanged Satellite can stay on its published
version if its peers support the candidate.

For each step, run the repository script with the explicit `run` keyword.

```bash
pnpm run version
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm release:preflight
```

The script updates versions, changelogs, the lockfile, compiler capability
bindings and release identities used for corpus replay. It runs the frozen
Rust corpus and native runtime and semantic oracles. Preserve historical
source revisions, audit digests and expected outputs. Review the
[release checklist](../docs/release-policy.md) and commit the complete result.

## Verify the release commit

Use the exact compiler version as the tag, including the prerelease suffix.
Check the intended version and all pending Satellite versions. For example,
the first Core 1.0 candidate uses `v1.0.0-rc.0` and its stable release uses
`v1.0.0`. Run these commands in a Bash session from the clean release commit.

```bash
set -eu
revision=$(git rev-parse --verify HEAD)
tag=$(node -p "'v' + require('./packages/compiler/package.json').version")
pnpm release:plan --offline --tag "$tag"
FICT_COMPILER_BUILD_REVISION="$revision" pnpm release:verify:clean
test "$(git rev-parse HEAD)" = "$revision"
pnpm release:plan --tag "$tag" --require-existing-packages
```

`release:verify:clean` refuses tracked or untracked changes, creates a detached
temporary worktree at `HEAD`, installs the frozen lockfile, and runs the complete
`release:verify` gate there. That gate includes Rust formatting, Clippy, tests
and boundary checks, the SSR matrix, browser E2E, repository regression tests and consumer checks
for the actual package tarballs in Node ESM, generic ESM targets shadowed by
`node` conditions, CJS, and TypeScript projects.
The checkout shares pnpm's download store and isolates `node_modules`,
build output and Turbo output. The temporary checkout is removed on completion.
The inner gate runs with `CI=true`, so Playwright
starts fresh fixture servers instead of reusing local listeners, forbids focused
tests, and uses the same retry and worker behavior as CI.

Manual dispatches and tag pushes both run the clean gate on Ubuntu 24.04 with Chromium.
The tag publisher requires this job and the native certification job to pass.

Do not export `FICT_STRICT_GUARANTEE` around either verification command. The
root release scripts scope it to the compiler contract, build, and bundler gates
so behavior-first test suites keep their documented non-strict configuration.

## Tag the verified commit

After the release commit is on the remote release branch and CI is green,
confirm that the branch still points at the verified revision. Continue in
the same shell. If the revision has changed, repeat verification. Never move
an existing release tag.

```bash
branch=$(git branch --show-current)
test -n "$branch"
git fetch origin "refs/heads/$branch"
test "$(git rev-parse FETCH_HEAD)" = "$revision"
test "$(git rev-parse HEAD)" = "$revision"
git tag "$tag" "$revision"
git push origin "refs/tags/$tag"
```

Candidate and stable tags require the same clean verification and native
certification. All pending packages must use the selected channel. Stable
companions already available on npm can be reused. Candidates go to npm
`next` and a GitHub prerelease. Stable releases go to `latest`. The workflow
attaches the native certification, final npm plan and checksummed artifact
manifest to the GitHub Release after registry visibility is confirmed.

## Validate a public release candidate

Prerelease versions use the stricter schema-v2 candidate profile. Before a
candidate can be called externally validated, the independent project must pin
the exact Core prerelease, pin one exact SSR version, and resolve the Ubuntu x64
GNU native compiler package from npm. Its default-branch workflow must perform a
frozen install and run all of `verify:compiler`, `typecheck`, `build`,
`test:unit`, `test:e2e`, `test:ssr`, and `test:hmr`.

Use a project-local pnpm lockfile (lockfile version 9). The collector checks
the project importer, the compiler's native dependency and each package's npm
integrity. In every Ubuntu job that contributes checks, use an unconditional
`run: pnpm --dir apps/v4 install --ignore-workspace --frozen-lockfile` step
before the checks. Use the actual project directory in place of `apps/v4`.
Run each check directly, for example `run: pnpm --dir apps/v4 test:hmr`.
The collector recognizes explicit pnpm invocations and excludes conditional or
non-blocking steps. Review the job logs to confirm what the scripts exercised.

Record the verified run with the collector. This example assumes `fictjs/shadcn`.

```bash
pnpm release:evidence:consumer \
  --version 1.0.0-rc.0 \
  --repository fictjs/shadcn \
  --commit "${CONSUMER_COMMIT:?Set the full consumer commit SHA}" \
  --workflow .github/workflows/ci.yml \
  --project apps/v4
```

Commit `compiler-candidate-coverage.json` at the consumer project's root.
Paths in this schema 1 file are relative to that directory. For example, with
`--project apps/v4`, list `src/App.tsx` to bind `apps/v4/src/App.tsx` at the
specified commit. The collector adds the project prefix once.

Provide a non-empty array of paths for every required key in `features`
(`customHooks`, `collections`, `propsDestructuring`, `wrapperRegistry`,
`keyedLists`, `ssrResume`, `sourceMaps`, and `hmr`) and `validations`
(`unit`, `browserE2E`, `ssrHydration`, and `devHmr`). The collector fetches every
referenced file at the exact consumer commit and binds its digest. Local
tarball tests can start before publication. The external record requires npm
integrity for the published packages and a CI run after publication.

The [Rust-only transition](../docs/adr/0003-retire-babel-preset.md) is complete.
Keep its historical rollout, review and certification records intact. The
current release uses the [native certification](#native-compiler-release-unit)
for its own revision. A local smoke test cannot replace that certification.

For an emergency reversal, follow the [compiler rollback runbook](../docs/operations/runbooks/compiler-backend-rollback.md).
Roll back the complete build, purge derived caches and preserve the failing
artifact.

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
`new-package` states, and runs twice in the publishing job. The second check refreshes registry
state after the native artifact preflight.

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

Only bootstrap a name the plan reports as `new-package`. npm requires the
package to exist before a trusted publisher can be configured. For a new
non-native package, set `NEW_PACKAGE_DIR` to its directory from the repository
root. Build and pack with pnpm so workspace ranges resolve to published
versions. Check the tarball manifest before using an authenticated maintainer
account to publish it.

```bash
set -eu
test "$(npm --version)" = 11.18.0
package=$(node -p "require('./' + process.argv[1] + '/package.json').name" "${NEW_PACKAGE_DIR:?Set the package directory}")
pnpm --filter "$package..." build
output=$(mktemp -d)
pnpm --dir "$NEW_PACKAGE_DIR" pack --pack-destination "$output"
tar -xOf "$output"/*.tgz package/package.json
```

The one-time bootstrap cannot carry CI provenance. Use the override only
for this first publish, then configure the normal tokenless workflow.

```bash
npm publish "$output"/*.tgz --access public --provenance=false

# After the package exists, configure the normal tokenless release workflow.
npm trust github "$package" \
  --file release.yml \
  --repo fictjs/fict \
  --allow-publish
```

Check the plan again from the repository root.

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
  --expected-revision "${WORKFLOW_SHA:?Set the full workflow commit SHA}"

# npm trust requires npm >=11.15.0. Log in with a maintainer account and 2FA,
# then explicitly publish missing names and configure release.yml trust.
pnpm release:bootstrap-native \
  --artifacts /path/to/native-artifacts \
  --certification /path/to/native-certification.json \
  --expected-revision "${WORKFLOW_SHA:?Set the full workflow commit SHA}" \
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
