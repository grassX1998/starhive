import type { ChatEngine, DeviceSummary, Project, SessionInfo, SessionKind } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import {
  KIND_LABEL,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { humanError } from '../lib/errors'
import { keyForProject } from '../state/workspaceState'
import { engineState, pickerEngines } from './chat/chatCache'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

export interface EmptyStateProps {
  devices: DeviceSummary[]
  projects?: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  api?: ApiClient
  sessions: Record<string, SessionInfo[]>
  connection: ConnectionPhase
  canWrite: boolean
  sidebarVisible: boolean
  creatingKind: SessionKind | null
  creatingDeviceId: string | null
  cwdForDevice: (deviceId: string) => string
  onSelectDevice: (deviceId: string) => void
  onOpenSession: (deviceId: string, session: SessionInfo) => void
  onCreate: (deviceId: string, kind: SessionKind) => void
  onAddDevice: () => void
  onOpenFolder?: (deviceId: string) => void
  onActivateProject?: (projectKey: string) => void
  onOpenAgentConfig?: () => void
  onToast?: (message: string) => void
  onShowSidebar: () => void
  onMoreOptions: (deviceId: string) => void
}

/** 空状态 3 步引导：设备在线 → 添加项目 → 引擎就绪（支持一键导入本机配置）。 */
export function EmptyState(props: EmptyStateProps): ReactNode {
  const online = props.devices.filter(device => device.status === 'online')
  const [selected, setSelected] = useState<string | undefined>(online[0]?.deviceId)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    if (selected !== undefined && online.some(device => device.deviceId === selected)) return
    setSelected(online[0]?.deviceId)
  }, [online, selected])

  const device = props.devices.find(item => item.deviceId === selected)
  const deviceReady = device !== undefined && device.status === 'online'
  const projects = props.projects ?? []
  const enabledEngines =
    device !== undefined ? props.enabledEnginesByDevice?.[device.deviceId] : undefined
  const readyEngines = deviceReady
    ? pickerEngines(device, enabledEngines).filter(eng => engineState(device, eng) === 'ready')
    : []

  const step1Done = online.length > 0
  const step2Done = projects.length > 0
  const step3Done = readyEngines.length > 0
  const allReady = step1Done && step2Done && step3Done

  const handleImportLocalConfig = async (): Promise<void> => {
    if (props.api === undefined || selected === undefined || importing) {
      props.onOpenAgentConfig?.()
      return
    }
    setImporting(true)
    try {
      const [current, scan] = await Promise.all([
        props.api.getAgentConfig(),
        props.api.scanAgentConfigImport({ deviceId: selected }),
      ])
      const hasAnything =
        scan.model !== undefined ||
        scan.instructions !== undefined ||
        scan.skills.length > 0 ||
        scan.mcp.length > 0 ||
        scan.agents.length > 0
      if (!hasAnything) {
        props.onToast?.('未在本机扫描到可导入的 Agent 配置，请在 Agent 配置页手动添加')
        props.onOpenAgentConfig?.()
        return
      }
      await props.api.applyAgentConfigImport({
        scanId: scan.scanId,
        expectedRev: current.config.rev,
        scope: 'global',
        selection: {
          ...(scan.model !== undefined ? { model: true } : {}),
          ...(scan.instructions !== undefined ? { instructions: true } : {}),
          ...(scan.skills.length > 0 ? { skills: scan.skills.map(s => ({ id: s.id })) } : {}),
          ...(scan.mcp.length > 0 ? { mcp: scan.mcp.map(m => ({ id: m.id })) } : {}),
          ...(scan.agents.length > 0 ? { agents: scan.agents.map(a => ({ id: a.id })) } : {}),
        },
      })
      props.onToast?.('已一键导入本机 Agent 配置')
    } catch (error) {
      props.onToast?.(`导入本机配置失败：${humanError(error)}`)
    } finally {
      setImporting(false)
    }
  }

  const recent: Array<{ device: DeviceSummary; session: SessionInfo; label: string }> = []
  for (const item of props.devices) {
    if (item.status !== 'online') continue
    const list = props.sessions[item.deviceId] ?? []
    const labels = sessionDisplayNames(list)
    for (const session of list) {
      recent.push({
        device: item,
        session,
        label: labels.get(session.name) ?? sessionDisplayName(session),
      })
    }
  }

  const firstProject = projects[0]

  return (
    <div className="empty" data-testid="empty-state-checklist">
      <div className="ew">
        {props.sidebarVisible ? null : (
          <button
            type="button"
            className="btn sm"
            style={{ marginBottom: 16 }}
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
            显示侧边栏
          </button>
        )}
        <h2>{allReady ? '一切就绪，开始你的任务' : '3 步开启 Starhive 工作流'}</h2>
        <div className="sub">
          {props.connection !== 'open'
            ? '正在连接工作区，稍候…'
            : online.length > 1
              ? (
                <>
                  当前目标设备：
                  <select
                    className="sel2"
                    aria-label="设备"
                    value={selected ?? ''}
                    onChange={event => {
                      setSelected(event.target.value)
                      props.onSelectDevice(event.target.value)
                    }}
                  >
                    {online.map(item => (
                      <option key={item.deviceId} value={item.deviceId}>
                        {item.hostname}
                      </option>
                    ))}
                  </select>
                </>
              )
              : '完成下方 3 步检查，即可在项目中并行运行 AI 编码任务'}
        </div>

        <ol className="empty-steps" aria-label="上手检查清单">
          <li className={`empty-step${step1Done ? ' done' : ' active'}`} data-testid="empty-step-device">
            <span className="empty-step-num" aria-hidden="true">
              {step1Done ? <Icon name="check" /> : '1'}
            </span>
            <div className="empty-step-body">
              <strong>设备在线</strong>
              <span>
                {step1Done
                  ? `已连接 ${online.length} 台在线设备（${online[0]!.hostname}${online.length > 1 ? ' 等' : ''}）`
                  : '还没有在线设备，先添加本机或远程开发机'}
              </span>
            </div>
            {!step1Done ? (
              <button
                type="button"
                className="btn sm pri"
                disabled={!props.canWrite || props.connection !== 'open'}
                onClick={props.onAddDevice}
              >
                <Icon name="plus" />
                添加设备
              </button>
            ) : (
              <span className="empty-step-tag">已就绪</span>
            )}
          </li>

          <li
            className={`empty-step${step2Done ? ' done' : step1Done ? ' active' : ''}`}
            data-testid="empty-step-project"
          >
            <span className="empty-step-num" aria-hidden="true">
              {step2Done ? <Icon name="check" /> : '2'}
            </span>
            <div className="empty-step-body">
              <strong>添加项目</strong>
              <span>
                {step2Done
                  ? `已添加 ${projects.length} 个项目，可在左侧栏切换或直接进入`
                  : '选择代码仓库或工作目录，自动隔离分支并追踪 Diff'}
              </span>
            </div>
            {step2Done && firstProject !== undefined && props.onActivateProject !== undefined ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => props.onActivateProject?.(keyForProject(firstProject))}
              >
                进入项目
              </button>
            ) : (
              <button
                type="button"
                className={`btn sm${step1Done && !step2Done ? ' pri' : ''}`}
                disabled={!step1Done || !props.canWrite || selected === undefined}
                onClick={() => {
                  if (selected !== undefined) props.onOpenFolder?.(selected)
                }}
              >
                <Icon name="folder" />
                添加项目
              </button>
            )}
          </li>

          <li
            className={`empty-step${step3Done ? ' done' : step1Done && step2Done ? ' active' : ''}`}
            data-testid="empty-step-engine"
          >
            <span className="empty-step-num" aria-hidden="true">
              {step3Done ? <Icon name="check" /> : '3'}
            </span>
            <div className="empty-step-body">
              <strong>引擎就绪</strong>
              <span>
                {step3Done
                  ? `可用引擎：${readyEngines.map(eng => KIND_LABEL[eng]).join('、')}`
                  : '未检测到就绪引擎，可一键导入本机配置或手动配置'}
              </span>
            </div>
            {step3Done ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => props.onOpenAgentConfig?.()}
              >
                管理配置
              </button>
            ) : (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn sm${step1Done ? ' pri' : ''}`}
                  disabled={!step1Done || !props.canWrite || importing}
                  data-testid="empty-import-local-config"
                  onClick={() => void handleImportLocalConfig()}
                >
                  {importing ? <span className="spin" aria-hidden="true" /> : null}
                  一键导入本机配置
                </button>
                {props.onOpenAgentConfig !== undefined ? (
                  <button type="button" className="btn sm" onClick={props.onOpenAgentConfig}>
                    手动配置
                  </button>
                ) : null}
              </div>
            )}
          </li>
        </ol>

        {recent.length > 0 ? (
          <div className="recent">
            <h3>继续已有终端会话</h3>
            {recent.slice(0, 4).map(({ device: item, session, label }) => (
              <button
                key={`${item.deviceId}\u0000${session.name}`}
                type="button"
                className="rl"
                title={`${label} · ${item.hostname} · ${session.cwd}`}
                onClick={() => props.onOpenSession(item.deviceId, session)}
              >
                <Icon name={session.kind} />
                {label}
                <span className="m">{item.hostname}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="hints">
          <span>
            <kbd>{MOD}K</kbd> 搜索与命令
          </span>
          <span>
            <kbd>{ALT}T</kbd> 新建终端
          </span>
          {selected !== undefined && props.canWrite ? (
            <span>
              <button
                type="button"
                className="linkbtn"
                onClick={() => props.onCreate(selected, 'shell')}
              >
                打开游离终端
              </button>
              {' · '}
              <button
                type="button"
                className="linkbtn"
                onClick={() => props.onMoreOptions(selected)}
              >
                更多选项
              </button>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}
