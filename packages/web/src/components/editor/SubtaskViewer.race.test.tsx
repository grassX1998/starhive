import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { ChildSessionViewer } from './ChildSessionViewer'
import type { SubtaskDoc } from './editorTypes'
import { SubtaskViewer } from './SubtaskViewer'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSubtaskDoc(id: string, viewTab: 'process' | 'diff' = 'diff'): SubtaskDoc {
  return {
    id: `subtask:${id}`,
    path: `subtask:${id}`,
    kind: 'subtask',
    name: `Subtask ${id}`,
    targetNodeId: 'dev-1',
    targetChatId: id,
    targetProjectPath: `/work/${id}`,
    targetProjectKey: `dev-1::/work/${id}`,
    targetProjectName: `proj-${id}`,
    engine: 'claude',
    worktreePath: `/wt/${id}`,
    baseBranch: 'main',
    branch: `task/${id}`,
    viewTab,
  }
}

describe('SubtaskViewer 与 ChildSessionViewer 异步竞态防护', () => {
  it('Diff 视图快速切换文件时，旧文件的慢响应不会覆盖新文件的 Diff', async () => {
    const baseA = deferred<string>()
    const baseB = deferred<string>()
    const connection = {
      gitDiffBranch: vi.fn(async () => ({
        files: [
          { path: 'a.ts', status: 'modified', additions: 1, deletions: 1 },
          { path: 'b.ts', status: 'modified', additions: 1, deletions: 1 },
        ],
      })),
      gitStatus: vi.fn(async () => ({ changes: [] })),
      gitDiffBase: vi.fn((_node: string, _wt: string, filePath: string) =>
        filePath === 'a.ts' ? baseA.promise : baseB.promise,
      ),
      readFile: vi.fn(async (_node: string, fullPath: string) => ({
        content: fullPath.endsWith('a.ts') ? 'const a = "new-A"' : 'const b = "new-B"',
      })),
    } as unknown as UiConnection

    render(
      <SubtaskViewer
        connection={connection}
        connectionOpen
        doc={makeSubtaskDoc('sub-diff', 'diff')}
        online
        refreshSeq={0}
      />,
    )

    const fileB = await screen.findByRole('option', { name: /b\.ts/ })
    fireEvent.click(fileB)

    await act(async () => {
      baseB.resolve('const b = "old-B"')
    })
    await waitFor(() => {
      expect(screen.getByText(/new-B/)).toBeTruthy()
    })

    await act(async () => {
      baseA.resolve('const a = "old-A"')
    })
    expect(screen.getByText(/new-B/)).toBeTruthy()
    expect(screen.queryByText(/new-A/)).toBeNull()
  })

  it('ChildSessionViewer 切换 childRef 时，旧子会话的慢响应不会覆盖新子会话内容', async () => {
    const reqA = deferred<{
      messages: Array<{ id: string; role: 'assistant'; text: string; at: string }>
    }>()
    const reqB = deferred<{
      messages: Array<{ id: string; role: 'assistant'; text: string; at: string }>
    }>()
    const connection = {
      chatChildHistory: vi.fn((_dev: string, _chat: string, childRef: string) =>
        childRef === 'child-a' ? reqA.promise : reqB.promise,
      ),
    } as unknown as UiConnection

    const { rerender } = render(
      <ChildSessionViewer
        connection={connection}
        connectionOpen
        deviceId="dev-1"
        chatId="chat-1"
        childRef="child-a"
        engine="claude"
        running={false}
        refreshSeq={0}
        onOpenDiff={() => undefined}
      />,
    )

    rerender(
      <ChildSessionViewer
        connection={connection}
        connectionOpen
        deviceId="dev-1"
        chatId="chat-1"
        childRef="child-b"
        engine="claude"
        running={false}
        refreshSeq={0}
        onOpenDiff={() => undefined}
      />,
    )

    await act(async () => {
      reqB.resolve({
        messages: [{ id: 'm-b', role: 'assistant', text: '子会话 B 结论', at: '2026-12-09T00:00:00.000Z' }],
      })
    })
    await waitFor(() => {
      expect(screen.getByText('子会话 B 结论')).toBeTruthy()
    })

    await act(async () => {
      reqA.resolve({
        messages: [{ id: 'm-a', role: 'assistant', text: '过期子会话 A 结论', at: '2026-12-09T00:00:00.000Z' }],
      })
    })
    expect(screen.getByText('子会话 B 结论')).toBeTruthy()
    expect(screen.queryByText('过期子会话 A 结论')).toBeNull()
  })
})
