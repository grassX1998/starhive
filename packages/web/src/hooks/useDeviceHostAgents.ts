import type { DeviceSummary, HostAgentSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'

function upsertHostSummary(
  list: readonly HostAgentSummary[],
  next: HostAgentSummary,
): HostAgentSummary[] {
  const idx = list.findIndex(item => item.hostId === next.hostId)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

function compactPreview(text: string, maxLen = 140): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`
}

/**
 * 全局设备 Host Agent 摘要同步 Hook：
 * - 在线设备自动拉取 `hostAgent.list` 获取设备级与所有托管项目的 HostAgentSummary；
 * - 实时消费 `host-agent-event` 做 0 延迟状态回写（turnState / 决策数 / 提案数 / lastSeq / previewText）；
 * - 监听 `chats-changed` / `task-remote-status` / `device` 防抖刷新，保证侧栏 Host 队列与显式入口实时准确。
 */
export function useDeviceHostAgents(options: {
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
}): {
  hostAgentsByDevice: Record<string, HostAgentSummary[]>
  refreshDeviceHostAgents: (deviceId: string) => void
} {
  const { connection, connectionOpen, devices } = options
  const [hostAgentsByDevice, setHostAgentsByDevice] = useState<Record<string, HostAgentSummary[]>>(
    {},
  )
  const unsupportedRef = useRef<Set<string>>(new Set())
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const gensRef = useRef<Record<string, number>>({})
  const devicesRef = useRef(devices)
  devicesRef.current = devices

  const fetchForDevice = useCallback(
    async (deviceId: string): Promise<void> => {
      if (connection === null || !connectionOpen || !connection.hostAgent) return
      if (unsupportedRef.current.has(deviceId)) return
      const device = devicesRef.current.find(d => d.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') return
      const gen = (gensRef.current[deviceId] ?? 0) + 1
      gensRef.current[deviceId] = gen
      try {
        const res = await connection.hostAgent.list(deviceId)
        if (gensRef.current[deviceId] !== gen) return
        setHostAgentsByDevice(current => ({ ...current, [deviceId]: res.agents }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('PROTOCOL_UNSUPPORTED') || msg.includes('hostAgent.v1')) {
          unsupportedRef.current.add(deviceId)
        }
      }
    },
    [connection, connectionOpen],
  )

  const scheduleFetch = useCallback(
    (deviceId: string, delayMs = 260): void => {
      if (unsupportedRef.current.has(deviceId)) return
      const prev = timersRef.current[deviceId]
      if (prev !== undefined) clearTimeout(prev)
      timersRef.current[deviceId] = setTimeout(() => {
        delete timersRef.current[deviceId]
        void fetchForDevice(deviceId)
      }, delayMs)
    },
    [fetchForDevice],
  )

  const onlineKey = useMemo(
    () =>
      devices
        .filter(d => d.status === 'online')
        .map(d => `${d.deviceId}@${d.version}`)
        .sort()
        .join('\0'),
    [devices],
  )

  useEffect(() => {
    // 设备升级后版本号变化，清掉旧 unsupported 标记以便重新探测
    unsupportedRef.current.clear()
    if (!connectionOpen || connection === null) return
    const onlineIds = devicesRef.current.filter(d => d.status === 'online').map(d => d.deviceId)
    for (const id of onlineIds) void fetchForDevice(id)
  }, [connection, connectionOpen, fetchForDevice, onlineKey])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((ev: ConnectionEvent) => {
      if (ev.type === 'state' && ev.state === 'open') {
        for (const d of devicesRef.current) {
          if (d.status === 'online') scheduleFetch(d.deviceId, 80)
        }
        return
      }
      if (ev.type === 'device') {
        if (ev.device.status === 'online') {
          unsupportedRef.current.delete(ev.device.deviceId)
          scheduleFetch(ev.device.deviceId, 120)
        }
        return
      }
      if (ev.type === 'device-removed') {
        unsupportedRef.current.delete(ev.deviceId)
        setHostAgentsByDevice(current => {
          if (!(ev.deviceId in current)) return current
          const next = { ...current }
          delete next[ev.deviceId]
          return next
        })
        return
      }
      if (ev.type === 'chats-changed' || ev.type === 'task-remote-status') {
        scheduleFetch(ev.deviceId, 320)
        return
      }
      if (ev.type !== 'host-agent-event') return
      const { deviceId, hostId, event } = ev
      setHostAgentsByDevice(current => {
        const list = current[deviceId]
        if (list === undefined) {
          if (event.type === 'summary_updated') {
            return { ...current, [deviceId]: [event.summary] }
          }
          scheduleFetch(deviceId, 160)
          return current
        }
        if (event.type === 'summary_updated') {
          return { ...current, [deviceId]: upsertHostSummary(list, event.summary) }
        }
        const existing = list.find(item => item.hostId === hostId)
        if (existing === undefined) {
          scheduleFetch(deviceId, 160)
          return current
        }
        let patched: HostAgentSummary | null = null
        if (event.type === 'turn_start') {
          patched = { ...existing, turnState: 'running' }
        } else if (event.type === 'turn_end') {
          patched = { ...existing, turnState: 'idle' }
        } else if (event.type === 'error') {
          patched = {
            ...existing,
            turnState: 'error',
            previewText: compactPreview(event.message),
          }
        } else if (event.type === 'proposals_changed') {
          const pending = event.proposals.filter(p => p.status === 'pending')
          patched = {
            ...existing,
            pendingProposalsCount: pending.length,
            ...(existing.pendingDecisionsCount === 0 && pending[0] !== undefined
              ? { previewText: compactPreview(`提案：${pending[0].title}`) }
              : {}),
          }
        } else if (event.type === 'state_board') {
          const decision = event.board.pendingDecisions[0]
          const unconf = (event.board.pendingTaskConfirmations ?? []).filter(
            c => c.state === 'pending',
          )
          const firstConf = unconf[0]
          patched = {
            ...existing,
            activeTasksCount: event.board.activeTasks.length,
            pendingDecisionsCount: event.board.pendingDecisions.length,
            unconfirmedTasksCount: unconf.length,
            pendingProposalsCount: event.board.pendingProposalsCount,
            enabledCronsCount: event.board.enabledCronsCount,
            ...(decision !== undefined
              ? {
                  previewText: compactPreview(
                    `${decision.kind === 'approval' ? '待审批' : '待回答'}（${decision.taskTitle}）：${decision.command ?? decision.target ?? decision.summary}`,
                  ),
                }
              : firstConf !== undefined
                ? {
                    previewText: compactPreview(
                      `待确认（${firstConf.taskRef.title}）：${firstConf.summary}`,
                    ),
                  }
                : {}),
          }
        } else if (event.type === 'entry_appended') {
          const entry = event.entry
          const nextPreview =
            entry.kind === 'error'
              ? compactPreview(entry.message)
              : entry.kind === 'assistant' &&
                  entry.text.trim().length > 0 &&
                  existing.pendingDecisionsCount === 0 &&
                  existing.pendingProposalsCount === 0
                ? compactPreview(entry.text)
                : existing.previewText
          patched = {
            ...existing,
            lastSeq: Math.max(existing.lastSeq, entry.seq),
            updatedAt: entry.at,
            ...(nextPreview !== undefined ? { previewText: nextPreview } : {}),
          }
        }
        if (patched === null) return current
        return { ...current, [deviceId]: upsertHostSummary(list, patched) }
      })
    })
  }, [connection, scheduleFetch])

  useEffect(
    () => () => {
      for (const timer of Object.values(timersRef.current)) clearTimeout(timer)
      timersRef.current = {}
    },
    [],
  )

  const refreshDeviceHostAgents = useCallback(
    (deviceId: string): void => {
      void fetchForDevice(deviceId)
    },
    [fetchForDevice],
  )

  return { hostAgentsByDevice, refreshDeviceHostAgents }
}
