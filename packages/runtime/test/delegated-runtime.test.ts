import { expect, it, vi } from 'vitest'

async function loadRuntime() {
  vi.resetModules()
  return import('../src/binding')
}

it('detaches each document listener even when another runtime clears delegation', async () => {
  const a = await loadRuntime()
  const b = await loadRuntime()
  const doc = document.implementation.createHTMLDocument()
  const node = doc.body.appendChild(doc.createElement('button'))
  const click = vi.fn()
  const focus = vi.fn()
  a.addEventListener(node, 'click', click, true)
  b.addEventListener(node, 'focusin', focus, true)
  const fire = () => {
    node.dispatchEvent(new Event('click', { bubbles: true }))
    node.dispatchEvent(new Event('focusin', { bubbles: true }))
  }
  for (const [index, runtime] of [a, b, a].entries()) {
    runtime.delegateEvents(['click', 'focusin'], doc)
    fire()
    expect(click).toHaveBeenCalledTimes(index + 1)
    expect(focus).toHaveBeenCalledTimes(index + 1)
    runtime.clearDelegatedEvents(doc)
    fire()
    expect(click).toHaveBeenCalledTimes(index + 1)
    expect(focus).toHaveBeenCalledTimes(index + 1)
  }
})
