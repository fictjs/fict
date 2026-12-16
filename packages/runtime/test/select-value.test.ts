import { expect, it, vi } from 'vitest'

import {
  registerSelectDefaultSetter,
  registerSelectValueSetter,
  syncSelectValue,
} from '../src/select-value'

it('defers select lookups and reapplies defaults before live values', () => {
  const select = document.createElement('select')
  select.innerHTML = '<optgroup><option>label</option></optgroup>'
  const label = select.options[0]!.firstChild!
  const parent = vi.spyOn(label, 'parentNode', 'get')
  syncSelectValue(label)
  expect(parent).not.toHaveBeenCalled()

  const writes: string[] = []
  registerSelectDefaultSetter(select, () => writes.push('default'))
  syncSelectValue(label)
  registerSelectValueSetter(select, () => writes.push('value'))
  syncSelectValue(label)
  expect(writes).toEqual(['default', 'default', 'value'])

  const foreignOption = document.createElementNS('http://www.w3.org/2000/svg', 'option')
  select.append(foreignOption)
  syncSelectValue(foreignOption)
  expect(writes).toHaveLength(3)
})
