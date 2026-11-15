import type { DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import { execStatusText, type ConnectionPhase } from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import type { ExecRun } from '../state/appState'

const ALT = isMac() ? '⌥' : 'Alt+'

export interface ExecPanelProps {
  execs: ExecRun[]
  selectedId: string | null
  execDevice: string | null
  devices: DeviceSummary[]
  connection: ConnectionPhase
  canWrite: boolean
  onClose: () => void
  onSelect: (id: string) => void
  onDeviceChange: (deviceId: string) => void
  onRun: (cmd: string) => void
  onKill: (run: ExecRun) => void
}

function historyStatus(run: ExecRun): string {
  if (run.status === 'running') return '运行中'
  if (run.status === 'ok') return '完成'
  if (run.status === 'fail') return '失败'
  if (run.status === 'lost') return '中止'
  if (run.status === 'timeout') return '超时'
  return '已停止'
}

/** 底部可收起的运行命令面板：流式输出、停止、历史只存在当前页面。 */
export function ExecPanel(props: ExecPanelProps): ReactNode {
  const [cmd, setCmd] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const selected = props.execs.find(run => run.id === props.selectedId)
  const device = props.devices.find(item => item.deviceId === props.execDevice)
  const online = device !== undefined && device.status === 'online' && props.connection === 'open'
  const running = selected?.status === 'running'

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const command = cmd.trim()
    if (command === '' || !online || !props.canWrite) return
    props.onRun(command)
    setCmd('')
  }

  let result: ReactNode
  if (selected === undefined) {
    result = '输入命令后按回车运行。结果只保存在当前页面。'
  } else if (selected.status === 'running') {
    result = (
      <>
        <span className="spin" aria-hidden="true" />
        运行中…
      </>
    )
  } else if (selected.status === 'fail') {
    result = (
      <span style={{ color: 'var(--err)' }}>
        <Icon name="alert" />
        {execStatusText(selected)}
      </span>
    )
  } else if (selected.status === 'lost') {
    result = <span style={{ color: 'var(--warn)' }}>{execStatusText(selected)}</span>
  } else if (selected.status === 'ok') {
    const duration =
      selected.finishedAt === undefined ? undefined : selected.finishedAt - selected.startedAt
    result = (
      <>
        <Icon name="check" />
        {execStatusText({ ...selected, durationMs: duration })}
      </>
    )
  } else {
    result = execStatusText(selected)
  }

  return (
    <section className="panel" aria-label="运行命令">
      <div className="ph">
        <Icon name="run" />
        运行命令
        <span className="muted small" style={{ fontWeight: 400 }}>
          一次性命令，不打开终端
        </span>
        <span className="grow" />
        <button
          type="button"
          className="ib"
          title={`收起（${ALT}J）`}
          aria-label="收起运行命令"
          onClick={props.onClose}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="pb">
        <div className="hist">
          {props.execs.length === 0 ? (
            <p className="muted small" style={{ padding: 6 }}>
              还没有运行过命令
            </p>
          ) : (
            [...props.execs].reverse().map(run => (
              <button
                key={run.id}
                type="button"
                className={`rl${run.id === props.selectedId ? ' sel' : ''}`}
                onClick={() => props.onSelect(run.id)}
              >
                <code>{run.cmd}</code>
                <small>
                  {props.devices.find(item => item.deviceId === run.deviceId)?.hostname ?? run.deviceId} ·{' '}
                  {historyStatus(run)}
                </small>
              </button>
            ))
          )}
        </div>
        <div className="ex">
          <form className="cmdline" onSubmit={submit} aria-label="运行命令">
            <select
              className="sel2"
              aria-label="在哪台设备上运行"
              value={props.execDevice ?? ''}
              onChange={event => props.onDeviceChange(event.target.value)}
            >
              {props.devices.map(item => {
                const available = item.status === 'online' && props.connection === 'open'
                return (
                  <option key={item.deviceId} value={item.deviceId} disabled={!available}>
                    {item.hostname}
                    {available ? '' : '（离线）'}
                  </option>
                )
              })}
            </select>
            <input
              ref={inputRef}
              value={cmd}
              placeholder="例如：df -h"
              autoComplete="off"
              aria-label="命令"
              disabled={!online || !props.canWrite}
              onChange={event => setCmd(event.target.value)}
            />
            {running ? (
              <button type="button" className="btn" onClick={() => selected !== undefined && props.onKill(selected)}>
                <Icon name="stop" />
                停止
              </button>
            ) : (
              <button type="submit" className="btn pri" disabled={!online || !props.canWrite || cmd.trim() === ''}>
                <Icon name="run" />
                运行
              </button>
            )}
          </form>
          <div className="out" aria-live="polite">
            {selected === undefined ? (
              <span className="muted">输出会显示在这里</span>
            ) : (
              <>
                {selected.output.map((line, index) => (
                  <span key={`${index}-${line.text.slice(0, 8)}`} className={line.stream === 'stderr' ? 'e' : line.stream === 'meta' ? 'muted' : ''}>
                    {line.text}
                    {'\n'}
                  </span>
                ))}
                {selected.truncated ? (
                  <span className="muted">{'\n'}… 输出过长，只显示了前面的部分</span>
                ) : null}
              </>
            )}
          </div>
          <div className="res">{result}</div>
        </div>
      </div>
    </section>
  )
}
