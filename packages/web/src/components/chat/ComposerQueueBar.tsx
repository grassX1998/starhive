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
  /** 进入编辑时冻结的 version：期间即使队列项被其它窗口改写，提交仍基于进入编辑时的版本。 */
  const [editingQueueBaseVersion, setEditingQueueBaseVersion] = useState<number | null>(null)

  if (queue.length === 0) return null

  // 全是插话项时标题用插话语义；混合队列沿用「排队 N 条」。
  const allSteer = queue.every(item => item.delivery === 'steer')

  const commitEdit = (item: ChatQueueItem): void => {
    const nextText = editingQueueText.trim()
    if (nextText === '' || onQueueEdit === undefined) return
    const version = editingQueueBaseVersion ?? item.version
    void onQueueEdit(item.clientMessageId, version, 'replace', nextText).then(ok => {
      // 失败时保留草稿与编辑态，由用户决定是否重试，不静默覆盖远端改动。
      if (ok) {
        setEditingQueueId(null)
        setEditingQueueBaseVersion(null)
      }
    })
  }

  return (
    <div className="cqueue">
      <div className="cqueue-h">
        <Icon name="clock" />
        <span className="grow">
          {busy
            ? allSteer
              ? CHAT_UI.queueSteerTitle(queue.length)
              : CHAT_UI.queueTitle(queue.length)
            : CHAT_UI.queueStopped(queue.length)}
        </span>
      </div>
      <div className="cqueue-list">
        {queue.map(item => {
          const isEditing = editingQueueId === item.clientMessageId
          const isStale =
            isEditing && editingQueueBaseVersion !== null && item.version !== editingQueueBaseVersion
          return (
            <div className="cqi" key={item.clientMessageId}>
              <div className="cqi-head" data-testid="queue-item-head">
                <div className="cqi-badges">
                  <span className="ckind">
                    {item.delivery === 'steer'
                      ? CHAT_UI.queueSteer
                      : item.delivery === 'interrupt'
                        ? CHAT_UI.sendNow
                        : CHAT_UI.sendQueue}
                  </span>
                  {isEditing ? (
                    isStale ? (
                      <span className="faint small cqi-stale">{CHAT_UI.queueStaleHint}</span>
                    ) : null
                  ) : (
                    <span className="faint small cqi-state">
                      {busy ? CHAT_UI.queueState[item.state] : CHAT_UI.queueStatePaused}
                    </span>
                  )}
                </div>
                <div className="cqi-actions">
                  {isEditing ? (
                    <>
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
                        onClick={() => {
                          setEditingQueueId(null)
                          setEditingQueueBaseVersion(null)
                        }}
                      >
                        {CHAT_UI.queueEditCancel}
                      </button>
                    </>
                  ) : (
                    <>
                      {!offline && item.actions.includes('replace') && onQueueEdit !== undefined ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => {
                            setEditingQueueId(item.clientMessageId)
                            setEditingQueueText(item.preview)
                            setEditingQueueBaseVersion(item.version)
                          }}
                        >
                          {CHAT_UI.queueEdit}
                        </button>
                      ) : null}
                      {!offline && item.actions.includes('steer') && onQueueEdit !== undefined ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() =>
                            void onQueueEdit(item.clientMessageId, item.version, 'steer')
                          }
                        >
                          {CHAT_UI.queueSteer}
                        </button>
                      ) : null}
                      {!offline && item.actions.includes('cancel') && onQueueEdit !== undefined ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() =>
                            void onQueueEdit(item.clientMessageId, item.version, 'cancel')
                          }
                        >
                          {CHAT_UI.queueCancel}
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
              <div className="cqi-body" data-testid="queue-item-body">
                {isEditing ? (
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
                        setEditingQueueBaseVersion(null)
                      }
                    }}
                  />
                ) : (
                  <div className="cqi-text" title={item.preview} data-testid="queue-item-text">
                    {item.preview === '' ? CHAT_UI.queueEmptyPreview : item.preview}
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
