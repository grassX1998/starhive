import type {
  CronJob,
  CronRunRecord,
  HostAgentModelOption,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentSummary,
  HostAgentTranscriptEntry,
  HostProposal,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { UiConnection } from '../../conn/UiConnection'

export interface ActiveToolStatus {
  callId: string
  name: string
  done: boolean
  isError?: boolean
}

/** hostAgent.retry.v1：当前轮次的自动重试提示。 */
export interface HostAgentRetryStatus {
  attempt: number
  maxRetries: number
  message: string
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

function isUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('PROTOCOL_UNSUPPORTED') || msg.includes('hostAgent.v1')
}

export interface UseHostAgentSessionOptions {
  enabled: boolean
  connection: UiConnection | null
  deviceId: string
  scope: HostAgentScope
  onToast: (message: string) => void
}

export function useHostAgentSession(options: UseHostAgentSessionOptions) {
  const { enabled, connection, deviceId, scope, onToast } = options
  const scopeKey = scopeKeyOf(deviceId, scope)

  const [summary, setSummary] = useState<HostAgentSummary | null>(null)
  const [board, setBoard] = useState<HostAgentStateBoard | null>(null)
  const [models, setModels] = useState<HostAgentModelOption[]>([])
  const [entries, setEntries] = useState<HostAgentTranscriptEntry[]>([])
  const [proposals, setProposals] = useState<HostProposal[]>([])
  const [crons, setCrons] = useState<CronJob[]>([])
  const [recentRuns, setRecentRuns] = useState<CronRunRecord[]>([])
  const [memoryDraft, setMemoryDraft] = useState('')
  const [streamingText, setStreamingText] = useState('')
  const [retryStatus, setRetryStatus] = useState<HostAgentRetryStatus | null>(null)
  const [liveTools, setLiveTools] = useState<ActiveToolStatus[]>([])
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)

  const loadSeqRef = useRef(0)
  const busyCountRef = useRef(0)
  const metaLoadedKeyRef = useRef<string | null>(null)
  const activeKeyRef = useRef(scopeKey)
  const hostIdRef = useRef<string | null>(null)
  const scopeRef = useRef(scope)
  activeKeyRef.current = scopeKey
  hostIdRef.current = summary?.hostId ?? null
  scopeRef.current = scope

  // 切换设备或项目作用域时立刻清空上一作用域现场，防止串台闪烁
  useEffect(() => {
    metaLoadedKeyRef.current = null
    setSummary(null)
    setBoard(null)
    setEntries([])
    setProposals([])
    setCrons([])
    setRecentRuns([])
    setMemoryDraft('')
    setStreamingText('')
    setRetryStatus(null)
    setLiveTools([])
    setErrorMsg(null)
    setUnsupported(false)
  }, [scopeKey])

  const reloadAll = useCallback(
    async (opts: { clearStream?: boolean; fetchMeta?: boolean } = {}) => {
      if (!enabled || !connection?.hostAgent || !deviceId) return
      const reqSeq = ++loadSeqRef.current
      const reqScope = scopeRef.current
      const reqKey = scopeKeyOf(deviceId, reqScope)
      const needMeta = opts.fetchMeta === true || metaLoadedKeyRef.current !== reqKey
      setLoading(true)
      setErrorMsg(null)
      try {
        const [subRes, getRes, propRes, cronRes] = await Promise.all([
          connection.hostAgent.subscribe(deviceId, reqScope),
          needMeta ? connection.hostAgent.get(deviceId, reqScope) : Promise.resolve(null),
          connection.hostAgent.listProposals(deviceId, reqScope),
          connection.hostAgent.listCrons(deviceId, reqScope),
        ])
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        setUnsupported(false)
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
        if (isUnsupportedError(err)) {
          setUnsupported(true)
          setErrorMsg(null)
        } else {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (loadSeqRef.current === reqSeq && activeKeyRef.current === reqKey) {
          setLoading(false)
        }
      }
    },
    [enabled, connection, deviceId, scopeKey],
  )

  useEffect(() => {
    void reloadAll({ clearStream: true })
  }, [reloadAll])

  // 订阅实时事件 + WS 重连自动补拉
  useEffect(() => {
    if (!enabled || !connection?.hostAgent || !deviceId) return
    return connection.subscribe(ev => {
      if (ev.type === 'state' && ev.state === 'open') {
        void reloadAll()
        return
      }
      if (ev.type !== 'host-agent-event') return
      if (ev.deviceId !== deviceId) return
      const matches =
        hostIdRef.current !== null
          ? ev.hostId === hostIdRef.current
          : sameScope(ev.scope, scopeRef.current)
      if (!matches) return
      const payload = ev.event
      switch (payload.type) {
        case 'turn_start':
          setSummary(prev => (prev ? { ...prev, turnState: 'running' } : prev))
          setStreamingText('')
          setRetryStatus(null)
          setLiveTools([])
          break
        case 'text_delta':
          setStreamingText(prev => prev + payload.delta)
          setRetryStatus(null)
          break
        case 'tool_start':
          setLiveTools(prev => [...prev, { callId: payload.callId, name: payload.name, done: false }])
          setRetryStatus(null)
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
            setRetryStatus(null)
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
          setRetryStatus(null)
          setLiveTools([])
          break
        case 'error':
          setErrorMsg(payload.message)
          setRetryStatus(null)
          break
        case 'turn_retrying':
          setRetryStatus({
            attempt: payload.attempt,
            maxRetries: payload.maxRetries,
            message: payload.message,
          })
          // 失败尝试已推送的半截流式文本需从尾部丢弃，避免重试后内容重复。
          setStreamingText(prev =>
            payload.discardChars > 0
              ? prev.slice(0, Math.max(0, prev.length - payload.discardChars))
              : prev,
          )
          break
      }
    })
  }, [enabled, connection, deviceId, scopeKey, reloadAll])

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
    retryStatus,
    liveTools,
    loading,
    busyAction,
    errorMsg,
    unsupported,
    reloadAll,
    runAction,
  }
}
