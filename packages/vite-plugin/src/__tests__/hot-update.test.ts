import type { HotUpdateOptions } from 'vite'
import { afterEach, expect, it, vi } from 'vitest'

import { TrailingChanges } from '../hot-update'

function fixture(options = {}) {
  vi.useFakeTimers()
  const emit = vi.fn()
  const read = vi.fn(async () => 'first')
  const update = {
    file: '/src/View.tsx',
    type: 'update',
    server: {
      config: { server: { watch: options } },
      watcher: { options, emit },
    },
    read,
  } as unknown as HotUpdateOptions
  return { changes: new TrailingChanges(), update, read, emit }
}

afterEach(() => {
  vi.useRealTimers()
})

it('replays only the last missed write through the watcher', async () => {
  const { changes, update, read, emit } = fixture()
  emit.mockImplementation(() => changes.observe(update, true))
  changes.observe(update, true)
  await vi.advanceTimersByTimeAsync(25)
  read.mockResolvedValue('second')
  changes.observe(update, true)
  read.mockResolvedValue('third')
  await vi.advanceTimersByTimeAsync(30)
  expect(emit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(150)
  expect(emit).toHaveBeenCalledExactlyOnceWith('change', update.file)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['save', 'delete', 'close'])('discards an old read after %s', async action => {
  const { changes, update, read, emit } = fixture()
  changes.observe(update, true)
  let finish!: (text: string) => void
  read.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      }),
  )
  await vi.advanceTimersByTimeAsync(55)
  if (action === 'close') changes.clear()
  else if (action === 'delete') changes.observe({ ...update, type: 'delete' }, false)
  else changes.observe(update, true)
  finish('stale')
  await vi.advanceTimersByTimeAsync(100)
  expect(emit).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves read failures to normal file events', async () => {
  const { changes, update, read, emit } = fixture()
  changes.observe(update, true)
  read.mockRejectedValueOnce(new Error('ENOENT'))
  await vi.advanceTimersByTimeAsync(100)
  expect(emit).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('skips unrelated files, disabled watching and slow polling', () => {
  const options = { usePolling: true }
  const { changes, update, read } = fixture(options)
  changes.observe(update, true)
  options.usePolling = false
  changes.observe(update, false)
  update.server.config.server.watch = null
  changes.observe(update, true)
  expect(read).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
