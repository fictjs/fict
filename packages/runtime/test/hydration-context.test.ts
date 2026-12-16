import { describe, expect, it, vi } from 'vitest'

import { claimText, isHydratingActive, withHydration, withHydrationRange } from '../src/hydration'

describe('nested hydration contexts', () => {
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
