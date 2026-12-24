/// <reference lib="es2021.weakref" />

import { describe, expect, it } from 'vitest'

import { createSignal } from '../src/advanced'
import { createPostEffect } from '../src/effect'
import {
  batch,
  createEffect,
  createMemo,
  createRoot,
  onCleanup,
  onDestroy,
  startTransition,
  untrack,
} from '../src/index'
import { endBatch, startBatch } from '../src/signal'

describe('cleanup snapshots', () => {
  it.each(['preempt', 'throw', 'dispose'])(
    'keeps the subscription of a queued post effect across an interruption (%s)',
    async interruption => {
      const room = createSignal(1)
      const urgent = createSignal(0)
      const closed: number[][] = []
      const owner = createRoot(() => {
        createPostEffect(() => {
          const opened = room()
          return () => {
            closed.push([opened, room()])
          }
        })
        createEffect(() => {
          if (room() !== 2) return
          if (interruption === 'preempt') urgent(1)
          else throw Error('interrupted')
        })
        createEffect(() => void urgent())
      })
      try {
        if (interruption === 'preempt') startTransition(() => room(2))
        else expect(() => batch(() => room(2))).toThrow('interrupted')
        if (interruption === 'dispose') owner.dispose()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(closed).toEqual([[1, 1]])
        batch(() => room(3))
      } finally {
        owner.dispose()
      }
      if (interruption !== 'dispose')
        expect(closed).toEqual([
          [1, 1],
          [2, 2],
          [3, 3],
        ])
    },
  )

  it.each(['signal', 'memo'])(
    'keeps the committed %s snapshot across multiple writers in one flush',
    kind => {
      const source = createSignal(0)
      const trigger = createSignal(0)
      const read = kind === 'memo' ? createMemo(() => source() * 2) : source
      const cleanups: number[] = []
      const owner = createRoot(() => {
        for (const offset of [1, 2]) {
          createEffect(() => {
            const tick = trigger()
            if (!tick) return
            source(2 * (tick - 1) + offset)
            untrack(read)
          })
        }
        createEffect(() => {
          read()
          onCleanup(() => {
            cleanups.push(read())
          })
        })
      })
      try {
        batch(() => trigger(1))
        batch(() => trigger(2))
        expect(cleanups).toEqual([0, kind === 'memo' ? 4 : 2])
      } finally {
        owner.dispose()
      }
    },
  )

  it.each(['signal', 'memo'])(
    'preserves the previous %s value after an eager read before flush',
    async kind => {
      const source = createSignal(0)
      const read = kind === 'memo' ? createMemo(() => source() * 2) : source
      const cleanups: number[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          read()
          onCleanup(() => {
            cleanups.push(read())
          })
        })
      })
      try {
        source(1)
        expect(read()).toBe(kind === 'memo' ? 2 : 1)
        source(2)
        expect(read()).toBe(kind === 'memo' ? 4 : 2)
        await Promise.resolve()
        expect(cleanups).toEqual([0])
      } finally {
        owner.dispose()
      }
    },
  )

  it('computes a memo that nothing else has read from the values before the change', () => {
    const source = createSignal(1)
    const evaluated: number[] = []
    const doubled = createMemo(() => {
      evaluated.push(source())
      return source() * 2
    })
    const label = createMemo(() => `n${doubled()}`)
    const cleanups: string[] = []
    const seen: number[] = []
    const owner = createRoot(() => {
      for (const name of ['a', 'b']) {
        createEffect(() => {
          source()
          onCleanup(() => {
            cleanups.push(name + label())
          })
        })
      }
    })
    try {
      batch(() => source(2))
      expect(cleanups.splice(0)).toEqual(['an2', 'bn2'])
      batch(() => source(3))
      expect(cleanups.splice(0)).toEqual(['an4', 'bn4'])
      // Cleanups of one flush share the result.
      expect(evaluated.splice(0)).toEqual([1, 2])
      // Their reads must not freeze the memo.
      createRoot(() => createEffect(() => void seen.push(doubled())))
      batch(() => source(4))
      expect(seen).toEqual([6, 8])
      expect(label()).toBe('n8')
      expect(cleanups).toEqual(['an6', 'bn6'])
      expect(evaluated).toEqual([3, 4])
    } finally {
      owner.dispose()
    }
  })

  it('reads the first value of a memo that failed before', () => {
    const source = createSignal(0)
    const checked = createMemo(() => {
      if (!source()) throw new Error('empty')
      return `n${source()}`
    })
    const cleanups: string[] = []
    const owner = createRoot(() => {
      createEffect(() => {
        try {
          checked()
        } catch {
          // Shows a fallback until there is a value.
        }
      })
      createEffect(() => {
        source()
        onCleanup(() => {
          cleanups.push(checked())
        })
      })
    })
    try {
      batch(() => source(1))
      batch(() => source(2))
      expect(cleanups).toEqual(['n1', 'n1'])
    } finally {
      owner.dispose()
    }
  })

  it('does not roll back an unrelated imperative read during pending cleanup', async () => {
    const source = createSignal(0)
    const trigger = createSignal(0)
    const cleanups: number[] = []
    const owner = createRoot(() => {
      createEffect(() => {
        trigger()
        onCleanup(() => {
          cleanups.push(source())
        })
      })
    })
    try {
      trigger(1)
      source(1)
      expect(source()).toBe(1)
      await Promise.resolve()
      expect(cleanups).toEqual([1])
    } finally {
      owner.dispose()
    }
  })

  describe('of an effect that runs twice in one flush', () => {
    for (const kind of ['signal', 'memo']) {
      it.each(['untracked', 'nested', 'tracked'])(
        `remembers the last tracked ${kind} read after a self-write (%s)`,
        async reader => {
          for (const register of [createEffect, createPostEffect]) {
            for (const initial of [false, true]) {
              const source = createSignal(initial ? 2 : 1)
              const other = createSignal(0)
              const log: number[][] = []
              const owner = createRoot(() => {
                const read = kind === 'signal' ? source : createMemo(() => source())
                register(() => {
                  let opened = read()
                  if (opened === 2) {
                    source(3)
                    if (reader === 'untracked') untrack(read)
                    else if (reader === 'nested') createEffect(() => void read())
                    else {
                      other()
                      opened = read()
                    }
                  }
                  return () => {
                    log.push([opened, read()])
                  }
                })
              })
              try {
                if (!initial) batch(() => source(2))
                await Promise.resolve()
              } finally {
                owner.dispose()
              }
              const expected = reader === 'tracked' ? 3 : 2
              expect(log).toEqual([...(initial ? [] : [[1, 1]]), [expected, expected], [3, 3]])
            }
          }
        },
      )
    }

    it.each(['writer', 'reader'])(
      'keeps the initial subscription with a nested %s',
      async child => {
        const room = createSignal(1)
        const log: number[][] = []
        const owner = createRoot(() => {
          createEffect(() => {
            const opened = room()
            if (opened === 1) {
              if (child === 'writer') createEffect(() => room(2))
              else {
                createEffect(() => void room())
                batch(() => room(2))
              }
              untrack(room)
            }
            return () => {
              log.push([opened, room()])
            }
          })
        })
        try {
          await Promise.resolve()
        } finally {
          owner.dispose()
        }
        expect(log).toEqual([
          [1, 1],
          [2, 2],
        ])
      },
    )

    it('uses the latest read when the writer reuses older links in a new order', () => {
      const go = createSignal(false)
      const room = createSignal(1)
      const before = createSignal(0)
      const after = createSignal(0)
      const log: number[][] = []
      const owner = createRoot(() => {
        createEffect(() => {
          const move = go()
          if (move) room()
          before()
          if (move && untrack(room) === 1) room(2)
          const opened = room()
          after()
          return () => {
            log.push([opened, room()])
          }
        })
      })
      try {
        batch(() => go(true))
      } finally {
        owner.dispose()
      }
      expect(log).toEqual([
        [1, 1],
        [2, 2],
        [2, 2],
      ])
    })

    it('advances the cleanup version only for the values read by the writer', () => {
      const room = createSignal(0)
      const log: number[][] = []
      const owner = createRoot(() => {
        createEffect(() => {
          let opened = room()
          if (opened === 1) {
            room(2)
            opened = room()
            room(3)
            untrack(room)
          }
          return () => {
            log.push([opened, room()])
          }
        })
      })
      try {
        batch(() => room(1))
      } finally {
        owner.dispose()
      }
      expect(log).toEqual([
        [0, 0],
        [2, 2],
        [3, 3],
      ])
    })

    it.each(['signal', 'memo'])('reads the %s that each run saw', kind => {
      const filter = createSignal('a')
      const page = createSignal(1)
      const key = createMemo(() => filter() + page())
      const read = kind === 'memo' ? key : () => filter() + page()
      const events: string[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          events.push(`open ${read()}`)
          onCleanup(() => {
            events.push(`close ${read()}`)
          })
        })
        // Another effect reacts to the same change and changes the state again.
        createEffect(() => {
          filter()
          page(1)
        })
      })
      try {
        batch(() => page(3))
        batch(() => filter('b'))
        expect(events.splice(0)).toEqual([
          'open a1',
          'close a1',
          'open a3',
          'close a3',
          'open b3',
          'close b3',
          'open b1',
        ])
        // The first run of this flush sees a value that is replaced before the second.
        batch(() => {
          filter('c')
          page(7)
        })
        expect(events.splice(0)).toEqual(['close b1', 'open c7', 'close c7', 'open c1'])
      } finally {
        owner.dispose()
      }
      expect(events).toEqual(['close c1'])
    })

    it('reads the value that the run saw before it changed the value itself', () => {
      const room = createSignal('hall')
      const events: string[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          events.push(`join ${room()}`)
          onCleanup(() => {
            events.push(`leave ${room()}`)
          })
          if (room() === 'old') room('new')
        })
      })
      try {
        batch(() => room('old'))
        expect(events).toEqual(['join hall', 'leave hall', 'join old', 'leave old', 'join new'])
      } finally {
        owner.dispose()
      }
    })

    it('gives every effect the values of its own last run', () => {
      const count = createSignal(0)
      const events: string[] = []
      const observe = (name: string) => {
        createEffect(() => {
          events.push(`${name}+${count()}`)
          onCleanup(() => {
            events.push(`${name}-${count()}`)
          })
        })
      }
      const owner = createRoot(() => {
        observe('a')
        createEffect(() => {
          if (count() === 1) count(2)
        })
        observe('b')
      })
      events.length = 0
      try {
        batch(() => count(1))
        expect(events).toEqual(['a-0', 'a+1', 'b-0', 'b+2', 'a-1', 'a+2'])
      } finally {
        owner.dispose()
      }
    })

    it('finds the value of every run among many changes', () => {
      const go = createSignal(0)
      const step = createSignal(0)
      const events: string[] = []
      const owner = createRoot(() => {
        // Every reader runs between two changes of the same flush, and again after the last.
        for (let i = 0; i < 9; i++) {
          createEffect(() => {
            go()
            const seen = step()
            onCleanup(() => {
              events.push(`${seen}=${step()}`)
            })
          })
          createEffect(() => {
            if (go()) step(untrack(step) + 1)
          })
        }
      })
      try {
        batch(() => go(1))
        expect(events.splice(0, 9)).toEqual(Array(9).fill('0=0'))
        expect(events).toEqual(['0=0', '1=1', '2=2', '3=3', '4=4', '5=5', '6=6', '7=7', '8=8'])
      } finally {
        owner.dispose()
      }
    })

    it('reads what a nested effect saw when the outer effect runs again', () => {
      const version = createSignal(0)
      const name = createSignal('x')
      const events: string[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          version()
          createEffect(() => {
            events.push(`open ${name()}`)
            onCleanup(() => {
              events.push(`close ${name()}`)
            })
          })
        })
        createEffect(() => {
          if (name() !== 'x') version(1)
        })
      })
      try {
        batch(() => name('y'))
        expect(events).toEqual(['open x', 'close x', 'open y', 'close y', 'open y'])
      } finally {
        owner.dispose()
      }
    })

    it('reads the value from before the change after many writes and reads', () => {
      const count = createSignal(0)
      const total = createSignal(0)
      const events: number[][] = []
      const owner = createRoot(() => {
        createEffect(() => {
          count()
          total()
          onCleanup(() => {
            events.push([count(), total()])
          })
        })
      })
      try {
        batch(() => {
          for (let i = 1; i <= 100; i++) {
            count(i)
            total(total() + count())
          }
        })
        expect(events).toEqual([[0, 0]])
        expect(total()).toBe(5050)
      } finally {
        owner.dispose()
      }
      expect(events).toEqual([
        [0, 0],
        [100, 5050],
      ])
    })
  })

  describe('of an effect that a change removes', () => {
    interface Item {
      id: string
    }

    /** Content that a binding creates and disposes in its body, like a condition in JSX. */
    const showWhile = (condition: () => unknown, content: () => void) => {
      let shown: { dispose: () => void } | undefined
      createEffect(() => {
        if (condition()) {
          shown ??= createRoot(content)
        } else {
          shown?.dispose()
          shown = undefined
        }
      })
    }

    it.each(['signal', 'memo'])('reads the %s that the effect saw', kind => {
      const selected = createSignal<Item | null>({ id: 'a' })
      const events: string[] = []
      const owner = createRoot(() => {
        showWhile(selected, () => {
          const item = kind === 'memo' ? createMemo(() => selected()) : selected
          createEffect(() => {
            events.push(`open ${item()!.id}`)
            onCleanup(() => {
              events.push(`close ${item()!.id}`)
            })
          })
        })
      })
      try {
        batch(() => selected({ id: 'b' }))
        batch(() => selected(null))
        expect(events.splice(0)).toEqual(['open a', 'close a', 'open b', 'close b'])
        batch(() => selected({ id: 'c' }))
        // A read before the flush commits the write, but the effect has not run since.
        batch(() => {
          selected(null)
          expect(selected()).toBeNull()
        })
        expect(events).toEqual(['open c', 'close c'])
      } finally {
        owner.dispose()
      }
    })

    it('reads the current value of everything else', () => {
      const open = createSignal(true)
      const draft = createSignal('')
      const saved = createSignal(false)
      const count = createSignal(0)
      const unsaved = createMemo(() => !saved())
      const add = (change: number) => untrack(() => count(count() + change))
      const events: unknown[] = []
      const owner = createRoot(() => {
        createEffect(() => void unsaved())
        showWhile(open, () => {
          for (const name of ['a', 'b', 'c']) {
            createEffect(() => {
              draft()
              add(1)
              onCleanup(() => {
                add(-1)
                events.push([name, draft(), saved(), unsaved()])
              })
            })
          }
          onDestroy(() => {
            events.push(['destroyed', draft(), saved(), unsaved()])
          })
        })
      })
      try {
        expect(count()).toBe(3)
        batch(() => {
          open(false)
          draft('text')
          saved(true)
        })
        expect(events).toEqual([
          ['c', '', true, false],
          ['b', '', true, false],
          ['a', '', true, false],
          ['destroyed', 'text', true, false],
        ])
        expect(count()).toBe(0)
        // Reading the memo in a cleanup must not leave a mixed result behind.
        batch(() => saved(false))
        expect(unsaved()).toBe(true)
      } finally {
        owner.dispose()
      }
    })

    it('reads the values of a run in the same flush', () => {
      const user = createSignal<Item | null>(null)
      const room = createSignal('hall')
      const allowed = createSignal(true)
      const events: string[] = []
      const owner = createRoot(() => {
        showWhile(allowed, () => {
          createEffect(() => {
            const name = user()?.id
            if (!name) return
            events.push(`join ${name} ${room()}`)
            onCleanup(() => {
              events.push(`leave ${user()!.id}`)
            })
          })
        })
        // Runs after the effect above has seen the user.
        createEffect(() => {
          if (!user()) return
          allowed(false)
          room('exit')
        })
      })
      try {
        batch(() => user({ id: 'ada' }))
        expect(events).toEqual(['join ada hall', 'leave ada'])
      } finally {
        owner.dispose()
      }
    })

    it('evaluates a memo that the cleanup reads first from current values only', () => {
      const count = createSignal(1)
      const doubled = createMemo(() => untrack(count) * 2 + count())
      const events: unknown[] = []
      const owner = createRoot(() => {
        showWhile(
          () => count() < 3,
          () => {
            createEffect(() => {
              count()
              onCleanup(() => {
                events.push([count(), doubled()])
                createRoot(() => {
                  createEffect(() => {
                    events.push([count(), untrack(count)])
                  })
                }).dispose()
                events.push(count())
              })
            })
          },
        )
      })
      try {
        batch(() => count(3))
        expect(events).toEqual([[1, 9], [3, 3], 1])
        expect(doubled()).toBe(9)
      } finally {
        owner.dispose()
      }
    })

    it('does not change what the content of a disposed binding reads', () => {
      const visible = createSignal(true)
      const events: unknown[] = []
      const owner = createRoot(() => {
        showWhile(visible, () => {
          // This binding reads the condition too. Its cleanup disposes the content.
          createEffect(() => {
            visible()
            const content = createRoot(() => {
              onDestroy(() => {
                events.push(visible())
              })
            })
            onCleanup(content.dispose)
          })
        })
      })
      try {
        batch(() => visible(false))
        expect(events).toEqual([false])
      } finally {
        owner.dispose()
      }
    })

    it('keeps reading current values when the caller disposes the effect', () => {
      const count = createSignal(1)
      const events: number[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          count()
          onCleanup(() => {
            events.push(count())
          })
        })
      })
      count(2)
      owner.dispose()
      expect(events).toEqual([2])
    })

    it('tracks an effect that a write in such a cleanup runs', () => {
      const count = createSignal(1)
      const other = createSignal(0)
      const seen: number[] = []
      const outside = createEffect(() => {
        other()
        seen.push(count())
      })
      const owner = createRoot(() => {
        createEffect(() => {
          count()
          onCleanup(() => {
            batch(() => other(1))
          })
        })
      })
      try {
        // The dispose happens outside a flush, so the batch flushes in the cleanup.
        count(2)
        owner.dispose()
        batch(() => count(3))
        expect(seen).toEqual([1, 2, 3])
      } finally {
        outside()
      }
    })
  })

  const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc

  it.skipIf(!collect)('releases a replaced object once the interrupted queue drains', async () => {
    const room = createSignal({ id: 1 })
    const previous = new WeakRef(room())
    const closed: number[] = []
    const owner = createRoot(() => {
      createPostEffect(() => {
        room()
        return () => {
          closed.push(room().id)
        }
      })
      createEffect(() => {
        if (room().id === 2) throw Error('interrupted')
      })
    })
    try {
      expect(() => batch(() => room({ id: 2 }))).toThrow('interrupted')
      for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 0))
        collect!()
      }
      expect(closed).toEqual([1])
      expect(previous.deref()).toBeUndefined()
    } finally {
      owner.dispose()
    }
  })

  it.skipIf(!collect).each(['idle', 'batch', 'pending', 'same turn', 'detached'])(
    'releases the previous %s signal value without another read',
    async kind => {
      const replace = () => {
        const value = { bytes: new Uint8Array(1024 * 1024) }
        const source = createSignal<object | null>(value)
        const trigger = createSignal(0)
        const cleanups: boolean[] = []
        const stop = createEffect(() => {
          trigger()
          if (kind === 'detached') {
            source()
          } else {
            onCleanup(() => {
              cleanups.push(source() !== null)
            })
          }
        })
        if (kind === 'batch') {
          batch(() => {
            source(null)
            trigger(1)
          })
        } else {
          if (kind === 'pending') trigger(1)
          source(null)
          if (kind === 'same turn') trigger(1)
          if (kind === 'detached') stop()
        }
        return { source, reference: new WeakRef(value), cleanups, stop }
      }
      const { source, reference, cleanups, stop } = replace()
      try {
        for (let i = 0; i < 4; i++) {
          await new Promise(resolve => setTimeout(resolve, 0))
          collect!()
        }
        if (kind !== 'idle' && kind !== 'detached') expect(cleanups).toEqual([true])
        expect(reference.deref() === undefined).toBe(true)
        expect(source()).toBeNull()
      } finally {
        stop()
      }
    },
  )

  it.skipIf(!collect)('does not retain values that no effect has seen', async () => {
    const source = createSignal<object>({})
    const other = createSignal(0)
    const owner = createRoot(() => {
      createEffect(() => {
        source()
        other()
      })
    })
    const replace = () => {
      const value = { bytes: new Uint8Array(1024 * 1024) }
      source(value)
      source()
      other(other() + 1)
      return new WeakRef(value)
    }
    startBatch()
    try {
      const references = [replace(), replace(), replace()]
      for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 0))
        collect!()
      }
      expect(references.map(reference => reference.deref() === undefined)).toEqual([
        true,
        true,
        false,
      ])
    } finally {
      endBatch()
      owner.dispose()
    }
  })

  it('still compares pending writes against the committed object on demand', () => {
    const original = { id: 1 }
    const seen: number[][] = []
    const source = createSignal(original, {
      equals(a, b) {
        seen.push([a.id, b.id])
        return a.id === b.id
      },
    })
    source({ id: 2 })
    source({ id: 1 })
    expect(seen).toEqual([
      [1, 2],
      [2, 1],
    ])
    expect(source()).toBe(original)
    expect(seen).toHaveLength(3)
  })

  it('keeps subscribers that attach before idle values are released', async () => {
    const left = createSignal({ id: 0 })
    const right = createSignal({ id: 0 })
    const pairs: number[][] = []
    const cleanups: number[][] = []
    left({ id: 1 })
    right({ id: 1 })
    right()
    right({ id: 2 })
    const stop = createEffect(() => {
      pairs.push([left().id, right().id])
      onCleanup(() => {
        cleanups.push([left().id, right().id])
      })
    })
    try {
      left({ id: 2 })
      right({ id: 3 })
      await Promise.resolve()
      expect(pairs).toEqual([
        [1, 2],
        [2, 3],
      ])
      expect(cleanups).toEqual([[1, 2]])
    } finally {
      stop()
    }
  })

  it.skipIf(!collect).each([
    { kind: 'signal', observed: false },
    { kind: 'signal', observed: true },
    { kind: 'memo', observed: false },
    { kind: 'memo', observed: true },
  ])(
    'releases a replaced $kind object after commit (observed: $observed)',
    async ({ kind, observed }) => {
      const source = createSignal<object | null>(null)
      const read = kind === 'memo' ? createMemo(() => source()) : source
      const owner = observed
        ? createRoot(() => {
            createEffect(() => {
              read()
            })
          })
        : undefined
      const replace = () => {
        const value = { bytes: new Uint8Array(1024 * 1024) }
        batch(() => {
          source(value)
        })
        read()
        const reference = new WeakRef(value)
        batch(() => {
          source(null)
        })
        read()
        return reference
      }
      const reference = replace()
      try {
        for (let i = 0; i < 4; i++) {
          await new Promise(resolve => setTimeout(resolve, 0))
          collect!()
        }
        expect(reference.deref() === undefined).toBe(true)
      } finally {
        owner?.dispose()
      }
    },
  )
})
