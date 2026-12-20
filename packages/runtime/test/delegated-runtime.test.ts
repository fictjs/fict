import { expect, it, vi } from 'vitest'

async function loadRuntime() {
  vi.resetModules()
  return import('../src/internal')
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

it('flushes the binding runtime before bubbling through a foreign document listener', async () => {
  const dispatcher = await loadRuntime()
  const binding = await loadRuntime()
  const { signal, batch } = await import('../src/signal')
  const doc = document.implementation.createHTMLDocument()
  const outer = doc.body.appendChild(doc.createElement('div'))
  const button = outer.appendChild(doc.createElement('button'))
  const count = signal(0)
  const stop = binding.bindProperty(button, 'textContent', () => String(count()))
  const values: string[] = []
  dispatcher.addEventListener(outer, 'click', () => values.push(button.textContent!), true)
  binding.addEventListener(
    button,
    'click',
    () => {
      count(count() + 1)
      values.push(button.textContent!)
    },
    true,
  )
  const click = () => button.dispatchEvent(new Event('click', { bubbles: true }))
  try {
    click()
    expect(values).toEqual(['0', '1'])
    values.length = 0
    batch(() => {
      click()
      expect(values).toEqual(['1', '1'])
    })
    expect(button.textContent).toBe('2')
    const detached = new Event('click')
    const read = vi.fn(() => button)
    Object.defineProperty(detached, 'currentTarget', { get: read })
    const invoke = (button as HTMLButtonElement & { $$click: EventListener }).$$click
    invoke(detached)
    expect(read).not.toHaveBeenCalled()
    expect(button.textContent).toBe('2')
  } finally {
    stop()
    dispatcher.clearDelegatedEvents(doc)
  }
})
