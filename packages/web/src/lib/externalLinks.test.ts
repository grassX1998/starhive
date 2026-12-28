// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { installHostExternalLinkInterceptor, resolveExternalHttpUrl } from './externalLinks'

describe('externalLinks', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    delete window.__STARHIVE_ANDROID__
    delete window.__STARHIVE_DESKTOP__
  })

  it.each([
    ['https://github.com/grassX1998/starhive/pull/524', 'https://github.com/grassX1998/starhive/pull/524'],
    ['  http://example.com/docs?a=1#top  ', 'http://example.com/docs?a=1#top'],
    ['/chats/abc', null],
    ['#section-1', null],
    ['http://127.0.0.1:43210/chats/abc', null],
    ['javascript:alert(1)', null],
    ['file:///etc/passwd', null],
    ['mailto:dev@example.com', null],
    ['', null],
  ])('resolveExternalHttpUrl(%s) => %s', (href, expected) => {
    expect(resolveExternalHttpUrl(href, 'http://127.0.0.1:43210')).toBe(expected)
  })

  it.each(['android', 'desktop'] as const)(
    'intercepts external <a> clicks (including nested spans) on %s host and routes to bridge.openExternal',
    kind => {
      const openExternal = vi.fn().mockResolvedValue(undefined)
      const dispose = installHostExternalLinkInterceptor({
        bridge: { kind, openExternal },
      })

      document.body.innerHTML = `
        <a id="pr-link" href="https://github.com/grassX1998/starhive/pull/524" target="_blank">
          <span id="pr-label">PR #524</span>
        </a>
        <a id="local-link" href="/tasks/1">Local</a>
        <a id="hash-link" href="#top">Hash</a>
        <a id="download-link" href="https://example.com/file.zip" download>Download</a>
      `

      const span = document.getElementById('pr-label')!
      const prEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      span.dispatchEvent(prEvent)
      expect(prEvent.defaultPrevented).toBe(true)
      expect(openExternal).toHaveBeenCalledTimes(1)
      expect(openExternal).toHaveBeenCalledWith('https://github.com/grassX1998/starhive/pull/524')

      // Same-origin route, #hash, and download links must not be intercepted
      for (const id of ['local-link', 'hash-link', 'download-link']) {
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
        document.getElementById(id)!.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
      }
      expect(openExternal).toHaveBeenCalledTimes(1)

      // Modifier / non-primary clicks must not be intercepted
      const ctrlClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: true,
      })
      document.getElementById('pr-link')!.dispatchEvent(ctrlClick)
      expect(ctrlClick.defaultPrevented).toBe(false)
      expect(openExternal).toHaveBeenCalledTimes(1)

      dispose()
      const afterDispose = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      span.dispatchEvent(afterDispose)
      expect(afterDispose.defaultPrevented).toBe(false)
    },
  )

  it('stays completely inactive in regular browser host', () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    const dispose = installHostExternalLinkInterceptor({
      bridge: { kind: 'browser', openExternal },
    })

    document.body.innerHTML = `<a id="ext" href="https://github.com/grassX1998/starhive">Repo</a>`
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    document.getElementById('ext')!.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(openExternal).not.toHaveBeenCalled()
    dispose()
  })
})
