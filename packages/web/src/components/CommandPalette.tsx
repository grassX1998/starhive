import type {
  BotDefinition,
  ChatSummary,
  DeviceSummary,
  Project,
  SessionInfo,
  SessionKind,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  AGENT_UI,
  KIND_LABEL,
  SESSION_KIND_ORDER,
  basename,
  deviceCapAvailable,
  sessionDisplayName,
  sessionDisplayNames,
  sessionKindAvailable,
  sessionKindMissingText,
  type ConnectionPhase,
} from '../copy'
import { Icon, type IconName } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { OverlayPortal } from '../layout'
import type { PrefsPane } from '../state/appState'
import { keyForProject } from '../state/workspaceState'
import {
  isAutoFixingCi,
  isBadgeAttentionItem,
  resolveAttentionChatTarget,
  waitingKindLabel,
  type InboxChatApprovalPreview,
  type InboxHostAttentionItem,
  type InboxJoinRequestItem,
  type UnifiedAttentionItem,
} from './sidebar/taskQueue'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

interface PaletteItem {
  group: string
  icon: IconName
  title: string
  meta?: string
  shortcut?: string
  disabled?: boolean
  run: () => void
}

export interface CommandPaletteProps {
  devices: DeviceSummary[]
  sessions: Record<string, SessionInfo[]>
  projects?: Project[]
  projectChats?: Record<string, ChatSummary[]>
  bots?: readonly BotDefinition[]
  offlineBotIds?: ReadonlySet<string>
  unifiedAttention?: readonly UnifiedAttentionItem[]
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
  connection: ConnectionPhase
  /** 快速创建会落到哪个设备（与 ⌥T 的逻辑一致），用于判断工具可用性。 */
  activeDeviceId?: string
  activeProjectKey?: string
  onClose: () => void
  onActivateProject?: (key: string) => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onOpenDevice?: (deviceId: string) => void
  onOpenBot?: (botId: string) => void
  onCreateTask?: (projectKey: string) => void
  onNextAttention?: () => void
  onOpenSession: (deviceId: string, session: SessionInfo) => void
  onQuickCreate: (kind: SessionKind) => void
  onOpenFolder: (deviceId?: string) => void
  onRunPanel: () => void
  onAddDevice: () => void
  onSettings: (pane: PrefsPane) => void
  onAgentConfig: () => void
  onToggleSidebar: () => void
  onLogout: () => void
  onDeviceInfo: (deviceId: string) => void
  onRenameDevice?: (deviceId: string) => void
}

export function CommandPalette(props: CommandPaletteProps): ReactNode {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    inputRef.current?.focus()
    return () => previousRef.current?.focus()
  }, [])

  const items = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = []
    const online = props.devices.filter(device => device.status === 'online')
    const quickDevice =
      online.find(device => device.deviceId === props.activeDeviceId) ?? online[0]
    const folderDevice =
      online.find(
        device => device.deviceId === props.activeDeviceId && deviceCapAvailable(device, 'fs'),
      ) ?? online.find(device => deviceCapAvailable(device, 'fs'))
    const deviceById = new Map(props.devices.map(device => [device.deviceId, device]))
    const projectByKey = new Map((props.projects ?? []).map(p => [keyForProject(p), p]))

    const attentionItems: PaletteItem[] = []
    const chatTaskItems: PaletteItem[] = []
    const attentionChatIds = new Set<string>()

    if (props.unifiedAttention !== undefined) {
      for (const entry of props.unifiedAttention) {
        if (!isBadgeAttentionItem(entry)) continue
        if (entry.kind === 'chat') {
          const { item } = entry
          const { chatId: targetChatId } = resolveAttentionChatTarget(item)
          attentionChatIds.add(item.chat.chatId)
          attentionChatIds.add(targetChatId)
          const projLabel = `${item.projectName}@${item.device.hostname}`
          const preview =
            item.attentionKind === 'waiting'
              ? props.chatApprovalPreviews?.[`${item.device.deviceId}\u0000${targetChatId}`]
              : undefined
          const statusLabel =
            item.attentionKind === 'waiting'
              ? waitingKindLabel(preview?.kind)
              : item.attentionKind === 'ci_failed'
                ? 'CI 失败'
                : item.attentionKind === 'mission_attention'
                  ? 'Mission 待处理'
                  : item.attentionKind === 'pr_closed_unmerged'
                    ? 'PR已关闭'
                    : item.attentionKind === 'recycle_stalled'
                      ? '滞留>24h'
                      : '子任务待处理'
          attentionItems.push({
            group: '待处理决策',
            icon: item.chat.engine,
            title: item.chat.title ?? KIND_LABEL[item.chat.engine],
            meta: `${projLabel} · ${statusLabel}`,
            run: () => {
              if (props.onOpenProjectChat !== undefined) {
                props.onOpenProjectChat(item.projectKey, targetChatId)
              } else {
                props.onActivateProject?.(item.projectKey)
              }
            },
          })
        } else if (entry.kind === 'plan_approval') {
          const { item, severity } = entry
          attentionChatIds.add(item.chat.chatId)
          const projLabel = `${item.projectName}@${item.device.hostname}`
          const sevLabel = severity === 'critical' ? '紧急' : '高危'
          attentionItems.push({
            group: '待处理决策',
            icon: 'agent',
            title: item.chat.title ?? KIND_LABEL[item.chat.engine],
            meta: `${projLabel} · 方案待审·${sevLabel}`,
            run: () => {
              if (props.onOpenProjectChat !== undefined) {
                props.onOpenProjectChat(item.projectKey, item.chat.chatId)
              } else {
                props.onActivateProject?.(item.projectKey)
              }
            },
          })
        } else if (entry.kind === 'host_attention') {
          const { attention: hostAtt } = entry
          const summaryParts: string[] = []
          if (hostAtt.pendingDecisionsCount > 0) summaryParts.push(`${hostAtt.pendingDecisionsCount} 项待拍板`)
          if (hostAtt.unconfirmedTasksCount > 0) summaryParts.push(`${hostAtt.unconfirmedTasksCount} 项待确认`)
          attentionItems.push({
            group: '待处理决策',
            icon: 'agent',
            title: `待确认 · ${hostAtt.label}`,
            meta: `${hostAtt.sourceKind === 'bot' ? '场景助手' : '节点'} · ${summaryParts.join(' · ')}`,
            run: () => {
              if (hostAtt.sourceKind === 'bot') props.onOpenBot?.(hostAtt.targetId)
              else if (hostAtt.projectKey !== undefined) props.onActivateProject?.(hostAtt.projectKey)
              else props.onOpenDevice?.(hostAtt.targetId)
            },
          })
        } else if (entry.kind === 'join_request') {
          const { request: req } = entry
          attentionItems.push({
            group: '待处理决策',
            icon: 'shield',
            title: `入域审批 · ${req.hostname}`,
            meta: `SAS ${req.sasCode} · ${req.os}/${req.arch}`,
            run: () => props.onSettings('workspace'),
          })
        }
      }
    }

    if (props.projectChats !== undefined) {
      for (const [pKey, chats] of Object.entries(props.projectChats)) {
        const proj = projectByKey.get(pKey)
        const dev = proj !== undefined ? deviceById.get(proj.deviceId) : undefined
        const projLabel =
          proj !== undefined
            ? `${basename(proj.path)}${dev !== undefined ? `@${dev.hostname}` : ''}`
            : pKey
        const offline = dev !== undefined && dev.status !== 'online'
        for (const chat of chats) {
          if (chat.archived === true) continue
          if (attentionChatIds.has(chat.chatId)) continue
          const title = chat.title ?? KIND_LABEL[chat.engine]
          const isAttention =
            props.unifiedAttention === undefined &&
            !offline &&
            (chat.pendingApprovals > 0 ||
              (chat.turnState !== 'running' &&
                chat.remoteStatus?.ci.state === 'failed' &&
                !isAutoFixingCi(chat)))
          const fallbackPreview =
            chat.pendingApprovals > 0 && proj !== undefined
              ? props.chatApprovalPreviews?.[`${proj.deviceId}\u0000${chat.chatId}`]
              : undefined
          const statusLabel =
            chat.pendingApprovals > 0
              ? waitingKindLabel(fallbackPreview?.kind)
              : chat.remoteStatus?.ci.state === 'failed'
                ? 'CI 失败'
                : chat.turnState === 'running'
                  ? '运行中'
                  : chat.worktree?.branch ?? '主目录'
          const item: PaletteItem = {
            group: isAttention ? '待处理决策' : 'AI 任务',
            icon: chat.engine,
            title,
            meta: `${projLabel} · ${statusLabel}`,
            disabled: offline,
            run: () => {
              if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(pKey, chat.chatId)
              else props.onActivateProject?.(pKey)
            },
          }
          if (isAttention) attentionItems.push(item)
          else chatTaskItems.push(item)
        }
      }
    }

    if (props.unifiedAttention === undefined) {
      for (const hostAtt of props.pendingHostAttention ?? []) {
        if (hostAtt.pendingDecisionsCount <= 0 && hostAtt.unconfirmedTasksCount <= 0) continue
        const summaryParts: string[] = []
        if (hostAtt.pendingDecisionsCount > 0) summaryParts.push(`${hostAtt.pendingDecisionsCount} 项待拍板`)
        if (hostAtt.unconfirmedTasksCount > 0) summaryParts.push(`${hostAtt.unconfirmedTasksCount} 项待确认`)
        attentionItems.push({
          group: '待处理决策',
          icon: 'agent',
          title: `待确认 · ${hostAtt.label}`,
          meta: `${hostAtt.sourceKind === 'bot' ? '场景助手' : '节点'} · ${summaryParts.join(' · ')}`,
          run: () => {
            if (hostAtt.sourceKind === 'bot') props.onOpenBot?.(hostAtt.targetId)
            else if (hostAtt.projectKey !== undefined) props.onActivateProject?.(hostAtt.projectKey)
            else props.onOpenDevice?.(hostAtt.targetId)
          },
        })
      }

      for (const req of props.pendingJoinRequests ?? []) {
        attentionItems.push({
          group: '待处理决策',
          icon: 'shield',
          title: `入域审批 · ${req.hostname}`,
          meta: `SAS ${req.sasCode} · ${req.os}/${req.arch}`,
          run: () => props.onSettings('workspace'),
        })
      }
    }

    result.push(...attentionItems, ...chatTaskItems)

    if (props.onOpenBot !== undefined) {
      for (const bot of props.bots ?? []) {
        if (bot.archived === true) continue
        const hostDev = deviceById.get(bot.hostDeviceId)
        const offline =
          props.offlineBotIds?.has(bot.id) === true ||
          (hostDev !== undefined && hostDev.status !== 'online')
        const hostLabel = hostDev?.hostname ?? bot.hostDeviceId
        result.push({
          group: '场景助手',
          icon: 'agent',
          title: bot.avatar ? `${bot.avatar} ${bot.name}` : bot.name,
          meta: `${bot.kind === 'starhive' ? '全局总控' : '场景助手'} · ${hostLabel}${offline ? '（离线）' : ''}`,
          run: () => props.onOpenBot?.(bot.id),
        })
      }
    }

    for (const project of props.projects ?? []) {
      const hostname =
        props.devices.find(device => device.deviceId === project.deviceId)?.hostname ??
        project.deviceId
      result.push({
        group: '项目',
        icon: 'folder',
        title: basename(project.path),
        meta: `${hostname} · ${project.path}`,
        run: () => props.onActivateProject?.(keyForProject(project)),
      })
    }
    for (const device of props.devices) {
      const list = props.sessions[device.deviceId] ?? []
      const labels = sessionDisplayNames(list)
      for (const session of list) {
        result.push({
          group: '会话',
          icon: session.kind,
          title: labels.get(session.name) ?? sessionDisplayName(session),
          meta: device.hostname,
          disabled: device.status !== 'online' || props.connection !== 'open',
          run: () => props.onOpenSession(device.deviceId, session),
        })
      }
    }
    const taskTargetProject =
      (props.activeProjectKey !== undefined ? projectByKey.get(props.activeProjectKey) : undefined) ??
      (props.projects ?? []).find(p => deviceById.get(p.deviceId)?.status === 'online') ??
      props.projects?.[0]
    if (props.onCreateTask !== undefined) {
      const targetDevice =
        taskTargetProject !== undefined ? deviceById.get(taskTargetProject.deviceId) : undefined
      const taskTargetOffline =
        taskTargetProject === undefined ||
        (targetDevice !== undefined && targetDevice.status !== 'online')
      result.push({
        group: '操作',
        icon: 'plus',
        title: '新建 AI Task',
        meta:
          taskTargetProject !== undefined
            ? `${basename(taskTargetProject.path)}${targetDevice !== undefined ? `@${targetDevice.hostname}` : ''}${taskTargetOffline ? '（离线）' : ''}`
            : '请先添加项目',
        disabled: taskTargetOffline,
        run: () => {
          if (taskTargetProject !== undefined) {
            props.onCreateTask?.(keyForProject(taskTargetProject))
          }
        },
      })
    }
    result.push({
      group: '操作',
      icon: 'folder',
      title: '打开文件夹…',
      meta:
        folderDevice !== undefined
          ? folderDevice.hostname
          : online.length > 0
            ? '这台设备需要更新'
            : '没有在线设备',
      disabled: folderDevice === undefined,
      run: () => props.onOpenFolder(folderDevice?.deviceId),
    })
    for (const kind of SESSION_KIND_ORDER) {
      const unavailable = !sessionKindAvailable(quickDevice, kind)
      result.push({
        group: '操作',
        icon: kind,
        title: kind === 'shell' ? '新建终端' : `新建 ${KIND_LABEL[kind]} 会话`,
        meta: unavailable ? sessionKindMissingText(kind) : undefined,
        disabled: unavailable,
        run: () => props.onQuickCreate(kind),
      })
    }
    result.push(
      {
        group: '操作',
        icon: 'run',
        title: '在设备上运行命令…',
        run: props.onRunPanel,
      },
      { group: '操作', icon: 'plus', title: '添加设备', run: props.onAddDevice },
      {
        group: '操作',
        icon: 'agent',
        title: AGENT_UI.viewLabel,
        run: props.onAgentConfig,
      },
      {
        group: '操作',
        icon: 'gear',
        title: '打开设置',
        shortcut: `${MOD},`,
        run: () => props.onSettings('general'),
      },
      {
        group: '操作',
        icon: 'up',
        title: '版本与更新',
        run: () => props.onSettings('updates'),
      },
      {
        group: '操作',
        icon: 'side',
        title: '显示 / 隐藏侧边栏',
        shortcut: `${ALT}B`,
        run: props.onToggleSidebar,
      },
      ...(props.onNextAttention !== undefined
        ? [
            {
              group: '操作',
              icon: 'warn' as const,
              title: '跳转到下一待处理',
              shortcut: `${ALT}A`,
              run: props.onNextAttention,
            },
          ]
        : []),
      { group: '操作', icon: 'out', title: '退出登录', run: props.onLogout },
    )
    for (const device of props.devices) {
      if (props.onOpenDevice !== undefined) {
        result.push({
          group: '设备',
          icon: 'server',
          title: `${device.hostname} · 设备概览`,
          meta: device.status === 'online' ? '在线' : '离线',
          run: () => props.onOpenDevice?.(device.deviceId),
        })
      }
      result.push({
        group: '设备',
        icon: 'server',
        title: `${device.hostname} · 设备信息`,
        meta: device.status === 'online' ? '在线' : '离线',
        run: () => props.onDeviceInfo(device.deviceId),
      })
      if (props.onRenameDevice !== undefined) {
        result.push({
          group: '设备',
          icon: 'pencil',
          title: `${device.hostname} · 重命名设备`,
          meta: device.status === 'online' ? '在线' : '离线',
          disabled: props.connection !== 'open',
          run: () => props.onRenameDevice?.(device.deviceId),
        })
      }
    }
    const needle = query.trim().toLowerCase()
    return needle === ''
      ? result
      : result.filter(item =>
          `${item.group} ${item.title} ${item.meta ?? ''}`.toLowerCase().includes(needle),
        )
  }, [props, query])

  useEffect(() => {
    setIndex(current => (items.length === 0 ? 0 : Math.min(current, items.length - 1)))
  }, [items.length])

  const runItem = (item: PaletteItem | undefined): void => {
    if (item === undefined || item.disabled === true) return
    props.onClose()
    item.run()
  }

  let lastGroup: string | undefined
  return (
    <OverlayPortal>
      <div
        className="scrim pal-scrim"
        onMouseDown={event => {
          if (event.target === event.currentTarget) props.onClose()
        }}
      />
      <div className="pal" role="dialog" aria-modal="true" aria-label="命令面板">
        <input
          ref={inputRef}
          value={query}
          placeholder="搜索场景、任务、提案、项目、设备，或输入命令…"
          aria-label="搜索"
          onChange={event => {
            setQuery(event.target.value)
            setIndex(0)
          }}
          onKeyDown={event => {
            if (items.length === 0) return
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setIndex(current => (current + 1) % items.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setIndex(current => (current - 1 + items.length) % items.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              runItem(items[index])
            }
          }}
        />
        <div className="pl" role="listbox" aria-label="命令结果">
          {items.length === 0 ? (
            <p className="muted" style={{ padding: 10 }}>
              没有匹配的结果
            </p>
          ) : (
            items.map((item, itemIndex) => {
              const header = item.group !== lastGroup ? item.group : undefined
              lastGroup = item.group
              return (
                <div key={`${item.group}-${item.title}-${itemIndex}`}>
                  {header === undefined ? null : <div className="pg">{header}</div>}
                  <button
                    type="button"
                    className={`pi${itemIndex === index ? ' on' : ''}`}
                    role="option"
                    aria-selected={itemIndex === index}
                    aria-disabled={item.disabled === true ? true : undefined}
                    style={item.disabled === true ? { color: 'var(--faint)' } : undefined}
                    onMouseMove={() => setIndex(itemIndex)}
                    onClick={() => runItem(item)}
                  >
                    <Icon name={item.icon} />
                    <span className="grow">{item.title}</span>
                    {item.meta === undefined ? null : <small>{item.meta}</small>}
                    {item.shortcut === undefined ? null : <kbd>{item.shortcut}</kbd>}
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </OverlayPortal>
  )
}
