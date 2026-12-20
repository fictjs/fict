import { expect, it, vi } from 'vitest'

it.each(['session', 'carrier'])(
  'observes an already-enabled SSR %s after client rendering',
  async mode => {
    vi.resetModules()
    const runtime = await import('../src/internal')
    const { __fictCreateTemplate, __fictTemplateList } = runtime
    const type = () => document.createElement('b')
    const render = () => {
      const host = document.createElement('div')
      host.append(__fictCreateTemplate({ type, props: null }))
      return host.innerHTML
    }
    expect(render()).toBe('<b></b>')

    const session = runtime.__fictCreateSSRSession()
    session.ssrEnabled = true
    session.captureScopes = false
    const check = () => {
      expect(render()).toBe('<!--fict:component-start--><b></b><!--fict:component-end-->')
      // The server starts an empty list as soon as the first marker has a
      // parent, even if the second marker has not been attached yet.
      const host = document.createElement('div')
      const start = host.appendChild(document.createComment(''))
      const end = document.createComment('')
      const read = vi.fn(() => [] as number[])
      const list = __fictTemplateList(read, item => item, type, false, start, end, true, 'html')
      try {
        list.flush?.()
        expect(read).toHaveBeenCalledTimes(1)
      } finally {
        list.dispose()
      }
    }
    if (mode === 'session') {
      runtime.__fictRunWithSSRSession(session, check)
    } else {
      const restore = runtime.__fictInstallSSRSessionCarrier({
        getStore: () => session,
        run: (_, fn) => fn(),
      })
      try {
        check()
      } finally {
        restore()
      }
    }
    expect(render()).toBe('<b></b>')
  },
)
