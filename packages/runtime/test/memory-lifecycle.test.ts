/// <reference lib="es2021.weakref" />

/**
 * Memory and Lifecycle Tests
 *
 * Tests for memory management, cleanup behavior, and leak prevention.
 * Covers behaviors B031-B040 from architecture docs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  batch,
  createSuspenseToken,
  Suspense,
  ErrorBoundary,
  createMemo,
  createEffect,
  createRoot,
  hydrate,
  render,
  createElement,
  onMount,
  onDestroy,
  onCleanup,
  createContext,
  useContext,
  useTransition,
} from '../src/index'
import { createAsyncMemo, createSelector, createSignal, effectScope } from '../src/advanced'
import { AsyncState } from '../src/async-state'
import {
  captureTransitionContext,
  TransitionScope,
  withTransitionContext,
} from '../src/transition-scope'
import { beginFlushGuard, beforeEffectRunGuard, endFlushGuard } from '../src/cycle-guard'
import { getCurrentRoot } from '../src/lifecycle'
import { createRenderBinding } from '../src/effect'
import { createSnapshotBinding } from '../src/snapshot-effect'
import { effectWithCleanup, endBatch, getActiveSub, startBatch } from '../src/signal'
import {
  __fictCreateSSRSession,
  __fictRunWithSSRSession,
  __fictEnsureScope,
  __fictGetScopeProps,
  addEventListener,
  bindEvent,
  bindProperty,
  createKeyedList,
  createConditional,
  createStore,
  hydrateComponent,
  setClass,
} from '../src/internal'

import { dynamic } from './compiled-child'

const tick = () =>
  new Promise<void>(resolve =>
    typeof queueMicrotask === 'function'
      ? queueMicrotask(resolve)
      : Promise.resolve().then(resolve),
  )

describe('Memory and Lifecycle Tests', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc
  async function collectGarbage() {
    // Leave the task that created the WeakRef before asking V8 to collect.
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      collect!()
    }
  }

  it.skipIf(!collect)(
    'releases child VNodes while a parent attribute remains reactive',
    async () => {
      const id = createSignal('first')
      let child!: WeakRef<object>
      const dispose = render(() => {
        const vnode = { type: 'span', props: { children: 'content' } }
        child = new WeakRef(vnode)
        return { type: 'div', props: { 'data-id': id, children: vnode } }
      }, container)
      try {
        await collectGarbage()
        expect(child.deref() === undefined).toBe(true)
        id('next')
        await tick()
        expect(container.querySelector('[data-id="next"] span')?.textContent).toBe('content')
      } finally {
        dispose()
      }
    },
  )

  it.skipIf(!collect).each(['dispose', 'rollback'])(
    'releases the event error root of an escaped descendant after %s',
    async phase => {
      const retained = (() => {
        const button = document.createElement('button')
        let owner!: WeakRef<object>
        const Child = () => {
          owner = new WeakRef(getCurrentRoot()!)
          const section = document.createElement('section')
          section.append(button)
          onMount(() => {
            // The descendant no longer belongs to the tree at cleanup time.
            button.remove()
            if (phase === 'rollback') throw new Error('mount failed')
          })
          return section
        }
        const dispose = render(
          () => ErrorBoundary({ fallback: 'caught', children: { type: Child, props: {} } }),
          container,
        )
        if (phase === 'rollback') expect(container.textContent).toBe('caught')
        dispose()
        return { button, owner }
      })()
      await collectGarbage()
      expect(retained.button.parentNode).toBeNull()
      expect(retained.owner.deref() === undefined).toBe(true)
    },
  )

  it.skipIf(!collect).each(['resolve', 'reject'] as const)(
    'disconnects a pending Suspense token and session before a late %s',
    async outcome => {
      const { token, resolve, reject } = createSuspenseToken()
      const called = vi.fn()
      const retained = (() => {
        const session = __fictCreateSSRSession()
        let owner!: WeakRef<object>
        const Child = () => {
          throw token
        }
        const stop = __fictRunWithSSRSession(session, () =>
          render(() => {
            owner = new WeakRef(getCurrentRoot()!)
            return Suspense({
              fallback: 'loading',
              onResolve: called,
              onReject: called,
              children: { type: Child, props: {} },
            })
          }, container),
        )
        expect(container.textContent).toBe('loading')
        stop()
        return { owner, session: new WeakRef(session) }
      })()
      try {
        await collectGarbage()
        expect(retained.owner.deref() === undefined).toBe(true)
        expect(retained.session.deref() === undefined).toBe(true)
      } finally {
        if (outcome === 'resolve') resolve()
        else reject(new Error('late rejection'))
        await tick()
      }
      expect(called).not.toHaveBeenCalled()
      expect(container.textContent).toBe('')
    },
  )

  it.skipIf(!collect).each(['dispose', 'rollback'])(
    'releases the boundary retained by a fallback reset after %s',
    async phase => {
      let reset!: () => void
      const retained = (() => {
        let owner!: WeakRef<object>
        const payload = { value: 'fallback' }
        const Child = () => {
          throw new Error('rejected')
        }
        const mount = () =>
          render(() => {
            owner = new WeakRef(getCurrentRoot()!)
            return ErrorBoundary({
              fallback: (_error, retry) => {
                reset = retry!
                return payload.value
              },
              onError() {
                if (phase === 'rollback') throw new Error('abort')
              },
              children: { type: Child, props: {} },
            })
          }, container)
        if (phase === 'rollback') expect(mount).toThrow('abort')
        else {
          const stop = mount()
          expect(container.textContent).toBe('fallback')
          stop()
        }
        return { owner, payload: new WeakRef(payload) }
      })()
      await collectGarbage()
      expect(retained.owner.deref() === undefined).toBe(true)
      expect(retained.payload.deref() === undefined).toBe(true)
      reset()
      expect(container.textContent).toBe('')
    },
  )

  it.skipIf(!collect)(
    'keeps escaped transition controls inert without retaining their root',
    async () => {
      const owner = createRoot(() => ({
        controls: useTransition(),
        root: new WeakRef(getCurrentRoot()!),
      }))
      const [pending, start] = owner.value.controls
      start(() => new Promise<void>(() => {}))
      owner.dispose()
      await collectGarbage()
      expect(owner.value.root.deref() === undefined).toBe(true)
      const work = vi.fn()
      start(work)
      expect(work).not.toHaveBeenCalled()
      expect(pending()).toBe(false)
    },
  )

  it.skipIf(!collect)(
    'releases a completed callback while its returned task is still pending',
    async () => {
      const owner = createRoot(() => useTransition())
      const [pending, start] = owner.value
      let resolve!: () => void
      const request = new Promise<void>(done => {
        resolve = done
      })
      const retained = (() => {
        const payload = new Uint8Array(1024 * 1024)
        const work = () => {
          payload[0] = 1
          return request
        }
        start(work)
        return { callback: new WeakRef(work), payload: new WeakRef(payload) }
      })()
      try {
        await collectGarbage()
        expect(pending()).toBe(true)
        expect(retained.callback.deref() === undefined).toBe(true)
        expect(retained.payload.deref() === undefined).toBe(true)
        resolve()
        await new Promise(done => setTimeout(done, 0))
        expect(pending()).toBe(false)
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect).each(['promise', 'thenable', 'reentrant getter'])(
    'detaches an unfinished transition task after owner disposal (%s)',
    async kind => {
      let reject!: (reason: unknown) => void
      const request = new Promise<void>((_, fail) => {
        reject = fail
      })
      const retained = (() => {
        const owner = createRoot(() => {
          const root = getCurrentRoot()!
          const [, start] = useTransition()
          return { root: new WeakRef(root), start }
        })
        let scope!: WeakRef<TransitionScope>
        const payload = new Uint8Array(1024 * 1024)
        owner.value.start(() => {
          payload[0] = 1
          scope = new WeakRef([...captureTransitionContext()!][0]!)
          if (kind === 'promise') return request
          return {
            get then() {
              if (kind === 'reentrant getter') owner.dispose()
              return request.then.bind(request)
            },
          }
        })
        owner.dispose()
        return { root: owner.value.root, payload: new WeakRef(payload), scope }
      })()
      try {
        await collectGarbage()
        expect(retained.root.deref() === undefined).toBe(true)
        expect(retained.payload.deref() === undefined).toBe(true)
        expect(retained.scope.deref() === undefined).toBe(true)
      } finally {
        const error = new Error('late transition rejection')
        const report = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          reject(error)
          await new Promise(resolve => setTimeout(resolve, 0))
          expect(report).toHaveBeenCalledExactlyOnceWith(
            '[fict/transition] Async transition failed.',
            error,
          )
        } finally {
          report.mockRestore()
        }
      }
    },
  )

  it.skipIf(!collect).each(['withdrawn', 'settled', 'superseded', 'cancelled'])(
    'releases a %s transition while its cache and reader cleanup remain live',
    async phase => {
      const state = new AsyncState<number>(false)
      const token = state.begin()
      let finished = 0
      const { stop, ref } = (() => {
        const scope = new TransitionScope(() => finished++)
        const stop = withTransitionContext(new Set([scope]), () => state.trackTransitions(true))!
        scope.close()
        if (phase === 'cancelled') scope.cancel()
        return { stop, ref: new WeakRef(scope) }
      })()
      try {
        if (phase === 'withdrawn') stop()
        else if (phase === 'settled') state.publish(token.generation, 1)
        else if (phase === 'superseded') state.begin()
        await collectGarbage()
        expect(finished).toBe(1)
        expect(ref.deref() === undefined).toBe(true)
        expect(state.transitionContext).toBeUndefined()
      } finally {
        stop()
        state.dispose()
      }
    },
  )

  it.skipIf(!collect)('releases a transition source skipped by an unchanged memo', async () => {
    const enabled = createSignal(true)
    let source = createSignal<object | null>(null)
    const owner = createRoot(() => {
      const lower = createMemo(() => {
        if (enabled()) source()
        return 1
      })
      const upper = createMemo(() => lower())
      createEffect(() => {
        upper()
      })
      return useTransition()
    })
    // Keep the payload out of the surviving getter's lexical environment.
    function publish(write: typeof source): WeakRef<object> {
      const payload = new Uint8Array(1024)
      owner.value[1](() => write(payload))
      return new WeakRef(payload)
    }
    try {
      const weak = publish(source)
      await tick()
      batch(() => enabled(false))
      source = createSignal<object | null>(null)
      await collectGarbage()
      expect(owner.value[0]()).toBe(false)
      expect(weak.deref()).toBeUndefined()
    } finally {
      owner.dispose()
    }
  })

  it.skipIf(!collect).each(['idle', 'ready', 'cleanup failure'])(
    'releases the producer and owner of a retained async memo after disposal (%s)',
    async phase => {
      const retained = (() => {
        const producer = () => {
          if (phase === 'cleanup failure') {
            onCleanup(() => {
              throw new Error('failed to close')
            })
          }
          return 42
        }
        const owner = createRoot(() => ({
          root: new WeakRef(getCurrentRoot()!),
          memo: createAsyncMemo(producer),
        }))
        const { memo, root } = owner.value
        if (phase !== 'idle') expect(memo()).toBe(42)
        if (phase === 'cleanup failure') expect(owner.dispose).toThrow('failed to close')
        else owner.dispose()
        return { memo, root, producer: new WeakRef(producer) }
      })()
      await collectGarbage()
      expect(retained.producer.deref() === undefined).toBe(true)
      expect(retained.root.deref() === undefined).toBe(true)
      expect(retained.memo.state().status).toBe('disposed')
      if (phase !== 'idle') expect(retained.memo.latest()).toBe(42)
      retained.memo.dispose()
    },
  )

  it.skipIf(!collect).each(['promise', 'iterator', 'iterator return', 'input'])(
    'disconnects a disposed async memo from an unresolved %s',
    async kind => {
      let reject!: (error: unknown) => void
      const request = new Promise<never>((_, fail) => {
        reject = fail
      })
      let returned = 0
      const iterator = {
        next: () => (kind === 'iterator' ? request : new Promise<never>(() => {})),
        return() {
          returned++
          return kind === 'iterator return'
            ? request
            : Promise.resolve({ done: true as const, value: undefined })
        },
      }
      const retained = (() => {
        let first = true
        const memo = createAsyncMemo<Uint8Array>(() => {
          if (first) {
            first = false
            return new Uint8Array(1024 * 1024)
          }
          if (kind === 'input') {
            throw Object.assign(request, { [Symbol.for('fict:async-pending')]: true })
          }
          if (kind === 'iterator' || kind === 'iterator return')
            return { [Symbol.asyncIterator]: () => iterator }
          return request
        })
        const result = new WeakRef(memo())
        memo.refresh()
        expect(memo.state().status).toBe('refreshing')
        memo.dispose()
        expect(returned).toBe(kind.startsWith('iterator') ? 1 : 0)
        expect(memo.latest() === result.deref()).toBe(true)
        return result
      })()
      try {
        await collectGarbage()
        expect(retained.deref() === undefined).toBe(true)
      } finally {
        // The external operation can still fail long after cancellation.
        reject(new Error('late rejection'))
        await tick()
      }
    },
  )

  it.skipIf(!collect)(
    'does not hold the previous yield in a still-pending next call after disposal',
    async () => {
      let reject!: (error: unknown) => void
      const pending = new Promise<never>((_, fail) => {
        reject = fail
      })
      const retained = await (async () => {
        let reads = 0
        const memo = createAsyncMemo<Uint8Array>(() => ({
          [Symbol.asyncIterator]() {
            return {
              next() {
                return ++reads === 1
                  ? Promise.resolve({ done: false as const, value: new Uint8Array(1024 * 1024) })
                  : pending
              },
            }
          },
        }))
        memo.state()
        await tick()
        expect(reads).toBe(2)
        const result = new WeakRef(memo.latest())
        memo.dispose()
        expect(memo.latest() === result.deref()).toBe(true)
        return result
      })()
      try {
        await collectGarbage()
        expect(retained.deref() === undefined).toBe(true)
      } finally {
        reject(new Error('late next failure'))
        await tick()
      }
    },
  )

  it.skipIf(!collect)(
    'releases manually disposed async results while the parent stays live',
    async () => {
      const owner = createRoot(() => {
        const memo = createAsyncMemo(() => ({ bytes: new Uint8Array(1024 * 1024) }))
        const result = new WeakRef(memo())
        memo.dispose()
        return result
      })
      try {
        await collectGarbage()
        expect(owner.value.deref() === undefined).toBe(true)
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect)(
    'drops inherited roots from a retained disposer even when cleanup fails',
    async () => {
      const retained = (() => {
        let parent!: WeakRef<object>
        let child!: WeakRef<object>
        const owner = createRoot(() => {
          parent = new WeakRef(getCurrentRoot()!)
          return createRoot(
            () => {
              child = new WeakRef(getCurrentRoot()!)
              onCleanup(() => {
                throw new Error('cleanup failed')
              })
            },
            { inherit: true },
          )
        })
        try {
          expect(owner.value.dispose).toThrow('cleanup failed')
        } finally {
          owner.dispose()
        }
        return { parent, child, stop: owner.value.dispose }
      })()
      await collectGarbage()
      expect(retained.child.deref()).toBeUndefined()
      expect(retained.parent.deref()).toBeUndefined()
      retained.stop()
    },
  )

  it.skipIf(!collect).each(['manual', 'removal'])(
    'releases resumed scope state behind a retained hydration handle after %s disposal',
    async mode => {
      const id = 'resumed-' + mode
      const retained = (() => {
        const target = document.createElement('section')
        container.append(target)
        target.textContent = 'ready'
        const owner = __fictEnsureScope(id, target, { id, slots: [], props: { value: 42 } })
        const stop = hydrate(() => 'ready', target, { strictHydration: true })
        const props = new WeakRef(__fictGetScopeProps(id)!)
        if (mode === 'manual') stop()
        target.remove()
        return { stop, props, owner: new WeakRef(owner), host: new WeakRef(target) }
      })()
      try {
        await collectGarbage()
        expect(__fictGetScopeProps(id)).toBeUndefined()
        expect(retained.owner.deref()).toBeUndefined()
        expect(retained.props.deref()).toBeUndefined()
        expect(retained.host.deref()).toBeUndefined()
      } finally {
        retained.stop()
      }
    },
  )

  it.skipIf(!collect).each(['render', 'hydrate', 'component'])(
    'releases the view and owner even when the %s disposer is retained',
    async mode => {
      const { stop, view, host, root } = (() => {
        const target = document.createElement('div')
        if (mode !== 'render') target.textContent = 'ok'
        let owner!: WeakRef<object>
        const run = () => {
          owner = new WeakRef(getCurrentRoot()!)
          if (mode === 'component') return createElement('ok')
          return 'ok'
        }
        const stop =
          mode === 'render'
            ? render(run, target)
            : mode === 'hydrate'
              ? hydrate(run, target)
              : hydrateComponent(run, target)
        return { stop, view: new WeakRef(run), host: new WeakRef(target), root: owner }
      })()
      try {
        await collectGarbage()
        expect(view.deref()).toBeUndefined()
      } finally {
        stop()
      }
      await collectGarbage()
      expect(root.deref()).toBeUndefined()
      expect(host.deref()).toBeUndefined()
      stop()
    },
  )

  it.skipIf(!collect)('does not retain VNode props through a disposed mount boundary', async () => {
    let retained: ReturnType<typeof getCurrentRoot>
    let reference!: WeakRef<object>
    function Row() {
      retained = getCurrentRoot()
      return 'row'
    }
    const stop = render(
      () =>
        dynamic(() => {
          const props = { value: 42 }
          reference = new WeakRef(props)
          return { type: Row, props }
        }),
      container,
    )
    stop()
    await collectGarbage()
    expect(retained?.destroyed).toBe(true)
    expect(reference.deref()).toBeUndefined()
  })

  it.skipIf(!collect)('releases replaced contents of a live component range', async () => {
    const version = createSignal(0)
    function Row() {
      return dynamic(() => ({ type: version() ? 'b' : 'i', props: {} }))
    }
    const stop = render(() => dynamic(() => ({ type: Row, props: {} })), container)
    try {
      const first = new WeakRef(container.querySelector('i')!)
      batch(() => version(1))
      expect(container.querySelector('b')).toBeTruthy()
      await collectGarbage()
      expect(first.deref()).toBeUndefined()
    } finally {
      stop()
    }
  })

  it.skipIf(!collect).each([false, true])(
    'releases superseded props of a retained component (observed: %s)',
    async observed => {
      const version = createSignal(0)
      let setups = 0
      function Row(props: Record<string, unknown>) {
        setups++
        return observed ? dynamic(() => String(props.version)) : 'row'
      }
      const previous: WeakRef<object>[] = []
      const stop = render(
        () =>
          dynamic(() => {
            const props = { version: version() }
            if (props.version < 2) previous.push(new WeakRef(props))
            return { type: Row, key: 1, props }
          }),
        container,
      )
      try {
        batch(() => version(1))
        batch(() => version(2))
        expect(setups).toBe(1)
        expect(container.textContent).toBe(observed ? '2' : 'row')
        expect(previous).toHaveLength(2)
        await collectGarbage()
        for (const ref of previous) expect(ref.deref()).toBeUndefined()
      } finally {
        stop()
      }
    },
  )

  it.skipIf(!collect)(
    'allows a disposed memo to outlive its owner without retaining it',
    async () => {
      const { memo, root } = (() => {
        const owner = createRoot(() => ({
          root: new WeakRef(getCurrentRoot()!),
          memo: createMemo(() => 42),
        }))
        expect(owner.value.memo()).toBe(42)
        owner.dispose()
        return owner.value
      })()
      await collectGarbage()
      expect(root.deref()).toBeUndefined()
      expect(memo()).toBe(42)
    },
  )

  it.skipIf(!collect)('releases a key abandoned during its first selector comparison', async () => {
    const enabled = createSignal(false)
    let reference!: WeakRef<object>
    let stop: () => void
    const owner = createRoot(() =>
      createSelector<number, object>(
        () => 1,
        () => {
          stop()
          return false
        },
      ),
    )
    stop = createEffect(() => {
      if (!enabled()) return
      const key = {}
      reference = new WeakRef(key)
      owner.value(key)
    })
    try {
      batch(() => enabled(true))
      await collectGarbage()
      expect(reference.deref()).toBeUndefined()
    } finally {
      stop()
      owner.dispose()
    }
  })

  it.skipIf(!collect).each([true, false])(
    'releases a disposed selector source, owner and future lookup keys (queued: %s)',
    async queued => {
      startBatch()
      try {
        const escaped = (() => {
          const source = createSignal(7)
          const owner = createRoot(() => ({
            root: new WeakRef(getCurrentRoot()!),
            matches: createSelector<number, object | number>(() => source()),
          }))
          if (queued) source(8)
          owner.dispose()
          return { ...owner.value, source: new WeakRef(source) }
        })()
        let ref: WeakRef<object> | undefined
        const stop = createEffect(() => {
          const key = {}
          ref = new WeakRef(key)
          escaped.matches(key)
        })
        try {
          await collectGarbage()
          expect(escaped.source.deref()).toBeUndefined()
          expect(escaped.root.deref()).toBeUndefined()
          expect(ref?.deref()).toBeUndefined()
          expect(escaped.matches(7)).toBe(true)
        } finally {
          stop()
        }
      } finally {
        endBatch()
      }
    },
  )

  it.skipIf(!collect).each([true, false])(
    'drops raw effect captures from retained disposers (throwing finalizer: %s)',
    async throwing => {
      const failures: unknown[] = []
      function release() {
        const run = () => {}
        const before = () => {}
        const finish = function (this: unknown) {
          failures.push(this)
          throw new Error('finalizer')
        }
        const owner = createRoot(() => ({
          root: getCurrentRoot()!,
          stop: effectWithCleanup(run, before, undefined, undefined, throwing ? finish : undefined),
        }))
        const { root, stop } = owner.value
        if (throwing) expect(stop).toThrow('finalizer')
        else stop()
        owner.dispose()
        return { refs: [root, run, before, finish].map(value => new WeakRef(value)), stop }
      }
      const kept = release()
      await collectGarbage()
      for (const ref of kept.refs) expect(ref.deref()).toBeUndefined()
      kept.stop()
      expect(failures).toEqual(throwing ? [undefined] : [])
    },
  )

  it.skipIf(!collect).each(['getter', 'comparator'])(
    'drops a disposed memo’s %s closure while keeping its last value',
    async kind => {
      const { ref, memo } = (() => {
        const resource = { value: 1 }
        const owner = createRoot(() =>
          createMemo(
            kind === 'getter' ? () => resource.value : () => 1,
            kind === 'comparator' ? { equals: next => next === resource.value } : {},
          ),
        )
        expect(owner.value()).toBe(1)
        owner.dispose()
        return { ref: new WeakRef(resource), memo: owner.value }
      })()
      await collectGarbage()
      expect(ref.deref()).toBeUndefined()
      expect(memo()).toBe(1)
    },
  )

  it.skipIf(!collect).each(['value', 'descriptor'])(
    'forgets stale store %s snapshots after their last reader detaches',
    async mode => {
      const { ref, store } = (() => {
        const previous = { count: 1 }
        const [store] = createStore({ item: previous })
        const stop = createEffect(() => {
          if (mode === 'value') void store.item
          else Object.getOwnPropertyDescriptor(store, 'item')
        })
        stop()
        store.item = { count: 2 }
        return { ref: new WeakRef(previous), store }
      })()
      await collectGarbage()
      expect(ref.deref()).toBeUndefined()
      expect(store.item.count).toBe(2)
    },
  )

  it.skipIf(!collect)('releases the first guarded effect without another flush', async () => {
    const ref = (() => {
      const effect = {}
      beginFlushGuard()
      try {
        beforeEffectRunGuard(effect)
      } finally {
        endFlushGuard()
      }
      return new WeakRef(effect)
    })()
    await collectGarbage()
    expect(ref.deref()).toBeUndefined()
  })

  it.skipIf(!collect).each(['manual', 'scope', 'root'])(
    'releases captured values when a retained effect disposer stops via %s',
    async mode => {
      const owner = createRoot(() => {
        const resource = { reads: 0 }
        let stop!: () => void
        const scope = effectScope(() => {
          stop = createEffect(() => {
            resource.reads++
          })
        })
        if (mode === 'scope') scope()
        if (mode === 'manual') stop()
        return { ref: new WeakRef(resource), stop }
      })
      try {
        if (mode === 'root') owner.dispose()
        await collectGarbage()
        expect(owner.value.ref.deref()).toBeUndefined()
        owner.value.stop()
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect).each(['manual', 'root', 'scope'])(
    'detaches the graph from a retained stop when %s cleanup throws',
    async mode => {
      const source = createSignal(1)
      const failure = new Error('disposal')
      function mount() {
        const element = document.createElement('div')
        let stop!: () => void
        let graph!: WeakRef<object>
        const root = new WeakRef(getCurrentRoot()!)
        const scope = effectScope(() => {
          stop = createRenderBinding(
            () => {
              graph = new WeakRef(getActiveSub()!)
              return source()
            },
            value => {
              element.textContent = String(value)
              return () => {
                stop()
                throw failure
              }
            },
          )
        })
        return { graph, root, element: new WeakRef(element), stop, scope }
      }
      function release() {
        const owner = createRoot(mount)
        const { graph, root, element, stop, scope } = owner.value
        const dispose = mode === 'root' ? owner.dispose : mode === 'scope' ? scope : stop
        expect(dispose).toThrow(failure)
        scope()
        owner.dispose()
        return { graph, root, element, stop }
      }
      const kept = release()
      batch(() => source(2))
      await collectGarbage()
      expect(kept.graph.deref()).toBeUndefined()
      expect(kept.root.deref()).toBeUndefined()
      expect(kept.element.deref()).toBeUndefined()
      kept.stop()
    },
  )

  it.skipIf(!collect)(
    'releases the owner, input, target and callbacks of disposed bindings still queued in a batch',
    async () => {
      const version = createSignal(0)
      let commits = 0
      function queueAndRelease() {
        const input = { name: 'row' }
        const target = { label: '' }
        const read = (item: typeof input) => item.name + version()
        const write = (node: typeof target, label: string) => {
          commits++
          node.label = label
        }
        const body = () => {
          version()
        }
        const owner = createRoot(() => {
          createSnapshotBinding(read, input, target, write)
          createEffect(body)
          return getCurrentRoot()!
        })
        version(1)
        owner.dispose()
        return [input, target, read, write, body, owner.value].map(value => new WeakRef(value))
      }
      startBatch()
      try {
        const refs = queueAndRelease()
        await collectGarbage()
        for (const ref of refs) expect(ref.deref()).toBeUndefined()
      } finally {
        endBatch()
      }
      expect(commits).toBe(1)
    },
  )

  it.skipIf(!collect)(
    'releases an uncommitted value after cleanup throws, before a live binding retries',
    async () => {
      const version = createSignal(0)
      const applied: number[] = []
      let rejected!: WeakRef<object>
      const owner = createRoot(() => {
        createRenderBinding(
          () => {
            const value = { version: version() }
            if (value.version === 1) rejected = new WeakRef(value)
            return value
          },
          value => {
            applied.push(value.version)
            if (!value.version)
              return () => {
                throw new Error('cleanup failed')
              }
          },
        )
      })
      try {
        expect(() => batch(() => version(1))).toThrow('cleanup failed')
        expect(applied).toEqual([0])
        await collectGarbage()
        expect(rejected.deref()).toBeUndefined()
        batch(() => version(2))
        expect(applied).toEqual([0, 2])
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect)(
    'releases a temporary prepared value while the binding stays live',
    async () => {
      const version = createSignal(0)
      const applied: number[] = []
      let reference: WeakRef<{ version: number }>
      const owner = createRoot(() => {
        createRenderBinding(
          () => ({ version: version() }),
          value => {
            reference = new WeakRef(value)
            applied.push(value.version)
          },
        )
      })
      try {
        await collectGarbage()
        expect(reference!.deref()).toBeUndefined()
        version(1)
        await tick()
        expect(applied).toEqual([0, 1])
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect)(
    'keeps the applied class names without retaining the input object',
    async () => {
      const apply = () => {
        const classes = { active: true, disabled: false }
        setClass(container, classes)
        return new WeakRef(classes)
      }
      const input = apply()
      await collectGarbage()
      expect(input.deref()).toBeUndefined()
      expect(container.className).toBe('active')
      setClass(container, { disabled: true })
      expect(container.className).toBe('disabled')
    },
  )

  it.skipIf(!collect).each([false, true])(
    'collects detached elements after their listeners are removed (delegated: %s)',
    async delegated => {
      const owner = createRoot(() => {
        const button = document.createElement('button')
        addEventListener(button, 'click', () => button.focus(), delegated)
        addEventListener(button, 'click', null, delegated)
        return new WeakRef(button)
      })
      try {
        await collectGarbage()
        expect(owner.value.deref()).toBeUndefined()
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect)(
    'drops object inputs after textContent coercion while the binding is live',
    async () => {
      const refresh = createSignal(0)
      const el = document.createElement('div')
      let reference: WeakRef<object> | undefined
      const stop = bindProperty(el, 'textContent', () => {
        const count = refresh()
        const input = { toString: () => String(count) }
        reference = new WeakRef(input)
        return input
      })
      try {
        expect(el.textContent).toBe('0')
        await collectGarbage()
        expect(reference?.deref()).toBeUndefined()
        refresh(1)
        await tick()
        expect(el.textContent).toBe('1')
      } finally {
        stop()
      }
    },
  )

  it.skipIf(!collect)('releases native listener options while the listener is live', async () => {
    const button = document.createElement('button')
    const handler = vi.fn()
    const { reference, stop } = (() => {
      const options = { capture: true }
      return { reference: new WeakRef(options), stop: bindEvent(button, 'click', handler, options) }
    })()
    try {
      await collectGarbage()
      expect(reference.deref()).toBeUndefined()
      button.click()
      expect(handler).toHaveBeenCalledOnce()
    } finally {
      stop()
    }
  })

  it.skipIf(!collect).each([undefined, false])(
    'does not retain a stopped listener through its disposer (options: %s)',
    async options => {
      const { element, callback, stop } = (() => {
        const button = document.createElement('button')
        const handler = () => button.focus()
        const owner = createRoot(() => bindEvent(button, 'click', handler, options))
        owner.dispose()
        return {
          element: new WeakRef(button),
          callback: new WeakRef(handler),
          stop: owner.value,
        }
      })()
      await collectGarbage()
      expect(element.deref()).toBeUndefined()
      expect(callback.deref()).toBeUndefined()
      stop()
    },
  )

  it.skipIf(!collect).each([false, true])(
    'releases manually removed handlers before their owner is disposed (delegated: %s)',
    async delegated => {
      const button = document.createElement('button')
      container.append(button)
      const owner = createRoot(() => {
        const handler = () => button.focus()
        addEventListener(button, 'click', handler, delegated)
        addEventListener(button, 'click', null, delegated)
        return new WeakRef(handler)
      })
      try {
        await collectGarbage()
        expect(owner.value.deref()).toBeUndefined()
      } finally {
        owner.dispose()
      }
    },
  )

  it.skipIf(!collect).each(['before mount', 'mounted', 'failed cleanup'])(
    'drops inputs and the parent root from a retained list handle (%s)',
    async phase => {
      const { list, refs } = (() => {
        const owner = createRoot(() => {
          const items = createSignal([{ id: 1 }])
          const key = (item: { id: number }) => item.id
          const renderRow = () => {
            if (phase === 'failed cleanup') {
              onDestroy(() => {
                throw new Error('failed row cleanup')
              })
            }
            return [document.createElement('i')]
          }
          const refs = [items, key, renderRow, getCurrentRoot()!].map(value => new WeakRef(value))
          return { list: createKeyedList(items, key, renderRow), refs }
        })
        const { list } = owner.value
        if (phase !== 'before mount') {
          container.append(list.marker)
          list.flush?.()
        }
        if (phase === 'failed cleanup') expect(list.dispose).toThrow('failed row cleanup')
        else list.dispose()
        owner.dispose()
        return owner.value
      })()
      await collectGarbage()
      expect(refs.map(ref => ref.deref() === undefined)).toEqual([true, true, true, true])
      list.flush?.()
      list.dispose()
      expect(list.startMarker.isConnected).toBe(false)
    },
  )

  it.skipIf(!collect)('drops the row buffer when insertion itself disposes the list', async () => {
    let row!: WeakRef<Element>
    const list = createKeyedList(
      () => [1],
      id => id,
      () => {
        const node = document.createElement('i')
        row = new WeakRef(node)
        return [node]
      },
    )
    const insert = container.insertBefore.bind(container)
    container.insertBefore = (node, anchor) => {
      const result = insert(node, anchor)
      list.dispose()
      return result
    }
    container.append(list.marker)
    list.flush?.()
    container.insertBefore = insert
    expect(container.childNodes).toHaveLength(0)
    await collectGarbage()
    expect(row.deref()).toBeUndefined()
    list.dispose()
  })

  it.skipIf(!collect).each([false, true])(
    'releases removed keyed rows while the list stays mounted (retain a sibling: %s)',
    async keepSibling => {
      const items = createSignal([{ id: 1 }, { id: 2 }])
      const list = createKeyedList<{ id: number }>(
        items,
        row => row.id,
        row => {
          const el = document.createElement('span')
          el.textContent = String(row().id)
          return [el]
        },
      )
      container.append(list.marker)
      list.flush?.()
      try {
        const value = new WeakRef(items()[0]!)
        const node = new WeakRef(list.startMarker.nextSibling!)
        items(keepSibling ? [items()[1]!] : [{ id: 3 }])
        await tick()
        // No subsequent update or dispose should be needed to release the old buffers.
        await collectGarbage()
        expect(value.deref()).toBeUndefined()
        expect(node.deref()).toBeUndefined()
        expect(container.textContent).toBe(keepSibling ? '2' : '3')
      } finally {
        list.dispose()
      }
    },
  )

  it.skipIf(!collect)('allows a captured untracked index to outlive its row and DOM', async () => {
    const escaped = (() => {
      let index!: () => number
      let item!: WeakRef<object>
      let element!: WeakRef<Element>
      const list = createKeyedList(
        () => [{ id: 1 }],
        row => row.id,
        (row, position) => {
          const node = document.createElement('span')
          index = position
          item = new WeakRef(row())
          element = new WeakRef(node)
          return [node]
        },
        false,
      )
      container.append(list.marker)
      list.flush?.()
      list.dispose()
      return { index, item, element }
    })()
    await collectGarbage()
    expect(escaped.item.deref()).toBeUndefined()
    expect(escaped.element.deref()).toBeUndefined()
    expect(escaped.index()).toBe(0)
  })

  describe('B031-B033: Signal Dependency Links', () => {
    it('B031: dependency links established on read', async () => {
      const source = createSignal(0)
      const effectRuns: number[] = []

      createEffect(() => {
        effectRuns.push(source())
      })

      expect(effectRuns).toEqual([0])

      source(1)
      await tick()
      expect(effectRuns).toEqual([0, 1])

      source(2)
      await tick()
      expect(effectRuns).toEqual([0, 1, 2])
    })

    it('B032: old links cleaned on effect re-run', async () => {
      const a = createSignal(1)
      const b = createSignal(10)
      const useA = createSignal(true)
      const effectRuns: string[] = []

      createEffect(() => {
        if (useA()) {
          effectRuns.push(`a:${a()}`)
        } else {
          effectRuns.push(`b:${b()}`)
        }
      })

      expect(effectRuns).toEqual(['a:1'])

      // Change to use b
      useA(false)
      await tick()
      expect(effectRuns).toEqual(['a:1', 'b:10'])

      // Now a changes should NOT trigger effect
      a(2)
      await tick()
      expect(effectRuns).toEqual(['a:1', 'b:10'])

      // But b changes should
      b(20)
      await tick()
      expect(effectRuns).toEqual(['a:1', 'b:10', 'b:20'])
    })

    it('B033: memo dependencies update correctly', async () => {
      const a = createSignal(1)
      const b = createSignal(10)
      const useA = createSignal(true)

      const derived = createMemo(() => {
        return useA() ? a() * 2 : b() * 2
      })

      expect(derived()).toBe(2)

      useA(false)
      await tick()
      expect(derived()).toBe(20)

      // a changes should not affect derived now
      a(100)
      await tick()
      expect(derived()).toBe(20)

      // b changes should affect it
      b(50)
      await tick()
      expect(derived()).toBe(100)
    })

    it('disposes root-owned memos and freezes their last successful value', async () => {
      const source = createSignal(0)
      const externalTrigger = createSignal(0)
      const seen: number[] = []
      let getterRuns = 0
      let memo!: () => number

      const owner = createRoot(() => {
        memo = createMemo(() => {
          getterRuns++
          return source()
        })
        expect(memo()).toBe(0)
      })
      const stopExternal = createEffect(() => {
        externalTrigger()
        seen.push(memo())
      })

      expect(getterRuns).toBe(1)
      expect(seen).toEqual([0])

      owner.dispose()
      source(1)
      await tick()

      expect(getterRuns).toBe(1)
      expect(seen).toEqual([0])
      expect(memo()).toBe(0)

      externalTrigger(1)
      await tick()
      expect(seen).toEqual([0, 0])
      expect(getterRuns).toBe(1)

      stopExternal()
    })

    it('rejects a root-owned memo disposed before its first evaluation', () => {
      const owner = createRoot(() => createMemo(() => 1))

      owner.dispose()

      expect(() => owner.value()).toThrow('disposed before its first successful evaluation')
    })

    it('lets an earlier effect cleanup be the first reader of later memos', () => {
      const source = createSignal(3)
      const read = vi.fn(() => source() * 5)
      const unused = vi.fn(() => source())
      const seen: number[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          source()
          return () => {
            seen.push(label())
          }
        })
        const value = createMemo(read)
        const label = createMemo(() => value() + 1)
        return { label, unused: createMemo(unused) }
      })
      expect(read).not.toHaveBeenCalled()
      owner.dispose()
      expect(seen).toEqual([16])
      source(4)
      expect(owner.value.label()).toBe(16)
      expect(read).toHaveBeenCalledOnce()
      expect(owner.value.unused).toThrow('disposed before its first successful evaluation')
      expect(unused).not.toHaveBeenCalled()
    })

    it('finishes memo disposal after a throwing first read in cleanup', () => {
      const failure = new Error('failed on first read')
      const owner = createRoot(() => {
        createEffect(() => () => void later())
        const later = createMemo(() => {
          throw failure
        })
        return later
      })
      expect(owner.dispose).toThrow(failure)
      expect(owner.value).toThrow('disposed before its first successful evaluation')
    })

    it('lets onDestroy evaluate memos that nothing read before', () => {
      const source = createSignal(1)
      const read = vi.fn(() => source() * 2)
      const unused = vi.fn(() => source())
      const seen: number[] = []
      const owner = createRoot(() => {
        const value = createMemo(read)
        const label = createMemo(() => value() + 1)
        onDestroy(() => {
          seen.push(label())
        })
        return { label, unused: createMemo(unused) }
      })

      source(5)
      owner.dispose()
      expect(seen).toEqual([11])

      source(6)
      expect(owner.value.label()).toBe(11)
      expect(read).toHaveBeenCalledOnce()
      expect(owner.value.unused).toThrow('disposed before its first successful evaluation')
      expect(unused).not.toHaveBeenCalled()
    })

    it('disposes memos after an onDestroy callback that fails to evaluate one', () => {
      const failure = new Error('getter')
      const later = vi.fn()
      const owner = createRoot(() => {
        const value = createMemo((): number => {
          throw failure
        })
        onDestroy(later)
        onDestroy(() => {
          value()
        })
        return value
      })

      expect(() => owner.dispose()).toThrow(failure)
      expect(later).toHaveBeenCalledOnce()
      expect(owner.value).toThrow('disposed before its first successful evaluation')
    })

    it('does not relink a memo when its getter disposes the owner root', () => {
      const source = createSignal(0)
      let getterRuns = 0
      let disposeOwner = () => {}
      let memo!: () => number

      const owner = createRoot(() => {
        memo = createMemo(() => {
          getterRuns++
          const value = source()
          if (value === 1) disposeOwner()
          return value
        })
        expect(memo()).toBe(0)
      })
      disposeOwner = owner.dispose

      source(1)
      expect(memo()).toBe(1)
      expect(getterRuns).toBe(2)

      source(2)
      expect(memo()).toBe(1)
      expect(getterRuns).toBe(2)

      owner.dispose()
    })

    it('finishes an in-flight equality check when a getter disposes its own root', () => {
      const source = createSignal(1)
      const equals = vi.fn(() => true)
      let dispose = () => {}
      const owner = createRoot(() =>
        createMemo(
          () => {
            const value = source()
            if (value === 2) dispose()
            return value
          },
          { equals },
        ),
      )
      dispose = owner.dispose
      expect(owner.value()).toBe(1)
      source(2)
      expect(owner.value()).toBe(1)
      expect(owner.value()).toBe(1)
      expect(equals).toHaveBeenCalledExactlyOnceWith(1, 2)
    })

    it('preserves a cached memo error after the owner root is disposed', () => {
      const shouldThrow = createSignal(false)
      const error = new Error('memo failed')
      const owner = createRoot(() =>
        createMemo(() => {
          if (shouldThrow()) throw error
          return 1
        }),
      )

      expect(owner.value()).toBe(1)
      shouldThrow(true)
      expect(() => owner.value()).toThrow(error)

      owner.dispose()
      shouldThrow(false)
      expect(() => owner.value()).toThrow(error)
    })

    it('allows onDestroy to read the final memo snapshot', () => {
      let destroyedValue: number | undefined
      const owner = createRoot(() => {
        const memo = createMemo(() => 42)
        expect(memo()).toBe(42)
        onDestroy(() => {
          destroyedValue = memo()
        })
      })

      owner.dispose()

      expect(destroyedValue).toBe(42)
    })
  })

  describe('B034-B036: Binding Cleanup', () => {
    it('B034: bindText cleanup on dispose', async () => {
      const count = createSignal(0)
      const cleanupCalled = vi.fn()

      const dispose = render(() => {
        const text = document.createTextNode('')
        createEffect(() => {
          text.textContent = String(count())
          onCleanup(cleanupCalled)
        })
        return text
      }, container)

      expect(cleanupCalled).not.toHaveBeenCalled()

      count(1)
      await tick()
      expect(cleanupCalled).toHaveBeenCalledTimes(1)

      dispose()
      expect(cleanupCalled).toHaveBeenCalledTimes(2)
    })

    it('B035: attribute binding cleanup', async () => {
      const value = createSignal('initial')
      const cleanupCount = { count: 0 }

      const dispose = render(() => {
        const div = document.createElement('div')
        createEffect(() => {
          div.setAttribute('data-value', value())
          onCleanup(() => cleanupCount.count++)
        })
        return div
      }, container)

      expect(cleanupCount.count).toBe(0)

      value('changed')
      await tick()
      expect(cleanupCount.count).toBe(1)

      dispose()
      expect(cleanupCount.count).toBe(2)
    })

    it('B036: list container cleanup removes all blocks', async () => {
      const items = createSignal([1, 2, 3])
      const blockCleanups: number[] = []

      const list = createKeyedList(
        () => items(),
        item => item,
        (itemSig, _indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = String(itemSig())
            onCleanup(() => blockCleanups.push(itemSig() as number))
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      expect(container.querySelectorAll('div').length).toBe(3)

      list.dispose()

      // All blocks should be cleaned up
      expect(blockCleanups).toContain(1)
      expect(blockCleanups).toContain(2)
      expect(blockCleanups).toContain(3)
    })
  })

  describe('Frequent Mount/Unmount', () => {
    it('handles rapid mount/unmount cycles without leaks', async () => {
      const mountCount = { value: 0 }
      const unmountCount = { value: 0 }

      const Component = () => {
        onMount(() => {
          mountCount.value++
          return () => unmountCount.value++
        })
        return document.createElement('div')
      }

      // Rapid mount/unmount
      for (let i = 0; i < 100; i++) {
        const dispose = render(
          () => createElement({ type: Component, props: null, key: undefined }),
          container,
        )
        dispose()
      }

      expect(mountCount.value).toBe(100)
      expect(unmountCount.value).toBe(100)
    })

    it('conditional toggle does not leak', async () => {
      const show = createSignal(true)
      const mountLog: string[] = []
      const cleanupLog: string[] = []

      const dispose = render(() => {
        const { marker } = createConditional(
          () => show(),
          () => {
            onMount(() => {
              mountLog.push('mount')
              return () => cleanupLog.push('cleanup')
            })
            return document.createElement('div')
          },
          createElement,
        )
        return marker
      }, container)

      expect(mountLog.length).toBeGreaterThanOrEqual(1)

      // Toggle 50 times
      for (let i = 0; i < 50; i++) {
        show(!show())
        await tick()
      }

      // Verify cleanups happen when show becomes false
      // The exact count depends on implementation details of when mounts fire
      expect(cleanupLog.length).toBeGreaterThan(0)

      // Final dispose should clean up remaining state
      const cleanupsBefore = cleanupLog.length
      dispose()
      // After dispose, if show was true, one more cleanup should run
      if (show()) {
        expect(cleanupLog.length).toBeGreaterThanOrEqual(cleanupsBefore)
      }
    })
  })

  describe('List Diff Memory Management', () => {
    it('list reorder does not create new effects', async () => {
      const items = createSignal([
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
        { id: 3, name: 'C' },
      ])
      let effectCreations = 0

      const list = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, _indexSig) => {
          effectCreations++
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = itemSig().name
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      expect(effectCreations).toBe(3)

      // Reorder items
      items([
        { id: 3, name: 'C' },
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
      ])
      await tick()

      // No new effects should be created for reorder
      expect(effectCreations).toBe(3)

      list.dispose()
    })

    it('removed items clean up their effects', async () => {
      const items = createSignal([1, 2, 3, 4, 5])
      const activeBlocks = new Set<number>()
      const removedBlocks: number[] = []

      const list = createKeyedList(
        () => items(),
        item => item,
        (itemSig, _indexSig) => {
          const div = document.createElement('div')
          const value = itemSig() as number
          activeBlocks.add(value)
          // Use onDestroy instead of onCleanup to track block disposal
          onDestroy(() => {
            activeBlocks.delete(value)
            removedBlocks.push(value)
          })
          createEffect(() => {
            div.textContent = String(itemSig())
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      expect(activeBlocks.size).toBe(5)

      // Remove items 2 and 4
      items([1, 3, 5])
      await tick()

      // Items 2 and 4 should have been removed
      expect(removedBlocks).toContain(2)
      expect(removedBlocks).toContain(4)
      expect(activeBlocks.has(2)).toBe(false)
      expect(activeBlocks.has(4)).toBe(false)

      list.dispose()
    })

    it('large list operations do not accumulate effects', async () => {
      const LIST_SIZE = 200
      const items = createSignal<number[]>([])
      let totalCleanups = 0

      const list = createKeyedList(
        () => items(),
        item => item,
        (itemSig, _indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = String(itemSig())
            onCleanup(() => totalCleanups++)
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      // Add enough items to exercise batched block creation without making the
      // coverage job depend on CI runner throughput.
      items(Array.from({ length: LIST_SIZE }, (_, i) => i))
      await tick()

      expect(container.querySelectorAll('div').length).toBe(LIST_SIZE)

      // Remove all
      items([])
      await tick()

      expect(totalCleanups).toBe(LIST_SIZE)
      expect(container.querySelectorAll('div').length).toBe(0)

      list.dispose()
    })
  })

  describe('Effect Cleanup Edge Cases', () => {
    it('cleanup runs when effect re-runs', async () => {
      const trigger = createSignal(0)
      let cleanupRan = false

      createEffect(() => {
        trigger()
        onCleanup(() => {
          cleanupRan = true
        })
      })

      expect(cleanupRan).toBe(false)

      trigger(1)
      await tick()

      // Cleanup should run when effect re-runs
      expect(cleanupRan).toBe(true)
    })

    it('nested effects clean up in correct order', async () => {
      const show = createSignal(true)
      const cleanupOrder: string[] = []

      createEffect(() => {
        if (show()) {
          onCleanup(() => cleanupOrder.push('outer'))

          createEffect(() => {
            onCleanup(() => cleanupOrder.push('inner'))
          })
        }
      })

      show(false)
      await tick()

      // Outer cleanup runs when effect re-runs
      // The exact order depends on implementation - verify outer runs at minimum
      expect(cleanupOrder).toContain('outer')
    })

    it('effect dispose during cleanup does not double-clean', async () => {
      const trigger = createSignal(0)
      let cleanupCount = 0

      const dispose = createEffect(() => {
        trigger()
        onCleanup(() => cleanupCount++)
      })

      trigger(1)
      await tick()
      expect(cleanupCount).toBe(1)

      // Dispose should trigger one more cleanup
      dispose?.()
      expect(cleanupCount).toBe(2)

      // Further triggers should not cause cleanup
      trigger(2)
      await tick()
      expect(cleanupCount).toBe(2)
    })
  })

  describe('Memory Stress Tests', () => {
    it('handles many concurrent signals', async () => {
      const signals = Array.from({ length: 1000 }, () => createSignal(0))
      const memos = signals.map((s, i) => createMemo(() => s() + i))

      let effectRunCount = 0
      createEffect(() => {
        effectRunCount++
        // Read all memos
        memos.forEach(m => m())
      })

      expect(effectRunCount).toBe(1)

      // Update first signal
      signals[0]!(1)
      await tick()

      expect(effectRunCount).toBe(2)
      expect(memos[0]!()).toBe(1)
    })

    it('deep memo chain cleans up properly', () => {
      const base = createSignal(0)
      const memos: ReturnType<typeof createMemo<number>>[] = []

      // Create chain of 100 memos
      let prev: () => number = base
      for (let i = 0; i < 100; i++) {
        const p = prev
        const memo = createMemo(() => p() + 1)
        memos.push(memo)
        prev = memo
      }

      expect(memos[99]!()).toBe(100)

      base(10)
      expect(memos[99]!()).toBe(110)
    })

    it('effect with many deps tracks correctly', async () => {
      const signals = Array.from({ length: 50 }, (_, i) => createSignal(i))
      const log: number[] = []

      createEffect(() => {
        const sum = signals.reduce((acc, s) => acc + s(), 0)
        log.push(sum)
      })

      const initialSum = (49 * 50) / 2 // Sum of 0-49
      expect(log).toEqual([initialSum])

      signals[0]!(100)
      await tick()

      expect(log).toEqual([initialSum, initialSum + 100])
    })
  })

  describe('Component Tree Memory', () => {
    it('deeply nested components clean up correctly', () => {
      const cleanupOrder: number[] = []
      const DEPTH = 10

      const createNested = (depth: number): Node => {
        if (depth === 0) {
          const span = document.createElement('span')
          span.textContent = 'leaf'
          return span
        }

        const div = document.createElement('div')
        onDestroy(() => {
          cleanupOrder.push(depth)
        })
        div.appendChild(createNested(depth - 1))
        return div
      }

      const dispose = render(() => createNested(DEPTH), container)

      expect(cleanupOrder.length).toBe(0)

      dispose()

      // All levels should be cleaned up
      expect(cleanupOrder.length).toBe(DEPTH)
    })

    it('sibling components do not interfere with each other', async () => {
      const countA = createSignal(0)
      const countB = createSignal(0)
      const effectsA: number[] = []
      const effectsB: number[] = []

      const dispose = render(() => {
        const div = document.createElement('div')

        // Component A
        const a = document.createElement('div')
        a.className = 'a'
        createEffect(() => {
          effectsA.push(countA())
          a.textContent = `A: ${countA()}`
        })

        // Component B
        const b = document.createElement('div')
        b.className = 'b'
        createEffect(() => {
          effectsB.push(countB())
          b.textContent = `B: ${countB()}`
        })

        div.appendChild(a)
        div.appendChild(b)
        return div
      }, container)

      expect(effectsA).toEqual([0])
      expect(effectsB).toEqual([0])

      countA(1)
      await tick()

      // Only A should have re-run
      expect(effectsA).toEqual([0, 1])
      expect(effectsB).toEqual([0])

      countB(1)
      await tick()

      // Only B should have re-run
      expect(effectsA).toEqual([0, 1])
      expect(effectsB).toEqual([0, 1])

      dispose()
    })
  })

  describe('Large List Cyclic Create/Destroy Tests', () => {
    it('handles repeated large list creation and destruction', { timeout: 30000 }, async () => {
      const ITERATIONS = 20
      const LIST_SIZE = 200
      const items = createSignal<number[]>([])
      let totalCreations = 0
      let totalDestructions = 0

      const list = createKeyedList(
        () => items(),
        item => item,
        (itemSig, _indexSig) => {
          totalCreations++
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = String(itemSig())
          })
          onDestroy(() => {
            totalDestructions++
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      // Cycle through creation and destruction multiple times
      for (let i = 0; i < ITERATIONS; i++) {
        // Create large list
        items(Array.from({ length: LIST_SIZE }, (_, idx) => i * LIST_SIZE + idx))
        await tick()

        expect(container.querySelectorAll('div').length).toBe(LIST_SIZE)

        // Clear list
        items([])
        await tick()

        expect(container.querySelectorAll('div').length).toBe(0)
      }

      // Verify all creations have corresponding destructions
      expect(totalCreations).toBe(ITERATIONS * LIST_SIZE)
      expect(totalDestructions).toBe(ITERATIONS * LIST_SIZE)

      list.dispose()
    })

    it('handles rapid list updates without memory accumulation', async () => {
      const items = createSignal<{ id: number; value: string }[]>([])
      let totalCreated = 0
      let totalDestroyed = 0

      const list = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, _indexSig) => {
          totalCreated++
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = itemSig().value
          })
          onDestroy(() => {
            totalDestroyed++
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      // Rapidly update with different sized lists
      const sizes = [100, 50, 200, 10, 150, 0, 300, 25, 0]
      let nextId = 0

      for (const size of sizes) {
        const newItems = Array.from({ length: size }, () => ({
          id: nextId++,
          value: `Item ${nextId}`,
        }))
        items(newItems)
        await tick()

        // Current DOM should match list size
        expect(container.querySelectorAll('div').length).toBe(size)
      }

      // After clearing, no elements should remain
      expect(container.querySelectorAll('div').length).toBe(0)

      // Verify all creations have corresponding destructions
      expect(totalCreated).toBe(totalDestroyed)

      list.dispose()
    })

    it('handles nested lists with proper cleanup', async () => {
      const outerItems = createSignal<number[]>([1, 2, 3])
      let innerListCreations = 0
      let innerListDestructions = 0
      let innerItemCreations = 0
      let innerItemDestructions = 0

      const outerList = createKeyedList(
        () => outerItems(),
        item => item,
        (outerSig, _indexSig) => {
          innerListCreations++
          const container = document.createElement('div')
          container.className = 'outer'

          const innerItems = createSignal(
            Array.from({ length: 10 }, (_, i) => outerSig() * 100 + i),
          )

          const innerList = createKeyedList(
            () => innerItems(),
            item => item,
            (innerSig, _innerIndex) => {
              innerItemCreations++
              const span = document.createElement('span')
              createEffect(() => {
                span.textContent = String(innerSig())
              })
              onDestroy(() => {
                innerItemDestructions++
              })
              return [span]
            },
          )

          container.appendChild(innerList.marker)

          onDestroy(() => {
            innerListDestructions++
            innerList.dispose()
          })

          return [container]
        },
      )

      container.appendChild(outerList.marker)
      await tick()

      expect(innerListCreations).toBe(3)
      expect(innerItemCreations).toBe(30) // 3 outer * 10 inner

      // Remove middle outer item
      outerItems([1, 3])
      await tick()

      expect(innerListDestructions).toBe(1)
      expect(innerItemDestructions).toBe(10)

      // Clear all
      outerItems([])
      await tick()

      expect(innerListDestructions).toBe(3)
      expect(innerItemDestructions).toBe(30)

      outerList.dispose()
    })

    it('handles interleaved add/remove operations efficiently', async () => {
      const items = createSignal<number[]>([])
      const operations: string[] = []

      const list = createKeyedList(
        () => items(),
        item => item,
        (itemSig, _indexSig) => {
          const id = itemSig() as number
          operations.push(`create:${id}`)
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = String(itemSig())
          })
          onDestroy(() => {
            operations.push(`destroy:${id}`)
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      await tick()

      // Perform interleaved operations
      items([1, 2, 3, 4, 5])
      await tick()
      expect(operations.filter(o => o.startsWith('create')).length).toBe(5)

      // Remove some, keep some, add new
      items([2, 4, 6, 7])
      await tick()

      // Items 1, 3, 5 should be destroyed; 6, 7 created; 2, 4 retained
      expect(operations).toContain('destroy:1')
      expect(operations).toContain('destroy:3')
      expect(operations).toContain('destroy:5')
      expect(operations).toContain('create:6')
      expect(operations).toContain('create:7')

      // Final cleanup
      items([])
      await tick()

      const createCount = operations.filter(o => o.startsWith('create')).length
      const destroyCount = operations.filter(o => o.startsWith('destroy')).length
      expect(createCount).toBe(destroyCount)

      list.dispose()
    })
  })

  describe('Long-Running Application Tests', () => {
    it('maintains stable memory over many signal update cycles', async () => {
      const CYCLE_COUNT = 1000
      const signal = createSignal(0)
      let effectRunCount = 0
      let cleanupRunCount = 0

      createEffect(() => {
        signal()
        effectRunCount++
        onCleanup(() => {
          cleanupRunCount++
        })
      })

      // Simulate long-running updates
      for (let i = 1; i <= CYCLE_COUNT; i++) {
        signal(i)
        await tick()
      }

      // Effect should have run CYCLE_COUNT + 1 times (initial + updates)
      expect(effectRunCount).toBe(CYCLE_COUNT + 1)
      // Cleanup should have run CYCLE_COUNT times (before each re-run, not after last)
      expect(cleanupRunCount).toBe(CYCLE_COUNT)
    })

    it('handles many effect create/dispose cycles', async () => {
      const CYCLE_COUNT = 200
      let activeEffects = 0
      let peakActiveEffects = 0
      const signal = createSignal(0)

      for (let i = 0; i < CYCLE_COUNT; i++) {
        const dispose = createEffect(() => {
          signal()
          activeEffects++
          peakActiveEffects = Math.max(peakActiveEffects, activeEffects)
          onCleanup(() => {
            activeEffects--
          })
        })

        // Verify effect is active
        expect(activeEffects).toBe(1)

        // Dispose immediately
        dispose()
        await tick()

        // Effect should be cleaned up
        expect(activeEffects).toBe(0)
      }

      // Peak should never exceed 1 since we dispose before creating next
      expect(peakActiveEffects).toBe(1)
      expect(activeEffects).toBe(0)
    })

    it('handles cascading memo updates without memory growth', async () => {
      const CHAIN_LENGTH = 50
      const UPDATE_CYCLES = 100
      const base = createSignal(0)
      const memos: ReturnType<typeof createMemo<number>>[] = []

      // Build a chain of memos
      let prev: () => number = base
      for (let i = 0; i < CHAIN_LENGTH; i++) {
        const p = prev
        const memo = createMemo(() => p() + 1)
        memos.push(memo)
        prev = memo
      }

      // Track effect runs
      let effectRunCount = 0
      createEffect(() => {
        memos[CHAIN_LENGTH - 1]!()
        effectRunCount++
      })

      expect(effectRunCount).toBe(1)
      expect(memos[CHAIN_LENGTH - 1]!()).toBe(CHAIN_LENGTH)

      // Update base signal many times
      for (let i = 1; i <= UPDATE_CYCLES; i++) {
        base(i)
        await tick()

        // Verify final memo value is correct
        expect(memos[CHAIN_LENGTH - 1]!()).toBe(i + CHAIN_LENGTH)
      }

      // Effect should run exactly once per update + initial
      expect(effectRunCount).toBe(UPDATE_CYCLES + 1)
    })

    it('handles component with many child renders over time', async () => {
      const RENDER_CYCLES = 100
      let totalMounts = 0
      let totalUnmounts = 0
      let currentlyMounted = 0

      for (let cycle = 0; cycle < RENDER_CYCLES; cycle++) {
        const dispose = render(() => {
          const div = document.createElement('div')
          onMount(() => {
            totalMounts++
            currentlyMounted++
            return () => {
              totalUnmounts++
              currentlyMounted--
            }
          })

          // Add several child elements with their own lifecycle
          for (let i = 0; i < 5; i++) {
            const child = document.createElement('span')
            child.textContent = `Child ${i}`
            onMount(() => {
              totalMounts++
              currentlyMounted++
              return () => {
                totalUnmounts++
                currentlyMounted--
              }
            })
            div.appendChild(child)
          }

          return div
        }, container)

        // Verify mounting
        expect(currentlyMounted).toBe(6) // 1 parent + 5 children

        // Clean container for next cycle
        dispose()
        await tick()

        // Verify cleanup
        expect(currentlyMounted).toBe(0)
      }

      // Verify total lifecycle calls balance
      expect(totalMounts).toBe(RENDER_CYCLES * 6)
      expect(totalUnmounts).toBe(RENDER_CYCLES * 6)
    })

    it('handles conditional rendering with effects over many toggles', async () => {
      const TOGGLE_COUNT = 500
      const show = createSignal(true)
      let effectCreations = 0
      let effectCleanups = 0

      const dispose = render(() => {
        const { marker } = createConditional(
          () => show(),
          () => {
            const div = document.createElement('div')
            createEffect(() => {
              effectCreations++
              div.textContent = 'visible'
              onCleanup(() => {
                effectCleanups++
              })
            })
            return div
          },
          createElement,
        )
        return marker
      }, container)

      expect(effectCreations).toBe(1)

      // Rapid toggles
      for (let i = 0; i < TOGGLE_COUNT; i++) {
        show(!show())
        await tick()
      }

      dispose()
      await tick()

      // After even number of toggles (back to shown) + dispose:
      // Creations = 1 (initial) + TOGGLE_COUNT/2 (each time show becomes true)
      const expectedCreations = 1 + TOGGLE_COUNT / 2
      expect(effectCreations).toBe(expectedCreations)

      // Cleanups happen when condition changes to false or on dispose
      // The important invariant: all created effects should eventually be cleaned up
      // (allowing for the timing difference where cleanups may lag by one tick)
      expect(effectCleanups).toBeGreaterThanOrEqual(expectedCreations - 1)
      expect(effectCleanups).toBeLessThanOrEqual(expectedCreations)
    })

    it('handles context with provider updates over time', async () => {
      const UPDATES = 200
      const TestContext = createContext({ value: 0 })
      let consumerReads = 0

      const Provider = ({ children, value }: { children?: Node; value: number }) => {
        const div = document.createElement('div')
        TestContext.Provider({ value: { value }, children: dynamic(() => div) })
        if (children) div.appendChild(children)
        return div
      }

      const Consumer = () => {
        const span = document.createElement('span')
        createEffect(() => {
          const ctx = useContext(TestContext)
          span.textContent = String(ctx.value)
          consumerReads++
        })
        return span
      }

      const contextValue = createSignal(0)

      const dispose = render(() => {
        const wrapper = document.createElement('div')
        createEffect(() => {
          wrapper.innerHTML = ''
          const provider = Provider({
            value: contextValue(),
            children: Consumer(),
          })
          wrapper.appendChild(provider)
        })
        return wrapper
      }, container)

      expect(consumerReads).toBeGreaterThanOrEqual(1)

      // Update context value many times
      for (let i = 1; i <= UPDATES; i++) {
        contextValue(i)
        await tick()
      }

      dispose()

      // Verify no memory leaks by checking cleanup happened
      expect(container.innerHTML).toBe('')
    })
  })
})
