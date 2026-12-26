#!/usr/bin/env node
import { createRequire } from 'node:module'

import semver from 'semver'

// Resolve the same planner and workspace reader as the installed Changesets CLI.
const require = createRequire(import.meta.url)
const fromCli = createRequire(require.resolve('@changesets/cli'))
const cwd = process.cwd()
const pre = await fromCli('@changesets/pre').readPreState(cwd)

if (pre?.mode === 'pre') {
  const assemble = fromCli('@changesets/assemble-release-plan').default
  const packages = await fromCli('@manypkg/get-packages').getPackages(cwd)
  const config = await fromCli('@changesets/config').read(cwd, packages)
  const changesets = await fromCli('@changesets/read').default(cwd)

  // Peer ranges are checked before fixed groups converge. A temporary prerelease
  // outside a peer range can promote a dependent, even when the final version fits.
  // Compare only the changesets still pending in this candidate.
  const candidate = assemble(changesets, packages, config, pre)
  const stable = assemble(candidate.changesets, packages, config)
  const planned = new Map(stable.releases.map(pkg => [pkg.name, pkg.newVersion]))
  const published = new Set(
    packages.packages.filter(pkg => !pkg.packageJson.private).map(pkg => pkg.packageJson.name),
  )
  const unexpected = []
  for (const { name, oldVersion, newVersion } of candidate.releases) {
    const expected = planned.get(name) ?? oldVersion
    if (published.has(name) && semver.major(newVersion) > semver.major(expected)) {
      unexpected.push(`${name}: ${expected} -> ${newVersion}`)
    }
  }
  if (unexpected.length) {
    console.error('Prerelease planning introduced unexpected major versions (regular -> candidate)')
    for (const message of unexpected) console.error(`- ${message}`)
    console.error(
      'Review peer ranges and major Changesets before versioning. See .github/RELEASE.md.',
    )
    process.exitCode = 1
  }
}
