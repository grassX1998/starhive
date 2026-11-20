import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { workspaceStorageKey } from './state/persistence'
import { projectKey } from './state/projects'
import { makeDevice, makeSession } from './test/fixtures'
import { createFakeApi, renderApp, subscribe, waitForMain } from './test/harness'

const PROJECT_A = '/home/alpha/projects/starhive'
const DEVICE = makeDevice({ deviceId: 'd-1', hostname: 'alpha', home: '/home/alpha' })

describe('项目布局持久化', () => {
  it('折叠对话列写入本项目的 localStorage，重开界面后恢复', async () => {
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [makeSession({ cwd: PROJECT_A })] },
      projects: [{ deviceId: 'd-1', path: PROJECT_A, addedAt: '2026-11-20T00:00:00.000Z' }],
    })
    const first = renderApp(api)
    await waitForMain()
    await subscribe(first.sockets, [DEVICE])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    await within(sidebar).findByText('starhive', { selector: '.lbl' })
    fireEvent.click(await screen.findByRole('button', { name: '收起对话列' }))

    const key = projectKey('d-1', PROJECT_A)
    await waitFor(() => {
      const raw = window.localStorage.getItem(workspaceStorageKey(key))
      expect(raw).not.toBeNull()
      expect(JSON.parse(raw as string).layout.chatCollapsed).toBe(true)
    })

    cleanup()
    const second = renderApp(api)
    await waitForMain()
    await subscribe(second.sockets, [DEVICE])

    await waitFor(() => expect(document.querySelector('.chat-col.rail')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '收起对话列' })).not.toBeInTheDocument()
  })
})
