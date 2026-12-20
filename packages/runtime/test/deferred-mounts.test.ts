import { describe, expect, it } from 'vitest'

import { addEventListener } from '../src/binding'
import { render } from '../src/dom'
import {
  clearRoot,
  createRootContext,
  deferRootRefAssignments,
  destroyRoot,
  flushDeferredMounts,
  flushDeferredRefAssignments,
  flushOnMount,
  getCurrentRoot,
  onMount,
  queueDeferredRefAssignment,
  withRootContext,
  type MountBoundary,
  type RootContext,
} from '../src/lifecycle'

describe('deferred mount ownership', () => {
  it('drops the one-shot render boundary before running deferred mounts', () => {
    const host = document.createElement('div')
    const seen: string[] = []
    let early!: RootContext
    let late!: RootContext
    const stop = render(() => {
      const parent = getCurrentRoot()!
      early = createRootContext(parent)
      withRootContext(early, () =>
        onMount(() => {
          seen.push('early ' + host.textContent)
          late = createRootContext(parent)
          withRootContext(late, () =>
            onMount(() => {
              seen.push('late ' + host.textContent)
            }),
          )
          flushOnMount(late)
        }),
      )
      flushOnMount(early)
      expect(seen).toEqual([])
      return document.createTextNode('committed')
    }, host)
    try {
      expect(seen).toEqual(['early committed', 'late committed'])
      expect(early.mountBoundary?.shouldDefer()).toBe(false)
      expect(late.mountBoundary).toBeUndefined()
    } finally {
      destroyRoot(late)
      destroyRoot(early)
      stop()
    }
  })

  it('keeps the document and namespace inherited at child creation', () => {
    const owner = createRootContext()
    const other = document.implementation.createHTMLDocument()
    const boundary: MountBoundary = { shouldDefer: () => true }
    owner.ownerDocument = other
    owner.renderNamespace = 'svg'
    owner.mountBoundary = boundary
    const early = createRootContext(owner)
    owner.ownerDocument = document
    owner.renderNamespace = 'html'
    delete owner.mountBoundary
    const late = createRootContext(owner)
    try {
      expect(early.parent).toBe(owner)
      expect(early.ownerDocument).toBe(other)
      expect(early.renderNamespace).toBe('svg')
      expect(early.mountBoundary).toBe(boundary)
      expect(late.parent).toBe(owner)
      expect(late.ownerDocument).toBe(document)
      expect(late.renderNamespace).toBe('html')
      expect(late.mountBoundary).toBeUndefined()
    } finally {
      destroyRoot(early)
      destroyRoot(late)
      destroyRoot(owner)
    }
  })

  it('keeps a replacement boundary installed by a render callback', () => {
    const boundary: MountBoundary = { shouldDefer: () => true }
    const host = document.createElement('div')
    const seen: string[] = []
    const stop = render(() => {
      getCurrentRoot()!.mountBoundary = boundary
      onMount(() => {
        seen.push('mounted')
      })
      return document.createTextNode('ready')
    }, host)
    try {
      expect(seen).toEqual([])
      boundary.shouldDefer = () => false
      flushDeferredMounts(boundary)
      expect(seen).toEqual(['mounted'])
    } finally {
      stop()
    }
  })

  it('creates a ref queue on demand and keeps reentrant deferrals separate', () => {
    const root = createRootContext()
    const log: number[] = []
    try {
      deferRootRefAssignments(root)
      expect(Array.isArray(root.deferredRefAssignments)).toBe(false)
      flushDeferredRefAssignments(root)
      withRootContext(root, () => {
        expect(queueDeferredRefAssignment(() => {})).toBe(false)
        deferRootRefAssignments(root)
        expect(
          queueDeferredRefAssignment(() => {
            expect(getCurrentRoot()).toBe(root)
            log.push(1)
            expect(queueDeferredRefAssignment(() => {})).toBe(false)
            deferRootRefAssignments(root)
            expect(
              queueDeferredRefAssignment(() => {
                log.push(3)
              }),
            ).toBe(true)
          }),
        ).toBe(true)
        expect(
          queueDeferredRefAssignment(() => {
            log.push(2)
          }),
        ).toBe(true)
      })
      flushDeferredRefAssignments(root)
      expect(log).toEqual([1, 2])
      flushDeferredRefAssignments(root)
      expect(log).toEqual([1, 2, 3])
    } finally {
      destroyRoot(root)
    }
  })

  it.each([false, true])('cancels pending refs on disposal with queued work = %s', queued => {
    const root = createRootContext()
    deferRootRefAssignments(root)
    let calls = 0
    if (queued)
      withRootContext(root, () =>
        queueDeferredRefAssignment(() => {
          calls++
        }),
      )
    destroyRoot(root)
    expect(root.deferredRefAssignments).toBeUndefined()
    flushDeferredRefAssignments(root)
    expect(calls).toBe(0)
  })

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
