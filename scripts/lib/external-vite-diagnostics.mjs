import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export async function exerciseGraphDiagnostics(vite, plugin, root) {
  await mkdir(root, { recursive: true })
  await writeFile(path.join(root, 'index.html'), '<script type="module" src="/entry.ts"></script>')
  await writeFile(path.join(root, 'entry.ts'), "import {View} from './view'; console.log(View)")
  const source = path.join(root, 'view.tsx')
  await writeFile(
    source,
    `import {$state} from 'fict'
export function View() {
  let name=$state('start')
  const names=[]; names.push(name)
  return <button onClick={()=>{name='next'}}>{names.join()}</button>
}`,
  )
  const config = {
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [plugin({})],
    build: { write: false },
  }
  await assert.rejects(vite.build(config), error => {
    const diagnostics = error.errors ?? [error]
    assert.equal(diagnostics.length, 1, error.message)
    const [diagnostic] = diagnostics
    assert.equal(diagnostic.id, source, error.message)
    assert.deepEqual(diagnostic.loc, { file: source, line: 4, column: 18 })
    assert.match(error.message, /view\.tsx:4:\d+/)
    assert.doesNotMatch(error.message, /entry\.ts:4:/)
    assert.match(error.message, /FICT-R006/)
    return true
  })
  await writeFile(
    source,
    `function Panel(props){return <div>{props.action()}</div>}
export function View(){return <Panel action={()=>1}/>}`,
  )
  for (let run = 0; run < 2; run++) {
    const messages = []
    const logger = vite.createLogger('warn')
    logger.warn = message => messages.push(message)
    await vite.build({
      ...config,
      logLevel: 'warn',
      customLogger: logger,
      plugins: [
        plugin({ cache: { enabled: true, persistent: true, dir: path.join(root, 'cache') } }),
      ],
    })
    assert.equal(
      messages.filter(message => message.includes('FICT-X003')).length,
      1,
      messages.join('\n'),
    )
  }
  await exerciseDeclarationChanges(vite, plugin, root)
}

async function exerciseDeclarationChanges(vite, plugin, root) {
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        jsx: 'preserve',
        module: 'ESNext',
        moduleResolution: 'Bundler',
      },
    }),
  )
  const declaration = path.join(root, 'fields.d.ts')
  const array = 'export interface Fields { items: string[]; prefix: string }'
  const custom = 'export interface Fields { items: {map(fn:(x:string)=>any):any}; prefix: string }'
  await writeFile(declaration, array)
  await writeFile(
    path.join(root, 'typed.tsx'),
    `import type {Fields} from './fields'
    export function View(props: Fields) { const prefix = props.prefix
      return <ul>{props.items.map(row => <li key={row}>{prefix}{row}</li>)}</ul> }`,
  )
  const server = await vite.createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    // The declared type only decides about a hint, so ask for an error.
    plugins: [plugin({ warningsAsErrors: ['FICT-R005'] })],
    // This probe requests the typed module explicitly. Vite 7 can register a
    // watcher for a speculative dependency after the server has closed.
    server: { port: 0, host: '127.0.0.1', preTransformRequests: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  try {
    await server.listen()
    await server.transformRequest('/typed.tsx')
    for (const [contents, expected] of [
      [custom, 'FICT-R005'],
      [array, 'accepted'],
    ]) {
      await writeFile(declaration, contents)
      const deadline = Date.now() + 10000
      let actual
      do {
        try {
          await server.transformRequest('/typed.tsx')
          actual = 'accepted'
        } catch (error) {
          if (!error.message.includes('FICT-R005')) throw error
          actual = 'FICT-R005'
        }
        if (actual === expected) break
        await new Promise(resolve => setTimeout(resolve, 25))
      } while (Date.now() < deadline)
      assert.equal(actual, expected, 'declaration-only update on Vite ' + vite.version)
    }
  } finally {
    await server.close()
  }
}
