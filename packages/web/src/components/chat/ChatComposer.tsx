import type {
  ChatAttachment,
  ChatCatalogFeature,
  ChatCatalogResponse,
  ChatEngine,
  ChatMention,
  ChatMode,
  ChatModelState,
  ChatQueueItem,
  ChatSendDelivery,
  ChatSendV3Input,
  ChatUsageState,
} from '@starhive/protocol'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

import { CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { readChatDraft, writeChatDraft } from '../../state/persistence'
import type { CatalogSheetKind } from './CatalogSheet'
import { imagesFromClipboard, type PendingChatImage } from './chatImages'
import { ComposerAttachments } from './ComposerAttachments'
import { ComposerPopMenu } from './ComposerPopMenu'
import { ComposerQueueBar } from './ComposerQueueBar'
import {
  buildInput,
  EFFORT_LABEL,
  fuzzy,
  GROUPED_EFFORT_LABEL,
  groupModelCatalog,
  IMMEDIATE_MODE_ENGINES,
  MOD,
  modeOptions,
  newClientMessageId,
  resolveGroupedModelId,
  type ComposerModeOption,
  type ComposerPop,
  type ComposerSendOptions,
  type GroupedModelOption,
} from './composerUtils'
import { ContextRing } from './ContextRing'

export { buildInput, newClientMessageId, type ComposerModeOption, type ComposerSendOptions }

export interface ChatComposerProps {
  engine: ChatEngine
  mode: ChatMode | null
  modes: readonly ChatMode[]
  busy: boolean
  connectionOpen: boolean
  deviceOnline: boolean
  attachments: readonly ChatAttachment[]
  onAttach: () => void
  onRemoveAttachment: (index: number) => void
  /** 待发送的粘贴图片；省略表示不支持图片。 */
  images?: readonly PendingChatImage[]
  onPasteImages?: (files: File[]) => void
  onRemoveImage?: (id: string) => void
  /** v2 文本发送（未协商 chat.v3 时使用）。 */
  onSend: (text: string) => void
  /** chat.v3 发送；返回是否已受理。失败时保留草稿。 */
  onSendV3?: (input: ChatSendV3Input, options: ComposerSendOptions) => Promise<boolean>
  onInterrupt: () => void
  onSetMode: (mode: ChatMode) => void
  /** chat.v3：模型切换；失败时界面回退。 */
  onSetModel?: (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }) => Promise<boolean>
  /** catalog.features；v3 输入能力逐项门控。 */
  features?: ReadonlySet<ChatCatalogFeature>
  catalog?: ChatCatalogResponse | null
  model?: ChatModelState
  /** 已知项目文件路径，用于 @ 提及补全。 */
  mentionFiles?: readonly string[]
  /** chat.v3 对话允许运行中切换模式。 */
  allowRuntimeMode?: boolean
  /** chat.v3：待发送队列；每次全量替换。 */
  queue?: readonly ChatQueueItem[]
  onQueueEdit?: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
  /** chat.v3：当前模型名（catalog 里的别名优先）。 */
  modelLabel?: string
  usage?: ChatUsageState
  contextLimit?: number
  /** chat.v3：输入 `/mcp` 或 `/skills` 时打开只读抽屉。 */
  onOpenSheet?: (kind: CatalogSheetKind) => void
  /** catalog.features 允许的抽屉；未列出的命令不拦截。 */
  sheetKinds?: readonly CatalogSheetKind[]
  /** chat.v3 第三批：只读模式（子会话查看时禁用输入）。 */
  readonly?: boolean
  /** chat.v3 第三批：分叉/回退后预填输入框文本。 */
  prefill?: { seq: number; text: string } | null
  /** chat.v3 第三批：主动压缩上下文。 */
  compacting?: boolean
  onCompact?: () => void
  /** 草稿持久化键（deviceId:chatId）；刷新页面或切换对话后自动恢复。 */
  draftKey?: string
}

/** 输入与控制区：Enter 发送 / Shift+Enter 换行、引用芯片、模式、模型、排队与命令。 */
export function ChatComposer(props: ChatComposerProps): ReactNode {
  const [text, setText] = useState(() => (props.draftKey ? readChatDraft(props.draftKey) : ''))
  const prevDraftKeyRef = useRef(props.draftKey)
  const [shell, setShell] = useState(false)
  const [pop, setPop] = useState<ComposerPop>(null)
  const [popQuery, setPopQuery] = useState('')
  const [popIndex, setPopIndex] = useState(0)
  const [mentions, setMentions] = useState<ChatMention[]>([])
  const [modelChoice, setModelChoice] = useState<string | null>(null)
  const [variant, setVariant] = useState<string | undefined>(undefined)
  const [effort, setEffort] = useState<string | undefined>(undefined)
  const [thinking, setThinking] = useState<boolean | undefined>(undefined)
  const composerRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const options = modeOptions(props.engine, props.modes)
  const activeMode = props.mode ?? options[0]?.value
  const activeModeLabel =
    options.find(option => option.value === activeMode)?.label ?? activeMode ?? CHAT_UI.modeLabel
  const offline = !props.connectionOpen || !props.deviceOnline || props.readonly === true
  const modeDisabled = offline || (props.busy && props.allowRuntimeMode !== true)
  const images = props.images ?? []
  const uploading = images.some(image => image.status === 'uploading')
  const readyImages = images.filter(image => image.status === 'ready').length
  const features = props.features ?? new Set<ChatCatalogFeature>()
  const commands = features.has('commands') ? (props.catalog?.commands ?? []) : []
  const modelCatalog = features.has('setModel') ? (props.catalog?.models ?? []) : []
  const queue = features.has('queue')
    ? (props.queue ?? []).filter(item => item.state === 'queued' || item.state === 'sending')
    : []
  const canQueue = features.has('queue')
  const canSteer = features.has('steer')
  const canInterrupt = features.has('interrupt')
  const canSendWhileBusy = canQueue || canSteer || canInterrupt
  const shellEnabled = features.has('shell')
  const currentModelId = modelChoice ?? props.model?.model ?? props.catalog?.current.model
  const currentModel = modelCatalog.find(model => model.id === currentModelId) ?? modelCatalog[0]
  const activeModelId = currentModel?.id
  const { groups: modelGroups, byModelId } = useMemo(
    () => groupModelCatalog(modelCatalog),
    [modelCatalog],
  )
  const activeModelEntry = activeModelId === undefined ? undefined : byModelId.get(activeModelId)
  const activeGroup = activeModelEntry?.group
  const modelTitle = activeGroup?.label ?? currentModel?.label ?? currentModel?.id ?? props.modelLabel
  const allowedVariants = currentModel?.variants ?? []
  const allowedEfforts = currentModel?.efforts ?? []
  const modelSupportsThinking = currentModel?.thinking === true
  const activeVariant =
    variant ?? (allowedVariants.includes(props.model?.variant ?? '') ? props.model?.variant : undefined)
  const activeEffort =
    effort ?? (allowedEfforts.includes(props.model?.effort ?? '') ? props.model?.effort : undefined)
  const activeThinking = thinking ?? props.model?.thinking
  const groupedEfforts = activeGroup?.groupedEfforts ?? []
  const groupedEffort = activeModelEntry?.effort
  const hasGroupedEfforts = groupedEfforts.length > 0
  const effortIsVariant = !hasGroupedEfforts && allowedEfforts.length === 0 && allowedVariants.length > 0
  const effortOptions = useMemo(() => {
    if (hasGroupedEfforts) {
      return groupedEfforts.map(value => ({ value, label: GROUPED_EFFORT_LABEL[value] ?? value }))
    }
    if (allowedEfforts.length > 0) {
      return allowedEfforts.map(value => ({ value, label: EFFORT_LABEL[value] ?? value }))
    }
    if (allowedVariants.length > 0) {
      return allowedVariants.map(value => ({ value, label: value }))
    }
    return []
  }, [hasGroupedEfforts, groupedEfforts, allowedEfforts, allowedVariants])
  const activeEffortValue = hasGroupedEfforts
    ? groupedEffort
    : allowedEfforts.length > 0
      ? activeEffort
      : activeVariant
  const activeEffortLabel =
    effortOptions.find(option => option.value === activeEffortValue)?.label ??
    effortOptions[0]?.label
  const modelRunningHint = props.busy ? CHAT_UI.modelRunningHint : CHAT_UI.modelIdleHint
  const modeHint = props.busy
    ? props.allowRuntimeMode === true
      ? IMMEDIATE_MODE_ENGINES.has(props.engine)
        ? CHAT_UI.modeRunningNow
        : CHAT_UI.modeRunningNext
      : CHAT_UI.modeBusy
    : CHAT_UI.modeLabel
  const canSend =
    !offline && !uploading && (text.trim() !== '' || readyImages > 0) && (!props.busy || canSendWhileBusy || shell)

  // 切换对话键时载入对应草稿，并在每次输入变更后落盘（刷新页面不丢）。
  useEffect(() => {
    if (prevDraftKeyRef.current !== props.draftKey) {
      prevDraftKeyRef.current = props.draftKey
      setText(props.draftKey ? readChatDraft(props.draftKey) : '')
      return
    }
    if (props.draftKey) writeChatDraft(props.draftKey, text)
  }, [props.draftKey, text])

  // 队列 / 模型选择变化时同步本地草稿，避免切换对话后仍显示旧值。
  useEffect(() => {
    setModelChoice(null)
    setVariant(undefined)
    setEffort(undefined)
    setThinking(undefined)
  }, [props.catalog?.current.model, props.model?.model])

  useEffect(() => {
    if (props.prefill === undefined || props.prefill === null) return
    setText(props.prefill.text)
    textareaRef.current?.focus()
  }, [props.prefill])

  useEffect(() => {
    const node = textareaRef.current
    if (node === null) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight, 132)}px`
  }, [text])

  useEffect(() => {
    if (pop === null) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      const root = composerRef.current
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) {
        setPop(null)
      }
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setPop(null)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [pop])

  const commandMatches =
    pop === 'slash'
      ? commands
          .filter(command => fuzzy(command.name, popQuery) || fuzzy(command.description ?? '', popQuery))
          .slice(0, 16)
      : []
  const mentionMatches =
    pop === 'mention'
      ? (props.mentionFiles ?? []).filter(path => fuzzy(path, popQuery)).slice(0, 12)
      : []

  const closePop = (): void => {
    setPop(null)
    setPopQuery('')
    setPopIndex(0)
  }

  const insertText = (value: string): void => {
    setText(value)
    const node = textareaRef.current
    if (node === null) return
    node.focus()
    window.setTimeout(() => node.setSelectionRange(value.length, value.length), 0)
  }

  const applyPop = (index: number): void => {
    if (pop === 'slash') {
      const command = commandMatches[index]
      if (command === undefined) return
      insertText(`/${command.name} `)
      closePop()
      return
    }
    if (pop === 'mention') {
      const path = mentionMatches[index]
      if (path === undefined) return
      const caret = textareaRef.current?.selectionStart ?? text.length
      const before = text.slice(0, caret).replace(/@([^\s@]*)$/, () => `@${path} `)
      const next = before + text.slice(caret)
      setMentions(current =>
        current.some(mention => mention.path === path) ? current : [...current, { path }],
      )
      insertText(next)
      closePop()
    }
  }

  const onTextChange = (value: string): void => {
    if (shellEnabled && !shell && value.startsWith('!')) {
      setText(value.slice(1))
      setShell(true)
      closePop()
      return
    }
    setText(value)
    if (shell) {
      closePop()
      return
    }
    const caret = textareaRef.current?.selectionStart ?? value.length
    const before = value.slice(0, caret)
    const slash = /^\/(\S*)$/.exec(value)
    const mention = /(^|\s)@([^\s@]*)$/.exec(before)
    if (slash !== null && commands.length > 0) {
      setPop('slash')
      setPopQuery(slash[1] ?? '')
      setPopIndex(0)
      return
    }
    if (mention !== null && features.has('mentions')) {
      setPop('mention')
      setPopQuery(mention[2] ?? '')
      setPopIndex(0)
      return
    }
    if (pop === 'slash' || pop === 'mention') closePop()
  }

  const deliver = (delivery?: ChatSendDelivery): void => {
    const value = text.trim()
    if (!canSend) return
    const sheet: CatalogSheetKind | null =
      value === '/mcp' ? 'mcp' : value === '/skills' ? 'skills' : null
    if (
      !shell &&
      delivery === undefined &&
      sheet !== null &&
      props.onOpenSheet !== undefined &&
      (props.sheetKinds ?? []).includes(sheet)
    ) {
      props.onOpenSheet(sheet)
      setText('')
      return
    }
    const v3 = props.onSendV3
    if (v3 === undefined) {
      props.onSend(value)
      setText('')
      return
    }
    const input = buildInput(value, shell, commands, mentions)
    if (input === null) return
    const displayText = input.kind === 'shell' ? input.command : value
    setPop(null)
    void v3(input, {
      ...(delivery === undefined ? {} : { delivery }),
      displayText,
      ...(input.kind === 'prompt' && input.mentions !== undefined ? { mentions: input.mentions } : {}),
    }).then(ok => {
      if (!ok) return
      setText('')
      setShell(false)
      setMentions([])
    })
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (props.onPasteImages === undefined) return
    const files = imagesFromClipboard(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    props.onPasteImages(files)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (pop === 'slash' || pop === 'mention') {
      const count = pop === 'slash' ? commandMatches.length : mentionMatches.length
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setPopIndex(index => (index + step + Math.max(count, 1)) % Math.max(count, 1))
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && count > 0 && !event.shiftKey) {
        event.preventDefault()
        applyPop(popIndex)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        closePop()
        return
      }
    }
    if (event.key === 'Escape') {
      if (pop !== null) {
        closePop()
        return
      }
      if (shell) {
        setShell(false)
        setText('')
        return
      }
      if (props.busy) props.onInterrupt()
      return
    }
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      if (!props.busy || props.allowRuntimeMode === true) {
        const index = options.findIndex(option => option.value === props.mode)
        const next = options[(index + 1) % Math.max(options.length, 1)]
        if (next !== undefined) props.onSetMode(next.value)
      }
      return
    }
    if (event.key === 'Backspace' && shell && text === '') {
      setShell(false)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (props.busy && !shell) {
        if (event.metaKey || event.ctrlKey) {
          const delivery = canSteer ? 'steer' : canInterrupt ? 'interrupt' : canQueue ? 'queue' : undefined
          if (delivery !== undefined) deliver(delivery)
        } else if (canQueue) {
          deliver('queue')
        }
        return
      }
      deliver()
    }
  }

  const switchModel = (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }): void => {
    if (props.onSetModel === undefined) return
    const previous = {
      model: activeModelId,
      variant: activeVariant,
      effort: activeEffort,
      thinking: activeThinking,
    }
    setModelChoice(patch.model)
    setVariant(patch.variant)
    setEffort(patch.effort)
    setThinking(patch.thinking)
    void props.onSetModel(patch).then(ok => {
      if (ok) return
      setModelChoice(null)
      setVariant(previous.variant)
      setEffort(previous.effort)
      setThinking(previous.thinking)
    })
  }

  const pickModel = (id: string): void => {
    const next = modelCatalog.find(model => model.id === id)
    if (next === undefined) return
    const nextVariant =
      next.variants !== undefined && next.variants.length > 0
        ? next.variants.includes(activeVariant ?? '')
          ? activeVariant
          : next.variants[0]
        : undefined
    const nextEffort =
      next.efforts !== undefined && next.efforts.length > 0
        ? next.efforts.includes(activeEffort ?? '')
          ? activeEffort
          : next.efforts[next.efforts.length - 2] ?? next.efforts[0]
        : undefined
    switchModel({
      model: id,
      ...(nextVariant === undefined ? {} : { variant: nextVariant }),
      ...(nextEffort === undefined ? {} : { effort: nextEffort }),
      ...(next.thinking === true ? { thinking: activeThinking ?? false } : {}),
    })
  }

  const toggleThinking = (): void => {
    if (activeModelId === undefined) return
    switchModel({
      model: activeModelId,
      ...(activeVariant === undefined ? {} : { variant: activeVariant }),
      ...(activeEffort === undefined ? {} : { effort: activeEffort }),
      thinking: activeThinking !== true,
    })
  }

  const pickEffort = (value: string): void => {
    if (activeModelId === undefined) return
    switchModel({
      model: activeModelId,
      ...(activeVariant === undefined ? {} : { variant: activeVariant }),
      ...(activeThinking === undefined ? {} : { thinking: activeThinking }),
      effort: value,
    })
  }

  const pickVariant = (value: string): void => {
    if (activeModelId === undefined) return
    switchModel({
      model: activeModelId,
      ...(activeEffort === undefined ? {} : { effort: activeEffort }),
      ...(activeThinking === undefined ? {} : { thinking: activeThinking }),
      variant: value,
    })
  }

  const pickModelGroup = (group: GroupedModelOption): void => {
    const targetId = resolveGroupedModelId(group, groupedEffort)
    pickModel(targetId)
  }

  const pickEffortOption = (value: string): void => {
    if (hasGroupedEfforts) {
      const targetId = activeGroup?.effortModelIds?.[value]
      if (targetId !== undefined) pickModel(targetId)
      return
    }
    if (allowedEfforts.length > 0) {
      pickEffort(value)
      return
    }
    if (allowedVariants.length > 0) {
      pickVariant(value)
    }
  }

  const placeholder =
    props.readonly === true
      ? CHAT_UI.childReadonlyPlaceholder
      : shell
        ? CHAT_UI.shellPlaceholder
        : !props.connectionOpen || !props.deviceOnline
          ? CHAT_UI.offlineBar
          : props.busy && canQueue
            ? '继续输入，会排队到这一轮结束后发送…'
            : CHAT_UI.placeholder(KIND_LABEL[props.engine])

  return (
    <div className="ccomposer" ref={composerRef}>
      <ComposerQueueBar
        queue={queue}
        busy={props.busy}
        offline={offline}
        {...(props.onQueueEdit === undefined ? {} : { onQueueEdit: props.onQueueEdit })}
      />
      <ComposerAttachments
        images={images}
        attachments={props.attachments}
        {...(props.onRemoveImage === undefined ? {} : { onRemoveImage: props.onRemoveImage })}
        onRemoveAttachment={props.onRemoveAttachment}
      />
      <ComposerPopMenu
        pop={pop}
        popIndex={popIndex}
        engine={props.engine}
        commandMatches={commandMatches}
        mentionMatches={mentionMatches}
        modeOptions={options}
        activeMode={activeMode}
        modeHint={modeHint}
        modelGroups={modelGroups}
        activeGroupKey={activeGroup?.key}
        modelSupportsThinking={modelSupportsThinking}
        activeThinking={activeThinking}
        effortOptions={effortOptions}
        activeEffortValue={activeEffortValue}
        effortIsVariant={effortIsVariant}
        modelRunningHint={modelRunningHint}
        canQueue={canQueue}
        canSteer={canSteer}
        canInterrupt={canInterrupt}
        onApplyPop={applyPop}
        onClosePop={closePop}
        onPickMode={props.onSetMode}
        onPickModelGroup={pickModelGroup}
        onToggleThinking={toggleThinking}
        onPickEffortOption={pickEffortOption}
        onDeliver={deliver}
      />
      <div className={`cinput${shell ? ' shell' : ''}`}>
        {shell ? <span className="pfx">!</span> : null}
        <textarea
          ref={textareaRef}
          data-chat-focus
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder}
          disabled={offline}
          onChange={event => onTextChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </div>
      <div className="chint">
        {shell ? (
          <span>{CHAT_UI.shellHint}</span>
        ) : props.busy ? (
          <span>
            {[
              canQueue ? CHAT_UI.composerHintRunning : '',
              canSteer
                ? CHAT_UI.composerHintSteer(MOD)
                : canInterrupt
                  ? CHAT_UI.composerHintNow(MOD)
                  : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        ) : (
          <>
            {commands.length === 0 ? null : <span>/ {CHAT_UI.slashTitle}</span>}
            {features.has('mentions') ? <span>@ {CHAT_UI.mentionTitle}</span> : null}
            {shellEnabled ? <span>! {CHAT_UI.shellBadge}</span> : null}
            <span>{CHAT_UI.composerHintModeCycle}</span>
          </>
        )}
      </div>
      <div className="cbar">
        <button
          type="button"
          className="ib"
          title={CHAT_UI.attachHint}
          aria-label={CHAT_UI.attachCurrent}
          disabled={offline}
          onClick={props.onAttach}
        >
          <Icon name="copy" />
        </button>
        <button
          type="button"
          className={`cpill cmode-btn${pop === 'mode' ? ' on' : ''}`}
          title={modeHint}
          aria-label={CHAT_UI.modeLabel}
          aria-haspopup="menu"
          aria-expanded={pop === 'mode'}
          disabled={modeDisabled}
          onClick={() => {
            setPop(pop === 'mode' ? null : 'mode')
            setPopIndex(0)
          }}
        >
          <span>{activeModeLabel}</span>
          <Icon name="chev" className="chev" />
        </button>
        {features.has('setModel') && modelTitle !== undefined ? (
          <>
            <button
              type="button"
              className="cpill"
              title={CHAT_UI.modelMenuTitle}
              aria-label={CHAT_UI.modelMenuTitle}
              disabled={offline}
              onClick={() => {
                setPop(pop === 'model' ? null : 'model')
                setPopIndex(0)
              }}
            >
              <span>
                {modelTitle}
                {props.engine === 'claude' && modelSupportsThinking && activeThinking === true
                  ? ` · ${CHAT_UI.modelCapThinking}`
                  : ''}
              </span>
              <Icon name="chev" className="chev" />
            </button>
            {effortOptions.length > 0 && activeEffortLabel !== undefined ? (
              <button
                type="button"
                className="cpill"
                title={effortIsVariant ? '切换 Variant' : '切换思考力度（Effort）'}
                aria-label={effortIsVariant ? 'Variant' : '思考力度'}
                disabled={offline}
                onClick={() => {
                  setPop(pop === 'effort' ? null : 'effort')
                  setPopIndex(0)
                }}
              >
                <span>{activeEffortLabel}</span>
                <Icon name="chev" className="chev" />
              </button>
            ) : null}
          </>
        ) : props.modelLabel === undefined || props.modelLabel === '' ? null : (
          <span className="cmodel" title={props.modelLabel}>
            {props.modelLabel}
          </span>
        )}
        <span className="grow" />
        <ContextRing
          usage={props.usage}
          contextLimit={props.contextLimit}
          canCompact={features.has('compact')}
          {...(props.compacting === undefined ? {} : { compacting: props.compacting })}
          {...(props.onCompact === undefined ? {} : { onCompact: props.onCompact })}
        />
        {props.busy ? (
          <>
            <button
              type="button"
              className="btn sm danger"
              title={CHAT_UI.stopTitle}
              aria-label={CHAT_UI.stop}
              disabled={offline}
              onClick={props.onInterrupt}
            >
              <Icon name="stop" />
              <span className="lbl">{CHAT_UI.stop}</span>
            </button>
            {canQueue ? (
              <span className="split">
                <button
                  type="button"
                  className="btn sm pri"
                  title={CHAT_UI.sendQueueDesc}
                  aria-label={CHAT_UI.sendQueue}
                  disabled={!canSend}
                  onClick={() => deliver('queue')}
                >
                  <Icon name="clock" />
                  <span className="lbl">{CHAT_UI.sendQueue}</span>
                </button>
                <button
                  type="button"
                  className="btn sm pri"
                  title={CHAT_UI.sendMenuTitle}
                  aria-label={CHAT_UI.sendMenuTitle}
                  disabled={offline}
                  onClick={() => {
                    setPop(pop === 'send' ? null : 'send')
                    setPopIndex(0)
                  }}
                >
                  <Icon name="chev" className="chev dn" />
                </button>
              </span>
            ) : canSteer || canInterrupt ? (
              <button
                type="button"
                className="btn sm pri"
                title={canSteer ? CHAT_UI.sendSteerDesc : CHAT_UI.sendNowDesc}
                aria-label={canSteer ? CHAT_UI.sendSteer : CHAT_UI.sendNow}
                disabled={!canSend}
                onClick={() => deliver(canSteer ? 'steer' : 'interrupt')}
              >
                <Icon name="send" />
                <span className="lbl">{canSteer ? CHAT_UI.sendSteer : CHAT_UI.sendNow}</span>
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="btn sm pri"
            title={uploading ? CHAT_UI.imageWaitUpload : undefined}
            aria-label={shell ? '运行' : CHAT_UI.send}
            disabled={!canSend}
            onClick={() => deliver()}
          >
            <Icon name={shell ? 'run' : 'send'} />
            <span className="lbl">{shell ? '运行' : CHAT_UI.send}</span>
          </button>
        )}
      </div>
    </div>
  )
}
