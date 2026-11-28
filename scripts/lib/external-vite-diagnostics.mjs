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
  window.addEventListener('hashchange',()=>{name=window.location.hash})
  return <div>{name}</div>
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
    const diagnostic = error.errors?.find(entry => entry.id === source) ?? error
    assert.equal(diagnostic.id, source, error.message)
    assert.deepEqual(diagnostic.loc, { file: source, line: 4, column: 39 })
    assert.match(error.message, /view\.tsx:4:\d+/)
    assert.doesNotMatch(error.message, /entry\.ts:4:/)
    assert.match(error.message, /FICT-R005/)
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
}
