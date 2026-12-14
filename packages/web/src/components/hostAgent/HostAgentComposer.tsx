import type {
  HostAgentCompressionStats,
  HostAgentDelivery,
  HostAgentModelOption,
  HostAgentModelSelection,
  HostAgentQueueItem,
  HostAgentReplyContext,
  HostAgentTaskDigest,
  HostAgentTaskRef,
  HostAgentUsage,
} from '@starhive/protocol'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import { basename, CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import { Button } from '../../ui'
import { imagesFromClipboard, type PendingChatImage } from '../chat/chatImages'
import { ComposerAttachments } from '../chat/ComposerAttachments'
import { ComposerQueueBar } from '../chat/ComposerQueueBar'
import { MOD, newClientMessageId } from '../chat/composerUtils'
import { formatTokenCount } from '../chat/formatTokens'
import { useAutoResizeTextarea } from '../chat/useAutoResizeTextarea'
import styles from './HostAgentView.module.css'

export interface HostAgentComposerProps {
  scopeKind: 'device' | 'project'
  online: boolean
  ready: boolean
  unsupported: boolean
  isRunning: boolean
  aborting?: boolean
  actionDisabled: boolean
  /** 设备是否支持 hostAgent.queue.v1（subscribe 响应带 queue 字段）。 */
  queueSupported?: boolean
  queue?: readonly HostAgentQueueItem[]
  draftText: string
  textareaRef: RefObject<HTMLTextAreaElement>
  images: readonly PendingChatImage[]
  uploadingImages: boolean
  readyImageCount: number
  models: readonly HostAgentModelOption[]
  modelSelection: HostAgentModelSelection | undefined
  resolvedModel: string | undefined
  resolvedProviderId: string | undefined
  compression: HostAgentCompressionStats | undefined
  lastUsage: HostAgentUsage | undefined
  replyTo?: HostAgentReplyContext | null
  availableTasks?: readonly HostAgentTaskDigest[]
  focusedProjectPath?: string | null
  onCancelReply?: () => void
  onChangeReplyTask?: (taskRef: HostAgentTaskRef | undefined) => void
  onDraftChange: (next: string) => void
  onPasteImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onSend: (delivery?: HostAgentDelivery, clientMessageId?: string) => Promise<boolean> | void
  onQueueEdit?: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
  onAbort: () => void
  onSelectModel: (selection: HostAgentModelSelection) => void
  onCompress: () => void
}

function modelTone(percent: number): 'warn' | 'err' | '' {
  if (percent > 80) return 'err'
  if (percent >= 50) return 'warn'
  return ''
}

function modelLabelOf(
  models: readonly HostAgentModelOption[],
  selection: HostAgentModelSelection | undefined,
  resolvedModel: string | undefined,
): string {
  if (selection?.providerId && selection.model) {
    const matched = models.find(
      m => m.providerId === selection.providerId && m.model === selection.model,
    )
    if (matched) return `${matched.providerName} · ${matched.label ?? matched.model}`
    return `${selection.providerId} · ${selection.model}`
  }
  const resolved = resolvedModel
    ? models.find(m => m.model === resolvedModel)
    : undefined
  if (resolved) return `自动 · ${resolved.label ?? resolved.model}`
  return resolvedModel ? `自动 · ${resolvedModel}` : '自动路由'
}

/** Host Agent 升级版输入区：支持图片粘贴/选图/拖拽、自适应高度、Provider 分组模型胶囊菜单、上下文容量环与一键压缩。 */
export function HostAgentComposer(props: HostAgentComposerProps): ReactNode {
  const [modelAnchor, setModelAnchor] = useState<FloatingRectAnchor | null>(null)
  const [ctxAnchor, setCtxAnchor] = useState<FloatingRectAnchor | null>(null)
  const [replyTaskAnchor, setReplyTaskAnchor] = useState<FloatingRectAnchor | null>(null)
  const [dragging, setDragging] = useState(false)
  const [ctxWarnDismissed, setCtxWarnDismissed] = useState(false)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const ctxTriggerRef = useRef<HTMLButtonElement>(null)
  const replyTaskTriggerRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  /** 失败重试复用同一 clientMessageId，防止 broker 重复入队/执行；内容变化或成功后重置。 */
  const pendingSendRef = useRef<{ key: string; clientMessageId: string } | null>(null)

  const toggleRectAnchor = (
    el: HTMLElement | null,
    current: FloatingRectAnchor | null,
    setter: (next: FloatingRectAnchor | null) => void,
  ): void => {
    if (current !== null) {
      setter(null)
      return
    }
    const r = el?.getBoundingClientRect()
    if (r) setter({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
  }

  const offline = !props.ready || props.unsupported
  const queueSupported = props.queueSupported === true
  const visibleQueue = (props.queue ?? []).filter(
    item => item.state === 'queued' || item.state === 'sending',
  )
  const hasContent = props.draftText.trim().length > 0 || props.readyImageCount > 0
  const canSendIdle = !props.actionDisabled && !props.isRunning && !props.uploadingImages && hasContent
  const canSendRunning =
    !props.actionDisabled && props.isRunning && queueSupported && !props.uploadingImages && hasContent

  const submitWithDelivery = async (delivery?: HostAgentDelivery): Promise<void> => {
    if (delivery === undefined ? !canSendIdle : !canSendRunning) return
    let clientMessageId: string | undefined
    if (delivery !== undefined) {
      const key = `${props.draftText.trim()}\0${props.readyImageCount}\0${props.replyTo?.replyToSeq ?? ''}`
      const pending = pendingSendRef.current
      clientMessageId =
        pending !== null && pending.key === key ? pending.clientMessageId : newClientMessageId()
      pendingSendRef.current = { key, clientMessageId }
    }
    const ok = await props.onSend(delivery, clientMessageId)
    if (ok === true) pendingSendRef.current = null
  }

  // textarea 自适应高度（与常规 ChatComposer 共享实现，含宽度变更同步与防横向溢出）
  useAutoResizeTextarea(props.textareaRef, props.draftText, { minHeight: 22, maxHeight: 132 })

  const groupedModels = useMemo(() => {
    const map = new Map<string, { providerName: string; items: HostAgentModelOption[] }>()
    for (const m of props.models) {
      let bucket = map.get(m.providerId)
      if (!bucket) {
        bucket = { providerName: m.providerName, items: [] }
        map.set(m.providerId, bucket)
      }
      bucket.items.push(m)
    }
    return [...map.entries()]
  }, [props.models])

  const activeModelLabel = modelLabelOf(props.models, props.modelSelection, props.resolvedModel)
  const isAutoRoute = !props.modelSelection?.providerId || !props.modelSelection?.model

  const usedTokens = props.compression?.estimatedTokens ?? 0
  const hardBudget = props.compression?.hardBudgetTokens ?? 24_000
  const ctxPercent = hardBudget > 0 ? Math.min(100, Math.round((usedTokens / hardBudget) * 100)) : 0
  const ctxTone = modelTone(ctxPercent)
  const showCtxWarning = props.compression !== undefined && ctxPercent >= 80 && !ctxWarnDismissed

  useEffect(() => {
    if (ctxPercent < 80 && ctxWarnDismissed) setCtxWarnDismissed(false)
  }, [ctxPercent, ctxWarnDismissed])

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (offline) return
    const files = imagesFromClipboard(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    props.onPasteImages(files)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (offline) return
    const hasFile = Array.from(event.dataTransfer.types).includes('Files')
    if (!hasFile) return
    event.preventDefault()
    setDragging(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDragging(false)
    if (offline) return
    const imageFiles = Array.from(event.dataTransfer.files).filter(f => f.type.startsWith('image/'))
    if (imageFiles.length === 0) return
    event.preventDefault()
    props.onPasteImages(imageFiles)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && props.replyTo !== undefined && props.replyTo !== null && !props.isRunning) {
      event.preventDefault()
      props.onCancelReply?.()
      return
    }
    if (event.key === 'Escape' && props.isRunning && props.ready && props.aborting !== true) {
      event.preventDefault()
      props.onAbort()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!props.isRunning) {
        if (canSendIdle) void submitWithDelivery()
        return
      }
      // 旧 broker 不支持运行中插话 / 排队：保持 Enter 不发送
      if (!queueSupported) return
      if (canSendRunning) void submitWithDelivery(event.metaKey || event.ctrlKey ? 'queue' : 'steer')
    }
  }

  const placeholder = !props.online
    ? '设备离线'
    : props.unsupported
      ? '升级设备 broker 后可用'
      : props.isRunning && queueSupported
        ? CHAT_UI.composerPlaceholderSteer
        : props.scopeKind === 'device'
          ? '向设备 Host Agent 下达指令…（支持粘贴或拖拽图片，Enter 发送）'
          : '向项目 Host Agent 下达指令…（支持粘贴或拖拽图片，Enter 发送）'

  return (
    <div
      className="ccomposer"
      style={{ position: 'relative' }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragging ? (
        <div
          style={{
            position: 'absolute', inset: 4, zIndex: 20, borderRadius: 9,
            border: '1.5px dashed var(--pri)',
            background: 'color-mix(in srgb, var(--card) 92%, var(--pri) 8%)',
            display: 'grid', placeItems: 'center', fontSize: 12.5, fontWeight: 600,
            color: 'var(--text)', pointerEvents: 'none',
          }}
        >
          松开即可附带图片发送给 Host Agent
        </div>
      ) : null}

      {showCtxWarning ? (
        <div className={styles.replyBanner} role="status" data-testid="host-context-warning-banner" style={{ borderColor: 'var(--warnbd)', background: 'var(--warnbg)' }}>
          <div className={styles.replyBannerMain}>
            <span className={styles.replyBannerLead} style={{ color: 'var(--warn)' }}>上下文已使用 {ctxPercent}%</span>
            <span className={styles.replyBannerExcerpt}>建议压缩历史上下文以保持响应质量</span>
          </div>
          <div className={styles.replyBannerActions}>
            <Button size="sm" disabled={props.actionDisabled || props.isRunning} data-testid="host-context-warning-compress" onClick={props.onCompress}>
              立即压缩
            </Button>
            <button type="button" className={styles.replyCancelBtn} aria-label="关闭上下文提醒" title="暂时关闭提醒" data-testid="host-context-warning-dismiss" onClick={() => setCtxWarnDismissed(true)}>
              ×
            </button>
          </div>
        </div>
      ) : null}

      {visibleQueue.length > 0 ? (
        <ComposerQueueBar
          queue={visibleQueue}
          busy={props.isRunning}
          offline={!props.ready}
          {...(props.onQueueEdit !== undefined ? { onQueueEdit: props.onQueueEdit } : {})}
        />
      ) : null}

      {props.replyTo !== undefined && props.replyTo !== null ? (
        <div className={styles.replyBanner} data-testid="host-reply-banner">
          <div className={styles.replyBannerMain}>
            <span className={styles.replyBannerLead}>↩ 回复 #{props.replyTo.replyToSeq}</span>
            <span className={styles.replyBannerExcerpt} title={props.replyTo.quotedExcerpt}>
              {props.replyTo.quotedExcerpt}
            </span>
          </div>
          <div className={styles.replyBannerActions}>
            <button
              ref={replyTaskTriggerRef}
              type="button"
              className={styles.replyTaskBtn}
              data-testid="host-reply-task-picker"
              title="切换或清除关联 Task"
              onClick={() => toggleRectAnchor(replyTaskTriggerRef.current, replyTaskAnchor, setReplyTaskAnchor)}
            >
              {props.replyTo.taskRef !== undefined
                ? `关联: ${props.replyTo.taskRef.deviceHostname !== undefined || props.replyTo.taskRef.deviceId !== undefined ? `[${props.replyTo.taskRef.deviceHostname ?? props.replyTo.taskRef.deviceId}] ` : ''}${basename(props.replyTo.taskRef.projectPath)} · ${props.replyTo.taskRef.title}`
                : '+ 关联任务'}
            </button>
            <button
              type="button"
              className={styles.replyCancelBtn}
              aria-label="取消引用回复"
              title="取消引用回复 (Esc)"
              onClick={() => props.onCancelReply?.()}
            >
              ×
            </button>
          </div>
          {replyTaskAnchor !== null ? (
            <FloatingMenu
              open
              label="切换关联目标 Task"
              anchor={replyTaskAnchor}
              placement="top-start"
              onClose={() => setReplyTaskAnchor(null)}
            >
              <div className="cmenu-head">关联目标 Task</div>
              <button
                type="button"
                className={`cmenu-item${props.replyTo.taskRef === undefined ? ' on' : ''}`}
                onClick={() => {
                  props.onChangeReplyTask?.(undefined)
                  setReplyTaskAnchor(null)
                }}
              >
                <span>不关联特定任务（仅引用消息）</span>
              </button>
              {(props.availableTasks ?? []).map(t => {
                const selected = props.replyTo?.taskRef?.chatId === t.chatId
                return (
                  <button
                    key={t.chatId}
                    type="button"
                    className={`cmenu-item${selected ? ' on' : ''}`}
                    onClick={() => {
                      props.onChangeReplyTask?.({
                        chatId: t.chatId,
                        title: t.title,
                        projectPath: t.projectPath,
                        ...(t.branch !== undefined ? { branch: t.branch } : {}),
                        ...(t.deviceId !== undefined ? { deviceId: t.deviceId } : {}),
                        ...(t.deviceHostname !== undefined ? { deviceHostname: t.deviceHostname } : {}),
                      })
                      setReplyTaskAnchor(null)
                    }}
                  >
                    <span>
                      {t.isRemote === true || t.deviceHostname !== undefined
                        ? `[${t.deviceHostname ?? t.deviceId}] `
                        : ''}
                      {basename(t.projectPath)} · {t.title}
                    </span>
                  </button>
                )
              })}
            </FloatingMenu>
          ) : null}
        </div>
      ) : null}

      <ComposerAttachments
        images={props.images}
        attachments={[]}
        disabled={props.actionDisabled}
        onRemoveImage={props.onRemoveImage}
        onRemoveAttachment={() => undefined}
      />

      <div className="cinput">
        <textarea
          ref={props.textareaRef}
          aria-label="向 Host Agent 发送消息"
          rows={1}
          value={props.draftText}
          disabled={offline}
          placeholder={placeholder}
          onChange={event => {
            pendingSendRef.current = null
            props.onDraftChange(event.target.value)
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
        />
      </div>

      {props.isRunning && queueSupported ? (
        <div className="chint">
          <span>
            {CHAT_UI.composerHintRunningSteer} · {CHAT_UI.composerHintQueue(MOD)}
          </span>
        </div>
      ) : null}

      <div className="cbar">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={event => {
            const files = Array.from(event.target.files ?? [])
            if (files.length > 0) props.onPasteImages(files)
            event.target.value = ''
          }}
        />
        <button
          type="button"
          className="ib"
          title="上传图片（也支持直接粘贴或拖拽）"
          aria-label="上传图片"
          disabled={offline || props.actionDisabled}
          onClick={() => fileInputRef.current?.click()}
        >
          <Icon name="image" />
        </button>

        <div className="cpop-wrap">
          <button
            ref={modelTriggerRef}
            type="button"
            className="cpill"
            aria-label="选择路由模型"
            aria-haspopup="menu"
            aria-expanded={modelAnchor !== null}
            title={`当前模型：${activeModelLabel}`}
            disabled={props.actionDisabled}
            onClick={event => toggleRectAnchor(event.currentTarget, modelAnchor, setModelAnchor)}
          >
            <span>{activeModelLabel}</span>
            <Icon name="chev" className="chev" />
          </button>

          <FloatingMenu
            open={modelAnchor !== null}
            anchor={modelAnchor}
            anchorEl={modelTriggerRef.current}
            placement="top-start"
            width={280}
            estimatedHeight={260}
            label="选择路由模型"
            className="cctx-pop"
            onClose={() => setModelAnchor(null)}
          >
            <div className="mg">路由模型</div>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isAutoRoute}
              className={`mi${isAutoRoute ? ' on' : ''}`}
              onClick={() => {
                setModelAnchor(null)
                props.onSelectModel({})
              }}
            >
              <b>自动路由</b>
              <small>默认：{props.resolvedModel ?? '自动选择'}</small>
            </button>
            {groupedModels.map(([providerId, group]) => (
              <div key={providerId}>
                <div className="msep" />
                <div className="mg">{group.providerName}</div>
                {group.items.map(item => {
                  const checked =
                    !isAutoRoute &&
                    props.modelSelection?.providerId === item.providerId &&
                    props.modelSelection?.model === item.model
                  return (
                    <button
                      key={`${item.providerId}::${item.model}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      className={`mi${checked ? ' on' : ''}`}
                      onClick={() => {
                        setModelAnchor(null)
                        props.onSelectModel({ providerId: item.providerId, model: item.model })
                      }}
                    >
                      <b>{item.label ?? item.model}</b>
                      <small>
                        {item.contextWindow !== undefined
                          ? `${formatTokenCount(item.contextWindow)} 上下文 · `
                          : ''}
                        {item.protocol === 'anthropic-messages' ? 'Anthropic' : 'OpenAI'}
                      </small>
                    </button>
                  )
                })}
              </div>
            ))}
          </FloatingMenu>
        </div>

        <div className="cbar-acts">
          {props.compression !== undefined ? (
            <div className="cpop-wrap">
              <button
                ref={ctxTriggerRef}
                type="button"
                className={`cpill cctx${ctxTone ? ` ${ctxTone}` : ''}`}
                title={`上下文占用 ${ctxPercent}%（${formatTokenCount(usedTokens)} / ${formatTokenCount(hardBudget)}）`}
                aria-label="上下文占用与压缩"
                aria-expanded={ctxAnchor !== null}
                onClick={event => toggleRectAnchor(event.currentTarget, ctxAnchor, setCtxAnchor)}
              >
                <span className="cring" aria-hidden="true">
                  <i style={{ background: `conic-gradient(currentColor ${ctxPercent}%, var(--line) 0)` }} />
                </span>
                {ctxPercent >= 35 ? <span className="cring-t">{ctxPercent}%</span> : null}
              </button>

              <FloatingMenu
                open={ctxAnchor !== null}
                anchor={ctxAnchor}
                anchorEl={ctxTriggerRef.current}
                placement="top-end"
                width={272}
                estimatedHeight={260}
                role="dialog"
                label="Host Agent 上下文占用"
                className="cctx-pop"
                onClose={() => setCtxAnchor(null)}
              >
                <div className="mg">上下文容量</div>
                <div className="ctx-summary">
                  <b>已用 {ctxPercent}%</b>
                  <small>{formatTokenCount(usedTokens)} / {formatTokenCount(hardBudget)} tokens</small>
                </div>
                <div className="cbigbar" aria-hidden="true"><i style={{ width: `${ctxPercent}%` }} /></div>
                <dl className="cstat">
                  <dt>折叠阶段</dt><dd>{props.compression.compressedSpans} 段</dd>
                  <dt>归档里程碑</dt><dd>{props.compression.archiveDigestCount} 条</dd>
                  <dt>长期记忆</dt><dd>{props.compression.memoryBytes} B</dd>
                  {props.lastUsage !== undefined ? (
                    <>
                      <dt>上轮输入 / 输出</dt>
                      <dd>{formatTokenCount(props.lastUsage.inputTokens)} / {formatTokenCount(props.lastUsage.outputTokens)}</dd>
                      {props.lastUsage.cacheReadTokens !== undefined ? (
                        <><dt>缓存命中</dt><dd>{formatTokenCount(props.lastUsage.cacheReadTokens)}</dd></>
                      ) : null}
                    </>
                  ) : null}
                </dl>
                <div className="ccard-acts" style={{ padding: '4px 6px 2px' }}>
                  <Button size="sm" disabled={props.actionDisabled || props.isRunning} onClick={() => { setCtxAnchor(null); props.onCompress() }}>
                    立即压缩上下文
                  </Button>
                </div>
              </FloatingMenu>
            </div>
          ) : null}

          {props.isRunning ? (
            <>
              {queueSupported ? (
                <>
                  <button
                    type="button"
                    className="btn sm pri"
                    title={CHAT_UI.sendSteerDesc}
                    aria-label={CHAT_UI.sendSteer}
                    disabled={!canSendRunning}
                    onClick={() => void submitWithDelivery('steer')}
                  >
                    <Icon name="send" />
                    <span className="lbl">{CHAT_UI.sendSteer}</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    title={CHAT_UI.sendQueueDesc}
                    aria-label={CHAT_UI.sendQueue}
                    disabled={!canSendRunning}
                    onClick={() => void submitWithDelivery('queue')}
                  >
                    <Icon name="clock" />
                    <span className="lbl">{CHAT_UI.sendQueue}</span>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="btn sm danger"
                title={props.aborting === true ? '正在中止…' : '中止当前思考（Esc）'}
                aria-label={props.aborting === true ? '正在中止' : '停止'}
                disabled={!props.ready || props.aborting === true}
                onClick={props.onAbort}
              >
                <Icon name="stop" />
                <span className="lbl">{props.aborting === true ? '中止中…' : '停止'}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn sm pri"
              title={props.uploadingImages ? CHAT_UI.imageWaitUpload : '发送（Enter）'}
              aria-label="发送"
              disabled={!canSendIdle}
              onClick={() => void submitWithDelivery()}
            >
              <Icon name="send" />
              <span className="lbl">发送</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
