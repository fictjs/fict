import { afterEach, describe, expect, it } from 'vitest'
import { createAsyncMemo, createSignal, reactive } from '@fictjs/runtime/advanced'
import {
  createEffect,
  createElement,
  createMemo,
  createRoot,
  render,
  Suspense,
  ErrorBoundary,
  onCleanup,
  batch,
} from '@fictjs/runtime'
import { __resetReactiveState, createConditional } from '@fictjs/runtime/internal'
import { resource, type ResourceResult } from '../src/resource'
import { $store } from '../src/store'

const disposers: (() => void)[] = []
afterEach(() => {
  while (disposers.length) disposers.pop()!()
  __resetReactiveState()
})
const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const drain = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve()
}

describe('Resource async graph integration', () => {
  it('composes through synchronous and asynchronous derived nodes without replaying setup', async () => {
    const request = deferred<number>()
    const query = resource<number, string>({ fetch: () => request.promise, suspense: true })
    const container = document.createElement('div')
    let setups = 0
    const Child = () => {
      setups++
      const result = query.read('key')
      const twice = createMemo(() => result.data! * 2)
      const last = createAsyncMemo(() => Promise.resolve(twice() + 1))
      return { type: 'b', props: { children: reactive(last) } }
    }
    disposers.push(
      render(
        () => ({
          type: Suspense as never,
          props: { fallback: 'loading', children: { type: Child, props: {} } },
        }),
        container,
      ),
    )
    expect(container.textContent).toBe('loading')
    request.resolve(3)
    await drain()
    expect(container.textContent).toBe('7')
    expect(setups).toBe(1)
  })

  it('preserves field-level equality while publishing one coherent async state', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    let calls = 0
    const query = resource<string, string>(() => (calls++ ? second.promise : first.promise))
    const values: (string | undefined)[] = []
    const loading: boolean[] = []
    const states: [string | undefined, boolean, unknown][] = []
    let result!: ResourceResult<string>
    const owner = createRoot(() => {
      result = query.read('key')
      createEffect(() => {
        values.push(result.data)
      })
      createEffect(() => {
        loading.push(result.loading)
      })
      createEffect(() => {
        states.push([result.data, result.loading, result.error])
      })
    })
    disposers.push(owner.dispose)
    first.resolve('same')
    await drain()
    result.refresh()
    await drain()
    second.resolve('same')
    await drain()
    expect(values).toEqual([undefined, 'same'])
    expect(loading).toEqual([true, false, true, false])
    expect(states).toEqual([
      [undefined, true, undefined],
      ['same', false, undefined],
      ['same', true, undefined],
      ['same', false, undefined],
    ])
  })

  it('keeps shared cache work alive when one reactive reader unmounts', async () => {
    const request = deferred<string>()
    let calls = 0
    let aborted = false
    const query = resource<string, string>({
      fetch: ({ signal }) => {
        calls++
        signal.addEventListener('abort', () => {
          aborted = true
        })
        return request.promise
      },
      suspense: true,
    })
    const containers = [document.createElement('div'), document.createElement('div')]
    const stops = containers.map(container =>
      render(
        () => ({
          type: Suspense as never,
          props: {
            fallback: 'loading',
            children: {
              type: () => {
                const result = query.read('shared')
                return { type: 'span', props: { children: reactive(() => result.data) } }
              },
              props: {},
            },
          },
        }),
        container,
      ),
    )
    disposers.push(...stops)
    stops[0]!()
    expect(aborted).toBe(false)
    request.resolve('ready')
    await drain()
    expect(containers.map(x => x.textContent)).toEqual(['', 'ready'])
    expect(calls).toBe(1)
  })

  it.each([undefined, Promise.resolve('rejection identity')])(
    'preserves arbitrary errors through graph render consumers: %s',
    async reason => {
      const request = deferred<string>()
      const query = resource<string, string>({ fetch: () => request.promise, suspense: true })
      const errors: unknown[] = []
      const container = document.createElement('div')
      const Child = () => {
        const result = query.read('key')
        const label = createMemo(() => result.data)
        return { type: 'span', props: { children: reactive(label) } }
      }
      disposers.push(
        render(
          () => ({
            type: ErrorBoundary as never,
            props: {
              fallback: (error: unknown) => {
                errors.push(error)
                return 'failed'
              },
              children: {
                type: Suspense,
                props: { fallback: 'loading', children: { type: Child, props: {} } },
              },
            },
          }),
          container,
        ),
      )
      request.reject(reason)
      await drain()
      expect(container.textContent).toBe('failed')
      expect(errors).toEqual([reason])
    },
  )

  it.each(['uncached rejection', 'zero TTL'])(
    'retries on the first read after settlement with %s',
    async mode => {
      const first = deferred<string>()
      let calls = 0
      const query = resource<string>({
        fetch: () => (++calls === 1 ? first.promise : Promise.resolve('next')),
        cache: mode === 'zero TTL' ? { ttlMs: 0 } : {},
      })
      query.prefetch()
      if (mode === 'zero TTL') first.resolve('expired')
      else first.reject(new Error('retryable'))
      // Read in the very next microtask, before any chained cleanup could run.
      await Promise.resolve()

      const owner = createRoot(() => query.read())
      disposers.push(owner.dispose)
      await drain()
      expect(calls).toBe(2)
      expect(owner.value.data).toBe('next')
      expect(owner.value.error).toBeUndefined()
    },
  )

  it.each(['no cache', 'zero TTL', 'failure'])(
    'lets reactive readers observe the result that woke them with %s',
    async mode => {
      const first = deferred<string>()
      const next = deferred<string>()
      const error = new Error('first failed')
      let calls = 0
      const query = resource<string>({
        fetch: () => (++calls === 1 ? first.promise : next.promise),
        cache: mode === 'no cache' ? { mode: 'none' } : { ttlMs: 0 },
      })
      const values: unknown[] = []
      const owner = createRoot(() => {
        const primary = query.read()
        createEffect(() => {
          if (primary.loading) return
          const view = query.read()
          values.push(view.error ?? view.data)
        })
      })
      disposers.push(owner.dispose)
      if (mode === 'failure') first.reject(error)
      else first.resolve('ready')
      await drain()
      expect(calls).toBe(1)
      expect(values).toEqual([mode === 'failure' ? error : 'ready'])

      const retry = createRoot(() => query.read())
      disposers.push(retry.dispose)
      expect(calls).toBe(2)
      expect(retry.value.loading).toBe(true)
      next.resolve('next')
      await drain()
      expect(retry.value.data).toBe('next')
    },
  )

  it('distinguishes an explicit undefined key from invalidating every key', async () => {
    const pending = deferred<string>()
    const requests: AbortSignal[] = []
    const query = resource<string, string | undefined>(({ signal }) => {
      requests.push(signal)
      return pending.promise
    })
    query.prefetch('first', undefined)
    query.prefetch('second')
    query.mutate('third', 'cached')

    const { invalidate } = query
    invalidate(undefined)
    expect(requests.map(signal => signal.aborted)).toEqual([true, false])
    const owner = createRoot(() => query.read('third'))
    disposers.push(owner.dispose)
    expect(owner.value.data).toBe('cached')
    expect(requests).toHaveLength(2)
    owner.dispose()

    invalidate()
    expect(requests[1]!.aborted).toBe(true)
    pending.resolve('obsolete')
    await drain()
  })

  it('invalidates a pending graph generation and ignores its stale completion', async () => {
    const requests = [deferred<string>(), deferred<string>()]
    let calls = 0
    const query = resource<string, string>({
      fetch: () => requests[calls++]!.promise,
      suspense: true,
    })
    const container = document.createElement('div')
    const Child = () => {
      const result = query.read('key')
      return { type: 'span', props: { children: reactive(() => result.data) } }
    }
    disposers.push(
      render(
        () => ({
          type: Suspense as never,
          props: { fallback: 'loading', children: { type: Child, props: {} } },
        }),
        container,
      ),
    )
    query.invalidate('key')
    await drain()
    requests[0]!.resolve('stale')
    await drain()
    expect(container.textContent).toBe('loading')
    requests[1]!.resolve('current')
    await drain()
    expect(container.textContent).toBe('current')
    expect(calls).toBe(2)
  })

  it('supports a first data read from cleanup without an uninitialized projection value', async () => {
    const query = resource<string, string>(() => Promise.resolve('ready'))
    const trigger = createSignal(0)
    const values: (string | undefined)[] = []
    const owner = createRoot(() => {
      const result = query.read('key')
      createEffect(() => {
        trigger()
        onCleanup(() => {
          values.push(result.data)
        })
      })
    })
    disposers.push(owner.dispose)
    await drain()
    batch(() => trigger(1))
    expect(values).toEqual(['ready'])
  })

  it('preserves a live reader snapshot after LRU eviction and refreshes through a new entry', async () => {
    const failure = new Error('cached failure')
    let calls = 0
    const query = resource<string, string>({
      fetch: (_, key) => {
        calls++
        return calls === 1 ? Promise.reject(failure) : Promise.resolve(key)
      },
      cache: { maxEntries: 1, cacheErrors: true },
    })
    const owner = createRoot(() => query.read('first'))
    disposers.push(owner.dispose)
    await drain()
    expect(owner.value.error).toBe(failure)
    query.prefetch('second')
    await drain()
    expect(owner.value.error).toBe(failure)
    expect(owner.value.loading).toBe(false)
    owner.value.refresh()
    await drain()
    expect(owner.value.data).toBe('first')
    expect(owner.value.error).toBeUndefined()
    expect(calls).toBe(3)
  })

  it('replaces a pending request when nested store fields change under a fixed cache key', async () => {
    const args = $store({ filters: { page: 1 } })
    const pages: number[] = []
    const signals: AbortSignal[] = []
    const first = deferred<number>()
    const query = resource<number, typeof args>({
      key: 'users',
      fetch: async ({ signal }, input) => {
        signals.push(signal)
        pages.push(input.filters.page)
        return input.filters.page === 1 ? first.promise : input.filters.page
      },
    })
    const reader = createRoot(() => query.read(args))
    disposers.push(reader.dispose)
    args.filters.page = 2
    await drain()
    expect(pages).toEqual([1, 2])
    expect(signals[0]!.aborted).toBe(true)
    expect(reader.value.data).toBe(2)
    first.resolve(1)
    await drain()
    expect(reader.value.data).toBe(2)
  })

  it('tracks a key getter while reading, prefetching and mutating the same arguments', async () => {
    const owner = createSignal<string | undefined>(undefined)
    const calls: string[] = []
    const query = resource<string, string>({
      get key() {
        return owner()
      },
      fetch: async (_, id) => {
        const value = owner() ?? id
        calls.push(value)
        return value
      },
    })
    query.prefetch('item')
    await drain()
    owner('A')
    query.mutate('item', 'for-A')
    const reader = createRoot(() => query.read('item'))
    disposers.push(reader.dispose)
    expect(reader.value.data).toBe('for-A')
    owner('B')
    await drain()
    expect(reader.value.data).toBe('B')
    query.mutate('item', prev => `for-${prev}`)
    expect(reader.value.data).toBe('for-B')
    owner('A')
    await drain()
    expect(reader.value.data).toBe('for-A')
    owner(undefined)
    await drain()
    expect(reader.value.data).toBe('item')
    expect(calls).toEqual(['item', 'B'])
  })

  it.each(['read', 'prefetch', 'mutate'])(
    'compares a custom key against the arguments saved at %s time',
    async operation => {
      const args = { id: 'users', pages: [1] }
      const pages: number[] = []
      const query = resource<number, typeof args>({
        key: input => input.id,
        fetch: async (_, input) => {
          pages.push(input.pages[0]!)
          return input.pages[0]!
        },
      })
      if (operation === 'mutate') query.mutate(args, 1)
      else if (operation === 'prefetch') query.prefetch(args)
      else disposers.push(createRoot(() => query.read(args)).dispose)
      await drain()
      args.pages[0] = 2
      const reader = createRoot(() => query.read(args))
      disposers.push(reader.dispose)
      await drain()
      expect(reader.value.data).toBe(2)
      const same = createRoot(() => query.read({ pages: [2], id: 'users' }))
      disposers.push(same.dispose)
      await drain()
      expect(same.value.data).toBe(2)
      expect(pages).toEqual(operation === 'mutate' ? [2] : [1, 2])
    },
  )

  it.each(['first', 'second'])(
    'keeps the original arguments when prefetch joins a pending key before reading %s',
    async page => {
      const calls: string[] = []
      const signals: AbortSignal[] = []
      const first = deferred<string>()
      const query = resource<string, string>({
        key: 'users',
        fetch: async ({ signal }, value) => {
          signals.push(signal)
          calls.push(value)
          return value === 'first' ? first.promise : value
        },
      })
      query.prefetch('first')
      query.prefetch('second')
      expect(calls).toEqual(['first'])
      const reader = createRoot(() => query.read(page))
      disposers.push(reader.dispose)
      first.resolve('first')
      await drain()
      expect(reader.value.data).toBe(page)
      expect(calls).toEqual(page === 'first' ? ['first'] : ['first', 'second'])
      expect(signals[0]!.aborted).toBe(page === 'second')
    },
  )

  it.each(['prefetch', 'mutate'])('reuses %s work until the reset value changes', async mode => {
    const reset = createSignal(1)
    const calls: number[] = []
    const query = resource<number, void>({
      reset: reactive(reset),
      fetch: async () => {
        calls.push(reset())
        return reset()
      },
    })
    if (mode === 'prefetch') query.prefetch()
    else query.mutate(undefined, 1)
    const reader = createRoot(() => query.read())
    disposers.push(reader.dispose)
    await drain()
    expect(reader.value.data).toBe(1)
    expect(calls).toEqual(mode === 'prefetch' ? [1] : [])
    reset(2)
    await drain()
    expect(reader.value.data).toBe(2)
    expect(calls).toEqual(mode === 'prefetch' ? [1, 2] : [2])
  })

  it('does not subscribe imperative prefetch or mutate callers to reset', async () => {
    const reset = createSignal(1)
    let runs = 0
    const query = resource<number, string>({ reset: reactive(reset), fetch: async () => 1 })
    const owner = createRoot(() =>
      createEffect(() => {
        runs++
        query.prefetch('first')
        query.mutate('second', 2)
      }),
    )
    disposers.push(owner.dispose)
    await drain()
    reset(2)
    await drain()
    expect(runs).toBe(1)
  })

  it('treats consecutive NaN reset values as the same token', async () => {
    let calls = 0
    const query = resource<number, void>({ reset: NaN, fetch: async () => ++calls })
    const first = createRoot(() => query.read())
    disposers.push(first.dispose)
    await drain()
    const second = createRoot(() => query.read())
    disposers.push(second.dispose)
    await drain()
    expect(second.value.data).toBe(1)
    expect(calls).toBe(1)
  })

  it('does not relabel pending work with a reset value from a later prefetch', async () => {
    const reset = createSignal(1)
    const calls: number[] = []
    const query = resource<number, void>({
      reset: reactive(reset),
      fetch: async () => {
        calls.push(reset())
        return reset()
      },
    })
    query.prefetch()
    reset(2)
    query.prefetch()
    const reader = createRoot(() => query.read())
    disposers.push(reader.dispose)
    await drain()
    expect(calls).toEqual([1, 2])
    expect(reader.value.data).toBe(2)
  })

  it.each(['args', 'reset', 'revalidate'])(
    'prefetches new work for a settled custom key after a change to %s',
    async change => {
      const reset = createSignal(1)
      const calls: string[] = []
      const query = resource<string, string>({
        key: 'shared',
        reset: reactive(reset),
        fetch: async (_, arg) => {
          calls.push(arg)
          return `${arg}:${calls.length}`
        },
      })
      query.prefetch('first')
      await drain()
      query.prefetch('first')
      expect(calls).toEqual(['first'])
      if (change === 'reset') reset(2)
      if (change === 'revalidate') query.mutate('first', 'draft', { revalidate: true })
      const arg = change === 'args' ? 'second' : 'first'
      query.prefetch(arg)
      await drain()
      expect(calls).toEqual(['first', arg])
      const owner = createRoot(() => query.read(arg))
      disposers.push(owner.dispose)
      expect(owner.value.loading).toBe(false)
      expect(owner.value.data).toBe(`${arg}:2`)
      expect(calls).toHaveLength(2)
    },
  )

  it.each([false, true])('honors cacheErrors=%s on repeated prefetches', async cacheErrors => {
    let calls = 0
    const error = new Error('failed')
    const query = resource<string>({
      cache: { cacheErrors },
      fetch: async () => {
        if (++calls === 1) throw error
        return 'retried'
      },
    })
    query.prefetch()
    await drain()
    query.prefetch()
    await drain()
    const owner = createRoot(() => query.read())
    disposers.push(owner.dispose)
    expect(calls).toBe(cacheErrors ? 1 : 2)
    expect(owner.value.error).toBe(cacheErrors ? error : undefined)
    if (cacheErrors) owner.value.refresh()
    await drain()
    expect(owner.value.data).toBe('retried')
    expect(calls).toBe(2)
  })

  it('keeps a stale value visible without loading while prefetch revalidates it', async () => {
    const next = deferred<string>()
    let calls = 0
    const query = resource<string>({
      cache: { ttlMs: 0, staleWhileRevalidate: true },
      fetch: () => (++calls === 1 ? Promise.resolve('old') : next.promise),
    })
    const owner = createRoot(() => query.read())
    disposers.push(owner.dispose)
    await drain()
    query.prefetch()
    expect(calls).toBe(2)
    expect(owner.value.data).toBe('old')
    expect(owner.value.loading).toBe(false)
    next.resolve('new')
    await drain()
    expect(owner.value.data).toBe('new')
  })

  it('replaces an in-flight generation when the explicit reset token changes', async () => {
    const requests = [deferred<string>(), deferred<string>()]
    const signals: AbortSignal[] = []
    const reset = createSignal(0)
    const query = resource<string, string>({
      fetch: ({ signal }) => {
        signals.push(signal)
        return requests[signals.length - 1]!.promise
      },
      reset: reactive(reset),
    })
    const owner = createRoot(() => query.read('key'))
    disposers.push(owner.dispose)
    batch(() => reset(1))
    expect(signals).toHaveLength(2)
    expect(signals[0]!.aborted).toBe(true)
    requests[0]!.resolve('superseded')
    await drain()
    expect(owner.value.data).toBeUndefined()
    expect(owner.value.loading).toBe(true)
    requests[1]!.resolve('current')
    await drain()
    expect(owner.value.data).toBe('current')
  })
})

it('updates Resource conditional rows after a key change with the same boolean', async () => {
  const key = createSignal('one')
  const requests = [deferred<string[]>(), deferred<string[]>()]
  const calls: string[] = []
  const query = resource<string[], string>({
    fetch: (_, id) => {
      calls.push(id)
      return requests[id === 'one' ? 0 : 1]!.promise
    },
    suspense: true,
  })
  const container = document.createElement('div')
  const Child = () => {
    const data = query.read(reactive(() => key()))
    const parent = document.createElement('section')
    const start = document.createComment('start'),
      end = document.createComment('end')
    parent.append(start, end)
    const binding = createConditional(
      () => data.data?.length === 0,
      () => 'empty',
      createElement,
      () => data.data?.map(text => ({ type: 'b', props: { children: text } })),
      start,
      end,
      { trackBranchReads: true },
    )
    onCleanup(binding.dispose)
    return parent
  }
  disposers.push(
    render(
      () => ({
        type: Suspense as never,
        props: { fallback: 'loading', children: { type: Child, props: {} } },
      }),
      container,
    ),
  )
  expect(container.textContent).toBe('loading')
  requests[0]!.resolve(['first', 'second'])
  await drain()
  expect(container.textContent).toBe('firstsecond')
  key('two')
  await drain()
  expect(calls).toEqual(['one', 'two'])
  expect(container.textContent).toBe('loading')
  requests[1]!.resolve(['third'])
  await drain()
  expect(container.textContent).toBe('third')
})
