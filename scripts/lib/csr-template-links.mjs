import assert from 'node:assert/strict'
import { realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'

// Keep the caller byte-identical across builds. Both versions of the
// producer have the same public reactive metadata.
export async function verifyTemplateLinks({ vite, fict, root, nativeCompilerPath, browser }) {
  const directory = await realpath(root)
  const input = path.join(directory, 'linked.tsx')
  const component = path.join(directory, 'label.tsx')
  const caller = `
    import { render as mount } from 'fict'
    import Label from './label'
    export type Name = string
    window.stopApp = mount(() => <Label/>, document.body)
  `
  const direct = `export default function Label() { return <button>direct</button> }`
  const nested = `
    function Body() { return <button>nested</button> }
    export default function Label() { return <Body/> }
  `
  await writeFile(input, caller)
  const cache = { persistent: true, dir: path.join(root, 'link-cache') }
  async function check(source, expected, linked, override) {
    await writeFile(component, source)
    let transformed
    const result = await vite.build({
      root,
      configFile: false,
      logLevel: 'error',
      plugins: [
        fict({ nativeCompilerPath, cache, strictGuarantee: true, useTypeScriptProject: false }),
        {
          name: 'check-template-links',
          enforce: 'post',
          transform(code, id) {
            if (id === vite.normalizePath(input)) transformed = code
            if (id === vite.normalizePath(component) && override)
              return { code: override, map: null }
          },
        },
      ],
      build: { write: false, rollupOptions: { input } },
    })
    assert.ok(transformed)
    assert.equal(transformed.includes('__fictRenderTemplate'), linked, transformed)
    const chunks = result.output.filter(asset => asset.type === 'chunk')
    assert.equal(chunks.length, 1)
    const page = await browser.newPage()
    try {
      await page.setContent('<html><body></body></html>')
      await page.addScriptTag({ type: 'module', content: chunks[0].code })
      assert.equal(await page.locator('button').textContent({ timeout: 5000 }), expected)
      await page.evaluate(() => window.stopApp())
      assert.equal(await page.locator('button').count(), 0)
    } finally {
      await page.close()
    }
  }
  await check(direct, 'direct', true)
  await check(direct, 'direct', true)
  // Erased declarations do not create a runtime cycle. The same source
  // specifier can also have a value edge, which must still be honored.
  const types = "import type {Name} from './linked'; export type {Name} from './linked'; "
  await check(types + direct, 'direct', true)
  await check(types + "import './linked'; " + direct, 'direct', false)
  await check("import './linked'; " + direct, 'direct', false)
  // A cached caller must also distinguish a direct template from an
  // exported component returning a private child, in either direction.
  await check(nested, 'nested', true)
  await check(direct, 'direct', true)
  await check(nested.replace('<Body/>', '<Body key="named"/>'), 'nested', false)
  // A later transform replaces the export, even on a compiler cache hit.
  await check(
    direct,
    'late',
    false,
    `export default function Label() {
    return { type: 'button', props: { children: 'late' } }
  }`,
  )
  await check(direct, 'direct', true)
}
