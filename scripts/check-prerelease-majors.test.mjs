import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const script = fileURLToPath(new URL('./check-prerelease-majors.mjs', import.meta.url))

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'fict-release-majors-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (file, value) => {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const version = '0.38.0'
  const runtime = '@fictjs/runtime'
  const peers = {
    fict: { '@fictjs/ssr': 'workspace:>=0.38.0' },
    [runtime]: {},
    '@fictjs/ssr': { [runtime]: 'workspace:^0.38.0' },
    '@fictjs/testing-library': { [runtime]: '>=0.3.0 || ^1.0.0-0' },
  }
  write('package.json', { name: 'fixture', private: true, workspaces: ['packages/*'] })
  for (const [name, peerDependencies] of Object.entries(peers)) {
    write(`packages/${name.split('/').at(-1)}/package.json`, { name, version, peerDependencies })
  }
  write('.changeset/config.json', {
    fixed: [['fict', runtime]],
    ___experimentalUnsafeOptions_WILL_CHANGE_IN_PATCH: {
      onlyUpdatePeerDependentsWhenOutOfRange: true,
    },
  })
  write('.changeset/minor.md', "---\n'@fictjs/runtime': minor\n---\n\nAdd a runtime feature.\n")
  const pre = (mode, changesets = []) =>
    write('.changeset/pre.json', {
      mode,
      tag: 'rc',
      initialVersions: Object.fromEntries(Object.keys(peers).map(name => [name, version])),
      changesets,
    })
  const check = () => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' })
  return { write, pre, check }
}

test('checks the candidate before Changesets writes package manifests', () => {
  assert.match(
    root.scripts.version,
    /^node scripts\/check-prerelease-majors\.mjs && changeset version\b/,
  )
})

test('rejects an unplanned Core major caused by a prerelease peer', t => {
  const { pre, check } = fixture(t)
  pre('pre')
  const result = check()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /fict: 0\.39\.0 -> 1\.0\.0-rc\.0/)
})

test('keeps independent packages at their planned major when Core moves to 1.0', t => {
  const { write, pre, check } = fixture(t)
  pre('pre')
  write('.changeset/major.md', "---\n'fict': major\n---\n\nStart Core 1.0.\n")
  const result = check()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /@fictjs\/testing-library: 0\.38\.0 -> 1\.0\.0-rc\.0/)
  assert.doesNotMatch(result.stderr, /\bfict: /)

  write(
    '.changeset/major.md',
    "---\n'fict': major\n'@fictjs/runtime': major\n---\n\nStart Core 1.0.\n",
  )
  const approved = check()
  assert.equal(approved.status, 0, approved.stderr)
})

test('skips regular versions, promotions and changesets already consumed by a candidate', t => {
  const { pre, check } = fixture(t)
  assert.equal(check().status, 0)
  pre('exit')
  assert.equal(check().status, 0)
  pre('pre', ['minor'])
  assert.equal(check().status, 0)
})
