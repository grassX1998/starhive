import type {
  CronJob,
  CronRunRecord,
  DeviceSummary,
  HostAgentModelOption,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentSummary,
  HostAgentTranscriptEntry,
  HostProposal,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { UiConnection } from '../../conn/UiConnection'

export interface ActiveToolStatus {
  callId: string
  name: string
  done: boolean
  isError?: boolean
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function sameScope(a: HostAgentScope, b: HostAgentScope): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'device') return true
  return (
    normalizePath(a.projectPath) ===
    normalizePath((b as { kind: 'project'; projectPath: string }).projectPath)
  )
}

function scopeKeyOf(deviceId: string, scope: HostAgentScope): string {
  return scope.kind === 'device'
    ? `${deviceId}::device`
    : `${deviceId}::project::${normalizePath(scope.projectPath)}`
}

function mergeEntriesBySeq(
  prev: readonly HostAgentTranscriptEntry[],
  incoming: readonly HostAgentTranscriptEntry[],
): HostAgentTranscriptEntry[] {
  if (prev.length === 0) return [...incoming].sort((a, b) => a.seq - b.seq)
  const bySeq = new Map<number, HostAgentTranscriptEntry>()
  for (const item of prev) bySeq.set(item.seq, item)
  for (const item of incoming) bySeq.set(item.seq, item)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export interface UseHostAgentDrawerOptions {
  open: boolean
  connection: UiConnection | null
  devices: readonly DeviceSummary[]
  initialDeviceId?: string
  initialProjectPath?: string
  onToast: (message: string) => void
}

export function useHostAgentDrawer(options: UseHostAgentDrawerOptions) {
  const { open, connection, devices, initialDeviceId, initialProjectPath, onToast } = options
  const onlineDevices = useMemo(() => devices.filter(d => d.status === 'online'), [devices])

  const [deviceId, setDeviceId] = useState<string>(
    () => initialDeviceId ?? onlineDevices[0]?.deviceId ?? '',
  )
  const [scope, setScope] = useState<HostAgentScope>(() =>
    initialProjectPath ? { kind: 'project', projectPath: initialProjectPath } : { kind: 'device' },
  )
  const [summary, setSummary] = useState<HostAgentSummary | null>(null)
  const [board, setBoard] = useState<HostAgentStateBoard | null>(null)
  const [models, setModels] = useState<HostAgentModelOption[]>([])
  const [entries, setEntries] = useState<HostAgentTranscriptEntry[]>([])
  const [proposals, setProposals] = useState<HostProposal[]>([])
  const [crons, setCrons] = useState<CronJob[]>([])
  const [recentRuns, setRecentRuns] = useState<CronRunRecord[]>([])
  const [memoryDraft, setMemoryDraft] = useState('')
  const [streamingText, setStreamingText] = useState('')
  const [liveTools, setLiveTools] = useState<ActiveToolStatus[]>([])
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const wasOpenRef = useRef(false)
  const loadSeqRef = useRef(0)
  const busyCountRef = useRef(0)
  const metaLoadedKeyRef = useRef<string | null>(null)
  const activeKeyRef = useRef(scopeKeyOf(deviceId, scope))
  const hostIdRef = useRef<string | null>(null)
  activeKeyRef.current = scopeKeyOf(deviceId, scope)
  hostIdRef.current = summary?.hostId ?? null

  // 仅在抽屉从关闭变为打开的瞬间同步初始设备/项目，避免覆盖用户手动切换
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened) return
    if (initialDeviceId) {
      setDeviceId(initialDeviceId)
    } else if (onlineDevices[0]) {
      setDeviceId(prev => prev || onlineDevices[0]!.deviceId)
    }
    if (initialProjectPath) {
      setScope({ kind: 'project', projectPath: initialProjectPath })
    }
  }, [open, initialDeviceId, initialProjectPath, onlineDevices])

  // 若尚未选中任何设备，待首台在线设备出现时自动兜底（绝不覆盖已有选择）
  useEffect(() => {
    if (!open || deviceId || !onlineDevices[0]) return
    setDeviceId(onlineDevices[0].deviceId)
  }, [open, deviceId, onlineDevices])

  const resetViewState = useCallback(() => {
    metaLoadedKeyRef.current = null
    setSummary(null)
    setBoard(null)
    setEntries([])
    setProposals([])
    setCrons([])
    setRecentRuns([])
    setMemoryDraft('')
    setStreamingText('')
    setLiveTools([])
    setErrorMsg(null)
  }, [])

  const selectDevice = useCallback(
    (nextDeviceId: string) => {
      setDeviceId(nextDeviceId)
      setScope({ kind: 'device' })
      resetViewState()
    },
    [resetViewState],
  )

  const selectScope = useCallback(
    (nextScope: HostAgentScope) => {
      setScope(nextScope)
      resetViewState()
    },
    [resetViewState],
  )

  const reloadAll = useCallback(
    async (opts: { clearStream?: boolean; fetchMeta?: boolean } = {}) => {
      if (!open || !connection || !deviceId) return
      const reqSeq = ++loadSeqRef.current
      const reqKey = scopeKeyOf(deviceId, scope)
      const needMeta = opts.fetchMeta === true || metaLoadedKeyRef.current !== reqKey
      setLoading(true)
      setErrorMsg(null)
      try {
        const [subRes, getRes, propRes, cronRes] = await Promise.all([
          connection.hostAgent.subscribe(deviceId, scope),
          needMeta ? connection.hostAgent.get(deviceId, scope) : Promise.resolve(null),
          connection.hostAgent.listProposals(deviceId, scope),
          connection.hostAgent.listCrons(deviceId, scope),
        ])
        // 代次与作用域双校验，彻底消除慢节点回包串台
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        setSummary(subRes.summary)
        setBoard(subRes.board)
        if (getRes !== null) {
          setModels(getRes.models)
          setMemoryDraft(getRes.memory)
          metaLoadedKeyRef.current = reqKey
        }
        setEntries(prev => mergeEntriesBySeq(prev, subRes.entries))
        setProposals(propRes.proposals)
        setCrons(cronRes.jobs)
        setRecentRuns(cronRes.recentRuns)
        if (opts.clearStream) {
          setStreamingText('')
          setLiveTools([])
        }
      } catch (err) {
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        if (loadSeqRef.current === reqSeq && activeKeyRef.current === reqKey) {
          setLoading(false)
        }
      }
    },
    [open, connection, deviceId, scope],
  )

  useEffect(() => {
    void reloadAll({ clearStream: true })
  }, [reloadAll])

  // 订阅实时事件 + WS 重连自动补拉
  useEffect(() => {
    if (!open || !connection || !deviceId) return
    return connection.subscribe(ev => {
      if (ev.type === 'state' && ev.state === 'open') {
        void reloadAll()
        return
      }
      if (ev.type !== 'host-agent-event') return
      if (ev.deviceId !== deviceId) return
      const matches =
        hostIdRef.current !== null ? ev.hostId === hostIdRef.current : sameScope(ev.scope, scope)
      if (!matches) return
      const payload = ev.event
      switch (payload.type) {
        case 'turn_start':
          setSummary(prev => (prev ? { ...prev, turnState: 'running' } : prev))
          setStreamingText('')
          setLiveTools([])
          break
        case 'text_delta':
          setStreamingText(prev => prev + payload.delta)
          break
        case 'tool_start':
          setLiveTools(prev => [...prev, { callId: payload.callId, name: payload.name, done: false }])
          break
        case 'tool_end':
          setLiveTools(prev =>
            prev.map(t =>
              t.callId === payload.callId
                ? { ...t, done: true, ...(payload.isError ? { isError: true } : {}) }
                : t,
            ),
          )
          break
        case 'entry_appended':
          setEntries(prev => mergeEntriesBySeq(prev, [payload.entry]))
          if (payload.entry.kind === 'assistant' || payload.entry.kind === 'error') {
            setStreamingText('')
            setLiveTools([])
          }
          break
        case 'state_board':
          setBoard(payload.board)
          break
        case 'summary_updated':
          setSummary(payload.summary)
          break
        case 'proposals_changed':
          setProposals(payload.proposals)
          break
        case 'crons_changed':
          setCrons(payload.jobs)
          break
        case 'turn_end':
          setSummary(prev => (prev ? { ...prev, turnState: 'idle' } : prev))
          setStreamingText('')
          setLiveTools([])
          break
        case 'error':
          setErrorMsg(payload.message)
          break
      }
    })
  }, [open, connection, deviceId, scope, reloadAll])

  /** 统一受控异步动作执行器：捕获所有异常、防串台写回并引用计数管理 busy 状态。 */
  const runAction = useCallback(
    async (
      fn: (isStillCurrent: () => boolean) => Promise<void>,
      successToast?: string,
    ): Promise<boolean> => {
      const originKey = activeKeyRef.current
      const isStillCurrent = (): boolean => activeKeyRef.current === originKey
      busyCountRef.current += 1
      setBusyAction(true)
      setErrorMsg(null)
      try {
        await fn(isStillCurrent)
        if (successToast && isStillCurrent()) onToast(successToast)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isStillCurrent()) {
          setErrorMsg(msg)
          onToast(`操作失败：${msg}`)
        }
        return false
      } finally {
        busyCountRef.current = Math.max(0, busyCountRef.current - 1)
        setBusyAction(busyCountRef.current > 0)
      }
    },
    [onToast],
  )

  return {
    deviceId,
    scope,
    summary,
    setSummary,
    board,
    models,
    entries,
    proposals,
    crons,
    recentRuns,
    memoryDraft,
    setMemoryDraft,
    streamingText,
    liveTools,
    loading,
    busyAction,
    errorMsg,
    setErrorMsg,
    selectDevice,
    selectScope,
    reloadAll,
    runAction,
  }
}
