import { useState, type FormEvent, type ReactNode } from 'react'

import type { ScmPrCreateResponse } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { PR_DIALOG_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { Modal } from '../Modal'

export interface CreatePrDialogProps {
  uiConnection: UiConnection | null
  deviceId: string
  chatId: string
  defaultTitle: string
  defaultBaseBranch?: string
  onClose: () => void
  onCreated: (res: ScmPrCreateResponse) => void
  onToast?: (message: string) => void
}

function errorText(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message) || '创建 PR/MR 失败'
  }
  return '创建 PR/MR 失败'
}

export function CreatePrDialog(props: CreatePrDialogProps): ReactNode {
  const [title, setTitle] = useState(props.defaultTitle)
  const [body, setBody] = useState('')
  const [baseBranch, setBaseBranch] = useState(props.defaultBaseBranch ?? 'main')
  const [draft, setDraft] = useState(false)
  const [autoMerge, setAutoMerge] = useState(false)
  const [autoFixCi, setAutoFixCi] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (props.uiConnection === null) return
    const trimmedTitle = title.trim()
    if (trimmedTitle.length === 0) {
      setError('请填写 PR/MR 标题')
      return
    }
    const trimmedBody = body.trim()
    const trimmedBase = baseBranch.trim()
    setSubmitting(true)
    setError(null)
    try {
      const res = await props.uiConnection.scm.prCreate(props.deviceId, {
        chatId: props.chatId,
        title: trimmedTitle,
        ...(trimmedBody.length > 0 ? { body: trimmedBody } : {}),
        ...(trimmedBase.length > 0 ? { baseBranch: trimmedBase } : {}),
        draft,
        ...(!draft && autoMerge ? { autoMerge: true } : {}),
        ...(!draft && autoFixCi ? { autoFixCi: true, autoResolveConflict: true } : {}),
      })
      props.onToast?.(PR_DIALOG_UI.createdToast(res.pr.number))
      props.onCreated(res)
      props.onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal label={PR_DIALOG_UI.title} onClose={props.onClose}>
      <form onSubmit={event => void submit(event)}>
        <div className="dh">
          <h2>{PR_DIALOG_UI.title}</h2>
        </div>
        <div className="db" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {error === null ? null : (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <div>{error}</div>
            </div>
          )}
          <label className="scm-field">
            <span>{PR_DIALOG_UI.prTitleLabel}</span>
            <input
              className="input"
              placeholder={PR_DIALOG_UI.prTitlePlaceholder}
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </label>
          <label className="scm-field">
            <span>{PR_DIALOG_UI.baseBranchLabel}</span>
            <input
              className="input mono"
              placeholder={PR_DIALOG_UI.baseBranchPlaceholder}
              value={baseBranch}
              onChange={event => setBaseBranch(event.target.value)}
            />
          </label>
          <label className="scm-field">
            <span>{PR_DIALOG_UI.bodyLabel}</span>
            <textarea
              className="input"
              rows={4}
              placeholder={PR_DIALOG_UI.bodyPlaceholder}
              value={body}
              onChange={event => setBody(event.target.value)}
            />
          </label>
          <label className="scm-check">
            <input
              type="checkbox"
              checked={draft}
              onChange={event => setDraft(event.target.checked)}
            />
            <span className="small">{PR_DIALOG_UI.draftLabel}</span>
          </label>
          {draft ? null : (
            <>
              <label className="scm-check">
                <input
                  type="checkbox"
                  checked={autoMerge}
                  onChange={event => setAutoMerge(event.target.checked)}
                />
                <span className="small">{PR_DIALOG_UI.autoMergeLabel}</span>
              </label>
              <label className="scm-check">
                <input
                  type="checkbox"
                  checked={autoFixCi}
                  onChange={event => setAutoFixCi(event.target.checked)}
                />
                <span className="small">{PR_DIALOG_UI.autoFixCiLabel}</span>
              </label>
            </>
          )}
        </div>
        <div className="df">
          <Button onClick={props.onClose}>{PR_DIALOG_UI.cancelBtn}</Button>
          <Button variant="primary" type="submit" disabled={submitting || props.uiConnection === null}>
            {submitting ? PR_DIALOG_UI.submittingBtn : PR_DIALOG_UI.submitBtn}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
