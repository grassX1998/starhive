import type { ProtocolError } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import {
  GIT_COMMIT_EMPTY_TEXT,
  GIT_COMMIT_NO_STAGED_TEXT,
  SCM_REMOTE_BAR_UI,
  SCM_UI,
  TASK_UI,
  gitChangeMark,
  gitErrorText,
} from '../../copy'
import { Icon } from '../../icons'
import type {
  GitBranch,
  GitChange,
  GitDiffBranchResult,
  GitStatusResult,
  TaskPrInfo,
  TaskRemoteStatus,
  UiConnection,
} from '../../conn/UiConnection'
import { CreatePrDialog } from './CreatePrDialog'

export interface ScmViewProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  rootPath: string
  canWrite: boolean
  /** 保存文件、切换分支等动作后递增，触发状态刷新。 */
  refreshToken: number
  /** Task Worktree 基线分支；传入后解锁「工作区改动 | 分支总改动 vs base」。 */
  baseBranch?: string
  /** 当前活跃对话（用于关联 PR/MR）。 */
  chatId?: string
  chatTitle?: string
  remoteStatus?: TaskRemoteStatus
  onOpenProjectSettings?: () => void
  onToast?: (message: string) => void
  /** 当前正在编辑器中查看的差异文件（用于左侧列表高亮当前项）。 */
  activeDiff?: { path: string; ref: 'HEAD' | 'INDEX' | 'MERGE_BASE'; baseRef?: string } | null
  onOpenDiff: (path: string, ref: 'HEAD' | 'INDEX' | 'MERGE_BASE', baseRef?: string) => void
  onChangeCount?: (count: number) => void
  onStatus?: (changes: GitChange[]) => void
}

function isStaged(change: GitChange): boolean {
  return (
    change.index !== 'unmodified' && change.index !== 'untracked' && change.index !== 'ignored'
  )
}

function isUnstaged(change: GitChange): boolean {
  return change.workingTree !== 'unmodified' && change.workingTree !== 'ignored'
}

function compareSegment(left: string, right: string): number {
  const base = left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
  return base !== 0 ? base : left.localeCompare(right, undefined, { numeric: true })
}

/** 按文件所在路径排序（先逐段比较父目录，同目录内再按文件名），不按变更类型分组打散。 */
export function compareGitChangePath(
  left: Pick<GitChange, 'path'>,
  right: Pick<GitChange, 'path'>,
): number {
  const leftSlash = left.path.lastIndexOf('/')
  const rightSlash = right.path.lastIndexOf('/')
  const leftDir = leftSlash >= 0 ? left.path.slice(0, leftSlash).split('/') : []
  const rightDir = rightSlash >= 0 ? right.path.slice(0, rightSlash).split('/') : []
  const minLen = Math.min(leftDir.length, rightDir.length)
  for (let index = 0; index < minLen; index += 1) {
    const cmp = compareSegment(leftDir[index]!, rightDir[index]!)
    if (cmp !== 0) return cmp
  }
  if (leftDir.length !== rightDir.length) return leftDir.length - rightDir.length
  const leftName = leftSlash >= 0 ? left.path.slice(leftSlash + 1) : left.path
  const rightName = rightSlash >= 0 ? right.path.slice(rightSlash + 1) : right.path
  const nameCmp = compareSegment(leftName, rightName)
  if (nameCmp !== 0) return nameCmp
  return left.path.localeCompare(right.path)
}

function errorText(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code
    if (typeof code === 'string') {
      return gitErrorText({ code, message: '' } as ProtocolError)
    }
  }
  return SCM_UI.failed
}

function remoteErrorText(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = String((error as { message: unknown }).message).trim()
    if (msg.length > 0) return msg
  }
  return errorText(error)
}

function StatusLetter({ kind }: { kind: GitChange['kind'] }): ReactNode {
  const mark = gitChangeMark(kind)
  if (mark === undefined) return null
  return <span className={`git-mark ${mark.tone}`}>{mark.letter}</span>
}

export function ScmView(props: ScmViewProps): ReactNode {
  const [status, setStatus] = useState<GitStatusResult | null>(null)
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [branchOpen, setBranchOpen] = useState(false)
  const [branchQuery, setBranchQuery] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [discarding, setDiscarding] = useState<string | null>(null)
  const [scopeMode, setScopeMode] = useState<'workspace' | 'branch'>('workspace')
  const [branchDiff, setBranchDiff] = useState<GitDiffBranchResult | null>(null)
  const [branchDiffLoading, setBranchDiffLoading] = useState(false)
  const [remoteBusy, setRemoteBusy] = useState<'fetch' | 'push' | null>(null)
  const [prDialogOpen, setPrDialogOpen] = useState(false)
  const [createdPr, setCreatedPr] = useState<TaskPrInfo | undefined>(undefined)

  useEffect(() => {
    setCreatedPr(undefined)
    setPrDialogOpen(false)
  }, [props.chatId, props.rootPath])

  useEffect(() => {
    if (props.baseBranch === undefined) {
      setScopeMode('workspace')
      setBranchDiff(null)
    }
  }, [props.baseBranch])

  const loadBranchDiff = useCallback(async (): Promise<void> => {
    if (
      props.connection === null ||
      !props.connectionOpen ||
      props.baseBranch === undefined
    ) {
      return
    }
    setBranchDiffLoading(true)
    try {
      const next = await props.connection.gitDiffBranch(
        props.deviceId,
        props.rootPath,
        props.baseBranch,
      )
      setBranchDiff(next)
      setError(null)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBranchDiffLoading(false)
    }
  }, [props.baseBranch, props.connection, props.connectionOpen, props.deviceId, props.rootPath])

  const load = useCallback(async (): Promise<void> => {
    if (props.connection === null || !props.connectionOpen) return
    try {
      const next = await props.connection.gitStatus(props.deviceId, props.rootPath)
      setStatus(next)
      props.onChangeCount?.(next.changes.length)
      props.onStatus?.(next.changes)
      setError(null)
    } catch (failure) {
      setError(errorText(failure))
    }
    if (scopeMode === 'branch' && props.baseBranch !== undefined) {
      await loadBranchDiff()
    }
  }, [
    loadBranchDiff,
    props.baseBranch,
    props.connection,
    props.connectionOpen,
    props.deviceId,
    props.rootPath,
    props.onChangeCount,
    props.onStatus,
    scopeMode,
  ])

  useEffect(() => {
    void load()
  }, [load, props.refreshToken])

  useEffect(() => {
    if (!branchOpen || props.connection === null || !props.connectionOpen) return
    void props.connection
      .gitBranches(props.deviceId, props.rootPath)
      .then(result => {
        setBranches(result.branches)
        setError(null)
      })
      .catch(failure => setError(errorText(failure)))
  }, [branchOpen, props.connection, props.connectionOpen, props.deviceId, props.rootPath])

  const changes = status?.changes ?? []
  const staged = changes.filter(isStaged).sort(compareGitChangePath)
  const unstaged = changes.filter(isUnstaged).sort(compareGitChangePath)
  const stagedCount = staged.length
  const mayWrite = props.canWrite && props.connectionOpen && !busy

  const act = async (action: () => Promise<void>, success?: string): Promise<boolean> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      if (success !== undefined) setNotice(success)
      await load()
      return true
    } catch (failure) {
      setError(errorText(failure))
      return false
    } finally {
      setBusy(false)
    }
  }

  const stage = (paths: string[]): Promise<boolean> =>
    act(
      () => props.connection?.gitStage(props.deviceId, props.rootPath, paths) ?? Promise.resolve(),
      SCM_UI.staged,
    )

  const unstage = (paths: string[]): Promise<boolean> =>
    act(
      () => props.connection?.gitUnstage(props.deviceId, props.rootPath, paths) ?? Promise.resolve(),
      SCM_UI.unstaged,
    )

  const discard = (paths: string[]): Promise<boolean> =>
    act(
      () => props.connection?.gitDiscard(props.deviceId, props.rootPath, paths) ?? Promise.resolve(),
      SCM_UI.discarded,
    )

  const commit = async (): Promise<void> => {
    if (message.trim() === '') {
      setError(GIT_COMMIT_EMPTY_TEXT)
      return
    }
    if (stagedCount === 0) {
      setError(GIT_COMMIT_NO_STAGED_TEXT)
      return
    }
    const ok = await act(() => props.connection?.gitCommit(props.deviceId, props.rootPath, message.trim()) ?? Promise.resolve())
    if (ok) {
      setMessage('')
      setNotice(SCM_UI.committed)
    }
  }

  const checkout = async (branch: string): Promise<void> => {
    if (branch === status?.branch) {
      setBranchOpen(false)
      return
    }
    const ok = await act(
      () => props.connection?.gitCheckout(props.deviceId, props.rootPath, branch) ?? Promise.resolve(),
      SCM_UI.checkoutDone(branch),
    )
    if (ok) setBranchOpen(false)
  }

  const filtered = branches.filter(branch =>
    branch.name.toLowerCase().includes(branchQuery.trim().toLowerCase()),
  )
  const effectivePr = createdPr ?? props.remoteStatus?.pr
  const hasScmClient = props.connection?.scm !== undefined
  const showRemoteBar =
    hasScmClient || props.chatId !== undefined || props.onOpenProjectSettings !== undefined

  const handleFetch = async (): Promise<void> => {
    const scm = props.connection?.scm
    if (scm === undefined || !props.connectionOpen) return
    setRemoteBusy('fetch')
    setError(null)
    setNotice(null)
    try {
      await scm.gitFetch(props.deviceId, props.rootPath)
      setNotice(SCM_REMOTE_BAR_UI.fetchedNotice)
      await load()
    } catch (failure) {
      setError(remoteErrorText(failure))
    } finally {
      setRemoteBusy(null)
    }
  }

  const handlePush = async (): Promise<void> => {
    const scm = props.connection?.scm
    if (scm === undefined || !props.connectionOpen) return
    setRemoteBusy('push')
    setError(null)
    setNotice(null)
    try {
      const res = await scm.gitPush(props.deviceId, props.rootPath, { setUpstream: true })
      setNotice(SCM_REMOTE_BAR_UI.pushedNotice(res.remote, res.branch))
      await load()
    } catch (failure) {
      setError(remoteErrorText(failure))
    } finally {
      setRemoteBusy(null)
    }
  }

  const renderRow = (change: GitChange, group: 'staged' | 'unstaged'): ReactNode => {
    const mark = gitChangeMark(change.kind)
    const slash = change.path.lastIndexOf('/')
    const fileName = slash >= 0 ? change.path.slice(slash + 1) : change.path
    const parentDir = slash >= 0 ? change.path.slice(0, slash) : ''
    const diffRef = group === 'staged' ? 'HEAD' : 'INDEX'
    const isSelected =
      props.activeDiff !== undefined &&
      props.activeDiff !== null &&
      props.activeDiff.path === change.path &&
      props.activeDiff.ref === diffRef
    return (
      <div key={`${group}-${change.path}`} className="scm-row-wrap">
        {discarding === change.path ? (
          <div className="scm-confirm" role="alert">
            <span className="grow">
              {SCM_UI.discardConfirm(fileName)}
            </span>
            <button
              type="button"
              className="btn sm danger"
              disabled={!mayWrite}
              onClick={() => {
                setDiscarding(null)
                void discard([change.path])
              }}
            >
              {SCM_UI.discardYes}
            </button>
            <button type="button" className="btn sm" onClick={() => setDiscarding(null)}>
              {SCM_UI.cancel}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`scm-row${isSelected ? ' sel' : ''}${mark === undefined ? '' : ` git-${mark.tone}`}${change.kind === 'deleted' ? ' git-del' : ''}`}
            aria-current={isSelected ? 'true' : undefined}
            title={change.path}
            onClick={() => props.onOpenDiff(change.path, diffRef)}
          >
            <Icon name="file" className="scm-icon" />
            <span className="scm-label">
              <span className="name">{fileName}</span>
              {parentDir === '' ? null : <span className="parent">{parentDir}</span>}
            </span>
            <span className="acts">
              {group === 'unstaged' ? (
                <>
                  <span
                    className="ib"
                    role="button"
                    tabIndex={0}
                    title={SCM_UI.stage}
                    aria-label={`${SCM_UI.stage} ${change.path}`}
                    aria-disabled={!mayWrite}
                    onClick={event => {
                      event.stopPropagation()
                      if (mayWrite) void stage([change.path])
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && mayWrite) void stage([change.path])
                    }}
                  >
                    <Icon name="plus" />
                  </span>
                  <span
                    className="ib"
                    role="button"
                    tabIndex={0}
                    title={SCM_UI.discard}
                    aria-label={`${SCM_UI.discard} ${change.path}`}
                    aria-disabled={!mayWrite}
                    onClick={event => {
                      event.stopPropagation()
                      if (mayWrite) setDiscarding(change.path)
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && mayWrite) setDiscarding(change.path)
                    }}
                  >
                    <Icon name="undo" />
                  </span>
                </>
              ) : (
                <span
                  className="ib"
                  role="button"
                  tabIndex={0}
                  title={SCM_UI.unstage}
                  aria-label={`${SCM_UI.unstage} ${change.path}`}
                  aria-disabled={!mayWrite}
                  onClick={event => {
                    event.stopPropagation()
                    if (mayWrite) void unstage([change.path])
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && mayWrite) void unstage([change.path])
                  }}
                >
                  <Icon name="x" />
                </span>
              )}
            </span>
            {mark === undefined ? null : <StatusLetter kind={change.kind} />}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="scm" aria-label={SCM_UI.label}>
      {props.baseBranch === undefined ? null : (
        <div className="scm-seg" role="tablist" aria-label="改动对比范围">
          <button
            type="button"
            role="tab"
            aria-selected={scopeMode === 'workspace'}
            className={scopeMode === 'workspace' ? 'on' : ''}
            onClick={() => setScopeMode('workspace')}
          >
            {TASK_UI.scmScopeWorkspace}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scopeMode === 'branch'}
            className={scopeMode === 'branch' ? 'on' : ''}
            onClick={() => setScopeMode('branch')}
          >
            {TASK_UI.scmScopeBranch(props.baseBranch)}
          </button>
        </div>
      )}
      <div className="scm-branch">
        <div className="scm-head">
          <button
            type="button"
            className="scm-branch-btn"
            aria-label={SCM_UI.branchSwitch}
            aria-expanded={branchOpen}
            onClick={() => setBranchOpen(open => !open)}
          >
            <Icon name="branch" />
            <span className="name">{status?.branch ?? SCM_UI.noRepo}</span>
            <Icon name="chev" className={`chev${branchOpen ? ' open' : ''}`} />
          </button>
          <button
            type="button"
            className="ib scm-refresh"
            title={SCM_UI.refresh}
            aria-label={SCM_UI.refresh}
            onClick={() => void load()}
          >
            <Icon name="refresh" />
          </button>
        </div>
        {branchOpen ? (
          <div className="scm-branches" role="dialog" aria-label={SCM_UI.branchDialog}>
            <input
              className="input"
              aria-label={SCM_UI.branchSearch}
              placeholder={`${SCM_UI.branchSearch}…`}
              value={branchQuery}
              onChange={event => setBranchQuery(event.target.value)}
            />
            <div className="scm-branch-list" role="listbox">
              {filtered.length === 0 ? (
                <p className="muted small" style={{ padding: 8 }}>
                  {SCM_UI.noBranchMatch}
                </p>
              ) : (
                filtered.map(branch => (
                  <button
                    key={branch.name}
                    type="button"
                    className={`scm-branch-item${branch.current ? ' on' : ''}`}
                    role="option"
                    aria-selected={branch.current}
                    disabled={!mayWrite}
                    onClick={() => void checkout(branch.name)}
                  >
                    {branch.current ? <Icon name="check" /> : <span className="chev-space" />}
                    <span className="grow">{branch.name}</span>
                    {branch.remote === true ? <small>{SCM_UI.remote}</small> : null}
                  </button>
                ))
              )}
            </div>
          </div>
        ) : null}
      </div>
      {showRemoteBar ? (
        <div className="scm-remote-bar" aria-label="远端仓库操作">
          {hasScmClient ? (
            <>
              <button
                type="button"
                className="btn sm"
                disabled={!mayWrite || remoteBusy !== null}
                onClick={() => void handleFetch()}
              >
                <Icon name="refresh" />
                <span>
                  {remoteBusy === 'fetch' ? SCM_REMOTE_BAR_UI.fetchingBtn : SCM_REMOTE_BAR_UI.fetchBtn}
                </span>
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={!mayWrite || remoteBusy !== null}
                onClick={() => void handlePush()}
              >
                <Icon name="upload" />
                <span>
                  {remoteBusy === 'push' ? SCM_REMOTE_BAR_UI.pushingBtn : SCM_REMOTE_BAR_UI.pushBtn}
                </span>
              </button>
            </>
          ) : null}
          {effectivePr !== undefined ? (
            <a
              className="btn sm scm-pr-pill"
              href={effectivePr.url}
              target="_blank"
              rel="noreferrer"
              title={effectivePr.title}
            >
              <Icon name="pr" />
              <span>{SCM_REMOTE_BAR_UI.openPrLabel(effectivePr.number)}</span>
              <Icon name="external" />
            </a>
          ) : props.chatId !== undefined && hasScmClient ? (
            <button
              type="button"
              className="btn sm"
              disabled={!mayWrite || remoteBusy !== null}
              onClick={() => setPrDialogOpen(true)}
            >
              <Icon name="pr" />
              <span>{SCM_REMOTE_BAR_UI.createPrBtn}</span>
            </button>
          ) : null}
          {props.onOpenProjectSettings === undefined ? null : (
            <button
              type="button"
              className="ib"
              title={SCM_REMOTE_BAR_UI.projectSettingsTitle}
              aria-label={SCM_REMOTE_BAR_UI.projectSettingsTitle}
              onClick={props.onOpenProjectSettings}
            >
              <Icon name="gear" />
            </button>
          )}
        </div>
      ) : null}

      {scopeMode === 'branch' && props.baseBranch !== undefined ? (
        <div className="scm-branch-view">
          {error === null ? null : (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <div>{error}</div>
            </div>
          )}
          <div className="scm-branch-sum">
            <span className="grow">
              {branchDiffLoading
                ? '正在计算分支总差异…'
                : branchDiff === null
                  ? TASK_UI.scmBranchClean
                  : branchDiff.aheadCommits.length > 0
                    ? TASK_UI.scmBranchAheadCommits(branchDiff.aheadCommits.length)
                    : TASK_UI.scmBranchClean}
            </span>
          </div>
          <div className="scm-group">
            {branchDiff === null || branchDiff.files.length === 0 ? (
              branchDiffLoading ? null : (
                <p className="muted small scm-empty">{TASK_UI.scmBranchClean}</p>
              )
            ) : (
              branchDiff.files.map(file => {
                const fileActive =
                  props.activeDiff?.ref === 'MERGE_BASE' &&
                  props.activeDiff.path === file.path &&
                  (props.activeDiff.baseRef === undefined ||
                    props.activeDiff.baseRef === props.baseBranch)
                const letter =
                  file.status === 'added'
                    ? 'A'
                    : file.status === 'deleted'
                      ? 'D'
                      : file.status === 'renamed'
                        ? 'R'
                        : 'M'
                return (
                  <div key={file.path} className={`scm-row${fileActive ? ' on' : ''}`}>
                    <button
                      type="button"
                      className="scm-open"
                      title={file.path}
                      onClick={() => props.onOpenDiff(file.path, 'MERGE_BASE', props.baseBranch)}
                    >
                      <span className="scm-file grow">{file.path}</span>
                      <span className="scm-branch-stats">
                        {file.additions > 0 ? (
                          <span className="scm-stat-add">+{file.additions}</span>
                        ) : null}
                        {file.deletions > 0 ? (
                          <span className="scm-stat-del">-{file.deletions}</span>
                        ) : null}
                      </span>
                      <span className={`git-mark ${file.status}`}>{letter}</span>
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="scm-commit">
            <textarea
              className="input"
              aria-label={SCM_UI.commitMessage}
              placeholder={SCM_UI.commitPlaceholder}
              rows={3}
              value={message}
              onChange={event => setMessage(event.target.value)}
            />
            <button
              type="button"
              className="btn pri"
              disabled={!mayWrite}
              onClick={() => void commit()}
            >
              <Icon name="save" />
              {SCM_UI.commit(stagedCount)}
            </button>
            {stagedCount === 0 && unstaged.length > 0 ? (
              <button
                type="button"
                className="btn sm"
                disabled={!mayWrite}
                onClick={() => void stage(unstaged.map(change => change.path))}
              >
                {SCM_UI.stageAll}
              </button>
            ) : null}
          </div>

          {error === null ? null : (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <div>{error}</div>
            </div>
          )}
          {notice === null ? null : (
            <div className="note info" role="status">
              <Icon name="check" />
              <div>{notice}</div>
            </div>
          )}

          <div className="scm-group">
            <div className="scm-group-title">{SCM_UI.stagedTitle(stagedCount)}</div>
            {staged.length === 0 ? (
              <p className="muted small scm-empty">{SCM_UI.noStaged}</p>
            ) : (
              staged.map(change => renderRow(change, 'staged'))
            )}
          </div>
          <div className="scm-group">
            <div className="scm-group-title">{SCM_UI.changesTitle(unstaged.length)}</div>
            {unstaged.length === 0 ? (
              <p className="muted small scm-empty">{SCM_UI.noChanges}</p>
            ) : (
              unstaged.map(change => renderRow(change, 'unstaged'))
            )}
          </div>
        </>
      )}
      {prDialogOpen && props.chatId !== undefined ? (
        <CreatePrDialog
          uiConnection={props.connection}
          deviceId={props.deviceId}
          chatId={props.chatId}
          defaultTitle={props.chatTitle ?? status?.branch ?? ''}
          {...(props.baseBranch !== undefined ? { defaultBaseBranch: props.baseBranch } : {})}
          onClose={() => setPrDialogOpen(false)}
          onCreated={res => setCreatedPr(res.pr)}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        />
      ) : null}
    </div>
  )
}
