import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HydrationIssue } from '../src/internal'

const mismatch = '[fict/hydration] Hydrated text content does not match client output.'

describe.each(['development', 'production'])('DOM diagnostics in %s', mode => {
  let runtime: typeof import('../src/index')
  let internal: typeof import('../src/internal')
  let container: HTMLElement

  // The runtime reads the environment once when the modules load.
  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', mode)
    vi.resetModules()
    runtime = await import('../src/index')
    internal = await import('../src/internal')
  })

  afterAll(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    container.remove()
    vi.restoreAllMocks()
  })

  function expectDiagnostic(message: string) {
    if (mode === 'production') {
      expect(console.warn).not.toHaveBeenCalled()
    } else {
      expect(console.warn).toHaveBeenCalledTimes(1)
      expect(console.warn).toHaveBeenCalledWith(message)
    }
  }

  it('repairs a text mismatch without an issue handler', () => {
    container.innerHTML = 'server'
    const teardown = internal.hydrateComponent(() => runtime.createElement('client'), container)
    try {
      expect(container.textContent).toBe('client')
      expectDiagnostic(mismatch)
    } finally {
      teardown()
    }
  })

  it('reports and rejects a strict hydration mismatch before patching the DOM', () => {
    container.innerHTML = 'server'
    const issues: HydrationIssue[] = []
    expect(() =>
      internal.hydrateComponent(() => runtime.createElement('client'), container, {
        strictHydration: true,
        onHydrationIssue: issue => issues.push(issue),
      }),
    ).toThrow(mismatch)

    expect(container.textContent).toBe('server')
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'text_mismatch', expected: 'client', actual: 'server' }),
    )
    expectDiagnostic(mismatch)
  })

  it('still assigns refs outside a root', () => {
    const ref = { current: null as Element | null }
    const element = runtime.createElement({ type: 'div', props: { ref }, key: undefined })
    expect(ref.current).toBe(element)
    expectDiagnostic('rootless ref')
  })

  it('returns both HTML roots', () => {
    const node = internal.template('<div>First</div><div>Second</div>')()
    expect(node).toBeInstanceOf(DocumentFragment)
    expect(Array.from(node.childNodes, item => item.textContent)).toEqual(['First', 'Second'])
    expectDiagnostic('[fict] Multi-root template.')
  })

  it('returns both SVG roots', () => {
    const node = internal.template(
      '<circle cx="10" cy="10" r="5"/><circle cx="20" cy="20" r="5"/>',
      false,
      true,
    )()
    expect(node).toBeInstanceOf(DocumentFragment)
    expect(Array.from(node.childNodes, item => item.nodeName.toLowerCase())).toEqual([
      'circle',
      'circle',
    ])
    expectDiagnostic('[fict] Multi-root SVG template.')
  })

  it('returns both MathML roots', () => {
    const node = internal.template('<mi>x</mi><mo>+</mo>', false, false, true)()
    expect(node).toBeInstanceOf(DocumentFragment)
    expect(Array.from(node.childNodes, item => item.nodeName.toLowerCase())).toEqual(['mi', 'mo'])
    expectDiagnostic('[fict] Multi-root MathML template.')
  })

  it('does not warn for single-root templates', () => {
    internal.template('<div><span>Nested</span></div>')()
    expect(console.warn).not.toHaveBeenCalled()
  })
})
