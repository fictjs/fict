import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const authorCommit = '79e1759168c0c3337972628805d987ad6958e3ce'
export const authorRepository = 'https://github.com/marmelab/fict-exploration.git'

export function candidateRevision(directory, archiveRevision = process.env.GITHUB_SHA) {
  if (existsSync(path.join(directory, '.git'))) {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
    }).trim()
  }
  assert.ok(
    /^[a-f0-9]{40}$/.test(archiveRevision ?? ''),
    'The archive checkout needs its source commit in GITHUB_SHA',
  )
  return archiveRevision
}

export async function checkoutAdmin(temporary, destination, checkout) {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 })
  const repository = checkout ?? path.join(temporary, 'upstream')
  if (!checkout) {
    await mkdir(repository)
    git(repository, 'init', '--quiet')
    git(repository, 'fetch', '--quiet', '--depth=1', authorRepository, authorCommit)
  }
  assert.equal(
    git(repository, 'rev-parse', authorCommit + '^{commit}')
      .toString()
      .trim(),
    authorCommit,
  )
  const files = git(
    repository,
    'ls-tree',
    '-rz',
    '--name-only',
    authorCommit,
    '--',
    'admin/src',
    'admin/public',
    'admin/tsconfig.json',
    'admin/index.html',
    'admin/vite.config.ts',
  )
    .toString()
    .split('\0')
    .filter(Boolean)
  assert.ok(files.includes('admin/src/admin/Show.tsx'))
  for (const source of files) {
    const output = path.join(destination, source.slice('admin/'.length))
    await mkdir(path.dirname(output), { recursive: true })
    await writeFile(output, git(repository, 'show', authorCommit + ':' + source))
  }
}

export async function removeWorkarounds(directory) {
  async function edit(file, transform) {
    const name = path.join(directory, 'src/admin', file + '.tsx')
    const source = await readFile(name, 'utf8')
    const result = transform(source)
    assert.notEqual(result, source, file)
    await writeFile(name, result)
  }
  await edit('Admin', s =>
    s
      .replace('$store, ErrorBoundary', '$state, ErrorBoundary')
      .replace(
        /\/\/ For an async error[\s\S]*?\/\/ A separate component/,
        `function ErrorFallback(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return <div class="error">{message}</div>;
}

// A separate component`,
      )
      .replaceAll('fallback={errorFallback}', 'fallback={ErrorFallback}')
      .replace(
        /  \/\/ The hash is written[\s\S]*?const router = \$store\(\{ hash: window.location.hash \}\);/,
        '  let hash = $state(window.location.hash);',
      )
      .replaceAll('router.hash', 'hash'),
  )
  await edit('List', s =>
    s
      .replace(
        /const resourceName = \{ resource: resource.name \};\s*const record = getList.read\(resourceName\)/,
        'const record = getList.read({resource: resource.name})',
      )
      .replace(
        /  const fields = resource\.listFields \|\| \[\];\s*const name = resource\.name;\s*const showFields = resource\.showFields;/,
        '',
      )
      .replaceAll('fields.map(', '(resource.listFields || []).map(')
      .replaceAll('{name}', '{resource.name}')
      .replace('{showFields &&', '{resource.showFields &&'),
  )
  await edit('Show', s =>
    s
      .replace(/\/\/ The field list[\s\S]*?\nexport function Show/, 'export function Show')
      .replace(
        /const readParam = \{ resource: resource.name, id \};\s*const record = getOne.read\(readParam\)/,
        'const record = getOne.read({resource: resource.name, id})',
      )
      .replace('cellValue(data, f.source)', 'String(data[f.source] ?? "")'),
  )
}
