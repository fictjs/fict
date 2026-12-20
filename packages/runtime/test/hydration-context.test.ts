import { describe, expect, it, vi } from 'vitest'

import {
  __fictEnterHydration,
  __fictExitHydration,
  claims,
  claimText,
  withoutHydrationClaims,
  hydrateRange,
  isHydratingActive,
  withHydration,
  withHydrationRange,
} from '../src/hydration'

describe('nested hydration contexts', () => {
  it('distinguishes initial render depth, active ranges and paused claims', () => {
    const root = document.createElement('div')
    __fictEnterHydration()
    try {
      expect(claims?.hydrating()).toBe(true)
      expect(claims?.active()).toBe(false)
      withHydration(root, () => {
        expect(claims?.active()).toBe(true)
        expect(() =>
          withoutHydrationClaims(() => {
            expect(claims?.active()).toBe(false)
            expect(claims?.hydrating()).toBe(true)
            throw new Error('aborted repair')
          }),
        ).toThrow('aborted repair')
        expect(claims?.active()).toBe(true)
      })
    } finally {
      __fictExitHydration()
    }
    withHydration(root, () => {
      expect(claims?.hydrating()).toBe(false)
      expect(claims?.active()).toBe(true)
    })
    expect(claims?.active()).toBe(false)
  })

  it('reuses the original range after its enclosing hydration frame has exited', () => {
    const host = document.createElement('div')
    const original = document.createTextNode('deferred')
    const end = document.createComment('end')
    host.append(original, end)
    const resume = withHydration(
      document.createElement('section'),
      () => () =>
        hydrateRange(original, end, document, () =>
          claimText('deferred', () => document.createTextNode('fallback')),
        ),
    )
    expect(isHydratingActive()).toBe(false)
    expect(resume()).toBe(original)
    expect(isHydratingActive()).toBe(false)
    expect(host.lastChild).toBe(end)
  })

  it('restores the parent cursor after either rendering or strict range cleanup throws', () => {
    const root = document.createElement('div')
    const original = document.createTextNode('outer')
    root.append(original)
    const nested = document.createElement('div')
    const start = document.createTextNode('unclaimed')
    const end = document.createComment('end')
    nested.append(start, end)
    const issues: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = withHydration(
        root,
        () => {
          expect(() =>
            withHydration(nested, () => {
              throw new Error('render failed')
            }),
          ).toThrow('render failed')
          expect(issues).toEqual([])
          expect(() => withHydrationRange(start, end, document, () => 42)).toThrow(/extra/)
          expect(issues).toEqual(['node_extra'])
          expect(nested.firstChild).toBe(start)
          expect(start.nextSibling).toBe(end)
          expect(isHydratingActive()).toBe(true)
          return claimText('outer', () => document.createTextNode('fallback'))
        },
        { strictHydration: true, onHydrationIssue: issue => issues.push(issue.code) },
      )
      expect(result).toBe(original)
      expect(isHydratingActive()).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })
})
