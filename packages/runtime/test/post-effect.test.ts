import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import {
  __fictPopContext,
  __fictPushContext,
  __fictUsePostEffect,
  createPostEffect,
  insert,
} from '../src/internal'
import {
  batch,
  createEffect,
  createElement,
  createRef,
  createRoot,
  createSuspenseToken,
  ErrorBoundary,
  onCleanup,
  onMount,
  render,
  startTransition,
  Suspense,
  type FictNode,
} from '../src/index'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const vnode = (type: unknown, props: Record<string, unknown> | null = null) =>
  ({ type, props }) as unknown as FictNode

/** `<p>{read()}</p>` as the compiler emits it. */
function text(read: () => FictNode): HTMLElement {
  const p = document.createElement('p')
  insert(p, read, createElement)
  return p
}

describe('createPostEffect', () => {
  let stop: (() => void) | undefined
  const host = document.createElement('div')
  document.body.append(host)
  const mount = (view: () => FictNode) => {
    stop = render(view, host)
    return stop
  }
  afterEach(() => {
    stop?.()
    stop = undefined
    host.replaceChildren()
  })

  it('starts when the DOM is connected and refs are set', () => {
    const ref = createRef<HTMLElement>()
    const seen: unknown[] = []
    const Child = () => {
      createPostEffect(() => {
        seen.push(ref.current?.isConnected, ref.current?.textContent)
      })
      seen.push(ref.current)
      return vnode('b', { ref, children: 'ready' })
    }
    mount(() => vnode('section', { children: vnode(Child) }))
    expect(seen).toEqual([null, true, 'ready'])
  })

  it('shares the order of the source with mount callbacks', () => {
    const order: string[] = []
    mount(() => {
      onMount(() => void order.push('mount 1'))
      createPostEffect(() => void order.push('effect 1'))
      createEffect(() => void order.push('setup'))
      onMount(() => void order.push('mount 2'))
      createPostEffect(() => void order.push('effect 2'))
      order.push('view')
      return null
    })
    expect(order).toEqual(['setup', 'view', 'mount 1', 'effect 1', 'mount 2', 'effect 2'])
  })

  it('starts at once without a root or in a mounted one', () => {
    const order: string[] = []
    const stopDetached = createPostEffect(() => void order.push('detached'))
    expect(order).toEqual(['detached'])
    stopDetached()
    mount(() => {
      onMount(() => {
        setTimeout(() => order.push('timer'))
      })
      return null
    })
    const { dispose } = createRoot(() => {
      createPostEffect(() => void order.push('root'))
      order.push('body')
    })
    expect(order).toEqual(['detached', 'body', 'root'])
    dispose()
  })

  it('runs again after the DOM bindings of a change', async () => {
    const n = createSignal(0)
    const seen: string[] = []
    mount(() => {
      // The effect subscribes before the binding does.
      createPostEffect(() => void seen.push(`${n()}:${host.textContent}`))
      return text(() => n())
    })
    n(1)
    await tick()
    batch(() => n(2))
    expect(seen).toEqual(['0:0', '1:1', '2:2'])
  })

  it('shows what one effect writes before the next one runs', async () => {
    const n = createSignal(3)
    const doubled = createSignal(0)
    const seen: string[] = []
    mount(() => {
      createPostEffect(() => {
        doubled(n() * 2)
      })
      createPostEffect(() => void seen.push(`${n()}:${doubled()}:${host.textContent}`))
      return text(() => doubled())
    })
    n(1)
    await tick()
    n(2)
    await tick()
    expect(seen).toEqual(['3:6:6', '1:2:2', '2:4:4'])
  })

  it('updates a ref before the next mount effect without flushing an unrelated batch', () => {
    const outside = createSignal(0)
    const shared = createSignal(0)
    const seen: number[] = []
    const watched: number[] = []
    const { dispose } = createRoot(() => {
      createEffect(() => void seen.push(outside()))
      createEffect(() => void watched.push(shared()))
    })
    const visible = createSignal(false)
    const ref = createRef<HTMLButtonElement>()
    try {
      batch(() => {
        outside(1)
        mount(() => {
          createPostEffect(() => {
            visible(true)
            shared(1)
          })
          createPostEffect(() => {
            if (visible() && ref.current) ref.current.title = 'ready'
          })
          return text(() => (visible() ? vnode('button', { ref }) : null))
        })
        expect(host.querySelector('button')?.title).toBe('ready')
        expect(seen).toEqual([0])
        expect(watched).toEqual([0])
        outside(2)
        shared(2)
      })
      expect(seen).toEqual([0, 2])
      expect(watched).toEqual([0, 2])
    } finally {
      dispose()
    }
  })

  it('commits the first write when a branch mounts during a flush', () => {
    const show = createSignal(false)
    const seen: string[] = []
    const Child = () => {
      const width = createSignal(0)
      createPostEffect(() => width(3))
      createPostEffect(() => void seen.push(`${width()}/${host.textContent}`))
      return text(() => width())
    }
    mount(() => text(() => (show() ? vnode(Child) : null)))
    batch(() => show(true))
    expect(seen).toEqual(['3/3'])
  })

  it('keeps a write that follows a synchronous batch in the mount callback', () => {
    const width = createSignal(0)
    const seen: string[] = []
    const outside = createSignal(0)
    const dispose = createEffect(() => void outside())
    try {
      outside(1)
      mount(() => {
        createPostEffect(() => {
          batch(() => outside(2))
          width(3)
        })
        createPostEffect(() => void seen.push(`${width()}/${host.textContent}`))
        return text(() => width())
      })
      expect(seen).toEqual(['3/3'])
    } finally {
      dispose()
    }
  })

  it('finishes a newly mounted branch before starting the next queued sibling', () => {
    const show = createSignal(false)
    const log: string[] = []
    const branch = (id: string) => {
      const Child = () => {
        createPostEffect(() => void log.push(id + ' first'))
        onMount(() => void log.push(id + ' last'))
        return id
      }
      return text(() => (show() ? vnode(Child) : null))
    }
    mount(() => vnode('section', { children: [branch('a'), branch('b')] }))
    batch(() => show(true))
    expect(log).toEqual(['a first', 'a last', 'b first', 'b last'])
  })

  it('commits an earlier pending binding when the mount effect writes it again', () => {
    const width = createSignal(0)
    const seen: string[] = []
    mount(() => {
      onMount(() => width(2))
      createPostEffect(() => width(3))
      createPostEffect(() => void seen.push(`${width()}/${host.textContent}`))
      return text(() => width())
    })
    expect(seen).toEqual(['3/3'])
  })

  it('cleans up before the next run and when its root is disposed', async () => {
    const n = createSignal(0)
    const log: string[] = []
    const dispose = mount(() => {
      createPostEffect(() => {
        const value = n()
        log.push(`run ${value}`)
        onCleanup(() => log.push(`registered ${value}`))
        return () => log.push(`returned ${value}`)
      })
      return text(() => n())
    })
    n(1)
    await tick()
    dispose()
    n(2)
    await tick()
    expect(log).toEqual([
      ...['run 0', 'returned 0', 'registered 0'],
      ...['run 1', 'returned 1', 'registered 1'],
    ])
  })

  it('does not start after its owner is gone', () => {
    const run = vi.fn()
    expect(() =>
      render(() => {
        createPostEffect(run)
        throw new Error('no view')
      }, host),
    ).toThrow('no view')
    const stopEarly = vi.fn()
    mount(() => {
      const dispose = createPostEffect(stopEarly)
      onMount(dispose)
      dispose()
      return null
    })
    expect(run).not.toHaveBeenCalled()
    expect(stopEarly).not.toHaveBeenCalled()
  })

  it('disposes what it rendered before that content sees the change', async () => {
    const n = createSignal(0)
    const log: string[] = []
    const target = document.createElement('div')
    const Inner = () => {
      createEffect(() => void log.push(`inner ${n()}`))
      createPostEffect(() => void log.push(`mounted ${n()} ${target.textContent}`))
      return text(() => n())
    }
    mount(() => {
      createPostEffect(() => {
        const value = n()
        const unmount = render(() => vnode(Inner), target)
        log.push(`outer ${value}`)
        return () => {
          unmount()
          log.push(`gone ${value}`)
        }
      })
      return text(() => n())
    })
    const first = log.splice(0)
    n(1)
    await tick()
    expect(first).toEqual(['inner 0', 'mounted 0 0', 'outer 0'])
    expect(log).toEqual(['gone 0', 'inner 1', 'mounted 1 1', 'outer 1'])
  })

  it('renders content of a batch in its first run like any other content', async () => {
    const n = createSignal(0)
    const shown = createSignal(false)
    const seen: string[] = []
    mount(() => {
      createPostEffect(() => void seen.push(`${n()}:${host.textContent}`))
      createPostEffect(() => {
        batch(() => shown(true))
      })
      return text(() => (shown() ? vnode(() => text(() => n())) : null))
    })
    n(1)
    await tick()
    n(2)
    await tick()
    expect(seen).toEqual(['0:', '1:1', '2:2'])
  })

  it('keeps the other work of a flush when a callback throws', async () => {
    const n = createSignal(0)
    const log: string[] = []
    const { dispose } = createRoot(() => {
      createPostEffect(() => void log.push(`first ${n()}`))
      createPostEffect(() => {
        if (n() === 1) throw new Error('broken effect')
      })
      createPostEffect(() => void log.push(`last ${n()}`))
      createEffect(() => void log.push(`binding ${n()}`))
    })
    log.length = 0
    expect(() => batch(() => n(1))).toThrow('broken effect')
    expect(log).toEqual(['binding 1', 'first 1'])
    await tick()
    expect(log).toEqual(['binding 1', 'first 1', 'last 1'])
    batch(() => n(2))
    expect(log.slice(3)).toEqual(['binding 2', 'first 2', 'last 2'])
    dispose()
  })

  it('keeps bindings that wait behind a callback when a binding throws', async () => {
    const n = createSignal(0)
    const log: string[] = []
    const { dispose } = createRoot(() => {
      createPostEffect(() => void log.push(`effect ${n()}`))
      createEffect(() => {
        if (n() === 1) throw new Error('broken binding')
      })
      createEffect(() => void log.push(`binding ${n()}`))
    })
    log.length = 0
    expect(() => batch(() => n(1))).toThrow('broken binding')
    expect(log).toEqual([])
    await tick()
    expect(log).toEqual(['binding 1', 'effect 1'])
    dispose()
  })

  it('stays behind the bindings of its own priority', async () => {
    const low = createSignal(0)
    const high = createSignal(0)
    const log: string[] = []
    const { dispose } = createRoot(() => {
      createPostEffect(() => void log.push(`low effect ${low()}`))
      createPostEffect(() => {
        log.push(`high effect ${high()}`)
      })
      createEffect(() => void log.push(`low binding ${low()}`))
      createEffect(() => void log.push(`high binding ${high()}`))
    })
    log.length = 0
    startTransition(() => low(1))
    high(1)
    await tick()
    expect(log).toEqual(['high binding 1', 'high effect 1', 'low binding 1', 'low effect 1'])
    dispose()
  })

  it('lets urgent bindings overtake a transition that has effects left', async () => {
    const low = createSignal(0)
    const high = createSignal(0)
    const log: string[] = []
    const { dispose } = createRoot(() => {
      createPostEffect(() => {
        log.push(`low effect ${low()}`)
        if (low()) high(1)
      })
      createPostEffect(() => void log.push(`low effect too ${low()}`))
      createEffect(() => void log.push(`high binding ${high()}`))
    })
    log.length = 0
    startTransition(() => low(1))
    await tick()
    expect(log).toEqual(['low effect 1', 'high binding 1', 'low effect too 1'])
    dispose()
  })

  it('sends errors to the nearest boundary', async () => {
    const n = createSignal(0)
    const log: string[] = []
    const Unsafe = () => {
      createPostEffect(() => {
        log.push(`unsafe ${n()}`)
        if (n() === 1) throw new Error('effect failed')
      })
      createPostEffect(() => void log.push(`sibling ${n()}`))
      return text(() => `ok ${n()}`)
    }
    mount(() =>
      vnode(ErrorBoundary, {
        fallback: (error: Error) => error.message,
        children: vnode(Unsafe),
      }),
    )
    expect(host.textContent).toBe('ok 0')
    n(1)
    await tick()
    expect(host.textContent).toBe('effect failed')
    n(2)
    await tick()
    expect(log).toEqual(['unsafe 0', 'sibling 0', 'unsafe 1'])
  })

  it('waits until suspended content is shown', async () => {
    const token = createSuspenseToken()
    let ready = false
    const log: string[] = []
    const Lazy = () => {
      createPostEffect(() => void log.push(`effect ${host.textContent}`))
      if (!ready) throw token.token
      return text(() => 'loaded')
    }
    mount(() => vnode(Suspense, { fallback: 'loading', children: vnode(Lazy) }))
    expect(host.textContent).toBe('loading')
    expect(log).toEqual([])
    ready = true
    token.resolve()
    await tick()
    expect(log).toEqual(['effect loaded'])
  })

  it('stops a callback that writes what it reads', async () => {
    const n = createSignal(0)
    const seen: number[] = []
    mount(() => {
      createPostEffect(() => {
        seen.push(n())
        if (n() < 3) n(n() + 1)
      })
      return text(() => n())
    })
    await tick()
    expect(seen).toEqual([0, 1, 2, 3])
    expect(host.textContent).toBe('3')
  })

  it('is created once for a hook slot', () => {
    const run = vi.fn()
    const ctx = __fictPushContext()
    try {
      ctx.rendering = true
      __fictUsePostEffect(ctx, run)
      __fictUsePostEffect(ctx, run, { name: 'named' }, 3)
      ctx.cursor = 0
      __fictUsePostEffect(ctx, run)
      __fictUsePostEffect(ctx, run, 3)
      // Resumable state cannot hold functions, so a saved scope skips these slots.
      expect(ctx.slots.map(slot => typeof slot)).toEqual(['function', , , 'function'])
      ctx.rendering = false
      expect(() => __fictUsePostEffect(ctx, run)).toThrow(/__fictUsePostEffect|E_HOOK_RENDER/)
    } finally {
      __fictPopContext()
    }
    expect(run).toHaveBeenCalledTimes(2)
  })
})
