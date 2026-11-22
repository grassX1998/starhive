import type { ChatCatalogFeature, ChatStreamEvent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { BlobLoader } from './ToolBlobOutput'

type ApprovalRequest = Extract<ChatStreamEvent, { type: 'approval_req' }>

export interface ProposalDecision {
  decision: 'once' | 'reject'
  proposalId?: string
  message?: string
  edited?: { proposalId: string; text: string }
}

export interface ProposalCardProps {
  request: ApprovalRequest
  engineLabel: string
  features: ReadonlySet<ChatCatalogFeature>
  disabled: boolean
  submitting?: boolean
  loadBlob?: BlobLoader
  onDecide: (decision: ProposalDecision) => void
  onOpenDiff: (path: string) => void
}

type DiffKind = 'add' | 'del' | 'same' | 'meta'

interface DiffLine {
  kind: DiffKind
  text: string
}

function classify(line: string): DiffLine {
  if (line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
    return { kind: 'meta', text: line }
  }
  if (line.startsWith('+')) return { kind: 'add', text: line.slice(1) }
  if (line.startsWith('-')) return { kind: 'del', text: line.slice(1) }
  return { kind: 'same', text: line.startsWith(' ') ? line.slice(1) : line }
}

/** 编辑后接受：只让用户改新增/保留行；删掉的行不会写回。 */
function editableText(lines: readonly DiffLine[]): string {
  return lines
    .filter(line => line.kind !== 'del' && line.kind !== 'meta')
    .map(line => line.text)
    .join('\n')
}

/**
 * chat.v3 单次提案审阅卡（V4 / 门控 `proposalReview`，编辑后接受另需 `proposalEdit`）。
 * 客户端只回 proposalId；接受前 host 会再比对底稿。
 */
export function ProposalCard(props: ProposalCardProps): ReactNode {
  const proposal = 'proposal' in props.request ? props.request.proposal : undefined
  const [view, setView] = useState<'pending' | 'reject' | 'edit'>('pending')
  const [expanded, setExpanded] = useState(false)
  const [fullPatch, setFullPatch] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [why, setWhy] = useState('')
  const [edited, setEdited] = useState('')
  if (proposal === undefined) return null

  const lines = (fullPatch ?? proposal.preview).split('\n').map(classify)
  const shown = expanded ? lines : lines.slice(0, 12)
  const rest = lines.length - 12
  const canEdit = proposal.editable && props.features.has('proposalEdit')
  const writeRisk =
    props.request.tool.toLowerCase() === 'write' || proposal.baseState === 'absent'
  const name = proposal.path.split('/').pop() ?? proposal.path

  const loadFull = (): void => {
    if (props.loadBlob === undefined || proposal.patchRef === undefined) return
    setLoading(true)
    setLoadError(false)
    void props.loadBlob(proposal.patchRef, () => undefined, new AbortController().signal).then(
      text => {
        setFullPatch(text)
        setExpanded(true)
        setLoading(false)
      },
      () => {
        setLoadError(true)
        setLoading(false)
      },
    )
  }

  const startEdit = (): void => {
    setEdited(editableText(lines))
    setView('edit')
  }

  const accept = (text?: string): void => {
    if (props.disabled || props.submitting === true) return
    props.onDecide(
      text === undefined
        ? { decision: 'once', proposalId: proposal.proposalId }
        : { decision: 'once', proposalId: proposal.proposalId, edited: { proposalId: proposal.proposalId, text } },
    )
  }

  const reject = (withMessage: boolean): void => {
    if (props.disabled || props.submitting === true) return
    props.onDecide({
      decision: 'reject',
      proposalId: proposal.proposalId,
      ...(withMessage && why.trim() !== '' ? { message: why.trim() } : {}),
    })
  }

  return (
    <div className="ccard" role="region" aria-label={CHAT_UI.proposalTitle(props.engineLabel)}>
      <div className="ccard-h">
        <Icon name="diff" />
        <b>{CHAT_UI.proposalTitle(props.engineLabel)}</b>
        <span className="mono ccard-name" title={proposal.path}>
          {name}
        </span>
        <span className="cdiff-stat">
          <span className="add">+{proposal.added}</span>
          <span className="del">-{proposal.removed}</span>
        </span>
        <span className="grow" />
        <span className="ctagw">{props.request.kind === 'edit' ? CHAT_UI.approvalKinds.edit : props.request.kind}</span>
      </div>
      {props.request.summary === '' ? null : <div className="ccard-why">{props.request.summary}</div>}
      <div className="cdiff">
        <div className="cdiff-body">
          <pre>
            {shown.map((line, index) => (
              <div key={`${index}-${line.kind}`} className={`cdl ${line.kind}`}>
                <i>{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</i>
                {line.text}
              </div>
            ))}
          </pre>
          {rest > 0 && fullPatch === null ? (
            <button type="button" className="cdiff-more" onClick={() => setExpanded(value => !value)}>
              {expanded ? CHAT_UI.proposalLinesLess : CHAT_UI.proposalLinesMore(rest)}
            </button>
          ) : null}
          {proposal.patchRef !== undefined && props.loadBlob !== undefined && fullPatch === null ? (
            <button type="button" className="cdiff-more" disabled={loading} onClick={loadFull}>
              {loading ? CHAT_UI.toolOutputLoading(0) : CHAT_UI.proposalOpenDiff}
            </button>
          ) : null}
          {loadError ? <div className="ccard-note err">{CHAT_UI.toolOutputFailed}</div> : null}
        </div>
      </div>
      {view === 'reject' ? (
        <>
          <textarea
            value={why}
            placeholder={CHAT_UI.proposalRejectPlaceholder}
            disabled={props.disabled}
            onChange={event => setWhy(event.target.value)}
          />
          <div className="ccard-acts">
            <button type="button" className="btn sm" onClick={() => setView('pending')}>
              {CHAT_UI.proposalBack}
            </button>
            <span className="grow" />
            <button type="button" className="btn sm" disabled={props.disabled} onClick={() => reject(false)}>
              {CHAT_UI.proposalRejectOnly}
            </button>
            <button type="button" className="btn sm pri" disabled={props.disabled} onClick={() => reject(true)}>
              {CHAT_UI.proposalRejectSend}
            </button>
          </div>
        </>
      ) : view === 'edit' ? (
        <>
          <textarea
            className="mono"
            style={{ minHeight: 120, fontSize: 11.5 }}
            value={edited}
            disabled={props.disabled}
            onChange={event => setEdited(event.target.value)}
          />
          <div className="ccard-note">{CHAT_UI.proposalEditHint}</div>
          {writeRisk ? (
            <div className="cnotice warn">
              <Icon name="warn" /> {CHAT_UI.proposalWriteWarn}
            </div>
          ) : null}
          <div className="ccard-acts">
            <button type="button" className="btn sm" onClick={() => setView('pending')}>
              {CHAT_UI.proposalCancel}
            </button>
            <span className="grow" />
            <button
              type="button"
              className="btn sm pri"
              disabled={props.disabled || props.submitting === true}
              onClick={() => accept(edited)}
            >
              {props.submitting === true ? CHAT_UI.proposalSubmitting : CHAT_UI.proposalSaveAndAccept}
            </button>
          </div>
        </>
      ) : (
        <div className="ccard-acts">
          <button
            type="button"
            className="btn sm pri"
            disabled={props.disabled || props.submitting === true}
            onClick={() => accept()}
          >
            <Icon name="check" />
            {CHAT_UI.proposalAccept}
          </button>
          {canEdit ? (
            <button type="button" className="btn sm" disabled={props.disabled} onClick={startEdit}>
              <Icon name="code" />
              {CHAT_UI.proposalEditAccept}
            </button>
          ) : null}
          <button type="button" className="btn sm" disabled={props.disabled} onClick={() => setView('reject')}>
            {CHAT_UI.proposalReject}
          </button>
          <span className="grow" />
          <button type="button" className="clink" onClick={() => props.onOpenDiff(proposal.path)}>
            {CHAT_UI.proposalOpenDiff}
          </button>
        </div>
      )}
    </div>
  )
}
