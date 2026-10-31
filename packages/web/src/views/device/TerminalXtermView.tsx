/**
 * Terminal panel view (WP13 split): xterm host + connection overlays.
 *
 * @module @starhive/web/views/device/TerminalXtermView
 */
import type { RefObject } from 'react'
import type { AgentSessionView } from '../../api/types'

export interface TerminalXtermViewProps {
  readonly hostRef: RefObject<HTMLDivElement>
  readonly active: AgentSessionView | undefined
  readonly status: string
  readonly error: string | null
  readonly readOnly: boolean
  readonly tabsEmpty: boolean
}

export function TerminalXtermView({
  hostRef,
  active,
  status,
  error,
  readOnly,
  tabsEmpty,
}: TerminalXtermViewProps) {
  return (
    <div
      id="sh-device-terminal-panel"
      role="tabpanel"
      aria-labelledby={active === undefined ? undefined : `sh-device-tab-${active.id}`}
      className="sh-device-panel"
    >
      {active === undefined ? (
        <div className="sh-device-empty" data-device-terminal-empty>
          <h2>{tabsEmpty ? '当前 workspace 没有已打开的会话' : '选择一个会话'}</h2>
          <p>
            {tabsEmpty
              ? '用 + 新建 Claude 或 Codex 会话；只有后端确认成功后才出现 tab。'
              : '从上方 tabs 选择一个会话。'}
          </p>
        </div>
      ) : null}
      <div ref={hostRef} className="sh-device-xterm" data-device-xterm hidden={active === undefined} />
      {active !== undefined && status !== 'attached' ? (
        <div className="sh-device-terminal-overlay" data-device-terminal-overlay>
          <p>
            {status === 'attaching'
              ? '正在连接终端…'
              : status === 'exited'
                ? '会话已退出'
                : '终端未连接'}
          </p>
          {error !== null ? <p className="sh-device-error-text">{error}</p> : null}
        </div>
      ) : null}
      {readOnly && active !== undefined ? (
        <p className="sh-device-readonly-note" data-device-readonly-note>
          外部会话只读镜像：能力由后端权限决定，关闭视图不影响原进程；不认领、不 resize、不终止。
        </p>
      ) : null}
    </div>
  )
}
