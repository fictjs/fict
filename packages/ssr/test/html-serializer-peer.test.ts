import { parseHTML } from 'linkedom'
import { expect, it, vi } from 'vitest'

import { serializeHtmlNode } from '../src/html-serializer'

vi.mock('@fictjs/runtime/internal', async importOriginal => {
  const { assertValidDOMAttributeName, assertValidDOMElementName } =
    await importOriginal<typeof import('@fictjs/runtime/internal')>()
  return { assertValidDOMAttributeName, assertValidDOMElementName }
})

it('serializes HTML using only the name validators from the earliest supported runtime', () => {
  const { document } = parseHTML('<html></html>')
  expect(serializeHtmlNode(document.createElement('div'))).toBe('<div></div>')
  expect(serializeHtmlNode(document.createElement('input'))).toBe('<input>')
})
