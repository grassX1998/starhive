import type { ChatSummary, DeviceSummary, Project } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { chatOwnerProject } from '../../state/projects'
import { keyForProject } from '../../state/workspaceState'

export interface UseChatColumnListParams {
  deviceId: string
  projectPath: string
  device: DeviceSummary | undefined
  projects: readonly Project[]
  connection: UiConnection | null
  ready: boolean
  knownChats?: readonly ChatSummary[]
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  onNotice: (message: string) => void
  onChatListChanged?: (deviceId: string) => void
}

export interface UseChatColumnListResult {
  chats: ChatSummary[]
  loaded: boolean
  listVersion: number
  managedByDeviceCache: boolean
  refreshList: () => Promise<void>
  addOptimisticChat: (chat: ChatSummary) => void
  updateRemoteStatus: (chatId: string, status: ChatSummary['remoteStatus']) => void
}

/**
 * 项目对话列的列表状态源：
 * - 当外层已提供设备级 `useDeviceChats` 缓存（`loadedChatDevices !== undefined`）时直接复用缓存，
 *   消除 `chats-changed` 时每个挂载项目重复 20 页拉取全设备对话的风暴；
 * - 独立挂载（如单测或无外层缓存）时回退到本地防抖拉取（最多 10 页）。
 */
export function useChatColumnList(params: UseChatColumnListParams): UseChatColumnListResult {
  const {
    deviceId,
    projectPath,
    device,
    projects,
    connection,
    ready,
    knownChats,
    allDeviceChats,
    loadedChatDevices,
    onNotice,
    onChatListChanged,
  } = params

  const [localChats, setLocalChats] = useState<ChatSummary[]>([])
  const [localLoaded, setLocalLoaded] = useState(false)
  const [listVersion, setListVersion] = useState(0)
  const [optimisticChats, setOptimisticChats] = useState<ChatSummary[]>([])
  const [remoteStatusOverrides, setRemoteStatusOverrides] = useState<
    Record<string, ChatSummary['remoteStatus']>
  >({})

  const listGen = useRef(0)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevDeviceStatusRef = useRef<DeviceSummary['status'] | undefined>(device?.status)
  const onNoticeRef = useRef(onNotice)
  onNoticeRef.current = onNotice
  const onChatListChangedRef = useRef(onChatListChanged)
  onChatListChangedRef.current = onChatListChanged

  const managedByDeviceCache = loadedChatDevices !== undefined

  useEffect(() => {
    prevDeviceStatusRef.current = device?.status
  }, [device?.status])

  const belongsToProject = useCallback(
    (chat: ChatSummary): boolean => {
      const owner = chatOwnerProject(projects, deviceId, chat, device?.home)
      if (owner === undefined) return false
      return keyForProject(owner) === keyForProject({ deviceId, path: projectPath })
    },
    [projects, deviceId, device?.home, projectPath],
  )

  const cachedProjectChats = useMemo<ChatSummary[]>(() => {
    if (!managedByDeviceCache) return []
    const base =
      knownChats !== undefined
        ? [...knownChats]
        : (allDeviceChats?.[deviceId] ?? []).filter(belongsToProject)
    const byId = new Map<string, ChatSummary>()
    for (const chat of base) {
      const remoteOverride = remoteStatusOverrides[chat.chatId]
      byId.set(
        chat.chatId,
        remoteOverride !== undefined ? { ...chat, remoteStatus: remoteOverride } : chat,
      )
    }
    for (const opt of optimisticChats) {
      if (!byId.has(opt.chatId)) byId.set(opt.chatId, opt)
    }
    return [...byId.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }, [
    allDeviceChats,
    belongsToProject,
    deviceId,
    knownChats,
    managedByDeviceCache,
    optimisticChats,
    remoteStatusOverrides,
  ])

  useEffect(() => {
    if (!managedByDeviceCache) return
    setListVersion(version => version + 1)
    if (optimisticChats.length > 0 && knownChats !== undefined) {
      const knownIds = new Set(knownChats.map(c => c.chatId))
      setOptimisticChats(current => {
        const next = current.filter(c => !knownIds.has(c.chatId))
        return next.length === current.length ? current : next
      })
    }
  }, [allDeviceChats, knownChats, managedByDeviceCache, optimisticChats.length])

  const refreshList = useCallback(async (): Promise<void> => {
    if (managedByDeviceCache) {
      onChatListChangedRef.current?.(deviceId)
      return
    }
    if (connection === null || !ready) return
    const gen = ++listGen.current
    try {
      const all: ChatSummary[] = []
      let cursor: string | undefined
      for (let page = 0; page < 10; page += 1) {
        const result = await connection.listChats(deviceId, {
          includeClosed: true,
          includeArchived: true,
          ...(cursor === undefined ? {} : { cursor }),
        })
        all.push(...result.chats)
        cursor = result.nextCursor
        if (cursor === undefined) break
      }
      if (listGen.current !== gen) return
      setLocalChats(
        all.filter(belongsToProject).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      )
      setListVersion(version => version + 1)
      setLocalLoaded(true)
    } catch {
      if (listGen.current !== gen) return
      setLocalLoaded(true)
      onNoticeRef.current(CHAT_UI.listFailed)
    }
  }, [belongsToProject, connection, deviceId, managedByDeviceCache, ready])

  const scheduleLocalRefresh = useCallback((): void => {
    if (managedByDeviceCache) return
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      void refreshList()
    }, 120)
  }, [managedByDeviceCache, refreshList])

  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    },
    [],
  )

  useEffect(() => {
    if (managedByDeviceCache) return
    if (!ready) {
      setLocalLoaded(false)
      return
    }
    void refreshList()
  }, [managedByDeviceCache, ready, refreshList])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((event: ConnectionEvent) => {
      if (event.type === 'chats-changed' && event.deviceId === deviceId) {
        if (!managedByDeviceCache) scheduleLocalRefresh()
      }
      if (event.type === 'task-remote-status' && event.deviceId === deviceId) {
        if (managedByDeviceCache) {
          setRemoteStatusOverrides(current => ({ ...current, [event.chatId]: event.status }))
        } else {
          setLocalChats(current =>
            current.map(item =>
              item.chatId === event.chatId ? { ...item, remoteStatus: event.status } : item,
            ),
          )
        }
      }
      if (event.type === 'device' && event.device.deviceId === deviceId) {
        const prev = prevDeviceStatusRef.current
        prevDeviceStatusRef.current = event.device.status
        if (!managedByDeviceCache && prev !== 'online' && event.device.status === 'online') {
          scheduleLocalRefresh()
        }
      }
      if (event.type === 'device-removed' && event.deviceId === deviceId) {
        prevDeviceStatusRef.current = undefined
      }
    })
  }, [connection, deviceId, managedByDeviceCache, scheduleLocalRefresh])

  const addOptimisticChat = useCallback(
    (chat: ChatSummary): void => {
      if (managedByDeviceCache) {
        setOptimisticChats(current =>
          current.some(item => item.chatId === chat.chatId) ? current : [chat, ...current],
        )
      } else {
        setLocalChats(current =>
          current.some(item => item.chatId === chat.chatId) ? current : [chat, ...current],
        )
      }
    },
    [managedByDeviceCache],
  )

  const updateRemoteStatus = useCallback(
    (chatId: string, status: ChatSummary['remoteStatus']): void => {
      if (managedByDeviceCache) {
        setRemoteStatusOverrides(current => ({ ...current, [chatId]: status }))
      } else {
        setLocalChats(current =>
          current.map(item => (item.chatId === chatId ? { ...item, remoteStatus: status } : item)),
        )
      }
    },
    [managedByDeviceCache],
  )

  const chats = managedByDeviceCache ? cachedProjectChats : localChats
  const loaded = managedByDeviceCache ? ready && loadedChatDevices.has(deviceId) : localLoaded

  return {
    chats,
    loaded,
    listVersion,
    managedByDeviceCache,
    refreshList,
    addOptimisticChat,
    updateRemoteStatus,
  }
}
