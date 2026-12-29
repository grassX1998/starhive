import type { ChatSummary, DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getPersistentCache } from '../cache'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { deviceCapAvailable } from '../copy'
import { chatOwnerProject, type ProjectRef } from '../state/projects'
import { keyForProject } from '../state/workspaceState'

function sortChats(chats: readonly ChatSummary[]): ChatSummary[] {
  return [...chats].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

function upsertSummary(list: readonly ChatSummary[], next: ChatSummary): ChatSummary[] {
  if (next.archived === true) return list.filter(item => item.chatId !== next.chatId)
  const exists = list.some(item => item.chatId === next.chatId)
  const merged = exists
    ? list.map(item => (item.chatId === next.chatId ? next : item))
    : [next, ...list]
  return sortChats(merged)
}

/**
 * 设备级未归档会话缓存：
 * - 设备在线且支持 chat 时自动拉取未归档列表（含已结束但未归档的会话）；
 * - 监听 `chats-changed` / `device` 防抖刷新，并对活跃订阅的 `chat-event` / `chat-subscribed` 做 0 延迟状态回写；
 * - 按 `projectForCwd` 归类到各个项目键，驱动左侧栏第三层 Session 列表与折叠态项目状态点。
 */
export function useDeviceChats(options: {
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
  projects: readonly ProjectRef[]
}): {
  chatsByDevice: Record<string, ChatSummary[]>
  projectChatsByKey: Record<string, ChatSummary[]>
  /** 已拉取完整未归档对话列表的在线设备集合（用于区分「子任务已归档」与「设备离线/未加载」）。 */
  loadedChatDevices: ReadonlySet<string>
  refreshDeviceChats: (deviceId: string) => void
  upsertChat: (deviceId: string, summary: ChatSummary) => void
  removeChat: (deviceId: string, chatId: string) => void
  reportChatTasks: (
    deviceId: string,
    chatId: string,
    runningSubagents: number,
    runningBgTasks: number,
  ) => void
} {
  const { connection, connectionOpen, devices, projects } = options
  const [chatsByDevice, setChatsByDevice] = useState<Record<string, ChatSummary[]>>({})
  const [loadedChatDevices, setLoadedChatDevices] = useState<ReadonlySet<string>>(() => new Set())
  const gensRef = useRef<Record<string, number>>({})
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const devicesRef = useRef(devices)
  devicesRef.current = devices
  const prevDeviceStatusRef = useRef<Map<string, DeviceSummary['status']>>(new Map())
  const hydratedDevicesRef = useRef<Set<string>>(new Set())

  // 冷启动从 IDB deviceChatsIndex 秒开各设备会话索引，避免阻塞等待 10 页全量翻页
  useEffect(() => {
    if (!getPersistentCache().isAvailable() || devices.length === 0) return
    let cancelled = false
    const toHydrate = devices
      .map(d => d.deviceId)
      .filter(id => !hydratedDevicesRef.current.has(id))
    if (toHydrate.length === 0) return
    for (const id of toHydrate) hydratedDevicesRef.current.add(id)
    void Promise.all(
      toHydrate.map(async deviceId => {
        const index = await getPersistentCache().readDeviceChatsIndex(deviceId)
        return index !== null ? ([deviceId, index.chats] as const) : null
      }),
    ).then(results => {
      if (cancelled) return
      setChatsByDevice(current => {
        let changed = false
        const next = { ...current }
        for (const pair of results) {
          if (pair === null) continue
          const [deviceId, cachedChats] = pair
          if ((next[deviceId]?.length ?? 0) === 0 && cachedChats.length > 0) {
            next[deviceId] = cachedChats
            changed = true
          }
        }
        return changed ? next : current
      })
    })
    return () => {
      cancelled = true
    }
  }, [devices])

  useEffect(() => {
    const map = prevDeviceStatusRef.current
    const activeIds = new Set<string>()
    for (const device of devices) {
      activeIds.add(device.deviceId)
      map.set(device.deviceId, device.status)
    }
    for (const id of map.keys()) {
      if (!activeIds.has(id)) map.delete(id)
    }
  }, [devices])

  const fetchDeviceChats = useCallback(
    async (deviceId: string): Promise<void> => {
      if (connection === null || !connectionOpen) return
      const device = devicesRef.current.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online' || !deviceCapAvailable(device, 'chat')) {
        return
      }
      const gen = (gensRef.current[deviceId] ?? 0) + 1
      gensRef.current[deviceId] = gen
      try {
        const all: ChatSummary[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page += 1) {
          const result = await connection.listChats(deviceId, {
            includeClosed: true,
            ...(cursor === undefined ? {} : { cursor }),
          })
          all.push(...result.chats)
          cursor = result.nextCursor
          if (cursor === undefined) break
        }
        if (gensRef.current[deviceId] !== gen) return
        const complete = cursor === undefined
        const activeOnly = sortChats(all.filter(chat => chat.archived !== true))
        setLoadedChatDevices(current => {
          const has = current.has(deviceId)
          if (complete && has) return current
          if (!complete && !has) return current
          const next = new Set(current)
          if (complete) next.add(deviceId)
          else next.delete(deviceId)
          return next
        })
        setChatsByDevice(current => {
          const prevList = current[deviceId]
          if (prevList === undefined || prevList.length === 0) {
            getPersistentCache().scheduleWriteDeviceChatsIndex(deviceId, activeOnly)
            return { ...current, [deviceId]: activeOnly }
          }
          const prevById = new Map(prevList.map(item => [item.chatId, item]))
          const merged = activeOnly.map(fresh => {
            const existing = prevById.get(fresh.chatId)
            if (existing === undefined || existing.lastSeq <= fresh.lastSeq) return fresh
            return {
              ...fresh,
              turnState: existing.turnState,
              pendingApprovals: existing.pendingApprovals,
              lastSeq: existing.lastSeq,
              ...(existing.runningSubagents !== undefined
                ? { runningSubagents: existing.runningSubagents }
                : {}),
              ...(existing.runningBgTasks !== undefined
                ? { runningBgTasks: existing.runningBgTasks }
                : {}),
            }
          })
          getPersistentCache().scheduleWriteDeviceChatsIndex(deviceId, merged)
          return { ...current, [deviceId]: merged }
        })
      } catch {
        // 静默容错；单项目 ChatColumn 仍有独立提示。
      }
    },
    [connection, connectionOpen],
  )

  const scheduleFetch = useCallback(
    (deviceId: string): void => {
      const existing = timersRef.current[deviceId]
      if (existing !== undefined) clearTimeout(existing)
      timersRef.current[deviceId] = setTimeout(() => {
        delete timersRef.current[deviceId]
        void fetchDeviceChats(deviceId)
      }, 120)
    },
    [fetchDeviceChats],
  )

  const onlineChatDeviceKey = useMemo(
    () =>
      devices
        .filter(device => device.status === 'online' && deviceCapAvailable(device, 'chat'))
        .map(device => device.deviceId)
        .sort()
        .join('\0'),
    [devices],
  )

  useEffect(() => {
    if (!connectionOpen || connection === null) {
      setLoadedChatDevices(current => (current.size === 0 ? current : new Set()))
      return
    }
    const ids = onlineChatDeviceKey === '' ? [] : onlineChatDeviceKey.split('\0')
    for (const id of ids) void fetchDeviceChats(id)
  }, [connection, connectionOpen, fetchDeviceChats, onlineChatDeviceKey])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((event: ConnectionEvent) => {
      if (event.type === 'chats-changed') {
        scheduleFetch(event.deviceId)
        return
      }
      if (event.type === 'device') {
        const prev =
          prevDeviceStatusRef.current.get(event.device.deviceId) ??
          devicesRef.current.find(device => device.deviceId === event.device.deviceId)?.status
        prevDeviceStatusRef.current.set(event.device.deviceId, event.device.status)
        if (event.device.status !== 'online') {
          setLoadedChatDevices(current => {
            if (!current.has(event.device.deviceId)) return current
            const next = new Set(current)
            next.delete(event.device.deviceId)
            return next
          })
        } else if (prev !== 'online') {
          scheduleFetch(event.device.deviceId)
        }
        return
      }
      if (event.type === 'device-removed') {
        prevDeviceStatusRef.current.delete(event.deviceId)
        setLoadedChatDevices(current => {
          if (!current.has(event.deviceId)) return current
          const next = new Set(current)
          next.delete(event.deviceId)
          return next
        })
        return
      }
      if (event.type === 'chat-subscribed') {
        const syncedSummary: ChatSummary =
          event.replayTo > event.summary.lastSeq
            ? { ...event.summary, lastSeq: event.replayTo }
            : event.summary
        setChatsByDevice(current => ({
          ...current,
          [event.deviceId]: upsertSummary(current[event.deviceId] ?? [], syncedSummary),
        }))
        return
      }
      if (event.type === 'task-remote-status') {
        setChatsByDevice(current => {
          const list = current[event.deviceId]
          if (list === undefined) return current
          let changed = false
          const next = list.map(chat => {
            if (chat.chatId !== event.chatId) return chat
            changed = true
            return { ...chat, remoteStatus: event.status }
          })
          return changed ? { ...current, [event.deviceId]: next } : current
        })
        return
      }
      if (event.type === 'chat-event') {
        const inner = event.event
        if (
          inner.type !== 'turn_state' &&
          inner.type !== 'approval_req' &&
          inner.type !== 'approval_res' &&
          inner.type !== 'question_req' &&
          inner.type !== 'question_res'
        ) {
          return
        }
        setChatsByDevice(current => {
          const list = current[event.deviceId]
          if (list === undefined) return current
          let changed = false
          const next = list.map(chat => {
            if (chat.chatId !== event.chatId) return chat
            // 回放事件（seq <= summary.lastSeq）已包含在 chat.list / chat.subscribe 摘要中，
            // 不可再次累加 pendingApprovals 或用旧轮次 turn_state 覆写当前状态。
            if (event.seq <= chat.lastSeq) return chat
            if (inner.type === 'turn_state') {
              changed = true
              return { ...chat, turnState: inner.state, lastSeq: event.seq }
            }
            if (inner.type === 'approval_req' || inner.type === 'question_req') {
              changed = true
              return {
                ...chat,
                pendingApprovals: chat.pendingApprovals + 1,
                lastSeq: event.seq,
              }
            }
            if (inner.type === 'approval_res' || inner.type === 'question_res') {
              const count = Math.max(0, chat.pendingApprovals - 1)
              changed = true
              return { ...chat, pendingApprovals: count, lastSeq: event.seq }
            }
            return chat
          })
          return changed ? { ...current, [event.deviceId]: next } : current
        })
      }
    })
  }, [connection, scheduleFetch])

  useEffect(
    () => () => {
      for (const timer of Object.values(timersRef.current)) clearTimeout(timer)
      timersRef.current = {}
    },
    [],
  )

  const projectChatsByKey = useMemo(() => {
    const result: Record<string, ChatSummary[]> = {}
    const deviceHome = new Map(devices.map(device => [device.deviceId, device.home]))
    for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
      const home = deviceHome.get(deviceId)
      for (const chat of chats) {
        if (chat.archived === true) continue
        const owner = chatOwnerProject(projects, deviceId, chat, home)
        if (owner === undefined) continue
        const key = keyForProject(owner)
        const bucket = result[key]
        if (bucket === undefined) result[key] = [chat]
        else bucket.push(chat)
      }
    }
    return result
  }, [chatsByDevice, devices, projects])

  const refreshDeviceChats = useCallback(
    (deviceId: string): void => {
      void fetchDeviceChats(deviceId)
    },
    [fetchDeviceChats],
  )

  const upsertChat = useCallback((deviceId: string, summary: ChatSummary): void => {
    setChatsByDevice(current => ({
      ...current,
      [deviceId]: upsertSummary(current[deviceId] ?? [], summary),
    }))
  }, [])

  const removeChat = useCallback((deviceId: string, chatId: string): void => {
    setChatsByDevice(current => {
      const list = current[deviceId]
      if (list === undefined) return current
      const next = list.filter(item => item.chatId !== chatId)
      return next.length === list.length ? current : { ...current, [deviceId]: next }
    })
  }, [])

  const reportChatTasks = useCallback(
    (deviceId: string, chatId: string, runningSubagents: number, runningBgTasks: number): void => {
      setChatsByDevice(current => {
        const list = current[deviceId]
        if (list === undefined) return current
        let changed = false
        const next = list.map(chat => {
          if (chat.chatId !== chatId) return chat
          const nextSub = runningSubagents > 0 ? runningSubagents : undefined
          const nextBg = runningBgTasks > 0 ? runningBgTasks : undefined
          if (chat.runningSubagents === nextSub && chat.runningBgTasks === nextBg) return chat
          changed = true
          const updated: ChatSummary = { ...chat }
          if (nextSub === undefined) delete updated.runningSubagents
          else updated.runningSubagents = nextSub
          if (nextBg === undefined) delete updated.runningBgTasks
          else updated.runningBgTasks = nextBg
          return updated
        })
        return changed ? { ...current, [deviceId]: next } : current
      })
    },
    [],
  )

  return {
    chatsByDevice,
    projectChatsByKey,
    loadedChatDevices,
    refreshDeviceChats,
    upsertChat,
    removeChat,
    reportChatTasks,
  }
}
