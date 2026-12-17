import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { CHAT_ENGINE_MODES, type ChatSummary } from '@starhive/protocol'

import { STANDARD_READONLY_FEATURES, useStandardChatController } from '../../chatCore'
import type { GitDiffBranchResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { ScrollPane } from '../../layout'
import { extractFileUnifiedPatch, parseUnifiedDiff } from '../../lib/unifiedDiff'
import { Button, EmptyState, Notice, Spinner } from '../../ui'
import { createSessionBlobLoader } from '../chat/chatBlobCache'
import { StandardChatTimeline, UnifiedChatSurface } from '../chatSurface'
import { joinRemotePath, type SubtaskDoc } from './editorTypes'

interface DiffFileEntry {
  path: string
  status: string
  additions?: number
  deletions?: number
  source: 'branch' | 'workspace'
}

interface SelectedDiffState {
  path: string
  loading: boolean
  patch: string | null
  error: string | null
}

export interface SubtaskViewerProps {
  connection: UiConnection | null
  connectionOpen: boolean
  doc: SubtaskDoc
  liveSummary?: ChatSummary
  online: boolean
  refreshSeq: number
  deviceHome?: string
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onRequestArchive?: (projectKey: string, chat: ChatSummary) => void
}

function isRunningSummary(summary: ChatSummary | undefined): boolean {
  if (summary === undefined) return false
  return (
    summary.turnState === 'running' ||
    (summary.runningSubagents ?? 0) > 0 ||
    (summary.runningBgTasks ?? 0) > 0
  )
}

function buildLineDiffPatch(baseContent: string, modifiedContent: string, filePath: string): string {
  if (baseContent === modifiedContent) return ''
  const oldLines = baseContent === '' ? [] : baseContent.split('\n')
  const newLines = modifiedContent === '' ? [] : modifiedContent.split('\n')
  const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`]
  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const ctxStart = Math.max(0, prefix - 3)
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + 3)
  const newEnd = Math.min(newLines.length, newLines.length - suffix + 3)
  lines.push(
    `@@ -${ctxStart + 1},${Math.max(0, oldEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, newEnd - ctxStart)} @@`,
  )
  for (let i = ctxStart; i < prefix; i += 1) lines.push(` ${oldLines[i] ?? ''}`)
  for (let i = prefix; i < oldLines.length - suffix; i += 1) lines.push(`-${oldLines[i] ?? ''}`)
  for (let i = prefix; i < newLines.length - suffix; i += 1) lines.push(`+${newLines[i] ?? ''}`)
  const tailStart = oldLines.length - suffix
  for (let i = tailStart; i < oldEnd; i += 1) lines.push(` ${oldLines[i] ?? ''}`)
  return lines.join('\n')
}

function renderUnifiedPatch(patch: string): ReactNode {
  const lines = parseUnifiedDiff(patch)
  return (
    <pre className="subtask-diff-pre">
      {lines.map((line, index) => (
        <div key={`${index}-${line.kind}`} className={`cdl ${line.kind}`}>
          <i>{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</i>
          {line.kind === 'meta' ? line.raw : line.text}
        </div>
      ))}
    </pre>
  )
}

function mapBranchFile(file: GitDiffBranchResult['files'][number]): DiffFileEntry {
  return {
    path: file.path,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    source: 'branch',
  }
}

/**
 * 右侧编辑器区内的跨项目 Subtask 只读下钻查看器：
 * - 复用统一 useStandardChatController（实时流式 + SWR 缓存 + 尾部优先分页 + 兼容历史降级）与 UnifiedChatSurface；
 * - 支持「对话过程」与「变更 Diff」双模式切换，全程不切离左侧父 Task 对话上下文。
 */
export function SubtaskViewer(props: SubtaskViewerProps): ReactNode {
  const { connection, connectionOpen, doc, liveSummary, online, refreshSeq } = props
  const running = isRunningSummary(liveSummary)
  const worktreePath = liveSummary?.worktree?.path ?? doc.worktreePath
  const baseBranch = liveSummary?.worktree?.baseBranch ?? doc.baseBranch
  const branch = liveSummary?.worktree?.branch ?? doc.branch
  const pr = liveSummary?.remoteStatus?.pr
  const ci = liveSummary?.remoteStatus?.ci
  const merged =
    liveSummary?.remoteStatus?.mergedIntoBase === true || pr?.state === 'merged'
  const sessionKey = `${doc.targetNodeId}:${doc.targetChatId}`

  const fallbackSummary = useMemo<ChatSummary>(
    () =>
      liveSummary ?? {
        chatId: doc.targetChatId,
        engine: doc.engine,
        cwd: worktreePath ?? doc.targetProjectPath,
        projectPath: doc.targetProjectPath,
        mode: CHAT_ENGINE_MODES[doc.engine].default,
        title: doc.name,
        turnState: running ? 'running' : 'idle',
        pendingApprovals: 0,
        createdAt: '',
        updatedAt: '',
        lastSeq: 0,
      },
    [doc.engine, doc.name, doc.targetChatId, doc.targetProjectPath, liveSummary, running, worktreePath],
  )

  const chat = useStandardChatController({
    connection: doc.viewTab === 'process' ? connection : null,
    deviceId: doc.targetNodeId,
    chatId: doc.targetChatId,
    engine: doc.engine,
    summary: fallbackSummary,
    connectionOpen: doc.viewTab === 'process' && connectionOpen,
    deviceOnline: online,
    kind: 'subtask',
    interactive: false,
    fetchCatalog: false,
  })

  const prevRefreshRef = useRef(refreshSeq)
  useEffect(() => {
    if (prevRefreshRef.current === refreshSeq) return
    prevRefreshRef.current = refreshSeq
    if (doc.viewTab === 'process') {
      chat.retrySync()
    }
  }, [chat, doc.viewTab, refreshSeq])

  // ---- 变更 Diff 态 ----
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffFiles, setDiffFiles] = useState<DiffFileEntry[]>([])
  const [fallbackPatch, setFallbackPatch] = useState<string | null>(null)
  const [unifiedPatchCache, setUnifiedPatchCache] = useState<string>('')
  const [selectedFile, setSelectedFile] = useState<SelectedDiffState | null>(null)
  const mountedRef = useRef(true)
  const overviewReqGenRef = useRef(0)
  const fileReqGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      overviewReqGenRef.current += 1
      fileReqGenRef.current += 1
    }
  }, [])

  const loadFileDiff = useCallback(
    async (file: DiffFileEntry, cachedPatch?: string): Promise<void> => {
      const reqGen = ++fileReqGenRef.current
      const patchSource = cachedPatch ?? unifiedPatchCache
      if (worktreePath === undefined) {
        const extracted = extractFileUnifiedPatch(patchSource, file.path)
        setSelectedFile({ path: file.path, loading: false, patch: extracted, error: null })
        return
      }
      if (connection === null || !connectionOpen || !online) return
      setSelectedFile({ path: file.path, loading: true, patch: null, error: null })
      try {
        const ref = file.source === 'branch' && baseBranch !== undefined ? 'MERGE_BASE' : 'HEAD'
        const baseContent =
          typeof connection.gitDiffBase === 'function'
            ? await connection
                .gitDiffBase(
                  doc.targetNodeId,
                  worktreePath,
                  file.path,
                  ref,
                  ref === 'MERGE_BASE' ? baseBranch : undefined,
                )
                .catch(() => '')
            : ''
        if (!mountedRef.current || fileReqGenRef.current !== reqGen) return
        const fullPath = joinRemotePath(worktreePath, file.path)
        const modifiedRes =
          file.status === 'deleted' || typeof connection.readFile !== 'function'
            ? { content: '' }
            : await connection.readFile(doc.targetNodeId, fullPath).catch(() => ({ content: '' }))
        if (!mountedRef.current || fileReqGenRef.current !== reqGen) return
        const patch = buildLineDiffPatch(baseContent, modifiedRes.content, file.path)
        setSelectedFile({ path: file.path, loading: false, patch, error: null })
      } catch (err: unknown) {
        if (!mountedRef.current || fileReqGenRef.current !== reqGen) return
        setSelectedFile({
          path: file.path,
          loading: false,
          patch: null,
          error:
            err instanceof Error && err.message.trim().length > 0 ? err.message : '读取文件改动失败',
        })
      }
    },
    [baseBranch, connection, connectionOpen, doc.targetNodeId, online, unifiedPatchCache, worktreePath],
  )

  const loadDiffOverview = useCallback(async (): Promise<void> => {
    const reqGen = ++overviewReqGenRef.current
    fileReqGenRef.current += 1
    if (connection === null || !connectionOpen || !online) {
      setDiffLoading(false)
      setDiffError(online ? '连接已断开，重连后可刷新查看改动' : '目标设备离线，暂无法读取子任务改动')
      return
    }
    setDiffLoading(true)
    setDiffError(null)
    setFallbackPatch(null)
    setUnifiedPatchCache('')
    try {
      if (typeof connection.taskDiff === 'function') {
        const taskDiffRes = await connection
          .taskDiff(doc.targetNodeId, doc.targetChatId)
          .catch(() => null)
        if (!mountedRef.current || overviewReqGenRef.current !== reqGen) return
        if (taskDiffRes !== null && (taskDiffRes.files.length > 0 || worktreePath === undefined)) {
          const list: DiffFileEntry[] = taskDiffRes.files
            .map(file => ({
              path: file.path,
              status: file.status,
              additions: file.added,
              deletions: file.removed,
              source: (file.source === 'git' ? 'branch' : 'workspace') as 'branch' | 'workspace',
            }))
            .sort((left, right) => left.path.localeCompare(right.path))
          setUnifiedPatchCache(taskDiffRes.patch)
          setDiffFiles(list)
          if (list.length > 0) {
            setDiffLoading(false)
            void loadFileDiff(list[0]!, taskDiffRes.patch)
            return
          }
          if (taskDiffRes.patch.trim().length > 0) setFallbackPatch(taskDiffRes.patch)
          setSelectedFile(null)
          setDiffLoading(false)
          return
        }
      }
      const mergedByPath = new Map<string, DiffFileEntry>()
      if (
        worktreePath !== undefined &&
        baseBranch !== undefined &&
        typeof connection.gitDiffBranch === 'function'
      ) {
        const branchDiff = await connection
          .gitDiffBranch(doc.targetNodeId, worktreePath, baseBranch)
          .catch(() => null)
        if (!mountedRef.current || overviewReqGenRef.current !== reqGen) return
        if (branchDiff !== null) {
          for (const file of branchDiff.files) mergedByPath.set(file.path, mapBranchFile(file))
        }
      }
      if (worktreePath !== undefined && typeof connection.gitStatus === 'function') {
        const status = await connection.gitStatus(doc.targetNodeId, worktreePath).catch(() => null)
        if (!mountedRef.current || overviewReqGenRef.current !== reqGen) return
        if (status !== null) {
          for (const change of status.changes) {
            if (!mergedByPath.has(change.path)) {
              mergedByPath.set(change.path, {
                path: change.path,
                status: change.kind,
                source: 'workspace',
              })
            }
          }
        }
      }
      const list = [...mergedByPath.values()].sort((left, right) =>
        left.path.localeCompare(right.path),
      )
      setDiffFiles(list)
      if (list.length > 0) {
        setDiffLoading(false)
        void loadFileDiff(list[0]!)
        return
      }
      if (typeof connection.chatDiff === 'function') {
        const chatDiff = await connection
          .chatDiff(doc.targetNodeId, doc.targetChatId, { scope: 'chat' })
          .catch(() => null)
        if (!mountedRef.current || overviewReqGenRef.current !== reqGen) return
        if (chatDiff !== null && chatDiff.patch.trim().length > 0) setFallbackPatch(chatDiff.patch)
      }
      setSelectedFile(null)
      setDiffLoading(false)
    } catch (err: unknown) {
      if (!mountedRef.current || overviewReqGenRef.current !== reqGen) return
      setDiffLoading(false)
      setDiffError(
        err instanceof Error && err.message.trim().length > 0 ? err.message : '读取子任务改动失败',
      )
    }
  }, [baseBranch, connection, connectionOpen, doc.targetChatId, doc.targetNodeId, loadFileDiff, online, worktreePath])

  useEffect(() => {
    if (doc.viewTab !== 'diff') return
    void loadDiffOverview()
  }, [doc.viewTab, loadDiffOverview, refreshSeq, sessionKey])

  const loadBlob = useMemo(
    () => createSessionBlobLoader(connection, doc.targetNodeId, doc.targetChatId),
    [connection, doc.targetChatId, doc.targetNodeId],
  )

  return (
    <div className="subtask-viewer" aria-label={`只读查看 Subtask ${doc.name}`}>
      <div className="subtask-viewer-banner" role="note">
        <Icon name="worktree" />
        <div className="subtask-viewer-meta">
          <span>
            <strong>{doc.targetProjectName}</strong>
            {branch !== undefined ? (
              <>
                {' · '}
                <code>{branch}</code>
              </>
            ) : null}
            {pr !== undefined ? (
              <>
                {' · '}
                <a href={pr.url} target="_blank" rel="noreferrer">
                  PR #{pr.number}
                </a>
              </>
            ) : null}
            {ci !== undefined && ci.state !== 'none' ? ` · CI ${ci.state}` : ''}
          </span>
          <span className="muted">
            严格只读托管 · 如需调整方向请直接在左侧父 Task 对话下达指令
          </span>
        </div>
        {running &&
        online &&
        connection !== null &&
        connectionOpen &&
        typeof connection.interruptChat === 'function' ? (
          <Button
            size="sm"
            onClick={() => {
              void connection.interruptChat(doc.targetNodeId, doc.targetChatId).catch(() => undefined)
            }}
          >
            <Icon name="stop" />
            停止
          </Button>
        ) : null}
        {liveSummary !== undefined &&
        liveSummary.worktree !== undefined &&
        liveSummary.worktree.cleanedAt === undefined &&
        props.onRequestArchive !== undefined ? (
          <Button
            size="sm"
            onClick={() => props.onRequestArchive?.(doc.targetProjectKey, liveSummary)}
          >
            <Icon name={merged ? 'recycle' : 'archive'} />
            {merged ? '回收 Worktree' : '归档'}
          </Button>
        ) : null}
        {props.onOpenProjectChat !== undefined ? (
          <Button
            size="sm"
            disabled={!online}
            onClick={() => props.onOpenProjectChat?.(doc.targetProjectKey, doc.targetChatId)}
          >
            打开目标项目
          </Button>
        ) : null}
      </div>

      {doc.viewTab === 'process' ? (
        <div className="child-viewer subtask-viewer-body">
          <UnifiedChatSurface
            variant="viewer"
            controller={chat.controller}
            revalidatingLabel="正在后台同步 Subtask 实时进展…"
            timeline={
              <StandardChatTimeline
                controller={chat.controller}
                items={chat.state.items}
                engine={doc.engine}
                features={STANDARD_READONLY_FEATURES}
                cwd={worktreePath ?? doc.targetProjectPath}
                {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
                loadBlob={loadBlob}
                scrollKey={sessionKey}
                initialPinned={running}
                ariaLabel="Subtask 执行记录"
                loadingLabel="正在加载 Subtask 执行记录…"
                emptyTitle="暂无执行记录"
                emptyDescription={
                  running ? '子任务正在启动并执行中…' : '该 Subtask 尚未产生可见对话内容。'
                }
                offlineTitle={online ? '连接已断开' : '目标设备离线'}
                offlineDescription={
                  online ? '连接已断开，重连后可刷新查看子任务' : '目标设备离线，暂无法读取子任务过程'
                }
              />
            }
          />
        </div>
      ) : (
        <div className="subtask-diff-pane">
          {diffLoading ? (
            <div className="child-viewer-state">
              <Spinner size="sm" label="正在加载 Subtask 变更 Diff…" />
            </div>
          ) : diffError !== null ? (
            <div className="child-viewer-state">
              <Notice
                variant="banner"
                tone="err"
                icon="alert"
                actions={
                  <Button size="sm" onClick={() => void loadDiffOverview()}>
                    重试
                  </Button>
                }
              >
                {diffError}
              </Notice>
            </div>
          ) : diffFiles.length > 0 ? (
            <div className="subtask-diff-split">
              <div className="subtask-diff-files" role="listbox" aria-label="Subtask 变更文件">
                {diffFiles.map(file => {
                  const active = selectedFile?.path === file.path
                  return (
                    <button
                      key={file.path}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`subtask-diff-file${active ? ' sel' : ''}`}
                      title={file.path}
                      onClick={() => void loadFileDiff(file)}
                    >
                      <span className="subtask-diff-path">{file.path}</span>
                      {file.additions !== undefined || file.deletions !== undefined ? (
                        <span className="subtask-diff-stat">
                          <span className="add">+{file.additions ?? 0}</span>{' '}
                          <span className="del">-{file.deletions ?? 0}</span>
                        </span>
                      ) : (
                        <span className="subtask-diff-stat muted">{file.status}</span>
                      )}
                    </button>
                  )
                })}
              </div>
              <ScrollPane
                focusable
                ariaLabel="Subtask 变更 Diff"
                className="subtask-diff-view"
                scrollerClassName="subtask-diff-scroll"
              >
                {selectedFile === null ? (
                  <EmptyState icon="diff" description="选择左侧文件查看变更详情" />
                ) : selectedFile.loading ? (
                  <div className="child-viewer-state">
                    <Spinner size="sm" label={`正在读取 ${selectedFile.path}…`} />
                  </div>
                ) : selectedFile.error !== null ? (
                  <Notice variant="banner" tone="err" icon="alert">
                    {selectedFile.error}
                  </Notice>
                ) : selectedFile.patch !== null && selectedFile.patch.length > 0 ? (
                  renderUnifiedPatch(selectedFile.patch)
                ) : (
                  <EmptyState icon="diff" description="该文件无文本差异（或为二进制文件）" />
                )}
              </ScrollPane>
            </div>
          ) : fallbackPatch !== null ? (
            <ScrollPane
              focusable
              ariaLabel="Subtask 变更 Diff"
              className="subtask-diff-view"
              scrollerClassName="subtask-diff-scroll"
            >
              {renderUnifiedPatch(fallbackPatch)}
            </ScrollPane>
          ) : (
            <EmptyState
              icon="diff"
              title="暂无代码变更"
              description="该 Subtask 的 Worktree 相对基线分支暂无改动文件。"
            />
          )}
        </div>
      )}
    </div>
  )
}
