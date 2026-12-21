#!/usr/bin/env node
// Run from a Fict checkout with pnpm dependencies and Google Chrome installed.
// Only run this probe on trusted revisions. It executes their code in Chrome.
/* global document, Event */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

const require = createRequire(path.resolve('package.json'))
const { chromium } = require('@playwright/test')
const esbuild = createRequire(require.resolve('@size-limit/esbuild'))('esbuild')
const jobs = 7
const options = process.argv.slice(2)
const selected = options[0]?.startsWith('--') ? options.shift().slice(2) : 'retained'
assert.equal(options.length, 2, 'Pass a control and candidate git revision')
const versions = options
const suites = {
  roots: {
    cases: {
      standalone: 30000,
      boundary: 30000,
      public: 30000,
      clear: 100000,
      linked: 30000,
      kept: 16000,
    },
    entry: `
      import {createRoot,createEffect,onCleanup} from '@fictjs/runtime'
      import {createRootContext,withRootContext,destroyRoot,clearRoot} from '@fictjs/runtime/lifecycle'
      import {createSignal} from '@fictjs/runtime/advanced'
      (${installRoots})({createRootContext,withRootContext,createRoot,destroyRoot,clearRoot,onCleanup,createEffect,createSignal})
    `,
  },
  async: {
    cases: {
      callbacks: 20000,
      leases: 20000,
      handles: 20000,
      memos: 20000,
      partialMemos: 20000,
      return: 1200,
      next: 1200,
      both: 1200,
    },
    entry: `
       import {createRoot,createEffect,onCleanup} from '@fictjs/runtime'
       import {getCurrentRoot} from '@fictjs/runtime/lifecycle'
       import {__fictCreateAsyncSource as createSource} from '@fictjs/runtime/async-source'
       import {createAsyncMemo} from '@fictjs/runtime/async-memo'
       (${installAsync})({createRoot,createEffect,getCurrentRoot,onCleanup,createSource,createAsyncMemo})
    `,
  },
  stores: {
    cases: {
      row: 40000,
      public: 40000,
      internal: 40000,
      map: 40000,
      method: 40000,
      multi: 40000,
      keys: 40000,
      iteration: 40000,
    },
    entry: `
      import {createRoot, createEffect, batch} from '@fictjs/runtime'
      import {__fictRowEvent as rowEvent, createStore} from '@fictjs/runtime/internal'
      import {$store as store} from './store'
      (${installStores})({createRoot, rowEvent, store, createStore, createEffect, batch})
    `,
  },
  partial: {
    cases: { effects: 40000, listeners: 16000 },
    entry: `
      import {createRoot,createEffect} from '@fictjs/runtime'
      import {getCurrentRoot} from '@fictjs/runtime/lifecycle'
      import {__fictTemplateEvent as install,addEventListener as listen} from '@fictjs/runtime/internal'
      (${installPartial})({createRoot,createEffect,getCurrentRoot,install,listen})
    `,
  },
  queues: {
    cases: {
      forward: 40000,
      reverse: 40000,
      drain: 40000,
      queue: 40000,
      transition: 40000,
      snapshots: 40000,
      combined: 40000,
    },
    entry: `
      import {createRoot,createEffect,batch} from '@fictjs/runtime'
      import {getCurrentRoot,clearRoot} from '@fictjs/runtime/lifecycle'
      import {setTransitionContext,flush,createSignal} from '@fictjs/runtime/signal'
      (${installQueues})({createRoot,createEffect,batch,getCurrentRoot,clearRoot,setTransitionContext,flush,createSignal})
    `,
  },
  teardown: {
    cases: { rows: 1000, groups: 20000 },
    entry: `
      import {createRoot,createEffect,batch,onCleanup} from '@fictjs/runtime'
      import {createKeyedList,addEventListener as listen} from '@fictjs/runtime/internal'
      import {getCurrentRoot} from '@fictjs/runtime/lifecycle'
      import {createSignal} from '@fictjs/runtime/advanced'
      (${installTeardown})({createKeyedList, createSignal, batch, onCleanup, getCurrentRoot, listen, createRoot, createEffect})
    `,
  },
  retained: {
    cases: {
      token: 1200,
      reset: 1200,
      read: 1200,
      prefetch: 1200,
      signal: 1200,
      settled: 1200,
      shared: 1200,
    },
    entry: `
      import {ErrorBoundary,Suspense,render,createSuspenseToken,createRoot} from '@fictjs/runtime'
      import {__fictCreateSSRSession as createSession,__fictRunWithSSRSession as runSession} from '@fictjs/runtime/internal'
      import {resource} from './resource'
      (${install})({ErrorBoundary, Suspense, render, createSuspenseToken, createSession, runSession, createRoot, resource})
    `,
  },
  transitions: {
    cases: {
      withdrawn: 20000,
      resolved: 20000,
      cancelled: 20000,
      pending: 20000,
      task: 1200,
      thenable: 1200,
      mounted: 1200,
      controls: 1200,
    },
    entry: `
       import {createRoot,useTransition} from '@fictjs/runtime'
       import {getCurrentRoot} from '@fictjs/runtime/lifecycle'
       import {AsyncState} from '@fictjs/runtime/async-state'
       import {TransitionScope,withTransitionContext} from '@fictjs/runtime/transition-scope'
       (${installTransitions})({createRoot,useTransition,getCurrentRoot,AsyncState,TransitionScope,withTransitionContext})
    `,
  },
}
assert.ok(Object.hasOwn(suites, selected), 'Unknown retention suite')
const { cases, entry } = suites[selected]
const sized = selected !== 'retained'
const hasStats = sized && selected !== 'queues'
const checkReleased = hasStats && selected !== 'partial'

// Keep either a consumer, a shared request or an owner alive while disposing
// the other side. Check the expected lifecycle before sampling the JS heap.
function install({
  ErrorBoundary,
  Suspense,
  render,
  createSuspenseToken,
  createSession,
  runSession,
  createRoot,
  resource,
}) {
  let retained = []
  let stale = 0
  const query = resource({
    key: 'stable',
    cache: { mode: 'none' },
    suspense: false,
    fetch({ signal }) {
      let resolve
      const promise = new Promise(yes => {
        resolve = yes
      })
      retained.push({ promise, resolve, signal })
      return promise
    },
  })
  function holdTransport(mode, i) {
    const args = { i, payload: Array.from({ length: 512 }, (_, j) => i + j) }
    const root = createRoot(() => (mode === 'prefetch' ? query.prefetch(args) : query.read(args)))
    root.dispose()
    const item = retained.at(-1)
    if (!item.signal.aborted) throw Error('request still active')
    if (mode !== 'signal') item.signal = undefined
  }
  function holdBoundary(mode, i) {
    const host = document.createElement('div')
    const data = Array.from({ length: 256 }, (_, j) => i + j)
    if (mode === 'token') {
      const key = createSuspenseToken()
      const session = createSession()
      session.snapshotState = data
      retained.push(key)
      function Wait() {
        throw key.token
      }
      const props = {
        fallback: 'loading',
        children: { type: Wait, props: {} },
        onResolve() {
          stale++
        },
        onReject() {
          stale++
        },
      }
      const stop = runSession(session, () => render(() => ({ type: Suspense, props }), host))
      if (host.textContent !== 'loading') throw Error('failed to suspend')
      stop()
    } else {
      function Child() {
        throw Error('rejected')
      }
      const props = {
        fallback: (_, reset) => {
          retained.push(reset)
          return 'retry' + data[1]
        },
        children: { type: Child, props: {} },
      }
      const stop = render(() => ({ type: ErrorBoundary, props }), host)
      if (host.textContent !== 'retry' + data[1]) throw Error('unexpected fallback')
      stop()
    }
    if (host.textContent) throw Error('still mounted')
  }
  let dispose
  globalThis.retain = async ({ mode, n }) => {
    if (mode === 'settled') {
      let calls = 0
      const owner = createRoot(() => {
        for (let i = 0; i < n; i++) {
          const payload = Array.from({ length: 512 }, (_, j) => i + j)
          const local = resource({
            cache: { mode: 'none' },
            suspense: false,
            fetch() {
              calls++
              return Promise.resolve(payload)
            },
          })
          local.prefetch()
        }
      })
      for (let i = 0; i < 12; i++) await Promise.resolve()
      dispose = owner.dispose
      return calls
    }
    if (mode === 'shared') {
      const reader = createRoot(() => query.read())
      for (let i = 0; i < n; i++) createRoot(() => query.prefetch()).dispose()
      if (retained.length !== 1 || retained[0].signal.aborted) throw Error('lost shared read')
      dispose = reader.dispose
      return n
    }
    const hold = mode === 'token' || mode === 'reset' ? holdBoundary : holdTransport
    for (let i = 0; i < n; i++) hold(mode, i)
    return retained.length
  }
  globalThis.release = async mode => {
    dispose?.()
    dispose = undefined
    if (mode === 'shared' && !retained[0].signal.aborted) throw Error('last reader still active')
    for (const handle of retained) {
      if (mode === 'reset') handle()
      else handle.resolve()
    }
    retained = []
    for (let i = 0; i < 12; i++) await Promise.resolve()
    return stale
  }
}

function installTeardown({
  createKeyedList,
  createSignal,
  batch,
  onCleanup,
  getCurrentRoot,
  listen,
  createRoot,
  createEffect,
}) {
  let handle
  let references
  let pinned
  let hits
  function retainList(n) {
    const items = createSignal(Array.from({ length: n }, (_, i) => i + 1))
    const host = document.createElement('div')
    const failure = new Error('deliberate failure')
    let destroyed = 0
    const list = createKeyedList(
      items,
      id => id,
      item => {
        const id = item()
        const element = document.createElement('span')
        references.push(new WeakRef(element), new WeakRef(getCurrentRoot()))
        onCleanup(() => {
          destroyed++
          if (id === 1) {
            list.dispose()
            throw failure
          }
        })
        return element
      },
    )
    host.append(list.marker)
    list.flush?.()
    if (host.childElementCount !== n) throw Error('incomplete mount')
    try {
      batch(() => items(Array.from({ length: n }, (_, i) => i + 2)))
      throw Error('swallowed cleanup failure')
    } catch (error) {
      if (error !== failure) throw error
    }
    if (host.childNodes.length || destroyed !== n + 1) throw Error('incomplete disposal')
    return list
  }

  function retainOwner(n) {
    pinned = document.createElement('button')
    document.body.append(pinned)
    hits = 0
    const root = createRoot(() => {
      listen(
        pinned,
        'click',
        () => {
          hits++
        },
        true,
      )
      for (let i = 0; i < n; i++) {
        const stop = createEffect(() => {
          /* register without capturing a source */
        })
        const node = document.createElement('button')
        const delegated = i % 2 === 0
        listen(
          node,
          'click',
          () => {
            /* listener is never invoked */
          },
          delegated,
        )
        listen(node, 'click', null, delegated)
        stop()
      }
      return getCurrentRoot().cleanups.length
    })
    pinned.click()
    if (hits !== 1) throw Error('lost pinned listener')
    return root
  }
  globalThis.retain = ({ mode, n }) => {
    references = []
    handle = mode === 'rows' ? retainList(n) : retainOwner(n)
    return n
  }
  globalThis.inspectRetained = () => ({
    slots: handle?.value ?? 0,
    live: references.reduce((n, ref) => n + Number(ref.deref() !== undefined), 0),
  })
  globalThis.release = () => {
    handle.dispose()
    handle = undefined
    if (pinned) {
      pinned.click()
      pinned.remove()
      pinned = undefined
      if (hits !== 1) throw Error('leaked pinned listener')
    }
    return 0
  }
}

// Keep a live sibling after repeated cancellations, or leave the module
// loaded after a large reactive update. Neither case should pin peak storage.
function installQueues({
  createRoot,
  createSignal,
  createEffect,
  getCurrentRoot,
  clearRoot,
  setTransitionContext,
  batch,
  flush,
}) {
  let owner
  let hits
  let source
  function survivor() {
    source()
    hits++
  }
  function retainRoot(mode, n) {
    source = createSignal(0)
    hits = 0
    owner = createRoot(() => {
      const root = getCurrentRoot()
      createEffect(survivor)
      const stops = Array.from({ length: n }, () =>
        createEffect(() => {
          /* register without capturing a source */
        }),
      )
      if (mode === 'drain') {
        for (let i = 0; i <= n / 2; i++) stops[i]()
        clearRoot(root)
        createEffect(survivor)
      } else {
        if (mode === 'reverse') stops.reverse()
        for (const stop of stops) stop()
      }
      return root.cleanups.length
    })
    batch(() => source(1))
    if (owner.value !== 1 || hits !== (mode === 'drain' ? 3 : 2)) throw Error('changed survivor')
  }
  function burst(mode, n) {
    const separate = mode === 'snapshots' || mode === 'combined'
    const channels = Array.from({ length: separate ? n : 1 }, () => createSignal(separate ? {} : 0))
    const subscribers = mode === 'snapshots' ? 1 : n
    let runs = 0
    const root = createRoot(() => {
      for (let i = 0; i < subscribers; i++)
        createEffect(() => {
          runs++
          if (subscribers === 1) {
            for (const channel of channels) channel()
          } else channels[separate ? i : 0]()
        })
    })
    try {
      const previous = mode === 'transition' && setTransitionContext(true)
      try {
        batch(() => {
          for (const channel of channels) channel(separate ? {} : 1)
        })
      } finally {
        if (mode === 'transition') setTransitionContext(previous)
      }
      flush()
      if (runs !== subscribers * 2) throw Error('missed or duplicate update')
    } finally {
      root.dispose()
    }
  }
  globalThis.retain = ({ mode, n }) => {
    if (mode === 'forward' || mode === 'reverse' || mode === 'drain') retainRoot(mode, n)
    else burst(mode, n)
    return n
  }
  globalThis.release = () => {
    owner?.dispose()
    owner = source = undefined
    return 0
  }
}

// Keep half the registrations alive after compaction. Measure the backing
// index while the owner still needs each survivor's correct position.
function installPartial({ createRoot, createEffect, getCurrentRoot, install, listen }) {
  let owner
  let first
  let last
  let calls
  const onClick = () => {
    calls++
  }
  const handler = () => onClick
  function retainEffects(n) {
    const stops = Array.from({ length: n }, () =>
      createEffect(() => {
        /* register without capturing a source */
      }),
    )
    for (let i = 0; i < n / 2; i++) stops[i]()
  }
  function retainListeners(n) {
    const nodes = Array.from({ length: n }, () => {
      const node = document.createElement('button')
      install(node, 'click', handler)
      return node
    })
    first = nodes[0]
    last = nodes[n - 1]
    for (let i = 0; i < n / 2; i++) listen(nodes[i], 'click', null, true)
    if (first.$$click) throw Error('listener was not removed')
    last.$$click(new Event('click'))
    if (calls !== 1) throw Error('live listener was lost')
  }
  globalThis.retain = ({ mode, n }) => {
    calls = 0
    owner = createRoot(() => {
      if (mode === 'effects') retainEffects(n)
      else retainListeners(n)
      return getCurrentRoot()
    })
    if (owner.value.cleanups.length !== n / 2) throw Error('incorrect number of survivors')
    return n
  }
  globalThis.inspectRetained = () => ({ slots: owner.value.cleanups.length })
  globalThis.release = () => {
    owner.dispose()
    if (first?.$$click || last?.$$click) throw Error('listener survived its owner')
    const remaining = owner.value.cleanups.length
    first = last = owner = undefined
    return remaining
  }
}

// Sample both sides of the object pairs, without making the WeakRef storage
// proportional to the workload. A cleared weak table can still retain capacity.
function installStores({ store, createStore, createRoot, rowEvent, createEffect, batch }) {
  let held
  let references
  let owner
  let calls
  const prototype = {
    read() {
      return this.key
    },
    a() {
      return this.key
    },
    b() {
      return this.key
    },
    c() {
      return this.key
    },
  }
  const internal = raw => createStore(raw)[0]
  function sample(i, n, first, second) {
    if (i % (n / 40) === 0) references.push(new WeakRef(first), new WeakRef(second))
  }
  function installRows(n) {
    calls = 0
    owner = createRoot(() => {
      for (let i = 0; i < n; i++) {
        const node = document.createElement('button')
        const listener = key => {
          if (key !== i) throw Error('incorrect snapshot')
          calls++
        }
        rowEvent(node, 'click', listener, i)
        sample(i, n, node, listener)
      }
    })
  }
  function observeKeys(isMap) {
    owner = createRoot(() => {
      let reads = 0
      let expected = 'key'
      createEffect(() => {
        reads++
        for (const state of held) {
          const key = isMap ? state.keys().next().value : Reflect.ownKeys(state)[0]
          if (key !== expected) throw Error('stale key')
        }
      })
      batch(() => {
        expected = 'changed'
        for (const state of held) {
          if (isMap) {
            state.delete('key')
            state.set(expected, 1)
          } else {
            delete state.key
            state[expected] = 1
          }
        }
      })
      if (reads !== 2) throw Error('missing or duplicate notification')
    })
  }
  globalThis.retain = ({ mode, n }) => {
    references = []
    if (mode === 'row') {
      installRows(n)
      references[0].deref().$$click(new Event('click'))
      if (calls !== 1) throw Error('lost first descriptor')
      return n
    }
    const method = mode === 'method' || mode === 'multi'
    const isMap = mode === 'map' || mode === 'iteration'
    const create = method || mode === 'public' ? store : internal
    held = new Array(n)
    for (let i = 0; i < n; i++) {
      const raw = isMap
        ? new Map([['key', i]])
        : method
          ? { __proto__: prototype, key: i }
          : { key: i }
      const state = create(raw)
      held[i] = state
      if (create(raw) !== state || create(state) !== state) throw Error('unstable proxy')
      if (method) {
        const read = state.read
        if (mode === 'multi' && state.a() + state.b() + state.c() !== 3 * i)
          throw Error('incorrect receiver')
        if (state.read !== read || read() !== i) throw Error('unstable method')
      } else if ((isMap ? state.get('key') : state.key) !== i) throw Error('incorrect data')
      sample(i, n, raw, state)
    }
    if (mode === 'keys' || mode === 'iteration') observeKeys(isMap)
    return n
  }
  globalThis.inspectRetained = () => ({
    live: references.filter(ref => ref.deref() !== undefined).length,
  })
  globalThis.release = () => {
    owner?.dispose()
    owner = held = undefined
    return 0
  }
}

function installAsync({
  createRoot,
  createEffect,
  getCurrentRoot,
  onCleanup,
  createSource,
  createAsyncMemo,
}) {
  const source = createSource()
  const empty = () => {
    /* no dependencies */
  }
  let root, handles, released, expected, references, pending
  function release() {
    released++
  }
  function register(mode, n) {
    const stops = []
    for (let i = 0; i < n; i++) {
      if (mode === 'callbacks') {
        stops.push(createEffect(empty))
        onCleanup(() => release())
      } else if (mode === 'memos' || mode === 'partialMemos') {
        stops.push(createAsyncMemo(empty).dispose)
      } else {
        stops.push(source.ownCleanup(release))
      }
    }
    const remove = mode === 'callbacks' ? n : mode === 'partialMemos' ? n / 2 : 0
    for (let i = 0; i < remove; i++) stops[i]()
    if (mode === 'handles') handles = stops
    return getCurrentRoot().cleanups
  }
  // Keep only the transport promise. An externally owned resolver or an
  // iterator in this fixture must not itself retain the payload.
  function block(hold) {
    const promise = new Promise(() => {
      /* model a transport that never settles */
    })
    if (hold) pending.push(promise)
    return promise
  }
  function iterator(mode, value) {
    let first = true
    return {
      [Symbol.asyncIterator]() {
        return this
      },
      next() {
        if (!first) return block(mode !== 'return')
        first = false
        return Promise.resolve({ done: false, value })
      },
      return() {
        return mode === 'next' ? Promise.resolve({ done: true }) : block(true)
      },
    }
  }
  async function retainStream(mode) {
    const payload = new Array(512).fill(1)
    const memo = createAsyncMemo(() => iterator(mode, payload))
    memo.state()
    await Promise.resolve()
    if (memo.latest() !== payload) throw new Error('iterator did not yield')
    memo.dispose()
    if (memo.latest() !== payload) throw new Error('lost last successful value')
    references.push(new WeakRef(memo), new WeakRef(payload))
  }
  globalThis.retain = async ({ mode, n }) => {
    references = []
    pending = []
    expected = released = 0
    if (mode === 'return' || mode === 'next' || mode === 'both') {
      await Promise.all(Array.from({ length: n }, () => retainStream(mode)))
      if (pending.length !== (mode === 'both' ? 2 * n : n)) throw new Error('missing transport')
    } else {
      if (mode !== 'memos' && mode !== 'partialMemos') expected = n
      root = createRoot(() => register(mode, n))
      if (root.value.length !== (mode === 'partialMemos' ? n / 2 : n) || released)
        throw new Error('invalid cleanup registration')
    }
    return n
  }
  globalThis.inspectRetained = () => ({
    slots: root?.value.length ?? pending?.length ?? 0,
    live: references.filter(ref => ref.deref() !== undefined).length,
  })
  globalThis.release = () => {
    root?.dispose()
    if (handles) for (const stop of handles) stop()
    root = handles = pending = undefined
    if (released !== expected) throw new Error('cleanup count')
    return 0
  }
}

function installTransitions({
  createRoot,
  useTransition,
  getCurrentRoot,
  AsyncState,
  TransitionScope,
  withTransitionContext,
}) {
  let state, controls, tasks, owners, references, finished, expected
  function complete() {
    finished++
  }
  function read(mode) {
    const scope = new TransitionScope(complete)
    const stop = withTransitionContext(new Set([scope]), () =>
      state.trackTransitions(mode !== 'cancelled'),
    )
    scope.close()
    if (mode === 'withdrawn') stop()
    if (mode === 'cancelled') scope.cancel()
    if (mode === 'pending' || mode === 'resolved') controls.push(stop)
    references.push(new WeakRef(scope))
  }
  function mount() {
    const root = createRoot(() => ({
      controls: useTransition(),
      ref: new WeakRef(getCurrentRoot()),
    }))
    controls.push(root.value.controls)
    references.push(root.value.ref)
    root.dispose()
  }
  function retainTask(mode) {
    const request = new Promise(() => {
      /* model a transport that never settles */
    })
    tasks.push(request)
    const root = createRoot(() => useTransition())
    const [pending, start] = root.value
    const payload = new Array(512).fill(1)
    references.push(new WeakRef(payload))
    start(() => {
      if (payload[0] !== 1) throw new Error('lost transition input')
      return mode === 'thenable' ? { then: request.then.bind(request) } : request
    })
    if (mode === 'mounted') owners.push(root)
    else root.dispose()
    if (pending() !== (mode === 'mounted')) throw new Error('incorrect pending state')
  }
  globalThis.retain = async ({ mode, n }) => {
    references = []
    owners = []
    controls = []
    tasks = []
    finished = expected = 0
    if (mode === 'controls') {
      for (let i = 0; i < n; i++) mount()
    } else if (mode === 'task' || mode === 'thenable' || mode === 'mounted') {
      for (let i = 0; i < n; i++) retainTask(mode)
    } else {
      expected = n
      state = new AsyncState(false)
      const token = state.begin()
      for (let i = 0; i < n; i++) read(mode)
      if (mode === 'resolved') state.publish(token.generation, 42)
    }
    await Promise.resolve()
    await Promise.resolve()
    if (finished !== (mode === 'pending' ? 0 : expected))
      throw new Error('incorrect transition completion')
    return references.length
  }
  globalThis.inspectRetained = () => ({
    live: references.filter(ref => ref.deref() !== undefined).length,
    finished,
  })
  globalThis.release = async () => {
    state?.dispose()
    for (const owner of owners) owner.dispose()
    for (const control of controls) if (typeof control === 'function') control()
    state = tasks = controls = owners = undefined
    await Promise.resolve()
    await Promise.resolve()
    if (finished !== expected) throw new Error('missing or duplicate completion')
    return 0
  }
}

// Each tiny owner has five real callbacks. Keep the timers inside the
// browser so context creation, GC and the round trip are never timed.
function installRoots({
  createRootContext,
  withRootContext,
  createRoot,
  destroyRoot,
  clearRoot,
  onCleanup,
  createEffect,
  createSignal,
}) {
  const parent = createRootContext()
  parent.mountBoundary = { shouldDefer: () => true }
  let kept
  let elapsed
  let hits
  function tick() {
    hits++
  }
  function register() {
    for (let i = 0; i < 5; i++) onCleanup(tick)
  }
  function drain(n, linked) {
    const owner = createRootContext()
    const signal = createSignal(0)
    function subscribe() {
      signal()
      tick()
      onCleanup(tick)
    }
    const work = linked ? subscribe : tick
    withRootContext(owner, () => {
      for (let i = 0; i < n; i++) createEffect(work)
    })
    if (hits !== n) throw Error('missing effects')
    const start = globalThis.performance.now()
    clearRoot(owner)
    elapsed = globalThis.performance.now() - start
    if (owner.cleanups.length || hits !== (linked ? 2 * n : n)) throw Error('incomplete drain')
    destroyRoot(owner)
  }
  globalThis.retain = ({ mode, n }) => {
    hits = 0
    if (mode === 'clear' || mode === 'linked') {
      drain(n, mode === 'linked')
      return n
    }
    const ancestor = mode === 'boundary' ? parent : undefined
    if (mode === 'kept') kept = new Array(n)
    const start = globalThis.performance.now()
    if (mode === 'public') {
      for (let i = 0; i < n; i++) createRoot(register).dispose()
    } else {
      for (let i = 0; i < n; i++) {
        const root = createRootContext(ancestor)
        withRootContext(root, register)
        destroyRoot(root)
        if (kept) kept[i] = root
      }
    }
    elapsed = globalThis.performance.now() - start
    if (hits !== 5 * n) throw Error('incorrect cleanup count')
    if (kept?.some(root => !root.destroyed || root.cleanups.length)) throw Error('live root')
    return n
  }
  globalThis.inspectRetained = () => ({ live: kept?.length ?? 0, elapsed })
  globalThis.release = () => {
    kept = undefined
    return 0
  }
}

function compile(ref) {
  const revision = execFileSync(
    'git',
    ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'],
    { encoding: 'utf8' },
  ).trim()
  const folder = mkdtempSync(path.join(tmpdir(), 'fict-retained-'))
  try {
    const files = execFileSync(
      'git',
      [
        'archive',
        revision,
        '--',
        'packages/runtime/src',
        'packages/fict/src/resource.ts',
        'packages/fict/src/store.ts',
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    )
    execFileSync('tar', ['-xf', '-', '-C', folder], { input: files })
    const {
      outputFiles: [file],
    } = esbuild.buildSync({
      stdin: { resolveDir: path.join(folder, 'packages/fict/src'), contents: entry },
      alias: { '@fictjs/runtime': path.join(folder, 'packages/runtime/src') },
      write: false,
      bundle: true,
      minify: true,
      platform: 'browser',
      define: { __DEV__: 'false', 'process.env.NODE_ENV': '"production"' },
    })
    return {
      revision,
      code: file.text,
      sha256: createHash('sha256').update(file.contents).digest('hex'),
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const builds = versions.map(compile)
const records = []
const browser = await chromium.launch({ channel: 'chrome', headless: true })
async function measure(index, mode, round) {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const session = await context.newCDPSession(page)
    await session.send('HeapProfiler.enable')
    await page.addScriptTag({ content: builds[index].code })
    async function heap() {
      await session.send('HeapProfiler.collectGarbage')
      await session.send('HeapProfiler.collectGarbage')
      return (await session.send('Runtime.getHeapUsage')).usedSize
    }
    const hold = n => page.evaluate(input => globalThis.retain(input), { mode, n })
    const drop = () => page.evaluate(m => globalThis.release(m), mode)
    const timed = selected === 'roots' && mode !== 'kept'
    for (let i = 0; i < (timed ? 6 : 2); i++) {
      const warmup = timed ? 4500 : ['queues', 'partial', 'stores'].includes(selected) ? 1000 : 100
      assert.equal(await hold(warmup), warmup)
      assert.equal(await drop(), 0)
    }
    const start = await heap()
    const count = cases[mode]
    const times = []
    if (timed) {
      for (let sample = 0; sample < 6; sample++) {
        assert.equal(await hold(count), count)
        times.push(await page.evaluate(() => globalThis.inspectRetained().elapsed))
        assert.equal(await drop(), 0)
        await heap()
      }
    }
    assert.equal(await hold(count), count)
    const held = await heap()
    const stats = hasStats ? await page.evaluate(() => globalThis.inspectRetained()) : {}
    if (selected === 'roots') {
      assert.equal(stats.live, mode === 'kept' ? count : 0)
      if (timed) stats.times = [...times, stats.elapsed]
      delete stats.elapsed
    }
    assert.equal(await drop(), 0)
    const end = await heap()
    if (checkReleased) {
      stats.released = await page.evaluate(() => globalThis.inspectRetained().live)
      assert.equal(stats.released, 0)
      if (selected === 'stores') assert.equal(stats.live, 80)
      if (selected === 'async' && index === 1) assert.equal(stats.live, 0)
      if (selected === 'transitions' && index === 1)
        assert.equal(stats.live, mode === 'pending' ? count : 0)
    }
    assert.deepEqual(errors, [])
    return { index, mode, round, start, held, end, ...stats }
  } finally {
    await context.close()
  }
}
try {
  for (const mode of Object.keys(cases)) {
    for (let round = 0; round < jobs; round++) {
      for (const index of round % 2 ? [1, 0] : [0, 1])
        records.push(await measure(index, mode, round))
    }
  }
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        esbuild: esbuild.version,
        builds: builds.map(({ revision, sha256 }) => ({ revision, sha256 })),
        jobs,
        ...(sized ? { cases } : { count: cases.token }),
        records,
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
}
