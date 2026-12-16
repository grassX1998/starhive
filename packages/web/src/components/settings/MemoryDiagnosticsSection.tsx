import type {
  DeviceSummary,
  HostAgentMemoryInspectResponse,
  HostAgentMemoryReadTopicResponse,
  MemoryInspectScope,
  MemoryScopeTarget,
  MemoryTopicOrigin,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Button } from '../../ui'

export interface MemoryDiagnosticsSectionProps {
  devices: DeviceSummary[]
  uiConnection?: UiConnection | null
  canWrite: boolean
  onToast?: (message: string) => void
}

const ORIGIN_LABELS: Record<MemoryTopicOrigin, string> = {
  explicit: '显式',
  inferred: '归纳',
  mixed: '混合',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return '尚未整理'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.round(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.round(diffHour / 24)
  return `${diffDay} 天前`
}

function scopeKey(target: MemoryScopeTarget): string {
  if (target.kind === 'global') return 'global'
  if (target.kind === 'project') return `project:${target.projectPath}`
  return `bot:${target.botId}`
}

function topicKey(target: MemoryScopeTarget, slug: string): string {
  return `${scopeKey(target)}::${slug}`
}

export function MemoryDiagnosticsSection({
  devices,
  uiConnection,
  canWrite,
  onToast,
}: MemoryDiagnosticsSectionProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const onlineDevices = useMemo(() => devices.filter(d => d.status === 'online'), [devices])
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(
    () => onlineDevices[0]?.deviceId ?? '',
  )

  useEffect(() => {
    if (onlineDevices.length === 0) {
      setSelectedDeviceId('')
      return
    }
    if (!onlineDevices.some(d => d.deviceId === selectedDeviceId)) {
      setSelectedDeviceId(onlineDevices[0]!.deviceId)
    }
  }, [onlineDevices, selectedDeviceId])

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<HostAgentMemoryInspectResponse | null>(null)
  const [openedTopics, setOpenedTopics] = useState<Record<string, HostAgentMemoryReadTopicResponse>>({})
  const [loadingTopicKey, setLoadingTopicKey] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmClearKey, setConfirmClearKey] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!uiConnection || !selectedDeviceId) return
    setLoading(true)
    setError(null)
    try {
      const res = await uiConnection.hostAgent.inspectMemory(selectedDeviceId)
      setSnapshot(res)
      setOpenedTopics({})
      setConfirmClearKey(null)
    } catch (err) {
      setError((err as Error).message || '读取记忆目录失败')
    } finally {
      setLoading(false)
    }
  }, [selectedDeviceId, uiConnection])

  useEffect(() => {
    if (!expanded) return
    void refresh()
  }, [expanded, refresh])

  const toggleTopicPreview = async (scope: MemoryInspectScope, slug: string): Promise<void> => {
    if (!uiConnection || !selectedDeviceId) return
    const key = topicKey(scope.target, slug)
    if (openedTopics[key] !== undefined) {
      setOpenedTopics(prev => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      return
    }
    setLoadingTopicKey(key)
    try {
      const detail = await uiConnection.hostAgent.readMemoryTopic(selectedDeviceId, scope.target, slug)
      setOpenedTopics(prev => ({ ...prev, [key]: detail }))
    } catch (err) {
      onToast?.(`读取主题失败：${(err as Error).message}`)
    } finally {
      setLoadingTopicKey(null)
    }
  }

  const handleDeleteTopic = async (scope: MemoryInspectScope, slug: string): Promise<void> => {
    if (!uiConnection || !selectedDeviceId || !canWrite) return
    const key = topicKey(scope.target, slug)
    setBusyKey(key)
    try {
      const res = await uiConnection.hostAgent.deleteMemoryTopic(selectedDeviceId, scope.target, slug)
      if (res.deleted) {
        onToast?.(`已将主题「${slug}」移入回收站（7 天内保留备份）`)
        await refresh()
      }
    } catch (err) {
      onToast?.(`删除主题失败：${(err as Error).message}`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleClearScope = async (scope: MemoryInspectScope): Promise<void> => {
    if (!uiConnection || !selectedDeviceId || !canWrite) return
    const key = scopeKey(scope.target)
    setBusyKey(key)
    try {
      const res = await uiConnection.hostAgent.clearMemoryScope(selectedDeviceId, scope.target)
      onToast?.(
        `已重置「${scope.label}」（移出 ${res.clearedTopics} 个主题，清理 ${res.clearedInboxFiles} 份暂存）`,
      )
      setConfirmClearKey(null)
      await refresh()
    } catch (err) {
      onToast?.(`重置作用域失败：${(err as Error).message}`)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="grp" data-testid="memory-diagnostics-section">
      <div className="gi" style={{ alignItems: 'center' }}>
        <div className="l">
          长期记忆只读浏览与重置（兜底）
          <small>
            分层记忆与后台 Dreaming 默认完全无感运行；仅在需要排查、删除单条或清空重置时展开查看。
          </small>
        </div>
        <Button
          aria-expanded={expanded}
          data-testid="memory-diagnostics-toggle"
          onClick={() => setExpanded(prev => !prev)}
        >
          <span
            style={{
              display: 'inline-flex',
              transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
              transition: 'transform 0.15s ease',
            }}
          >
            <Icon name="chev" />
          </span>
          {expanded ? '收起' : '展开查看'}
        </Button>
      </div>

      {expanded ? (
        <div style={{ padding: '12px 14px 14px', borderTop: '1px solid var(--line)' }}>
          {!uiConnection || onlineDevices.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              当前暂无在线设备连接，设备上线后可只读浏览分层记忆目录。
            </p>
          ) : (
            <>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  alignItems: 'center',
                  marginBottom: 12,
                }}
              >
                {onlineDevices.length > 1 ? (
                  <select
                    className="sel"
                    aria-label="选择记忆诊断设备"
                    value={selectedDeviceId}
                    onChange={event => setSelectedDeviceId(event.target.value)}
                  >
                    {onlineDevices.map(dev => (
                      <option key={dev.deviceId} value={dev.deviceId}>
                        {dev.hostname}
                      </option>
                    ))}
                  </select>
                ) : null}
                {snapshot !== null ? (
                  <span className="muted small" data-testid="memory-diagnostics-summary">
                    共 {formatBytes(snapshot.totalBytes)} · {snapshot.totalTopics} 个主题 · 上次整理{' '}
                    {formatRelativeTime(snapshot.lastDreamAt)}
                  </span>
                ) : null}
                <Button
                  size="sm"
                  loading={loading}
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void refresh()}
                >
                  {loading ? null : <Icon name="refresh" />}
                  刷新
                </Button>
              </div>

              {error !== null ? (
                <p className="small" style={{ color: 'var(--danger, #e5484d)', margin: '0 0 10px' }}>
                  {error}
                </p>
              ) : null}

              {snapshot !== null ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {snapshot.scopes.map(scope => {
                    const sKey = scopeKey(scope.target)
                    const ratio = Math.min(100, Math.round((scope.totalBytes / Math.max(1, scope.maxBytes)) * 100))
                    const confirming = confirmClearKey === sKey
                    const hasContent =
                      scope.topicCount > 0 || scope.coreRules.length > 0 || scope.inboxCount > 0

                    return (
                      <div
                        key={sKey}
                        data-testid={`memory-scope-${scope.target.kind}`}
                        style={{
                          border: '1px solid var(--line)',
                          borderRadius: 8,
                          padding: '10px 12px',
                          background: 'var(--bg-subtle, rgba(128,128,128,0.04))',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                          <strong style={{ fontSize: 13 }}>{scope.label}</strong>
                          <span className="muted small">
                            {formatBytes(scope.totalBytes)} / {formatBytes(scope.maxBytes)} ·{' '}
                            {scope.topicCount}/{scope.maxTopics} 主题
                            {scope.inboxCount > 0 ? ` · 待整理 ${scope.inboxCount} 条` : ''}
                          </span>
                          {canWrite && hasContent ? (
                            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                              {confirming ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="danger"
                                    loading={busyKey === sKey}
                                    data-testid={`memory-clear-confirm-${sKey}`}
                                    onClick={() => void handleClearScope(scope)}
                                  >
                                    确认重置
                                  </Button>
                                  <Button size="sm" onClick={() => setConfirmClearKey(null)}>
                                    取消
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  size="sm"
                                  data-testid={`memory-clear-${sKey}`}
                                  onClick={() => setConfirmClearKey(sKey)}
                                >
                                  重置此作用域
                                </Button>
                              )}
                            </div>
                          ) : null}
                        </div>

                        <div
                          style={{
                            height: 4,
                            borderRadius: 2,
                            background: 'var(--line)',
                            overflow: 'hidden',
                            marginBottom: 8,
                          }}
                        >
                          <div
                            style={{
                              width: `${ratio}%`,
                              height: '100%',
                              background: ratio >= 85 ? 'var(--warn, #f59e0b)' : 'var(--accent, #3b82f6)',
                            }}
                          />
                        </div>

                        {scope.coreRules.length > 0 ? (
                          <div className="muted small" style={{ marginBottom: 8 }}>
                            核心偏好：{scope.coreRules.join('；')}
                          </div>
                        ) : null}

                        {scope.topics.length === 0 ? (
                          <p className="muted small" style={{ margin: 0 }}>
                            暂无已沉淀的长期记忆主题。
                          </p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {scope.topics.map(topic => {
                              const tKey = topicKey(scope.target, topic.slug)
                              const detail = openedTopics[tKey]
                              const isLoadingTopic = loadingTopicKey === tKey
                              return (
                                <div
                                  key={topic.slug}
                                  style={{
                                    border: '1px solid var(--line)',
                                    borderRadius: 6,
                                    padding: '8px 10px',
                                    background: 'var(--bg, transparent)',
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <button
                                      type="button"
                                      data-testid={`memory-topic-toggle-${topic.slug}`}
                                      onClick={() => void toggleTopicPreview(scope, topic.slug)}
                                      style={{
                                        background: 'none',
                                        border: 'none',
                                        padding: 0,
                                        cursor: 'pointer',
                                        textAlign: 'left',
                                        color: 'inherit',
                                        flex: 1,
                                        minWidth: 0,
                                      }}
                                    >
                                      <div style={{ fontSize: 13, fontWeight: 500 }}>
                                        {topic.title}{' '}
                                        <span className="muted small">
                                          ({topic.slug} · {ORIGIN_LABELS[topic.origin]} ·{' '}
                                          {formatBytes(topic.bytes)} · {topic.updatedAt})
                                        </span>
                                      </div>
                                      {topic.summary ? (
                                        <div className="muted small" style={{ marginTop: 2 }}>
                                          {topic.summary}
                                        </div>
                                      ) : null}
                                    </button>
                                    {canWrite ? (
                                      <Button
                                        size="sm"
                                        loading={busyKey === tKey}
                                        aria-label={`删除主题 ${topic.slug}`}
                                        data-testid={`memory-topic-delete-${topic.slug}`}
                                        onClick={() => void handleDeleteTopic(scope, topic.slug)}
                                      >
                                        {busyKey === tKey ? null : <Icon name="trash" />}
                                        删除
                                      </Button>
                                    ) : null}
                                  </div>

                                  {isLoadingTopic ? (
                                    <p className="muted small" style={{ margin: '6px 0 0' }}>
                                      正在读取正文…
                                    </p>
                                  ) : detail !== undefined ? (
                                    <div
                                      data-testid={`memory-topic-body-${topic.slug}`}
                                      style={{
                                        marginTop: 8,
                                        paddingTop: 8,
                                        borderTop: '1px dashed var(--line)',
                                      }}
                                    >
                                      <div className="muted small" style={{ marginBottom: 4 }}>
                                        只读预览 · 命中 {detail.hits} 次
                                        {detail.lastReadAt
                                          ? ` · 最近读取 ${formatRelativeTime(detail.lastReadAt)}`
                                          : ''}
                                      </div>
                                      <pre
                                        style={{
                                          margin: 0,
                                          whiteSpace: 'pre-wrap',
                                          wordBreak: 'break-word',
                                          fontSize: 12,
                                          fontFamily: 'var(--mono, monospace)',
                                          maxHeight: 220,
                                          overflow: 'auto',
                                        }}
                                      >
                                        {detail.topic?.body ?? '（正文已不存在）'}
                                      </pre>
                                    </div>
                                  ) : null}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
