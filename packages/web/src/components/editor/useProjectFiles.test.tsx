import type { DeviceCap } from '@starhive/protocol'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { ConnectionError } from '../../conn/types'
import { makeDevice } from '../../test/fixtures'
import { useProjectFiles, type ProjectFilesScene } from './useProjectFiles'

const SHA = 'a'.repeat(64)
const PROBE = { key: 'editor\u0000d-1\u0000/r', deviceId: 'd-1', rootPath: '/r' }

type RemoteFiles = Record<string, string>

function makeConnection(files: RemoteFiles = { '/r/a.ts': 'const a = 1' }) {
  const listeners: Array<(event: ConnectionEvent) => void> = []
  const remote: RemoteFiles = { ...files }
  const shaOf = (content: string): string => (content === 'const a = 1' ? SHA : 'b'.repeat(64))
  const notFound = (path: string): Error => new ConnectionError('NOT_FOUND', path)

  const connection = {
    listDirectory: vi.fn(async (deviceId: string, path: string) =>
      Object.keys(remote)
        .filter(item => item.startsWith(path === '/' ? '/' : `${path}/`))
        .map(item => ({
          name: item.slice(path === '/' ? 1 : path.length + 1),
          type: 'file' as const,
          size: remote[item]?.length ?? 0,
          mtimeMs: 1,
        })),
    ),
    statFile: vi.fn(async (deviceId: string, path: string) => {
      const content = remote[path]
      if (content === undefined) throw notFound(path)
      return {
        type: 'file' as const,
        size: content.length,
        mtimeMs: 1,
        mode: 0o644,
        isBinary: false,
        sha256: shaOf(content),
      }
    }),
    readFile: vi.fn(async (deviceId: string, path: string) => {
      const content = remote[path]
      if (content === undefined) throw notFound(path)
      return { content, totalSize: content.length }
    }),
    writeFile: vi.fn(async (deviceId: string, path: string, content: string) => {
      remote[path] = content
      return { sha256: shaOf(content), mtimeMs: 2 }
    }),
    watchFile: vi.fn(async () => 'w-1'),
    unwatchFile: vi.fn(async () => undefined),
    makeDirectory: vi.fn(async () => undefined),
    renamePath: vi.fn(async () => undefined),
    deletePath: vi.fn(async () => undefined),
    gitDiffBase: vi.fn(async () => ''),
    subscribe: vi.fn((listener: (event: ConnectionEvent) => void) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }),
  }
  return { connection: connection as unknown as UiConnection, raw: connection, remote }
}

function renderFiles(connection: UiConnection | null, caps: DeviceCap[] = ['fs', 'git']) {
  const onToast = vi.fn()
  const device = makeDevice({ deviceId: 'd-1', caps })
  return renderHook(() =>
    useProjectFiles({
      project: PROBE,
      connection,
      connectionOpen: true,
      device,
      onToast,
    }),
  )
}

describe('useProjectFiles 编辑状态', () => {
  it('未保存修改标记为脏，保存后清除', async () => {
    const fake = makeConnection()
    const { result } = renderFiles(fake.connection)
    await act(async () => {
      await result.current.openFile('/r/a.ts')
    })
    expect(result.current.dirty).toBe(false)

    act(() => result.current.updateDocContent('file:/r/a.ts', 'const a = 2'))
    expect(result.current.dirty).toBe(true)
    expect(result.current.hasDirty()).toBe(true)
    expect(result.current.saving).toBe(false)

    let saved = false
    await act(async () => {
      saved = await result.current.saveDoc('file:/r/a.ts')
    })
    expect(saved).toBe(true)
    expect(result.current.dirty).toBe(false)
    expect(result.current.hasDirty()).toBe(false)
    expect(fake.raw.writeFile).toHaveBeenCalledWith('d-1', '/r/a.ts', 'const a = 2', SHA)
  })

  it('captureScene 只序列化描述符，不含正文', async () => {
    const fake = makeConnection({ '/r/a.ts': 'A', '/r/b.ts': 'B' })
    const { result } = renderFiles(fake.connection)
    await act(async () => {
      await result.current.openFile('/r/a.ts')
      await result.current.openFile('/r/b.ts')
    })
    act(() => result.current.setActiveDocId('file:/r/a.ts'))
    act(() => result.current.setView('scm'))

    const scene = result.current.captureScene()
    expect(scene).toEqual({
      version: 1,
      view: 'scm',
      activePath: '/r/a.ts',
      openFiles: ['/r/a.ts', '/r/b.ts'],
    })
    expect(JSON.parse(JSON.stringify(scene))).toEqual(scene)
  })

  it('恢复现场时只在明确 NOT_FOUND 时剔除文件', async () => {
    const fake = makeConnection({ '/r/a.ts': 'A' })
    const { result } = renderFiles(fake.connection)
    const scene: ProjectFilesScene = {
      version: 1,
      view: 'files',
      activePath: '/r/gone.ts',
      openFiles: ['/r/gone.ts', '/r/a.ts'],
    }

    let outcome: Awaited<ReturnType<typeof result.current.restoreScene>> | undefined
    await act(async () => {
      outcome = await result.current.restoreScene(scene)
    })
    expect(outcome?.pruned).toEqual(['/r/gone.ts'])
    expect(outcome?.opened).toBe(1)
    expect(result.current.docs.map(doc => doc.path)).toEqual(['/r/a.ts'])
    // 被剔除的当前文件不复活，退到已恢复的文件。
    expect(result.current.effectiveActiveDocId).toBe('file:/r/a.ts')
  })

  it('恢复现场遇超时保留文件（占位、可重试），不剔除', async () => {
    const fake = makeConnection({ '/r/a.ts': 'A' })
    fake.raw.statFile.mockImplementationOnce(async () => {
      throw new ConnectionError('TIMEOUT', 'timeout')
    })
    const { result } = renderFiles(fake.connection)

    let outcome: Awaited<ReturnType<typeof result.current.restoreScene>> | undefined
    await act(async () => {
      outcome = await result.current.restoreScene({
        version: 1,
        view: 'files',
        activePath: '/r/a.ts',
        openFiles: ['/r/a.ts'],
      })
    })
    expect(outcome?.retained).toEqual(['/r/a.ts'])
    expect(outcome?.pruned).toEqual([])
    const doc = result.current.docs.find(item => item.path === '/r/a.ts')
    expect(doc?.kind).toBe('file')
    expect(doc?.kind === 'file' ? doc.readOnly : false).toBe(true)
    // 占位不算脏，避免把游离工作区误判为有未保存内容。
    expect(result.current.dirty).toBe(false)

    // 再次打开会重试读取，成功后替换占位。
    await act(async () => {
      await result.current.openFile('/r/a.ts')
    })
    const reopened = result.current.docs.find(item => item.path === '/r/a.ts')
    expect(reopened?.kind === 'file' ? reopened.readOnly : true).toBe(false)
  })

  it('离线恢复按现场保留，不发 fs RPC', async () => {
    const fake = makeConnection({ '/r/a.ts': 'A' })
    const onToast = vi.fn()
    const { result } = renderHook(() =>
      useProjectFiles({
        project: PROBE,
        connection: null,
        connectionOpen: false,
        device: makeDevice({ deviceId: 'd-1', caps: ['fs', 'git'] }),
        onToast,
      }),
    )
    let outcome: Awaited<ReturnType<typeof result.current.restoreScene>> | undefined
    await act(async () => {
      outcome = await result.current.restoreScene({
        version: 1,
        view: 'files',
        activePath: '/r/a.ts',
        openFiles: ['/r/a.ts'],
      })
    })
    expect(outcome?.retained).toEqual(['/r/a.ts'])
    expect(result.current.docs.map(doc => doc.path)).toEqual(['/r/a.ts'])
    expect(result.current.effectiveActiveDocId).toBe('file:/r/a.ts')
    expect(fake.raw.statFile).not.toHaveBeenCalled()
  })

  it('打开与重复点击差异文件时递增 revealSeq，便于 diff 自动跳回第一处改动', async () => {
    const fake = makeConnection({ '/r/a.ts': 'line1\nline2\nchanged' })
    fake.raw.gitDiffBase.mockResolvedValue('line1\nline2\nold')
    const { result } = renderFiles(fake.connection)

    await act(async () => {
      await result.current.openDiff('a.ts', 'INDEX')
    })
    const first = result.current.activeDoc
    expect(first?.kind).toBe('diff')
    expect(first?.kind === 'diff' ? first.revealSeq : undefined).toBe(1)

    await act(async () => {
      await result.current.openDiff('a.ts', 'INDEX')
    })
    const second = result.current.activeDoc
    expect(second?.kind).toBe('diff')
    expect(second?.kind === 'diff' ? second.revealSeq : undefined).toBe(2)
  })

  it('新增/未跟踪文件 gitDiffBase 返回 NOT_FOUND 时按空基线打开 diff，工作区也不存在时才提示错误', async () => {
    const fake = makeConnection({ '/r/src/NewFile.cs': 'public class NewFile {}' })
    fake.raw.gitDiffBase.mockRejectedValue(new ConnectionError('NOT_FOUND', 'git 中找不到该引用'))
    const onToast = vi.fn()
    const device = makeDevice({ deviceId: 'd-1', caps: ['fs', 'git'] })
    const { result } = renderHook(() =>
      useProjectFiles({
        project: PROBE,
        connection: fake.connection,
        connectionOpen: true,
        device,
        onToast,
      }),
    )

    await act(async () => {
      await result.current.openDiff('src/NewFile.cs', 'INDEX')
    })
    expect(onToast).not.toHaveBeenCalled()
    expect(result.current.activeDoc).toMatchObject({
      kind: 'diff',
      path: '/r/src/NewFile.cs',
      baseContent: '',
      modifiedContent: 'public class NewFile {}',
    })

    // 基准与工作区均不存在时，仍应给出错误提示。
    await act(async () => {
      await result.current.openDiff('src/Gone.cs', 'INDEX')
    })
    expect(onToast).toHaveBeenCalledTimes(1)
  })

  it('HTML 文件从对话链接或工作区外打开默认进入预览，工作区内点击默认编辑并支持切预览/跳转行号', async () => {
    const fake = makeConnection({
      '/r/index.html': '<h1>Home</h1>',
      '/tmp/prototype.html': '<h1>Prototype</h1>',
    })
    const { result } = renderFiles(fake.connection)

    // 工作区内直接打开：默认源码编辑模式。
    await act(async () => {
      await result.current.openFile('/r/index.html')
    })
    expect(result.current.activeDoc).toMatchObject({
      kind: 'file',
      path: '/r/index.html',
      viewMode: 'edit',
    })

    // 同一文件从对话链接（preview: true）再次打开：切换到预览模式。
    await act(async () => {
      await result.current.openFile('/r/index.html', { preview: true })
    })
    expect(result.current.activeDoc).toMatchObject({
      kind: 'file',
      path: '/r/index.html',
      viewMode: 'preview',
    })

    // 带行号再次打开：切回源码并记录跳转行号。
    await act(async () => {
      await result.current.openFile('/r/index.html', { line: 8, preview: true })
    })
    expect(result.current.activeDoc).toMatchObject({
      kind: 'file',
      path: '/r/index.html',
      viewMode: 'edit',
      revealLine: { line: 8, seq: 1 },
    })

    // 工作区外 HTML 文件：默认直接预览。
    await act(async () => {
      await result.current.openFile('/tmp/prototype.html')
    })
    expect(result.current.activeDoc).toMatchObject({
      kind: 'file',
      path: '/tmp/prototype.html',
      viewMode: 'preview',
    })
  })

  it('恢复现场时工作区外 HTML 文件默认保持预览模式', async () => {
    const fake = makeConnection({ '/tmp/prototype.html': '<h1>Demo</h1>' })
    const { result } = renderFiles(fake.connection)

    await act(async () => {
      await result.current.restoreScene({
        version: 1,
        view: 'files',
        activePath: '/tmp/prototype.html',
        openFiles: ['/tmp/prototype.html'],
      })
    })

    expect(result.current.activeDoc).toMatchObject({
      kind: 'file',
      path: '/tmp/prototype.html',
      viewMode: 'preview',
    })
  })
})

describe('useProjectFiles 能力门禁', () => {
  it('缺 fs 时不发任何 fs RPC', async () => {
    const fake = makeConnection()
    const { result } = renderFiles(fake.connection, ['git'])
    await act(async () => {
      await result.current.openFile('/r/a.ts')
    })
    await waitFor(() => expect(result.current.hasFs).toBe(false))
    expect(fake.raw.listDirectory).not.toHaveBeenCalled()
    expect(fake.raw.statFile).not.toHaveBeenCalled()
    expect(fake.raw.readFile).not.toHaveBeenCalled()
    expect(result.current.docs).toEqual([])
  })

  it('缺 git 只封锁 Git，不影响文件编辑', async () => {
    const fake = makeConnection()
    const { result } = renderFiles(fake.connection, ['fs'])
    await act(async () => {
      await result.current.openFile('/r/a.ts')
    })
    expect(result.current.hasGit).toBe(false)
    expect(result.current.hasFs).toBe(true)
    expect(result.current.docs.map(doc => doc.path)).toEqual(['/r/a.ts'])
  })
})
