import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  type EngineName,
  type HostProposal,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename, KIND_LABEL } from '../../copy'
import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostWorkspace.module.css'
import { buildProposalHostAdvicePrompt, proposalActionMode } from './proposalActionMode'
import {
  ProposalStagingDrafts,
  ProposalTrustMeta,
  useProposalStagingDraftState,
  type ProposalApproveOptions,
} from './ProposalStagingDrafts'

const ENGINES: readonly EngineName[] = ENGINE_NAMES

export interface HostProposalDetailViewProps {
  deviceId: string
  proposal: HostProposal | undefined
  disabled: boolean
  testId?: string
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onApproveProposal: (
    proposalId: string,
    opts: ProposalApproveOptions,
  ) => Promise<boolean | void>
  onRejectProposal: (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ) => Promise<boolean | void>
  onAskHostAdvice?: (prefillText: string) => void
}

/**
 * 提案完整审阅详情视图（`HostCanvasView` 右侧画布与 Scenario Bot 居中模态弹窗共享）：
 * 展示核心摘要、背景与诊断上下文、拟定修改方案、预计涉及文件、验证计划，以及引擎选择/派发/驳回操作栏。
 */
export function HostProposalDetailView(props: HostProposalDetailViewProps): ReactNode {
  const [propNotes, setPropNotes] = useState<Record<string, string>>({})
  const [propEngines, setPropEngines] = useState<Record<string, EngineName>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const draftState = useProposalStagingDraftState(props.proposal)

  const prop = props.proposal
  if (prop === undefined) {
    return (
      <div className={styles.docShell}>
        <div className={styles.emptyCard}>该提案已不存在或已被处理。</div>
      </div>
    )
  }

  const propBaseDir = prop.scope.kind === 'project' ? prop.scope.projectPath : undefined
  const mdProps = {
    imageCacheScope: props.deviceId,
    ...(propBaseDir !== undefined ? { baseDir: propBaseDir } : {}),
    ...(props.onOpenFile !== undefined
      ? { onOpenFile: (path: string, line?: number) => props.onOpenFile?.(path, line, propBaseDir) }
      : {}),
    ...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {}),
  }
  const engine = propEngines[prop.id] ?? prop.suggestedEngine ?? DEFAULT_ENGINE
  const busy = props.disabled || busyId === prop.id
  const actionMode = proposalActionMode(prop)
  const isUpsertFlow = prop.applyAction === 'upsert_flow'
  const showEngineSelect = actionMode !== 'append_memory' && !isUpsertFlow

  return (
    <div
      className={styles.docShell}
      data-testid={props.testId ?? `host-canvas-proposal-${prop.id}`}
    >
      <div className={styles.docHead}>
        <div>
          <h2 className={styles.docTitle}>{prop.title}</h2>
          <div className={styles.docSub}>
            <span
              className={`${styles.pill} ${prop.status === 'pending' ? styles.pillWarn : styles.pillOk}`}
            >
              {prop.status === 'pending' ? '待审提案' : prop.status}
            </span>
            <span className={styles.pill} data-testid={`proposal-scope-badge-${prop.id}`}>
              {prop.scope.kind === 'project'
                ? basename(prop.scope.projectPath)
                : actionMode === 'device_task'
                  ? '设备级'
                  : '设备全局'}
            </span>
            <span className={styles.pill}>{prop.severity}</span>
            <span className={styles.pill}>{prop.category}</span>
          </div>
          <div style={{ marginTop: 8 }}>
            <ProposalTrustMeta proposal={prop} />
          </div>
        </div>
      </div>

      <div className={styles.docSec}>
        <h4 className={styles.docSecTitle}>核心摘要</h4>
        <MarkdownView text={prop.summary} {...mdProps} />
      </div>

      <div className={styles.docSec}>
        <h4 className={styles.docSecTitle}>背景与诊断上下文</h4>
        <MarkdownView text={prop.context} {...mdProps} />
      </div>

      <div className={styles.docSec}>
        <h4 className={styles.docSecTitle}>拟定修改方案</h4>
        <MarkdownView text={prop.proposedPlan} {...mdProps} />
      </div>

      {prop.affectedFiles.length > 0 ? (
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>预计涉及文件（{prop.affectedFiles.length}）</h4>
          <ul className={styles.fileList}>
            {prop.affectedFiles.map(file => (
              <li key={file}>
                {props.onOpenFile !== undefined ? (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                    style={{ padding: 0, height: 'auto' }}
                    onClick={() => props.onOpenFile?.(file, undefined, propBaseDir)}
                  >
                    <span className={styles.codeInline}>{file}</span>
                  </button>
                ) : (
                  <span className={styles.codeInline}>{file}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {prop.verificationPlan ? (
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>验证计划</h4>
          <MarkdownView text={prop.verificationPlan} {...mdProps} />
        </div>
      ) : null}

      <ProposalStagingDrafts proposal={prop} state={draftState} disabled={busy} />

      {prop.status === 'pending' ? (
        <div className={styles.actionDock}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            {actionMode === 'append_memory'
              ? '确认采纳并写入记忆'
              : isUpsertFlow
                ? '确认采纳并创建自动化流程'
                : prop.scope.kind !== 'project' && draftState.selectedIds.size > 0
                  ? `确认并执行 ${draftState.selectedIds.size} 条公开写回草稿`
                  : actionMode === 'device_task'
                    ? '拍板派发设备运维任务'
                    : '拍板派发隔离 Worktree 任务'}
          </div>
          <div className={styles.actionRow}>
            {showEngineSelect ? (
              <select
                aria-label="选择执行引擎"
                className={styles.selectSm}
                value={engine}
                disabled={busy}
                onChange={e =>
                  setPropEngines(prev => ({ ...prev, [prop.id]: e.target.value as EngineName }))
                }
              >
                {ENGINES.map(eng => (
                  <option key={eng} value={eng}>
                    执行引擎：{KIND_LABEL[eng] ?? eng}
                  </option>
                ))}
              </select>
            ) : null}
            <input
              aria-label="补充约束或驳回原因"
              className={styles.inputSm}
              placeholder="可选：补充约束条件或驳回原因…"
              value={propNotes[prop.id] ?? ''}
              disabled={busy}
              onChange={e => setPropNotes(prev => ({ ...prev, [prop.id]: e.target.value }))}
            />
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={busy}
              onClick={async () => {
                setBusyId(prop.id)
                try {
                  const reason = propNotes[prop.id]?.trim()
                  await props.onRejectProposal(prop.id, {
                    dismissPermanently: true,
                    ...(reason ? { reason } : {}),
                  })
                } finally {
                  setBusyId(null)
                }
              }}
            >
              驳回并永久忽略
            </button>
            {actionMode === 'device_task' && props.onAskHostAdvice !== undefined ? (
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => props.onAskHostAdvice?.(buildProposalHostAdvicePrompt(prop))}
              >
                转交 Host 诊断
              </button>
            ) : null}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPri}`}
              disabled={busy}
              onClick={async () => {
                setBusyId(prop.id)
                try {
                  const userNote = propNotes[prop.id]?.trim()
                  const draftPayload = draftState.buildApproveDraftPayload()
                  await props.onApproveProposal(prop.id, {
                    ...(showEngineSelect ? { engine } : {}),
                    ...(userNote ? { userNote } : {}),
                    ...draftPayload,
                  })
                } finally {
                  setBusyId(null)
                }
              }}
            >
              {draftState.selectedIds.size > 0
                ? prop.scope.kind !== 'project' && actionMode !== 'append_memory'
                  ? `确认写回（${draftState.selectedIds.size} 条草稿）`
                  : `确认派发并写回（${draftState.selectedIds.size}）`
                : actionMode === 'append_memory'
                  ? '确认写入记忆'
                  : isUpsertFlow
                    ? '一键创建流程'
                    : actionMode === 'device_task'
                      ? '派发设备运维任务'
                      : '确认派发执行'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
