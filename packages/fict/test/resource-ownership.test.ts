/// <reference lib="es2021.weakref" />

import { afterEach, expect, it } from 'vitest'
import { createRoot, render, Suspense } from '@fictjs/runtime'
import { createSignal, reactive } from '@fictjs/runtime/advanced'
import { __resetReactiveState } from '@fictjs/runtime/internal'
import { getCurrentRoot, withRootContext } from '../../runtime/src/lifecycle'
import { resource } from '../src/resource'

const disposers: (() => void)[] = []
afterEach(() => {
  while (disposers.length) disposers.pop()!()
  __resetReactiveState()
})
const drain = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const request = () => {
  let resolve!: (value: string) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<string>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject, signal: undefined as AbortSignal | undefined }
}

const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc

// Keep the fetcher separate from the caller's arguments. An AbortError
// can hold the abort call stack, including the resource, until formatted.
function createQuery(held: ReturnType<typeof request>, cached: boolean) {
  const fetch = ({ signal }: { signal: AbortSignal }) => {
    held.signal = signal
    return held.promise
  }
  const query = resource<string, { payload: Uint8Array }>({
    key: 'stable',
    suspense: false,
    cache: { mode: cached ? 'memory' : 'none' },
    fetch,
  })
  return { query, fetch: new WeakRef(fetch) }
}

for (const retainSignal of [false, true]) {
  it.skipIf(!collect).each(['read', 'prefetch', 'invalidate', 'prefetch-invalidate'])(
    `disconnects aborted %s inputs from a pending transport (keep signal = ${retainSignal})`,
    async mode => {
      const held = request()
      const retained = (() => {
        const { query, fetch } = createQuery(held, mode === 'invalidate')
        const args = { payload: new Uint8Array(1024 * 1024) }
        if (mode === 'prefetch-invalidate') {
          query.prefetch(args)
          query.invalidate()
        } else {
          const owner = createRoot(() => {
            if (mode === 'prefetch') query.prefetch(args)
            else query.read(args)
          })
          owner.dispose()
          if (mode === 'invalidate') query.invalidate()
        }
        return { fetch, args: new WeakRef(args) }
      })()
      try {
        expect(held.signal?.aborted).toBe(true)
        if (!retainSignal) held.signal = undefined
        for (let i = 0; i < 4; i++) {
          await new Promise(resolve => setTimeout(resolve, 0))
          collect!()
        }
        expect(retained.args.deref() === undefined).toBe(true)
        if (retainSignal) expect(held.signal?.aborted).toBe(true)
        else expect(retained.fetch.deref() === undefined).toBe(true)
      } finally {
        // The transport may outlive the reader and ignore cancellation completely.
        if (retainSignal) held.resolve('late')
        else held.reject(new Error('late failure'))
        await drain()
      }
    },
  )
}

it.each(['graph', 'legacy', 'plain'])(
  'no-cache %s readers cancel only after the last owner leaves',
  async kind => {
    const requests: ReturnType<typeof request>[] = []
    const query = resource<string, string>({
      suspense: kind !== 'plain',
      cache: { mode: 'none' },
      fetch: ({ signal }) => {
        const next = request()
        next.signal = signal
        requests.push(next)
        return next.promise
      },
    })
    const mount = () => {
      const container = document.createElement('div')
      const dispose = render(
        () => ({
          type: Suspense as never,
          props: {
            fallback: 'loading',
            children: {
              type: () => {
                const result = query.read('shared')
                return {
                  type: 'span',
                  props: { children: kind === 'graph' ? reactive(() => result.data) : result.data },
                }
              },
              props: {},
            },
          },
        }),
        container,
      )
      disposers.push(dispose)
      return { container, dispose }
    }
    const a = mount(),
      b = mount()
    expect(requests).toHaveLength(1)
    a.dispose()
    expect(requests[0]!.signal!.aborted).toBe(false)
    b.dispose()
    expect(requests[0]!.signal!.aborted).toBe(true)
    const c = mount()
    expect(requests).toHaveLength(2)
    requests[0]!.resolve('obsolete')
    await drain()
    expect(c.container.textContent).toBe(kind === 'plain' ? '' : 'loading')
    requests[1]!.resolve('ready')
    await drain()
    if (kind !== 'plain') expect(c.container.textContent).toBe('ready')
    expect(requests).toHaveLength(2)
  },
)

it.each(['graph', 'legacy'])(
  'reset releases a no-cache %s wait before its abandoned transport settles',
  async kind => {
    const key = createSignal(0)
    const requests: ReturnType<typeof request>[] = []
    const query = resource<string, number>({
      suspense: true,
      cache: { mode: 'none' },
      fetch: ({ signal }) => {
        const next = request()
        next.signal = signal
        requests.push(next)
        return next.promise
      },
    })
    const container = document.createElement('div')
    disposers.push(
      render(
        () => ({
          type: Suspense as never,
          props: {
            fallback: 'loading',
            resetKeys: reactive(() => key()),
            children: {
              type: () => {
                const result = query.read(key())
                return {
                  type: 'span',
                  props: { children: kind === 'graph' ? reactive(() => result.data) : result.data },
                }
              },
              props: {},
            },
          },
        }),
        container,
      ),
    )
    expect(container.textContent).toBe('loading')
    key(1)
    await drain()
    expect(requests[0]!.signal!.aborted).toBe(true)
    expect(requests).toHaveLength(2)
    requests[0]!.reject('obsolete')
    await drain()
    expect(container.textContent).toBe('loading')
    requests[1]!.resolve('ready')
    await drain()
    expect(container.textContent).toBe('ready')
  },
)

it('only keeps no-cache mutations for active readers', () => {
  const query = resource<string, string>({
    cache: { mode: 'none' },
    fetch: () => new Promise(() => {}),
  })
  query.mutate('key', 'unowned')
  const first = createRoot(() => query.read('key'))
  disposers.push(first.dispose)
  expect(first.value.data).toBeUndefined()
  query.mutate('key', 'active')
  expect(first.value.data).toBe('active')
  first.dispose()

  query.mutate('key', 'after disposal')
  const second = createRoot(() => query.read('key'))
  disposers.push(second.dispose)
  expect(second.value.data).toBeUndefined()
  expect(second.value.loading).toBe(true)
})

it.skipIf(!collect).each(['mutate', 'updater', 'reset', 'prefetch'])(
  'releases unowned no-cache inputs after %s',
  async mode => {
    const query = resource<Uint8Array, Map<string, number>>({
      cache: { mode: 'none' },
      fetch: async () => new Uint8Array(),
      reset: reactive(() => {
        if (mode === 'reset' || mode === 'prefetch') throw new Error('reset')
      }),
    })
    const ref = (() => {
      const key = new Map([['key', 1]])
      const payload = new Uint8Array(1024)
      if (mode === 'mutate') query.mutate(key, payload)
      else if (mode === 'prefetch') expect(() => query.prefetch(key)).toThrow('reset')
      else
        expect(() =>
          query.mutate(key, () => {
            throw new Error('updater')
          }),
        ).toThrow(mode)
      return new WeakRef(mode === 'mutate' ? payload : key)
    })()
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      collect!()
    }
    expect(ref.deref() === undefined).toBe(true)
    query.invalidate()
  },
)

it.skipIf(!collect)(
  'releases completed no-cache prefetches while the caller stays mounted',
  async () => {
    const owner = createRoot(() => {
      return Array.from({ length: 24 }, (_, i) => {
        const fetch = () => (i % 2 ? Promise.reject(i) : Promise.resolve(i))
        const query = resource({ fetch, cache: { mode: 'none' }, suspense: false })
        query.prefetch()
        return new WeakRef(fetch)
      })
    })
    disposers.push(owner.dispose)
    await drain()
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      collect!()
    }
    expect(owner.value.filter(entry => entry.deref())).toHaveLength(0)
    owner.dispose()
  },
)

it.skipIf(!collect)(
  'releases retired prefetch registrations while a shared read is still pending',
  async () => {
    const next = request()
    let requests = 0
    const query = resource({
      cache: { mode: 'none' },
      suspense: false,
      fetch({ signal }) {
        requests++
        next.signal = signal
        return next.promise
      },
    })
    const reader = createRoot(() => query.read())
    disposers.push(reader.dispose)
    const handles = Array.from({ length: 24 }, () => {
      const owner = createRoot(() => {
        query.prefetch()
        const { cleanups } = getCurrentRoot()!
        const handle = cleanups[cleanups.length - 1]!
        return new WeakRef(handle)
      })
      owner.dispose()
      return owner.value
    })
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      collect!()
    }
    expect(handles.filter(entry => entry.deref())).toHaveLength(0)
    expect(requests).toBe(1)
    expect(next.signal!.aborted).toBe(false)
    next.resolve('shared')
    await drain()
    expect(reader.value.data).toBe('shared')
  },
)

it('skips prefetch when the owner retires its cleanup during registration', async () => {
  const next = request()
  let requests = 0
  const query = resource({
    cache: { mode: 'none' },
    suspense: false,
    fetch({ signal }) {
      requests++
      next.signal = signal
      return next.promise
    },
  })
  const retired = createRoot(() => getCurrentRoot()!)
  retired.dispose()
  withRootContext(retired.value, () => query.prefetch())
  expect(requests).toBe(0)
  const reader = createRoot(() => query.read())
  disposers.push(reader.dispose)
  withRootContext(retired.value, () => query.prefetch())
  expect(requests).toBe(1)
  expect(next.signal!.aborted).toBe(false)
  reader.dispose()
  expect(next.signal!.aborted).toBe(true)
  next.resolve('obsolete')
  await drain()
})

it('a prefetch owner cannot cancel a request retained by a resource reader', async () => {
  const next = request()
  const query = resource<string, string>({
    cache: { mode: 'none' },
    fetch: ({ signal }) => {
      next.signal = signal
      return next.promise
    },
  })
  const prefetch = createRoot(() => query.prefetch('key'))
  const reader = createRoot(() => query.read('key'))
  disposers.push(prefetch.dispose, reader.dispose)
  prefetch.dispose()
  expect(next.signal!.aborted).toBe(false)
  reader.dispose()
  expect(next.signal!.aborted).toBe(true)
  next.reject('obsolete')
  await drain()
})

it('changing graph arguments cancels an unobserved initial request', async () => {
  const key = createSignal('a')
  const requests: ReturnType<typeof request>[] = []
  const query = resource<string, string>({
    suspense: true,
    cache: { mode: 'none' },
    fetch: ({ signal }) => {
      const next = request()
      next.signal = signal
      requests.push(next)
      return next.promise
    },
  })
  const container = document.createElement('div')
  disposers.push(
    render(
      () => ({
        type: Suspense as never,
        props: {
          fallback: 'loading',
          children: {
            type: () => {
              const result = query.read(reactive(() => key()))
              return { type: 'span', props: { children: reactive(() => result.data) } }
            },
            props: {},
          },
        },
      }),
      container,
    ),
  )
  key('b')
  await drain()
  expect(requests).toHaveLength(2)
  expect(requests[0]!.signal!.aborted).toBe(true)
  requests[1]!.resolve('B')
  await drain()
  expect(container.textContent).toBe('B')
  requests[0]!.resolve('obsolete')
  await drain()
  expect(container.textContent).toBe('B')
})

it('shares a request with a same-key prefetch inside the fetcher', async () => {
  const requests: ReturnType<typeof request>[] = []
  const query = resource<string, string>({
    fetch({ signal }, key) {
      const next = request()
      next.signal = signal
      requests.push(next)
      if (requests.length === 1) query.prefetch(key)
      return next.promise
    },
  })
  query.prefetch('shared')
  expect(requests).toHaveLength(1)
  expect(requests[0]!.signal!.aborted).toBe(false)
  requests[0]!.resolve('ready')
  await drain()
  const reader = createRoot(() => query.read('shared'))
  disposers.push(reader.dispose)
  expect(reader.value.data).toBe('ready')
})

it('keeps the new generation when a fetcher replaces its own pending value', async () => {
  const requests: ReturnType<typeof request>[] = []
  const query = resource<string, string>({
    suspense: false,
    fetch({ signal }, key) {
      const next = request()
      next.signal = signal
      requests.push(next)
      if (requests.length === 1) query.mutate(key, 'optimistic')
      return next.promise
    },
  })
  query.prefetch('shared')
  expect(requests[0]!.signal!.aborted).toBe(true)
  const reader = createRoot(() => query.read('shared'))
  disposers.push(reader.dispose)
  expect(reader.value.data).toBe('optimistic')
  reader.value.refresh()
  await drain()
  expect(requests).toHaveLength(2)
  requests[0]!.reject('obsolete')
  await drain()
  expect(requests[1]!.signal!.aborted).toBe(false)
  requests[1]!.resolve('ready')
  await drain()
  expect(reader.value.data).toBe('ready')
})

it('unowned no-cache prefetch releases its lease when the request settles', async () => {
  const requests: ReturnType<typeof request>[] = []
  const query = resource<string, string>({
    cache: { mode: 'none' },
    fetch: ({ signal }) => {
      const next = request()
      next.signal = signal
      requests.push(next)
      return next.promise
    },
  })
  query.prefetch('key')
  requests[0]!.resolve('done')
  await drain()
  const owner = createRoot(() => query.read('key'))
  disposers.push(owner.dispose)
  expect(requests).toHaveLength(2)
  owner.dispose()
  expect(requests[1]!.signal!.aborted).toBe(true)
})

it.each(['read', 'mutate'])(
  'allows an abort listener to invalidate a request during %s',
  async operation => {
    const first = request()
    const calls: string[] = []
    const query = resource<string, string>({
      key: 'shared',
      fetch({ signal }, arg) {
        calls.push(arg)
        if (calls.length > 1) return Promise.resolve(arg)
        signal.addEventListener('abort', () => query.invalidate('shared'))
        return first.promise
      },
    })
    query.prefetch('old')
    if (operation === 'mutate') query.mutate('new', 'obsolete')
    const owner = createRoot(() => query.read('new'))
    disposers.push(owner.dispose)
    first.resolve('stale')
    await drain()
    expect(calls).toEqual(['old', 'new'])
    expect(owner.value.data).toBe('new')
    expect(owner.value.loading).toBe(false)
  },
)

it.each(['read', 'mutate'])(
  'preserves the value written by an abort listener during %s',
  async operation => {
    const first = request()
    const calls: string[] = []
    const query = resource<string, string>({
      key: 'shared',
      fetch({ signal }, arg) {
        calls.push(arg)
        signal.addEventListener('abort', () => query.mutate('new', 'successor'))
        return first.promise
      },
    })
    query.prefetch('old')
    if (operation === 'mutate') query.mutate('new', 'obsolete')
    const owner = createRoot(() => query.read('new'))
    disposers.push(owner.dispose)
    first.resolve('stale')
    await drain()
    expect(calls).toEqual(['old'])
    expect(owner.value.data).toBe('successor')
    expect(owner.value.loading).toBe(false)
  },
)

it('does not cancel a replacement started inside a mutation updater', async () => {
  const next = request()
  const query = resource<string, string>(({ signal }) => {
    next.signal = signal
    return next.promise
  })
  query.mutate('key', () => {
    query.prefetch('key')
    return 'superseded'
  })
  const owner = createRoot(() => query.read('key'))
  disposers.push(owner.dispose)
  expect(next.signal?.aborted).toBe(false)
  next.resolve('successor')
  await drain()
  expect(owner.value.data).toBe('successor')
})

it.each(['one', 'all'])(
  'preserves the same-key successor started during invalidate %s',
  async mode => {
    const requests: ReturnType<typeof request>[] = []
    const query = resource<string, string>({
      suspense: false,
      fetch: ({ signal }) => {
        const next = request()
        next.signal = signal
        requests.push(next)
        if (requests.length === 1) {
          signal.addEventListener('abort', () => query.prefetch('key'))
        }
        return next.promise
      },
    })
    query.prefetch('key')
    if (mode === 'one') query.invalidate('key')
    else query.invalidate()
    expect(requests).toHaveLength(2)
    expect(requests[0]!.signal!.aborted).toBe(true)
    expect(requests[1]!.signal!.aborted).toBe(false)
    requests[1]!.resolve('successor')
    requests[0]!.reject('obsolete')
    await drain()
    const reader = createRoot(() => query.read('key'))
    disposers.push(reader.dispose)
    expect(requests).toHaveLength(2)
    expect(reader.value.data).toBe('successor')
  },
)

it('an abort callback can start an independent reader for the same key', async () => {
  const requests: ReturnType<typeof request>[] = []
  let readSuccessor: (() => string | undefined) | undefined
  const query = resource<string, string>({
    cache: { mode: 'none' },
    fetch: ({ signal }) => {
      const next = request()
      next.signal = signal
      requests.push(next)
      if (requests.length === 1) {
        signal.addEventListener('abort', () => {
          const successor = createRoot(() => query.read('key'))
          readSuccessor = () => successor.value.data
          disposers.push(successor.dispose)
        })
      }
      return next.promise
    },
  })
  const first = createRoot(() => query.read('key'))
  disposers.push(first.dispose)
  first.dispose()
  expect(requests).toHaveLength(2)
  expect(requests[1]!.signal!.aborted).toBe(false)
  requests[1]!.resolve('ready')
  requests[0]!.reject('obsolete')
  await drain()
  expect(readSuccessor?.()).toBe('ready')
})

it('legacy replay retains resolved no-cache entries across sequential pending reads', async () => {
  const requests = new Map<string, ReturnType<typeof request>[]>()
  const query = resource<string, string>({
    suspense: true,
    cache: { mode: 'none' },
    fetch: ({ signal }, key) => {
      const next = request()
      next.signal = signal
      const history = requests.get(key) ?? []
      history.push(next)
      requests.set(key, history)
      return next.promise
    },
  })
  const container = document.createElement('div')
  disposers.push(
    render(
      () => ({
        type: Suspense as never,
        props: {
          fallback: 'loading',
          children: {
            type: () => {
              const a = query.read('a').data
              const b = query.read('b').data
              return { type: 'span', props: { children: `${a}:${b}` } }
            },
            props: {},
          },
        },
      }),
      container,
    ),
  )
  requests.get('a')![0]!.resolve('A')
  await drain()
  expect(container.textContent).toBe('loading')
  expect(requests.get('b')).toHaveLength(1)
  requests.get('b')![0]!.resolve('B')
  await drain()
  expect(container.textContent).toBe('A:B')
  expect(requests.get('a')).toHaveLength(1)
  expect(requests.get('b')).toHaveLength(1)
})
