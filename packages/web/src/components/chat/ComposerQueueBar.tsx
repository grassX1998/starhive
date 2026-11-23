import type { ChatQueueItem } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

export interface ComposerQueueBarProps {
  queue: readonly ChatQueueItem[]
  busy: boolean
  offline: boolean
  onQueueEdit?: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
}

export function ComposerQueueBar({
  queue,
  busy,
  offline,
  onQueueEdit,
}: ComposerQueueBarProps): ReactNode {
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null)
  const [editingQueueText, setEditingQueueText] = useState('')

  if (queue.length === 0) return null

  const commitEdit = (item: ChatQueueItem): void => {
    const nextText = editingQueueText.trim()
    if (nextText === '' || onQueueEdit === undefined) return
    void onQueueEdit(item.clientMessageId, item.version, 'replace', nextText).then(ok => {
      if (ok) setEditingQueueId(null)
    })
  }

  return (
    <div className="cqueue">
      <div className="cqueue-h">
        <Icon name="clock" />
        <span className="grow">
          {busy ? CHAT_UI.queueTitle(queue.length) : CHAT_UI.queueStopped(queue.length)}
        </span>
      </div>
      {queue.map(item => (
        <div className="cqi" key={item.clientMessageId}>
          <span className="ckind">
            {item.delivery === 'steer'
              ? CHAT_UI.queueSteer
              : item.delivery === 'interrupt'
                ? CHAT_UI.sendNow
                : CHAT_UI.sendQueue}
          </span>
          {editingQueueId === item.clientMessageId ? (
            <>
              <input
                type="text"
                className="cqi-input"
                aria-label={CHAT_UI.queueEdit}
                value={editingQueueText}
                onChange={event => setEditingQueueText(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitEdit(item)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setEditingQueueId(null)
                  }
                }}
              />
              <button
                type="button"
                className="btn sm pri"
                disabled={editingQueueText.trim() === ''}
                onClick={() => commitEdit(item)}
              >
                {CHAT_UI.queueEditSave}
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setEditingQueueId(null)}
              >
                {CHAT_UI.queueEditCancel}
              </button>
            </>
          ) : (
            <>
              <span className="t" title={item.preview}>
                {item.preview === '' ? CHAT_UI.queueEmptyPreview : item.preview}
              </span>
              <span className="faint small">{CHAT_UI.queueState[item.state]}</span>
              {!offline && item.actions.includes('replace') && onQueueEdit !== undefined ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => {
                    setEditingQueueId(item.clientMessageId)
                    setEditingQueueText(item.preview)
                  }}
                >
                  {CHAT_UI.queueEdit}
                </button>
              ) : null}
              {!offline && item.actions.includes('steer') && onQueueEdit !== undefined ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => void onQueueEdit(item.clientMessageId, item.version, 'steer')}
                >
                  {CHAT_UI.queueSteer}
                </button>
              ) : null}
              {!offline && item.actions.includes('cancel') && onQueueEdit !== undefined ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => void onQueueEdit(item.clientMessageId, item.version, 'cancel')}
                >
                  {CHAT_UI.queueCancel}
                </button>
              ) : null}
            </>
          )}
        </div>
      ))}
    </div>
  )
}
