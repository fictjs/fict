import { describe, it, expect } from 'vitest'

import { render, ErrorBoundary, Fragment, createEffect, onMount, onDestroy } from '../src/index'
import { createRenderEffect, createSignal, reactive, type FictDevtoolsHook } from '../src/advanced'
import { __fictUseContext, bindEvent, createKeyedList, spread } from '../src/internal'

const nextTick = () => Promise.resolve()

const Thrower = () => {
  throw new Error('boom')
}

describe('ErrorBoundary', () => {
  it('captures render errors and shows fallback', async () => {
    const container = document.createElement('div')
    let captured: unknown = null

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'fallback',
          onError: err => {
            captured = err
          },
          children: { type: Thrower, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(captured).toBeInstanceOf(Error)
    expect(container.textContent).toBe('fallback')

    dispose()
  })

  it('disposes an initial fallback when onError throws', async () => {
    const container = document.createElement('div')
    const dependency = createSignal(0)
    let fallbackRuns = 0
    let fallbackDisposals = 0

    const Fallback = () => {
      createEffect(() => {
        dependency()
        fallbackRuns++
      })
      onDestroy(() => {
        fallbackDisposals++
      })
      return 'fallback'
    }

    expect(() =>
      render(
        () => ({
          type: ErrorBoundary,
          props: {
            fallback: { type: Fallback, props: {} },
            onError: () => {
              throw new Error('onError failed')
            },
            children: { type: Thrower, props: {} },
          },
        }),
        container,
      ),
    ).toThrow('onError failed')

    expect(fallbackRuns).toBe(1)
    expect(fallbackDisposals).toBe(1)

    dependency(1)
    await nextTick()
    expect(fallbackRuns).toBe(1)
  })

  it('creates boundary marker in container ownerDocument', async () => {
    const foreignDoc = document.implementation.createHTMLDocument('foreign-error-boundary')
    const container = foreignDoc.createElement('div')

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'fallback',
          children: { type: 'span', props: { children: 'ok' } },
        },
      }),
      container as unknown as HTMLElement,
    )

    await nextTick()
    const marker = Array.from(container.childNodes).find(
      node =>
        node.nodeType === Node.COMMENT_NODE && (node as Comment).data === 'fict:error-boundary',
    ) as Comment | undefined
    expect(marker).toBeTruthy()
    expect(marker?.ownerDocument).toBe(foreignDoc)

    dispose()
  })

  it('does not run onMount when render fails', async () => {
    const container = document.createElement('div')
    let mounted = 0

    const Bad = () => {
      onMount(() => {
        mounted += 1
      })
      throw new Error('boom')
    }

    render(
      () => ({
        type: ErrorBoundary,
        props: { fallback: 'fb', children: { type: Bad, props: {} } },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('fb')
    expect(mounted).toBe(0)
  })

  it('does not run onMount when fallback render fails', async () => {
    const container = document.createElement('div')
    let mounted = 0

    const Crash = () => {
      throw new Error('boom')
    }

    const BadFallback = () => {
      onMount(() => {
        mounted += 1
      })
      throw new Error('fallback boom')
    }

    render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer',
          children: {
            type: ErrorBoundary,
            props: {
              fallback: { type: BadFallback, props: {} },
              children: { type: Crash, props: {} },
            },
          },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('outer')
    expect(mounted).toBe(0)
  })

  it('captures initial child onMount errors and shows fallback', async () => {
    const container = document.createElement('div')
    let captured: unknown = null

    const BadMount = () => {
      onMount(() => {
        throw new Error('mount boom')
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'fallback',
          onError: err => {
            captured = err
          },
          children: { type: BadMount, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('mount boom')
    expect(container.textContent).toBe('fallback')

    dispose()
  })

  it('passes initial onMount errors to function fallbacks', async () => {
    const container = document.createElement('div')

    const BadMount = () => {
      onMount(() => {
        throw new Error('mount boom')
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: err => `caught:${(err as Error).message}`,
          children: { type: BadMount, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('caught:mount boom')

    dispose()
  })

  it('lets outer boundaries capture fallback onMount errors', async () => {
    const container = document.createElement('div')
    let outerError: unknown = null

    const BadMount = () => {
      onMount(() => {
        throw new Error('mount boom')
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const BadFallback = () => {
      onMount(() => {
        throw new Error('fallback mount boom')
      })
      return { type: 'span', props: { children: 'inner fallback' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer fallback',
          onError: err => {
            outerError = err
          },
          children: {
            type: ErrorBoundary,
            props: {
              fallback: { type: BadFallback, props: {} },
              children: { type: BadMount, props: {} },
            },
          },
        },
      }),
      container,
    )

    await nextTick()
    expect(outerError).toBeInstanceOf(Error)
    expect((outerError as Error).message).toBe('fallback mount boom')
    expect(container.textContent).toBe('outer fallback')

    dispose()
  })

  it('runs successful initial child onMount callbacks once', async () => {
    const container = document.createElement('div')
    let mounted = 0

    const GoodMount = () => {
      onMount(() => {
        mounted += 1
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'fallback',
          children: { type: GoodMount, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('ok')
    expect(mounted).toBe(1)

    dispose()
  })

  it('exposes reset to fallback and restores children', async () => {
    const container = document.createElement('div')
    const shouldThrow = createSignal(true)
    let resetFn: (() => void) | undefined

    const MaybeThrow = () => {
      if (shouldThrow()) {
        throw new Error('boom')
      }
      return { type: 'span', props: { children: 'ok' } }
    }

    render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: (_err, reset) => {
            resetFn = reset
            return { type: 'button', props: { children: 'retry' } }
          },
          children: { type: MaybeThrow, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('retry')
    expect(resetFn).toBeTypeOf('function')

    shouldThrow(false)
    resetFn?.()
    await nextTick()

    expect(container.textContent).toBe('ok')
  })

  it('ignores a captured reset after the boundary is disposed', async () => {
    const container = document.createElement('div')
    const dependency = createSignal(0)
    let resetFn: (() => void) | undefined
    let shouldThrow = true
    let childRenders = 0
    let effectRuns = 0
    let childDisposals = 0

    const Child = () => {
      if (shouldThrow) throw new Error('initial failure')
      childRenders++
      createEffect(() => {
        dependency()
        effectRuns++
      })
      onDestroy(() => {
        childDisposals++
      })
      return 'child'
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: (_error, reset) => {
            resetFn = reset
            return 'fallback'
          },
          children: { type: Child, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('fallback')
    expect(resetFn).toBeTypeOf('function')

    dispose()
    shouldThrow = false
    resetFn?.()
    dependency(1)
    await nextTick()

    expect(container.textContent).toBe('')
    expect(childRenders).toBe(0)
    expect(effectRuns).toBe(0)
    expect(childDisposals).toBe(0)
  })

  it('captures effect errors and switches to fallback', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(0)

    const ThrowInEffect = () => {
      createEffect(() => {
        if (trigger() > 0) {
          throw new Error('effect boom')
        }
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'eff-fallback',
          children: { type: ThrowInEffect, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('ok')

    trigger(1)
    await nextTick()

    expect(container.textContent).toBe('eff-fallback')

    dispose()
  })

  it('owns eager bindings and compiler hooks in a named fallback until reset', async () => {
    const container = document.createElement('div')
    const failed = createSignal(false)
    const detail = createSignal('missing')
    let reset: (() => void) | undefined
    let cleanups = 0

    function Child() {
      createEffect(() => {
        if (failed()) throw new Error('request')
      })
      return 'ready'
    }

    function fallback(error: unknown, retry?: () => void) {
      __fictUseContext()
      reset = retry
      const element = document.createElement('p')
      createRenderEffect(() => {
        element.textContent = `${(error as Error).message}: ${detail()}`
      })
      onDestroy(() => cleanups++)
      return element
    }

    const dispose = render(
      () => ({ type: ErrorBoundary, props: { fallback, children: { type: Child, props: {} } } }),
      container,
    )
    failed(true)
    await nextTick()
    expect(container.textContent).toBe('request: missing')
    detail('gone')
    await nextTick()
    expect(container.textContent).toBe('request: gone')
    expect(cleanups).toBe(0)
    failed(false)
    reset!()
    await nextTick()
    expect(container.textContent).toBe('ready')
    expect(cleanups).toBe(1)
    dispose()
    expect(cleanups).toBe(1)
  })

  it('does not attach fallback factory reads to the effect that failed', async () => {
    const originalHook = (globalThis as { __FICT_DEVTOOLS_HOOK__?: unknown }).__FICT_DEVTOOLS_HOOK__
    let factorySignalId: number | undefined
    let childEffectId: number | undefined
    const dependencyEdges: Array<[number, number]> = []
    const hook: FictDevtoolsHook = {
      registerSignal: (id, value) => {
        if (value === 'factory-state') factorySignalId = id
      },
      updateSignal: () => {},
      registerComputed: () => {},
      updateComputed: () => {},
      registerEffect: id => {
        childEffectId = id
      },
      effectRun: () => {},
      trackDependency: (subscriberId, dependencyId) => {
        dependencyEdges.push([subscriberId, dependencyId])
      },
    }
    ;(globalThis as { __FICT_DEVTOOLS_HOOK__?: FictDevtoolsHook }).__FICT_DEVTOOLS_HOOK__ = hook

    const container = document.createElement('div')
    const trigger = createSignal(false)
    const factoryState = createSignal('factory-state')
    let dispose: (() => void) | undefined

    try {
      const Child = () => {
        createEffect(() => {
          if (trigger()) throw new Error('effect failed')
        })
        return 'ready'
      }

      dispose = render(
        () => ({
          type: ErrorBoundary,
          props: {
            fallback: () => {
              factoryState()
              return 'error'
            },
            children: { type: Child, props: {} },
          },
        }),
        container,
      )

      trigger(true)
      await nextTick()

      expect(container.textContent).toBe('error')
      expect(childEffectId).toBeDefined()
      expect(factorySignalId).toBeDefined()
      expect(dependencyEdges).not.toContainEqual([childEffectId, factorySignalId])
    } finally {
      dispose?.()
      ;(globalThis as { __FICT_DEVTOOLS_HOOK__?: unknown }).__FICT_DEVTOOLS_HOOK__ = originalHook
    }
  })

  it('does not capture sibling effect errors outside the boundary subtree', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(false)
    let innerCaptured: unknown = null
    let outerCaptured: unknown = null

    const Outside = () => {
      createEffect(() => {
        if (trigger()) {
          throw new Error('outside effect boom')
        }
      })
      return { type: 'span', props: { children: 'outside' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer-fallback',
          onError: err => {
            outerCaptured = err
          },
          children: {
            type: Fragment,
            props: {
              children: [
                {
                  type: ErrorBoundary,
                  props: {
                    fallback: 'inner-fallback',
                    onError: err => {
                      innerCaptured = err
                    },
                    children: { type: 'span', props: { children: 'inside' } },
                  },
                },
                { type: Outside, props: {} },
              ],
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('insideoutside')

    trigger(true)
    await nextTick()

    expect(innerCaptured).toBeNull()
    expect(outerCaptured).toBeInstanceOf(Error)
    expect((outerCaptured as Error).message).toBe('outside effect boom')
    expect(container.textContent).toBe('outer-fallback')

    dispose()
  })

  it('does not capture sibling errors after the boundary unmounts', async () => {
    const container = document.createElement('div')
    const showInner = createSignal(true)
    const trigger = createSignal(false)
    let innerCaptured: unknown = null
    let outerCaptured: unknown = null

    const Outside = () => {
      createEffect(() => {
        if (trigger()) {
          throw new Error('post-unmount sibling boom')
        }
      })
      return { type: 'span', props: { children: 'outside' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer-unmount-fallback',
          onError: err => {
            outerCaptured = err
          },
          children: {
            type: Fragment,
            props: {
              children: [
                reactive(() =>
                  showInner()
                    ? {
                        type: ErrorBoundary,
                        props: {
                          fallback: 'inner-unmount-fallback',
                          onError: err => {
                            innerCaptured = err
                          },
                          children: { type: 'span', props: { children: 'inside' } },
                        },
                      }
                    : null,
                ),
                { type: Outside, props: {} },
              ],
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('insideoutside')

    showInner(false)
    await nextTick()
    expect(container.textContent).toBe('outside')

    trigger(true)
    await nextTick()

    expect(innerCaptured).toBeNull()
    expect(outerCaptured).toBeInstanceOf(Error)
    expect((outerCaptured as Error).message).toBe('post-unmount sibling boom')
    expect(container.textContent).toBe('outer-unmount-fallback')

    dispose()
  })

  it('captures effect cleanup errors and switches to fallback', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(0)
    let captured: unknown = null
    let shouldThrow = false

    const ThrowInCleanup = () => {
      createEffect(() => {
        trigger()
        return () => {
          if (shouldThrow) {
            throw new Error('cleanup boom')
          }
        }
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'cleanup-fallback',
          onError: err => {
            captured = err
          },
          children: { type: ThrowInCleanup, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('ok')

    shouldThrow = true
    trigger(1)
    await nextTick()

    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('cleanup boom')
    expect(container.textContent).toBe('cleanup-fallback')

    dispose()
  })

  it('does not capture sibling effect cleanup errors outside the boundary subtree', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(0)
    let shouldThrow = false
    let innerCaptured: unknown = null
    let outerCaptured: unknown = null

    const Outside = () => {
      createEffect(() => {
        trigger()
        return () => {
          if (shouldThrow) {
            throw new Error('outside cleanup boom')
          }
        }
      })
      return { type: 'span', props: { children: 'outside' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer-cleanup-fallback',
          onError: err => {
            outerCaptured = err
          },
          children: {
            type: Fragment,
            props: {
              children: [
                {
                  type: ErrorBoundary,
                  props: {
                    fallback: 'inner-cleanup-fallback',
                    onError: err => {
                      innerCaptured = err
                    },
                    children: { type: 'span', props: { children: 'inside' } },
                  },
                },
                { type: Outside, props: {} },
              ],
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('insideoutside')

    shouldThrow = true
    trigger(1)
    await nextTick()

    expect(innerCaptured).toBeNull()
    expect(outerCaptured).toBeInstanceOf(Error)
    expect((outerCaptured as Error).message).toBe('outside cleanup boom')
    expect(container.textContent).toBe('outer-cleanup-fallback')

    dispose()
  })

  it('captures render effect cleanup errors and switches to fallback', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(0)
    let captured: unknown = null
    let shouldThrow = false

    const ThrowInRenderCleanup = () => {
      createRenderEffect(() => {
        trigger()
        return () => {
          if (shouldThrow) {
            throw new Error('render cleanup boom')
          }
        }
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'render-cleanup-fallback',
          onError: err => {
            captured = err
          },
          children: { type: ThrowInRenderCleanup, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('ok')

    shouldThrow = true
    trigger(1)
    await nextTick()

    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('render cleanup boom')
    expect(container.textContent).toBe('render-cleanup-fallback')

    dispose()
  })

  it('captures cleanup errors during root dispose', async () => {
    const container = document.createElement('div')
    let captured: unknown = null

    const ThrowOnDisposeCleanup = () => {
      createEffect(() => () => {
        throw new Error('dispose cleanup boom')
      })
      return { type: 'span', props: { children: 'ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'dispose-fallback',
          onError: err => {
            captured = err
          },
          children: { type: ThrowOnDisposeCleanup, props: {} },
        },
      }),
      container,
    )

    expect(() => dispose()).not.toThrow()
    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('dispose cleanup boom')
  })

  it('captures onDestroy errors when a subtree unmounts', async () => {
    const container = document.createElement('div')
    const show = createSignal(true)
    let captured: unknown = null

    const ThrowOnDestroy = () => {
      onDestroy(() => {
        throw new Error('destroy boom')
      })
      return { type: 'span', props: { children: 'child-ok' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'destroy-fallback',
          onError: err => {
            captured = err
          },
          children: {
            type: 'div',
            props: {
              children: reactive(() => (show() ? { type: ThrowOnDestroy, props: {} } : null)),
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('child-ok')

    show(false)
    await nextTick()

    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('destroy boom')
    expect(container.textContent).toBe('destroy-fallback')

    dispose()
  })

  it('captures event errors', async () => {
    const container = document.createElement('div')
    // Attach container to document.body for event delegation to work
    document.body.appendChild(container)

    const btn = document.createElement('button')
    let captured: unknown = null

    const BoundButton = () => {
      bindEvent(btn, 'click', (event: Event) => {
        void event
        throw new Error('event boom')
      })
      return btn
    }

    const App = () => {
      return {
        type: Fragment,
        props: {
          children: {
            type: ErrorBoundary,
            props: {
              fallback: 'event-fallback',
              onError: err => {
                captured = err
              },
              children: { type: BoundButton, props: {} },
            },
          },
        },
      }
    }

    const dispose = render(() => ({ type: App, props: {} }), container)

    expect(container.textContent).toBe('')

    // Use bubbles: true for proper event propagation with delegation
    btn.dispatchEvent(new Event('click', { bubbles: true }))
    await nextTick()

    expect(captured).toBeInstanceOf(Error)
    expect(container.textContent).toBe('event-fallback')

    dispose()
    // Clean up
    document.body.removeChild(container)
  })

  it('indexes detached descendants across branches without materializing live child lists', () => {
    const container = document.body.appendChild(document.createElement('div'))
    const section = document.createElement('section')
    section.innerHTML = '<p><b>First</b></p><div><button>Last</button></div>'
    const button = section.querySelector('button')!
    const first = section.firstChild!
    Object.defineProperty(first, 'childNodes', {
      get() {
        throw new Error('unexpected live list')
      },
    })
    const stop = bindEvent(button, 'click', () => {
      throw new Error('detached')
    })
    const dispose = render(
      () => ({ type: ErrorBoundary, props: { fallback: 'caught', children: section } }),
      container,
    )
    try {
      expect(container.textContent).toBe('FirstLast')
      // Its original parent can no longer supply the error route.
      document.body.append(button)
      button.click()
      expect(container.textContent).toBe('caught')
    } finally {
      stop()
      dispose()
      button.remove()
      container.remove()
    }
  })

  it('keeps event routes in a second live boundary when the first root is disposed', () => {
    const first = document.createElement('div')
    const second = document.body.appendChild(document.createElement('div'))
    const button = document.createElement('button')
    const unbind = bindEvent(button, 'click', () => {
      throw new Error('second')
    })
    const disposeFirst = render(
      () => ErrorBoundary({ fallback: 'first', children: 'ready' }),
      first,
    )
    const disposeSecond = render(
      () => ErrorBoundary({ fallback: 'second', children: button }),
      second,
    )
    try {
      disposeFirst()
      disposeFirst()
      button.click()
      expect(second.textContent).toBe('second')
    } finally {
      unbind()
      disposeSecond()
      second.remove()
    }
  })

  it('routes a reused button through its new parent after the previous boundary unmounts', () => {
    const container = document.body.appendChild(document.createElement('div'))
    const button = document.createElement('button')
    const previous = render(
      () => ({ type: ErrorBoundary, props: { fallback: 'old', children: button } }),
      container,
    )
    previous()

    const section = document.createElement('section')
    const dispose = render(
      () => ({ type: ErrorBoundary, props: { fallback: 'new', children: section } }),
      container,
    )
    // The new boundary saw only the parent during setup.
    section.append(button)
    const stop = bindEvent(button, 'click', () => {
      throw new Error('moved')
    })
    try {
      button.click()
      expect(container.textContent).toBe('new')
    } finally {
      stop()
      dispose()
      container.remove()
    }
  })

  it.each([false, true])(
    'keeps the nearest event boundary when its parent finishes mounting (wrapped = %s)',
    wrapped => {
      const container = document.body.appendChild(document.createElement('div'))
      const button = document.createElement('button')
      const seen: string[] = []
      const Button = () => {
        bindEvent(button, 'click', () => {
          throw new Error('inner click')
        })
        return button
      }
      const inner = {
        type: ErrorBoundary,
        props: {
          fallback: 'inner',
          onError: () => seen.push('inner'),
          children: { type: Button, props: {} },
        },
      }
      const dispose = render(
        () => ({
          type: ErrorBoundary,
          props: {
            fallback: 'outer',
            onError: () => seen.push('outer'),
            children: wrapped ? { type: 'section', props: { children: inner } } : inner,
          },
        }),
        container,
      )
      try {
        button.click()
        expect(seen).toEqual(['inner'])
        expect(container.textContent).toBe('inner')
      } finally {
        dispose()
        container.remove()
      }
    },
  )

  it('does not capture sibling event errors outside the boundary subtree', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    let innerCaptured: unknown = null
    let outerCaptured: unknown = null

    const OutsideButton = () => {
      const button = document.createElement('button')
      button.textContent = 'outside'
      bindEvent(button, 'click', () => {
        throw new Error('outside event boom')
      })
      return button
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer-event-fallback',
          onError: err => {
            outerCaptured = err
          },
          children: {
            type: Fragment,
            props: {
              children: [
                {
                  type: ErrorBoundary,
                  props: {
                    fallback: 'inner-event-fallback',
                    onError: err => {
                      innerCaptured = err
                    },
                    children: { type: 'span', props: { children: 'inside' } },
                  },
                },
                { type: OutsideButton, props: {} },
              ],
            },
          },
        },
      }),
      container,
    )

    const button = container.querySelector('button') as HTMLButtonElement
    button.dispatchEvent(new Event('click', { bubbles: true }))
    await nextTick()

    expect(innerCaptured).toBeNull()
    expect(outerCaptured).toBeInstanceOf(Error)
    expect((outerCaptured as Error).message).toBe('outside event boom')
    expect(container.textContent).toBe('outer-event-fallback')

    dispose()
    document.body.removeChild(container)
  })

  it('keeps nested boundary child errors inside the inner boundary', async () => {
    const container = document.createElement('div')
    const trigger = createSignal(false)
    let innerCaptured: unknown = null
    let outerCaptured: unknown = null

    const Inside = () => {
      createEffect(() => {
        if (trigger()) {
          throw new Error('inside effect boom')
        }
      })
      return { type: 'span', props: { children: 'inside' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer-fallback',
          onError: err => {
            outerCaptured = err
          },
          children: {
            type: ErrorBoundary,
            props: {
              fallback: 'inner-fallback',
              onError: err => {
                innerCaptured = err
              },
              children: { type: Inside, props: {} },
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('inside')

    trigger(true)
    await nextTick()

    expect(innerCaptured).toBeInstanceOf(Error)
    expect((innerCaptured as Error).message).toBe('inside effect boom')
    expect(outerCaptured).toBeNull()
    expect(container.textContent).toBe('inner-fallback')

    dispose()
  })

  it('captures spread event errors', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    let captured: unknown = null

    const SpreadButton = () => {
      const button = document.createElement('button')
      button.textContent = 'spread'
      spread(
        button,
        {
          onClick: () => {
            throw new Error('spread event boom')
          },
        },
        false,
        true,
      )
      return button
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'spread-fallback',
          onError: err => {
            captured = err
          },
          children: { type: SpreadButton, props: {} },
        },
      }),
      container,
    )

    const button = container.querySelector('button') as HTMLButtonElement
    button.dispatchEvent(new Event('click', { bubbles: true }))
    await nextTick()

    expect(captured).toBeInstanceOf(Error)
    expect((captured as Error).message).toBe('spread event boom')
    expect(container.textContent).toBe('spread-fallback')

    dispose()
    document.body.removeChild(container)
  })

  it('resets on resetKeys change', async () => {
    const container = document.createElement('div')
    const shouldThrow = createSignal(true)
    const resetKey = createSignal(0)

    const MaybeThrow = () => {
      if (shouldThrow()) {
        throw new Error('render boom')
      }
      return { type: 'span', props: { children: 'recovered' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'render-fallback',
          resetKeys: reactive(() => resetKey()),
          children: { type: MaybeThrow, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('render-fallback')

    shouldThrow(false)
    resetKey(1)
    await nextTick()

    expect(container.textContent).toBe('recovered')

    dispose()
  })

  it('does not subscribe resetKeys tracking to child materialization signals', async () => {
    const container = document.createElement('div')
    const resetKey = createSignal(0)
    const materializationState = createSignal(1)
    let resetKeyReads = 0
    let childRenders = 0

    const Child = () => {
      childRenders++
      const current = materializationState()
      if (current === 0) materializationState(1)
      return `child:${current}`
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'error',
          resetKeys: reactive(() => {
            resetKeyReads++
            return resetKey()
          }),
          children: { type: Child, props: {} },
        },
      }),
      container,
    )

    const readsBeforeReset = resetKeyReads
    materializationState(0)
    resetKey(1)
    await nextTick()

    expect(container.textContent).toBe('child:0')
    expect(childRenders).toBe(2)
    expect(resetKeyReads).toBe(readsBeforeReset + 1)

    materializationState(2)
    await nextTick()
    expect(childRenders).toBe(2)
    expect(resetKeyReads).toBe(readsBeforeReset + 1)

    dispose()
  })

  it('does not subscribe resetKeys tracking to fallback materialization signals', async () => {
    const container = document.createElement('div')
    const resetKey = createSignal(0)
    const shouldThrow = createSignal(false)
    const factoryState = createSignal(0)
    const fallbackState = createSignal(0)
    let resetKeyReads = 0
    let fallbackCalls = 0
    let fallbackRenders = 0

    const Child = () => {
      if (shouldThrow()) throw new Error('reset render failed')
      return 'ready'
    }
    const Fallback = () => {
      fallbackRenders++
      const current = fallbackState()
      if (current === 0) fallbackState(1)
      return `error:${current}`
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: () => {
            fallbackCalls++
            const current = factoryState()
            if (current === 0) factoryState(1)
            return { type: Fallback, props: {} }
          },
          resetKeys: reactive(() => {
            resetKeyReads++
            return resetKey()
          }),
          children: { type: Child, props: {} },
        },
      }),
      container,
    )

    const readsBeforeReset = resetKeyReads
    shouldThrow(true)
    resetKey(1)
    await nextTick()

    expect(container.textContent).toBe('error:0')
    expect(fallbackCalls).toBe(1)
    expect(fallbackRenders).toBe(1)
    expect(resetKeyReads).toBe(readsBeforeReset + 1)

    factoryState(2)
    fallbackState(2)
    await nextTick()
    expect(fallbackCalls).toBe(1)
    expect(fallbackRenders).toBe(1)
    expect(resetKeyReads).toBe(readsBeforeReset + 1)

    dispose()
  })

  it('compares array resetKeys element-wise instead of by identity', async () => {
    const container = document.createElement('div')
    const shouldThrow = createSignal(true)
    const resetKey = createSignal(0)
    const unrelated = createSignal(0)
    let renders = 0

    const MaybeThrow = () => {
      renders++
      if (shouldThrow()) {
        throw new Error('render boom')
      }
      return { type: 'span', props: { children: 'recovered' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'render-fallback',
          // Fresh array each evaluation, like a compiled `resetKeys={[key]}`
          // prop; unrelated() makes the getter re-run without a key change.
          resetKeys: reactive(() => (unrelated(), [resetKey()])),
          children: { type: MaybeThrow, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('render-fallback')
    const rendersAfterError = renders

    // Unrelated dependency change: fresh-but-equal array must not reset.
    unrelated(1)
    await nextTick()
    expect(container.textContent).toBe('render-fallback')
    expect(renders).toBe(rendersAfterError)

    // Real key change still resets.
    shouldThrow(false)
    resetKey(1)
    await nextTick()
    expect(container.textContent).toBe('recovered')

    dispose()
  })

  it('does not remove sibling nodes when rendering fallback', () => {
    const Crash = () => {
      throw new Error('boom')
    }
    const container = document.createElement('div')
    render(
      () => ({
        type: 'div',
        props: {
          children: [
            { type: 'span', props: { children: 'left' } },
            {
              type: ErrorBoundary,
              props: { fallback: 'error', children: { type: Crash, props: {} } },
            },
            { type: 'span', props: { children: 'right' } },
          ],
        },
      }),
      container,
    )

    expect(container.textContent).toBe('lefterrorright')
  })

  it('renders fallback and triggers onError', () => {
    const order: string[] = []
    const Crash = () => {
      throw new Error('boom')
    }
    const container = document.createElement('div')
    render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: () => {
            order.push('fallback')
            return 'oops'
          },
          onError: () => {
            order.push(container.textContent || '')
          },
          children: { type: Crash, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('oops')
    expect(order[0]).toBe('fallback')
    expect(order[1]).toBeDefined()
  })

  it('captures errors from dynamic child bindings during updates', async () => {
    const container = document.createElement('div')
    const show = createSignal(false)

    const ThrowingChild = () => {
      throw new Error('dynamic boom')
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'dyn-fallback',
          children: {
            type: 'div',
            props: {
              children: reactive(() =>
                show()
                  ? { type: ThrowingChild, props: {} }
                  : { type: 'span', props: { children: 'ok' } },
              ),
            },
          },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('ok')

    show(true)
    await nextTick()

    expect(container.textContent).toBe('dyn-fallback')

    dispose()
  })

  it('does not commit a child render superseded by a synchronous effect error', async () => {
    const container = document.createElement('div')
    const dependency = createSignal(0)
    const initialError = new Error('initial failure')
    const effectError = new Error('effect failure')
    const captured: unknown[] = []
    let phase = 0
    let resetFn: (() => void) | undefined
    let childDisposals = 0
    let fallbackRenders = 0
    let fallbackDisposals = 0

    const Child = () => {
      if (phase === 0) throw initialError
      createEffect(() => {
        dependency()
        if (phase === 1) throw effectError
      })
      onDestroy(() => {
        childDisposals++
      })
      return { type: 'span', props: { children: 'stale child' } }
    }

    const Fallback = (_error: unknown, reset?: () => void) => {
      resetFn = reset
      fallbackRenders++
      onDestroy(() => {
        fallbackDisposals++
      })
      return { type: 'b', props: { children: 'fallback' } }
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: Fallback,
          onError: error => captured.push(error),
          children: { type: Child, props: {} },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('fallback')
    phase = 1
    resetFn?.()

    expect(container.textContent).toBe('fallback')
    expect(container.querySelectorAll('b')).toHaveLength(1)
    expect(container.querySelector('span')).toBeNull()
    expect(childDisposals).toBe(1)
    expect(fallbackRenders).toBe(2)

    phase = 2
    dependency(1)
    await nextTick()

    expect(container.querySelectorAll('b')).toHaveLength(1)
    expect(fallbackRenders).toBe(2)
    expect(captured).toEqual([initialError, effectError])

    dispose()
    expect(fallbackDisposals).toBe(2)
  })

  it('renders a throwing fallback only once for errors from dynamic children', async () => {
    const container = document.createElement('div')
    const showCrash = createSignal(false)
    const childError = new Error('dynamic child failed')
    const fallbackError = new Error('dynamic fallback failed')
    const innerErrors: unknown[] = []
    const outerErrors: unknown[] = []
    let fallbackRenders = 0
    let fallbackDisposals = 0

    const Crash = () => {
      throw childError
    }

    const ThrowingFallback = () => {
      fallbackRenders += 1
      onDestroy(() => {
        fallbackDisposals += 1
      })
      throw fallbackError
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer fallback',
          onError: err => outerErrors.push(err),
          children: {
            type: ErrorBoundary,
            props: {
              fallback: { type: ThrowingFallback, props: {} },
              onError: err => innerErrors.push(err),
              children: {
                type: 'div',
                props: {
                  children: reactive(() =>
                    showCrash()
                      ? { type: Crash, props: {} }
                      : { type: 'span', props: { children: 'ok' } },
                  ),
                },
              },
            },
          },
        },
      }),
      container,
    )

    expect(container.textContent).toBe('ok')
    showCrash(true)
    await nextTick()

    expect(container.textContent).toBe('outer fallback')
    expect(fallbackRenders).toBe(1)
    expect(fallbackDisposals).toBe(1)
    expect(innerErrors).toEqual([childError])
    expect(outerErrors).toEqual([fallbackError])

    dispose()
  })

  it('routes errors from mounted fallback effects to an outer boundary', async () => {
    const container = document.createElement('div')
    const failChild = createSignal(false)
    const failFallback = createSignal(false)
    const childError = new Error('child effect failed')
    const fallbackError = new Error('fallback effect failed')
    const innerErrors: unknown[] = []
    const outerErrors: unknown[] = []

    const Child = () => {
      createEffect(() => {
        if (failChild()) throw childError
      })
      return 'child'
    }

    const Fallback = () => {
      createEffect(() => {
        if (failFallback()) throw fallbackError
      })
      return 'inner fallback'
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer fallback',
          onError: err => outerErrors.push(err),
          children: {
            type: ErrorBoundary,
            props: {
              fallback: { type: Fallback, props: {} },
              onError: err => innerErrors.push(err),
              children: { type: Child, props: {} },
            },
          },
        },
      }),
      container,
    )

    failChild(true)
    await nextTick()
    expect(container.textContent).toBe('inner fallback')
    expect(innerErrors).toEqual([childError])

    failFallback(true)
    await nextTick()
    expect(container.textContent).toBe('outer fallback')
    expect(innerErrors).toEqual([childError])
    expect(outerErrors).toEqual([fallbackError])

    dispose()
  })

  it('routes errors from mounted fallback events to an outer boundary', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const failChild = createSignal(false)
    const childError = new Error('child effect failed')
    const fallbackError = new Error('fallback event failed')
    const innerErrors: unknown[] = []
    const outerErrors: unknown[] = []

    const Child = () => {
      createEffect(() => {
        if (failChild()) throw childError
      })
      return 'child'
    }

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'outer fallback',
          onError: err => outerErrors.push(err),
          children: {
            type: ErrorBoundary,
            props: {
              fallback: {
                type: 'button',
                props: {
                  onClick: () => {
                    throw fallbackError
                  },
                  children: 'inner fallback',
                },
              },
              onError: err => innerErrors.push(err),
              children: { type: Child, props: {} },
            },
          },
        },
      }),
      container,
    )

    failChild(true)
    await nextTick()
    expect(container.textContent).toBe('inner fallback')
    expect(innerErrors).toEqual([childError])

    container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(container.textContent).toBe('outer fallback')
    expect(innerErrors).toEqual([childError])
    expect(outerErrors).toEqual([fallbackError])

    dispose()
    container.remove()
  })

  it('captures errors from keyed list blocks created after updates', async () => {
    const container = document.createElement('div')
    // Attach to document.body for isConnected check in performDiff
    document.body.appendChild(container)
    const items = createSignal([{ id: 1, label: 'safe' }])

    const List = () =>
      createKeyedList(
        () => items(),
        item => item.id,
        itemSig => {
          const value = itemSig()
          if (value.id === 2) {
            throw new Error('list boom')
          }
          const span = document.createElement('span')
          span.textContent = value.label
          return [span]
        },
      )

    const dispose = render(
      () => ({
        type: ErrorBoundary,
        props: {
          fallback: 'list-fallback',
          children: { type: List, props: {} },
        },
      }),
      container,
    )

    await nextTick()
    expect(container.textContent).toBe('safe')

    items([{ id: 2, label: 'boom' }])
    await nextTick()

    expect(container.textContent).toBe('list-fallback')

    dispose()
    // Clean up from document.body
    document.body.removeChild(container)
  })
})
