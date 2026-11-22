import type { ChatTodoState } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

/** 待办条：常驻一行进度与当前项，可展开完整列表。 */
export function TodoBar({ todo }: { todo: ChatTodoState }): ReactNode {
  const [open, setOpen] = useState(false)
  if (todo.items.length === 0) return null
  const done = todo.items.filter(item => item.status === 'completed').length
  const current = todo.items.find(item => item.status === 'in_progress')
  const percent = Math.round((done / todo.items.length) * 100)

  return (
    <div className="cdock">
      <div className="ctodo">
        <button
          type="button"
          className="ctodo-h"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <Icon name="list" />
          <b>{CHAT_UI.todoTitle(done, todo.items.length)}</b>
          <span className="grow muted ctodo-now">
            {current === undefined ? CHAT_UI.todoDone : CHAT_UI.todoNow(current.text)}
          </span>
          <span className="cprog" aria-hidden="true">
            <i style={{ width: `${percent}%` }} />
          </span>
          <Icon name="chev" className={open ? 'chev open' : 'chev'} />
        </button>
        {open ? (
          <ul>
            {todo.items.map((item, index) => (
              <li
                key={item.id ?? `${item.text}-${index}`}
                className={
                  item.status === 'completed'
                    ? 'done'
                    : item.status === 'in_progress'
                      ? 'now'
                      : item.status === 'cancelled'
                        ? 'cancelled'
                        : ''
                }
              >
                {item.status === 'completed' ? (
                  <Icon name="check" className="ok" />
                ) : item.status === 'in_progress' ? (
                  <span className="spin" aria-hidden="true" />
                ) : (
                  <span className="dot off" aria-hidden="true" />
                )}
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
