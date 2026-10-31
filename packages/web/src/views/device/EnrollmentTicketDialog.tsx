/**
 * One-shot enrollment command dialog (WP13; replaces the four-field form).
 *
 * The dialog creates one ticket and immediately reveals its command. The
 * command exists only in component-local state; closing, expiry, revocation or
 * consumption clears it. The reveal itself is a raw same-origin POST, not an
 * RPC envelope. Ticket metadata may be listed without the secret.
 *
 * @module @starhive/web/views/device/EnrollmentTicketDialog
 */
import { useEffect, useReducer, useRef, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import { StarhiveApiError } from '../../api/client'
import type { EnrollmentTicketView } from '../../api/types'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'
import { newRequestKey } from './common'
import {
  copyCommandText,
  enrollmentErrorCopy,
  enrollmentReducer,
  formatCountdown,
  initialEnrollmentState,
  joinBlocker,
  terminalStageLabel,
  ticketListLabel,
  ticketTerminalCopy,
  type EnrollmentFailureReason,
  type JoinPreflight,
} from './enrollment-state'

export interface EnrollmentTicketDialogProps {
  readonly api: StarhiveApi
  readonly preflight: JoinPreflight
  readonly gatewayAddress?: string
  readonly onClose: () => void
}

function codeOf(error: unknown): string {
  return error instanceof StarhiveApiError ? error.code : 'ERROR'
}

function reasonOf(error: unknown): EnrollmentFailureReason | undefined {
  if (!(error instanceof StarhiveApiError)) return undefined
  const reason = error.details['reason']
  return reason === 'route' || reason === 'release' ? reason : undefined
}

export function EnrollmentTicketDialog({
  api,
  preflight,
  gatewayAddress,
  onClose,
}: EnrollmentTicketDialogProps) {
  const [state, dispatch] = useReducer(enrollmentReducer, undefined, () =>
    initialEnrollmentState(),
  )
  const [tickets, setTickets] = useState<readonly EnrollmentTicketView[]>([])
  const [ticketError, setTicketError] = useState<string | null>(null)
  const [revoking, setRevoking] = useState(false)
  const startedRef = useRef(false)
  const commandRef = useRef<HTMLTextAreaElement | null>(null)

  const loadTickets = async (): Promise<void> => {
    try {
      const result = await api.enrollmentTicketsList()
      setTickets(result.tickets)
      setTicketError(null)
    } catch (caught) {
      setTicketError(codeOf(caught))
    }
  }

  const issue = async (): Promise<void> => {
    const blocker = joinBlocker(preflight)
    if (blocker !== undefined) {
      dispatch({ type: 'issue-blocked', blocker, now: Date.now() })
      return
    }
    const now = Date.now()
    dispatch({ type: 'issue-start', now })
    try {
      const ticket = await api.enrollmentTicketCreate({
        requestKey: newRequestKey('enroll-ticket'),
      })
      dispatch({ type: 'issue-ok', ticket, now: Date.now() })
      void loadTickets()
      if (ticket.state !== 'issued') return
      dispatch({ type: 'reveal-start', now: Date.now() })
      try {
        const command = await api.revealEnrollmentCommand({
          requestKey: newRequestKey('enroll-reveal'),
          ticketId: ticket.ticketId,
        })
        dispatch({ type: 'reveal-ok', command, now: Date.now() })
      } catch (caught) {
        dispatch({ type: 'reveal-error', code: codeOf(caught), now: Date.now() })
        void loadTickets()
      }
    } catch (caught) {
      const reason = reasonOf(caught)
      dispatch({
        type: 'issue-error',
        code: codeOf(caught),
        ...(reason === undefined ? {} : { reason }),
        now: Date.now(),
      })
      void loadTickets()
    }
  }

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void loadTickets()
    void issue()
    // Mount-only: one issue/reveal attempt; retries are explicit user actions.
  }, [])

  // Countdown only runs while a command-bearing step is live.
  useEffect(() => {
    if (
      state.stage !== 'issued' &&
      state.stage !== 'revealing' &&
      state.stage !== 'revealed'
    ) {
      return
    }
    const timer = window.setInterval(() => {
      dispatch({ type: 'tick', now: Date.now() })
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [state.stage])

  const close = (): void => {
    dispatch({ type: 'close', now: Date.now() })
    onClose()
  }

  const revoke = async (): Promise<void> => {
    const ticketId = state.ticket?.ticketId
    if (ticketId === undefined || revoking) return
    setRevoking(true)
    try {
      await api.enrollmentTicketRevoke({
        requestKey: newRequestKey('enroll-revoke'),
        ticketId,
      })
      dispatch({ type: 'revoke-ok', now: Date.now() })
      void loadTickets()
    } catch (caught) {
      dispatch({ type: 'reveal-error', code: codeOf(caught), now: Date.now() })
    } finally {
      setRevoking(false)
    }
  }

  const regenerate = async (): Promise<void> => {
    const ticketId = state.ticket?.ticketId
    if (ticketId !== undefined && state.ticket?.state === 'issued') {
      setRevoking(true)
      try {
        await api.enrollmentTicketRevoke({
          requestKey: newRequestKey('enroll-revoke'),
          ticketId,
        })
      } catch (caught) {
        const code = codeOf(caught)
        // Expired/revoked tickets are already terminal; proceed to a new ticket.
        if (code !== 'TICKET_INVALID' && code !== 'NOT_FOUND') {
          dispatch({ type: 'reveal-error', code, now: Date.now() })
          setRevoking(false)
          return
        }
      } finally {
        setRevoking(false)
      }
    }
    dispatch({ type: 'close', now: Date.now() })
    dispatch({ type: 'issue-start', now: Date.now() })
    // Explicit new requestKey: never blindly replay the lost create request.
    void issue()
  }

  const copy = async (): Promise<void> => {
    const command = state.command
    if (command === undefined) return
    const result = await copyCommandText(command)
    dispatch({ type: 'copy-result', result })
    if (result === 'manual') {
      const area = commandRef.current
      if (area !== null) {
        area.focus()
        area.select()
      }
    }
  }

  const terminalState =
    state.stage === 'expired'
      ? 'expired'
      : state.stage === 'revoked'
        ? 'revoked'
        : state.stage === 'consumed'
          ? 'consumed'
          : state.ticket?.state ?? 'issued'
  const terminal = ticketTerminalCopy(terminalState)
  const showCountdown =
    state.stage === 'issued' || state.stage === 'revealing' || state.stage === 'revealed'
  const showCommand = state.stage === 'revealed' && state.command !== undefined
  const errorCopy = enrollmentErrorCopy(state.errorCode, state.errorReason)

  return (
    <Modal
      title="设备入域命令"
      onClose={close}
      testId="enrollment-ticket"
      wide
      initialFocus="[data-ticket-close]"
      footer={
        <>
          <button type="button" className="sh-button" data-ticket-close onClick={close}>
            {showCommand ? '已复制，关闭' : '关闭'}
          </button>
          {showCommand || state.stage === 'lost' || state.ticket !== undefined ? (
            <button
              type="button"
              className="sh-button"
              data-ticket-revoke
              disabled={revoking || state.ticket === undefined}
              onClick={() => void revoke()}
            >
              {revoking ? '撤销中…' : '仅撤销旧令牌'}
            </button>
          ) : null}
          {state.stage !== 'revealed' &&
          state.stage !== 'issuing' &&
          state.stage !== 'revealing' &&
          state.stage !== 'preflight-blocked' ? (
            <button
              type="button"
              className="sh-button sh-button-primary"
              data-ticket-regenerate
              onClick={() => void regenerate()}
            >
              {state.stage === 'consumed' ? '为另一设备生成命令' : '撤销并重新生成'}
            </button>
          ) : null}
        </>
      }
    >
      <p className="sh-device-note">
        本次入域目标 ·{' '}
        {preflight.releaseReady
          ? `release ${preflight.releaseDigest?.slice(0, 12) ?? '已发布'}`
          : '无可安装初始 release'}
        {gatewayAddress === undefined ? '' : ` · 经由 ${gatewayAddress}`}
      </p>

      {state.stage === 'preflight-blocked' ? (
        <div className="sh-device-notice" data-ticket-blocked>
          <strong>不能生成入域命令</strong>
          <p>{state.blocker ?? joinBlocker(preflight)}</p>
        </div>
      ) : null}

      {state.stage === 'issuing' || state.stage === 'revealing' ? (
        <p className="sh-device-note" data-ticket-busy>
          正在生成并一次性展示命令…
        </p>
      ) : null}

      {showCommand ? (
        <>
          <div className="sh-device-ticket-row">
            <div>
              <h3>在目标设备粘贴并执行一次</h3>
              <p className="sh-device-note">已包含令牌，无须再次输入。单次有效 · 用后即焚。</p>
            </div>
            <div className="sh-device-ticket-countdown">
              <strong className="sh-device-mono" data-ticket-countdown>
                {formatCountdown(state.ticket?.expiresAt, state.now)}
              </strong>
              <span>兑换剩余时间</span>
            </div>
          </div>
          <label className="sh-device-field">
            <span>完整命令 · 视觉软换行</span>
            <textarea
              ref={commandRef}
              className="sh-device-ticket-command"
              data-ticket-command
              readOnly
              spellCheck={false}
              value={state.command}
            />
          </label>
          <div className="sh-device-ticket-row">
            <span className="sh-device-note">复制单行原文，无省略。关闭后不可再次展示。</span>
            <button
              type="button"
              className="sh-button sh-button-primary"
              data-ticket-copy
              onClick={() => void copy()}
            >
              复制完整命令
            </button>
          </div>
          <p className="sh-device-hint" data-ticket-copy-status role="status">
            {state.copied === 'copied'
              ? '已复制完整单行命令；页面不会自动清空剪贴板。'
              : state.copied === 'manual'
                ? '浏览器未允许自动复制。已选中完整命令，请按 Ctrl/Cmd+C；尚未确认复制成功。'
                : ''}
          </p>
          <div className="sh-device-notice">
            <strong>命令包含敏感的短期令牌</strong>
            <p>
              可能留在 shell history 和进程列表，仅在可信设备使用；不要发到聊天、日志或截图。
              15 分钟只限制兑换，不限制安装时长。
            </p>
          </div>
        </>
      ) : null}

      {showCountdown && !showCommand ? (
        <p className="sh-device-note">
          兑换剩余时间 ·{' '}
          <strong className="sh-device-mono" data-ticket-countdown>
            {formatCountdown(state.ticket?.expiresAt, state.now)}
          </strong>
        </p>
      ) : null}

      {state.stage === 'lost' ? (
        <div className="sh-device-notice" data-ticket-lost>
          <strong>{errorCopy.title}</strong>
          <p>{errorCopy.copy}</p>
        </div>
      ) : null}

      {state.stage === 'expired' || state.stage === 'revoked' || state.stage === 'consumed' ? (
        <div className="sh-device-notice" data-ticket-terminal={state.stage}>
          <strong>{terminal?.title ?? terminalStageLabel(state.stage)}</strong>
          <p>{terminal?.copy ?? '终态不可逆；请重新生成入域命令。'}</p>
        </div>
      ) : null}

      {state.stage === 'error' ? (
        <ErrorNotice
          code={state.errorCode ?? 'REQUEST_FAILED'}
          testId="ticket-error"
          action={
            <button type="button" className="sh-link" onClick={() => void loadTickets()}>
              刷新票据记录
            </button>
          }
        />
      ) : null}

      <details className="sh-device-ticket-list" data-ticket-list>
        <summary>票据列表（元数据，不含 secret）</summary>
        {ticketError !== null ? (
          <p className="sh-device-hint">票据列表读取失败：{ticketError}</p>
        ) : tickets.length === 0 ? (
          <p className="sh-device-hint">尚无票据记录。</p>
        ) : (
          <ul className="sh-device-ticket-rows">
            {tickets.map((ticket) => (
              <li key={ticket.ticketId} data-ticket-row={ticket.state}>
                <span className="sh-device-mono">{ticket.ticketId}</span>
                <span>{ticketListLabel(ticket, state.now)}</span>
              </li>
            ))}
          </ul>
        )}
      </details>
    </Modal>
  )
}
