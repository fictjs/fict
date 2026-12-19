import { describe, expect, it } from 'vitest'

import { addEventListener } from '../src/binding'
import {
  clearRoot,
  createRootContext,
  destroyRoot,
  flushDeferredMounts,
  flushOnMount,
  onMount,
  withRootContext,
  type MountBoundary,
} from '../src/lifecycle'

describe('deferred mount ownership', () => {
  it('defers repeatedly without accumulating cleanup callbacks or empty queues', () => {
    let waiting = true
    const boundary: MountBoundary = { shouldDefer: () => waiting }
    const root = createRootContext()
    root.mountBoundary = boundary
    const seen: number[] = []
    try {
      for (let i = 0; i < 100; i++) {
        waiting = true
        withRootContext(root, () =>
          onMount(() => {
            seen.push(i)
          }),
        )
        flushOnMount(root)
        flushOnMount(root)
        expect(boundary.deferred?.size).toBe(1)
        waiting = false
        flushDeferredMounts(boundary)
        expect(root.cleanups).toHaveLength(0)
        expect(boundary.deferred).toBeUndefined()
      }
      expect(seen).toEqual(Array.from({ length: 100 }, (_, i) => i))
    } finally {
      destroyRoot(root)
    }
  })

  it('shares an inherited mount boundary without sharing child listener cleanups', () => {
    let waiting = true
    const boundary: MountBoundary = { shouldDefer: () => waiting }
    const parent = createRootContext()
    parent.mountBoundary = boundary
    const seen: string[] = []
    const children = ['first', 'second'].map(name => {
      const child = createRootContext(parent)
      const button = document.createElement('button')
      document.body.append(button)
      withRootContext(child, () => {
        onMount(() => {
          seen.push('mount ' + name)
        })
        addEventListener(button, 'click', () => seen.push('click ' + name), true)
      })
      flushOnMount(child)
      return { child, button }
    })
    try {
      expect(boundary.deferred?.size).toBe(2)
      destroyRoot(children[0]!.child)
      waiting = false
      flushDeferredMounts(boundary)
      for (const { button } of children) button.click()
      destroyRoot(children[1]!.child)
      for (const { button } of children) button.click()
      expect(seen).toEqual(['mount second', 'click second'])
      expect(parent.cleanups).toHaveLength(0)
    } finally {
      for (const { child, button } of children) {
        destroyRoot(child)
        button.remove()
      }
      destroyRoot(parent)
    }
  })

  it('drops a root queued under nested boundaries on reset or disposal', () => {
    let innerWaiting = true
    const outer: MountBoundary = { shouldDefer: () => true }
    const inner: MountBoundary = { parent: outer, shouldDefer: () => innerWaiting }
    const root = createRootContext()
    root.mountBoundary = inner
    try {
      flushOnMount(root)
      innerWaiting = false
      flushOnMount(root)
      expect(inner.deferred?.has(root)).toBe(true)
      expect(outer.deferred?.has(root)).toBe(true)
      clearRoot(root)
      expect(inner.deferred?.has(root)).toBeFalsy()
      expect(outer.deferred?.has(root)).toBeFalsy()
      flushOnMount(root)
      destroyRoot(root)
      expect(outer.deferred?.has(root)).toBeFalsy()
    } finally {
      destroyRoot(root)
    }
  })

  it('keeps a mount scheduled during a flush for the next pass', () => {
    let waiting = true
    const boundary: MountBoundary = { shouldDefer: () => waiting }
    const first = createRootContext()
    const second = createRootContext()
    first.mountBoundary = second.mountBoundary = boundary
    const seen: string[] = []
    withRootContext(first, () =>
      onMount(() => {
        seen.push('first')
        waiting = true
        flushOnMount(second)
      }),
    )
    withRootContext(second, () =>
      onMount(() => {
        seen.push('second')
      }),
    )
    try {
      flushOnMount(first)
      waiting = false
      flushDeferredMounts(boundary)
      expect(seen).toEqual(['first'])
      waiting = false
      flushDeferredMounts(boundary)
      expect(seen).toEqual(['first', 'second'])
    } finally {
      destroyRoot(first)
      destroyRoot(second)
    }
  })
})
