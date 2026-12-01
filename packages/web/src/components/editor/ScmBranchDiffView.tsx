import type { ReactNode } from 'react'

import type { GitDiffBranchResult, TaskPrInfo } from '../../conn/types'
import { SCM_REMOTE_BAR_UI, TASK_UI } from '../../copy'
import { Icon } from '../../icons'

export interface ScmRemoteBarProps {
  hasScmClient: boolean
  mayWrite: boolean
  remoteBusy: 'fetch' | 'push' | null
  effectivePr: TaskPrInfo | undefined
  chatId: string | undefined
  onFetch: () => void
  onPush: () => void
  onOpenCreatePr: () => void
  onOpenProjectSettings?: () => void
}

/** SCM 远端操作条：拉取、推送、PR 快捷跳转/创建与项目 SCM 设置入口。 */
export function ScmRemoteBar({
  hasScmClient,
  mayWrite,
  remoteBusy,
  effectivePr,
  chatId,
  onFetch,
  onPush,
  onOpenCreatePr,
  onOpenProjectSettings,
}: ScmRemoteBarProps): ReactNode {
  return (
    <div className="scm-remote-bar" aria-label="远端仓库操作">
      {hasScmClient ? (
        <>
          <button
            type="button"
            className="btn sm"
            disabled={!mayWrite || remoteBusy !== null}
            onClick={onFetch}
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
            onClick={onPush}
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
      ) : chatId !== undefined && hasScmClient ? (
        <button
          type="button"
          className="btn sm"
          disabled={!mayWrite || remoteBusy !== null}
          onClick={onOpenCreatePr}
        >
          <Icon name="pr" />
          <span>{SCM_REMOTE_BAR_UI.createPrBtn}</span>
        </button>
      ) : null}
      {onOpenProjectSettings === undefined ? null : (
        <button
          type="button"
          className="ib"
          title={SCM_REMOTE_BAR_UI.projectSettingsTitle}
          aria-label={SCM_REMOTE_BAR_UI.projectSettingsTitle}
          onClick={onOpenProjectSettings}
        >
          <Icon name="gear" />
        </button>
      )}
    </div>
  )
}

export interface ScmBranchDiffViewProps {
  baseBranch: string
  branchDiff: GitDiffBranchResult | null
  branchDiffLoading: boolean
  error: string | null
  activeDiff?: { path: string; ref: 'HEAD' | 'INDEX' | 'MERGE_BASE'; baseRef?: string }
  onOpenDiff: (path: string, ref: 'HEAD' | 'INDEX' | 'MERGE_BASE', baseRef?: string) => void
}

/** SCM 面板中「相对基准分支总差异」文件列表视图。 */
export function ScmBranchDiffView({
  baseBranch,
  branchDiff,
  branchDiffLoading,
  error,
  activeDiff,
  onOpenDiff,
}: ScmBranchDiffViewProps): ReactNode {
  return (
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
              activeDiff?.ref === 'MERGE_BASE' &&
              activeDiff.path === file.path &&
              (activeDiff.baseRef === undefined || activeDiff.baseRef === baseBranch)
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
                  onClick={() => onOpenDiff(file.path, 'MERGE_BASE', baseBranch)}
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
  )
}
