import {
  formatInplaceLockedMessage,
  parseInplaceLockedError,
  resolveEffectiveDeliveryPolicy,
  type AccountClusterStatus,
  type ChatEngine,
  type DeviceSummary,
  type ProjectDeliveryMode,
  type ProjectInspectResponse,
  type TaskEmptyRepoStrategy,
  type TaskIntent,
  type TaskWorkspaceMode,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react'

import { ConnectionError, type ConnectionEvent, type GitBranch, type TaskSetupProgress } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, KIND_LABEL, TASK_UI, apiErrorText, deviceCapAvailable } from '../../copy'
import { Icon } from '../../icons'
import { engineState, engineStateHint, pickerEngines, readLastEngine, writeLastEngine } from './chatCache'
import { filesFromClipboard, useChatAttachments, useFileDropZone } from './chatAttachments'
import { ComposerAttachments } from './ComposerAttachments'
import {
  buildFailedTaskSetupProgress,
  buildTaskDeliveryOverride,
  deliveryModeShortLabel,
  makeUniqueId,
  resolveBaseBranchOptions,
  type TaskDeliveryModeChoice,
} from './taskDraftHelpers'
import { DraftAccountSelect, useSubscriptionAccountsContext } from './SubscriptionAccountsContext'
import { TaskDraftWorkspaceSection } from './TaskDraftWorkspaceSection'
import { TaskIntentPicker } from './TaskIntentControls'
import { WorktreeSetupCard } from './WorktreeSetupCard'

export interface TaskDraftViewProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  projectPath: string
  device: DeviceSummary | undefined
  enabledEngines?: ReadonlySet<ChatEngine>
  subscriptionAccounts?: readonly AccountClusterStatus[]
  onOpenEngineSettings?: () => void
  onDismiss: () => void
  onCreated: (chatId: string, engine: ChatEngine) => void
  onOpenTask?: (chatId: string) => void
  onNotice: (message: string) => void
}

export function TaskDraftView(props: TaskDraftViewProps): ReactNode {
  const {
    connection, connectionOpen, deviceId, projectPath, device,
    enabledEngines, onOpenEngineSettings, onDismiss, onCreated, onOpenTask, onNotice,
  } = props
  const engines = useMemo(() => pickerEngines(device, enabledEngines), [device, enabledEngines])
  const defaultEngine = useMemo<ChatEngine>(() => {
    const saved = readLastEngine()
    if (engines.includes(saved) && engineState(device, saved) === 'ready') return saved
    return engines.find(item => engineState(device, item) === 'ready') ?? engines[0] ?? 'agy'
  }, [device, engines])

  const gitCapable = deviceCapAvailable(device, 'git')
  const contextAccounts = useSubscriptionAccountsContext()
  const subAccounts = props.subscriptionAccounts ?? contextAccounts
  const [mode, setMode] = useState<'task' | 'session'>('task')
  const [engine, setEngine] = useState<ChatEngine>(defaultEngine)
  const [selectedAccountId, setSelectedAccountId] = useState('')
  const [inspect, setInspect] = useState<ProjectInspectResponse | null>(null)
  const [inspectRev, setInspectRev] = useState(0)
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [branchesLoading, setBranchesLoading] = useState(false)
  const [taskSupported, setTaskSupported] = useState(true)
  const [gitHint, setGitHint] = useState<string | null>(null)
  const [baseRef, setBaseRef] = useState('main')
  const [fetchRemote, setFetchRemote] = useState(false)
  const [branchName, setBranchName] = useState('')
  const [setupCommand, setSetupCommand] = useState('')
  const [emptyRepoStrategy, setEmptyRepoStrategy] = useState<TaskEmptyRepoStrategy>('init-commit')
  const [nonGitMode, setNonGitMode] = useState<TaskWorkspaceMode>('inplace')
  const [nonGitModeManual, setNonGitModeManual] = useState(false)
  const [allowSharedInplace, setAllowSharedInplace] = useState(false)
  const [projectDeliveryMode, setProjectDeliveryMode] = useState<ProjectDeliveryMode>('prompt')
  const [deliveryModeOverride, setDeliveryModeOverride] = useState<TaskDeliveryModeChoice>('inherit')
  const [forceDraftPr, setForceDraftPr] = useState(false)
  const [taskIntent, setTaskIntent] = useState<TaskIntent>('execute')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [draftImageScope] = useState(() => `draft-${makeUniqueId()}`)

  const [activeOpId, setActiveOpId] = useState<string | null>(null)
  const [progress, setProgress] = useState<TaskSetupProgress | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const activeOpRef = useRef<string | null>(null)
  activeOpRef.current = activeOpId
  const fileInputRef = useRef<HTMLInputElement>(null)

  const images = useChatAttachments({ connection, deviceId, chatId: draftImageScope, home: device?.home, onNotice })
  const prevDeviceIdRef = useRef(deviceId)
  useEffect(() => {
    if (prevDeviceIdRef.current !== deviceId) {
      prevDeviceIdRef.current = deviceId
      images.clear()
    }
  }, [deviceId, images.clear])

  useEffect(() => {
    if (!engines.includes(engine)) setEngine(defaultEngine)
  }, [defaultEngine, engine, engines])

  useEffect(() => {
    if (connection === null || !connectionOpen || device?.status !== 'online') return
    let cancelled = false
    setBranchesLoading(true)

    const loadInspectAndBranches = async (): Promise<void> => {
      const inspectPromise: Promise<ProjectInspectResponse | null> =
        typeof connection.projectInspect === 'function'
          ? connection.projectInspect(deviceId, projectPath).catch(() => null)
          : Promise.resolve(null)
      const projectInfoPromise =
        connection.scm !== undefined
          ? connection.scm.projectGet(deviceId, projectPath).catch(() => null)
          : Promise.resolve(null)
      const branchesPromise =
        gitCapable && typeof connection.gitBranches === 'function'
          ? connection.gitBranches(deviceId, projectPath).catch(() => null)
          : Promise.resolve(null)

      const [inspected, branchResult, projectInfo] = await Promise.all([
        inspectPromise,
        branchesPromise,
        projectInfoPromise,
      ])
      if (cancelled) return
      setProjectDeliveryMode(
        resolveEffectiveDeliveryPolicy(
          projectInfo?.config.deliveryDefaults,
          undefined,
          projectInfo?.nodeDeliveryDefaults,
        ).mode,
      )

      if (inspected !== null) {
        setInspect(inspected)
        setTaskSupported(true)
        setGitHint(null)
        setFetchRemote(inspected.vcsKind === 'git-remote')
        if (inspected.vcsKind === 'non-git') {
          const preferredMode = projectInfo?.config.defaultTaskMode ?? inspected.defaultTaskMode
          setNonGitMode(preferredMode === 'copy' && inspected.copyEligible === true ? 'copy' : 'inplace')
          setNonGitModeManual(false)
          setBranches([])
          return
        }
        if (inspected.vcsKind === 'git-empty') {
          setBranches([])
          setBaseRef(inspected.defaultBranch ?? 'main')
          return
        }
        if (branchResult !== null) {
          const { options, preferred } = resolveBaseBranchOptions(branchResult, projectInfo)
          setBranches(options)
          if (preferred !== undefined) setBaseRef(preferred)
        }
        return
      }
      if (branchResult !== null) {
        const { options, preferred } = resolveBaseBranchOptions(branchResult, projectInfo)
        setBranches(options)
        if (preferred !== undefined) setBaseRef(preferred)
        const hasRemotes = projectInfo === null ? true : projectInfo.detected.remotes.length > 0
        setFetchRemote(hasRemotes)
        setInspect({
          projectPath,
          exists: true,
          vcsKind: options.length === 0 ? 'git-empty' : hasRemotes ? 'git-remote' : 'git-local',
          gitInstalled: true,
          isGitRepo: true,
          hasCommits: options.length > 0,
          hasRemotes,
          remotes: projectInfo?.detected.remotes ?? [],
          ...(preferred !== undefined ? { defaultBranch: preferred } : {}),
          scmBound: false,
          supportedTaskModes: options.length > 0 ? ['worktree'] : ['worktree', 'inplace'],
          defaultTaskMode: options.length > 0 ? 'worktree' : 'inplace',
          activeInplaceTasks: [],
        })
        setTaskSupported(true)
        setGitHint(null)
        return
      }
      setBranches([])
      setTaskSupported(false)
      setMode('session')
      setGitHint(TASK_UI.nonGitHint)
    }

    void loadInspectAndBranches().finally(() => {
      if (!cancelled) setBranchesLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [connection, connectionOpen, device?.status, deviceId, gitCapable, projectPath, inspectRev])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((event: ConnectionEvent) => {
      if (event.type !== 'task-setup-progress') return
      if (event.deviceId !== deviceId || event.opId !== activeOpRef.current) return
      setProgress(event)
    })
  }, [connection, deviceId])

  const selectedEngineState = engineState(device, engine)
  const ready =
    connection !== null &&
    connectionOpen &&
    device?.status === 'online' &&
    engines.includes(engine) &&
    selectedEngineState === 'ready'
  const trimmedPrompt = prompt.trim()
  const imageAttachments = images.attachments
  const hasInput = trimmedPrompt !== '' || imageAttachments.length > 0
  const runningSetup = activeOpId !== null && (progress === null || progress.phase === 'running')
  const formLocked = runningSetup || busy || progress?.phase === 'done'
  const canSubmit = ready && hasInput && !images.uploading && !formLocked

  const launchSession = async (): Promise<void> => {
    if (connection === null || !ready || !hasInput || images.uploading || busy) return
    const attachments = images.attachments
    setBusy(true)
    setErrorMsg(null)
    try {
      const created = selectedAccountId !== ''
        ? await connection.createChat(deviceId, engine, projectPath, undefined, { accountId: selectedAccountId, accountPinned: true })
        : await connection.createChat(deviceId, engine, projectPath)
      writeLastEngine(engine)
      try {
        await connection.sendChatV3(deviceId, created.chatId, {
          clientMessageId: makeUniqueId(),
          input: {
            kind: 'prompt',
            text: trimmedPrompt,
            ...(attachments.length > 0 ? { attachments } : {}),
          },
        })
      } catch (err) {
        const reportSendErr = (cause: unknown): void => {
          const isImgUnsupported =
            attachments.length > 0 &&
            cause instanceof ConnectionError &&
            cause.code === 'UNSUPPORTED_BY_DEVICE'
          onNotice(
            isImgUnsupported
              ? CHAT_UI.imageUnsupportedDevice
              : apiErrorText(0, cause instanceof ConnectionError ? cause.code : undefined),
          )
        }
        if (err instanceof ConnectionError && err.code === 'PROTOCOL_UNSUPPORTED') {
          try {
            await connection.sendChat(
              deviceId,
              created.chatId,
              trimmedPrompt,
              attachments.length > 0 ? attachments : undefined,
            )
          } catch (v2Err) {
            reportSendErr(v2Err)
          }
        } else {
          reportSendErr(err)
        }
      }
      onCreated(created.chatId, engine)
    } catch (error) {
      const msg =
        error instanceof ConnectionError ? apiErrorText(0, error.code) : TASK_UI.setupFailedTitle
      setErrorMsg(msg)
    } finally {
      setBusy(false)
    }
  }

  const launchTask = async (): Promise<void> => {
    if (connection === null || !ready || !hasInput || images.uploading || busy) return
    const attachments = images.attachments
    const opId = makeUniqueId()
    const clientMessageId = makeUniqueId()
    activeOpRef.current = opId
    setActiveOpId(opId)
    setProgress(null)
    setCancelling(false)
    setErrorMsg(null)
    setBusy(true)
    try {
      const vcsKind = inspect?.vcsKind ?? 'git-remote'
      const customBranch = branchName.trim()
      const customSetup = setupCommand.trim()
      const isNonGit = vcsKind === 'non-git'
      const isGitEmpty = vcsKind === 'git-empty'
      const effectiveNonGitMode: TaskWorkspaceMode =
        !nonGitModeManual && (taskIntent === 'explore' || taskIntent === 'plan') ? 'inplace' : nonGitMode
      const effectiveWsMode = isNonGit
        ? effectiveNonGitMode
        : isGitEmpty
          ? emptyRepoStrategy === 'init-commit'
            ? 'worktree'
            : 'inplace'
          : 'worktree'
      const needsGitRef = effectiveWsMode === 'worktree'
      const deliveryOverride =
        vcsKind === 'git-remote' && taskIntent !== 'explore'
          ? buildTaskDeliveryOverride(deliveryModeOverride, forceDraftPr)
          : undefined
      const created = await connection.createTask(deviceId, {
        opId,
        projectPath,
        engine,
        workspaceMode: effectiveWsMode,
        ...(isGitEmpty ? { emptyRepoStrategy } : {}),
        ...(effectiveWsMode === 'inplace' && allowSharedInplace ? { allowSharedInplace: true } : {}),
        ...(needsGitRef ? { baseRef: baseRef.trim() || 'HEAD' } : {}),
        ...(needsGitRef && customBranch !== '' ? { branch: customBranch } : {}),
        ...(needsGitRef ? { fetchRemote: vcsKind === 'git-remote' ? fetchRemote : false } : {}),
        ...(customSetup !== '' ? { setupCommand: customSetup } : {}),
        ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
        ...(taskIntent !== 'execute' ? { taskIntent } : {}),
        ...(selectedAccountId !== '' ? { accountId: selectedAccountId, accountPinned: true } : {}),
        initialInput: {
          clientMessageId,
          text: trimmedPrompt,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      })
      writeLastEngine(engine)
      onCreated(created.chatId, engine)
    } catch (error) {
      if (
        attachments.length > 0 &&
        error instanceof ConnectionError &&
        error.code === 'UNSUPPORTED_BY_DEVICE' &&
        /image/i.test(error.message)
      ) {
        setActiveOpId(null)
        setProgress(null)
        setErrorMsg(CHAT_UI.imageUnsupportedDevice)
        onNotice(CHAT_UI.imageUnsupportedDevice)
      } else if (
        error instanceof ConnectionError &&
        error.code === 'CONFLICT' &&
        parseInplaceLockedError(error.message) !== null
      ) {
        const lockInfo = parseInplaceLockedError(error.message)!
        setActiveOpId(null)
        setProgress(null)
        setInspectRev(v => v + 1)
        setErrorMsg(`${formatInplaceLockedMessage(lockInfo)} 也可勾选「仍要共享主目录并行执行」后重试。`)
      } else if (
        error instanceof ConnectionError &&
        (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED')
      ) {
        setTaskSupported(false)
        setMode('session')
        setGitHint(TASK_UI.unsupportedHint)
        setActiveOpId(null)
        setProgress(null)
        setErrorMsg(TASK_UI.unsupportedHint)
      } else {
        const message = error instanceof Error ? error.message : TASK_UI.setupFailedTitle
        const terminalPhase = cancelling ? 'cancelled' : 'failed'
        setErrorMsg(message)
        setProgress(current =>
          buildFailedTaskSetupProgress(current, deviceId, opId, terminalPhase, fetchRemote, message),
        )
      }
    } finally {
      setBusy(false)
      setCancelling(false)
    }
  }

  const handleSubmit = (): void => {
    if (images.uploading) {
      onNotice(CHAT_UI.imageWaitUpload)
      return
    }
    if (!hasInput) return
    if (mode === 'session') void launchSession()
    else void launchTask()
  }

  const handlePaste = (event: ClipboardEvent<HTMLElement>): void => {
    if (!ready || formLocked) return
    const files = filesFromClipboard(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    images.add(files)
  }
  const dropZone = useFileDropZone({ disabled: !ready || formLocked, onDropFiles: images.add })

  const handleCancelSetup = (): void => {
    if (connection === null || activeOpId === null || cancelling) return
    setCancelling(true)
    void connection.cancelTaskSetup(deviceId, activeOpId).catch(() => setCancelling(false))
  }

  const deliveryOverrideHint =
    (inspect?.vcsKind ?? 'git-remote') === 'git-remote'
      ? `${deliveryModeOverride !== 'inherit' ? ` · ${deliveryModeShortLabel(deliveryModeOverride)}` : ''}${forceDraftPr ? ' · 强制 Draft' : ''}`
      : ''
  const advancedSummary =
    inspect?.vcsKind === 'non-git'
      ? ((!nonGitModeManual && (taskIntent === 'explore' || taskIntent === 'plan')) ? 'inplace' : nonGitMode) === 'copy'
        ? '副本隔离'
        : '主目录执行'
      : `基于 ${baseRef}${branchName.trim() !== '' ? ` · ${branchName.trim()}` : ''}${setupCommand.trim() !== '' ? ' · 含初始化脚本' : ''}${deliveryOverrideHint}`

  return (
    <div className="task-draft" aria-label={TASK_UI.draftTitle} onPaste={handlePaste}>
      <div className="task-draft-scroll">
        <div className="task-draft-head">
          <span className="task-draft-pill">
            <Icon name={mode === 'task' ? 'worktree' : engine} />
            {TASK_UI.draftBadge}
          </span>
          <b>{TASK_UI.draftTitle}</b>
          <button
            type="button"
            className="ib"
            aria-label={TASK_UI.draftCancel}
            disabled={runningSetup}
            onClick={onDismiss}
          >
            <Icon name="x" />
          </button>
        </div>

        {/* Prompt-First 主输入区 */}
        <div className="task-draft-composer prompt-first" data-testid="task-draft-prompt-first" style={{ position: 'relative' }} {...dropZone.bind}>
          {dropZone.dragging ? <div className="ccomposer-drop">{CHAT_UI.dropFilesHint}</div> : null}
          <ComposerAttachments
            images={images.images}
            attachments={[]}
            disabled={formLocked}
            onRemoveImage={images.remove}
            onRemoveAttachment={() => undefined}
          />
          <textarea
            className="input task-draft-input"
            data-chat-focus
            rows={4}
            disabled={!ready || formLocked}
            placeholder={
              inspect?.vcsKind === 'non-git' ||
              (inspect?.vcsKind === 'git-empty' && emptyRepoStrategy === 'inplace')
                ? '描述这项任务的目标，按 Enter 发送并启动任务...'
                : TASK_UI.draftPromptPlaceholder
            }
            value={prompt}
            onChange={event => setPrompt(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                handleSubmit()
              }
            }}
          />
          <div className="task-draft-bar">
            <div className="task-draft-modes compact" role="radiogroup" aria-label="创建模式">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'task'}
                className={`chip${mode === 'task' ? ' on' : ''}`}
                disabled={!taskSupported || formLocked}
                data-testid="draft-mode-task"
                title={inspect?.vcsKind === 'non-git' ? '带任务生命周期、写锁防护与变更回滚' : inspect?.vcsKind === 'git-local' ? '独立本地分支与 Worktree，支持本地合并' : TASK_UI.modeTaskDesc}
                onClick={() => setMode('task')}
              >
                <Icon name="worktree" />
                {inspect?.vcsKind === 'non-git' ? (((!nonGitModeManual && (taskIntent === 'explore' || taskIntent === 'plan')) ? 'inplace' : nonGitMode) === 'copy' ? 'Task · 副本隔离' : 'Task · 主目录任务') : TASK_UI.modeTask}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'session'}
                className={`chip${mode === 'session' ? ' on' : ''}`}
                disabled={formLocked}
                data-testid="draft-mode-session"
                title={TASK_UI.modeSessionDesc}
                onClick={() => setMode('session')}
              >
                <Icon name={engine} />
                {TASK_UI.modeSession}
              </button>
            </div>
            {mode === 'task' ? <TaskIntentPicker value={taskIntent} disabled={formLocked} onChange={setTaskIntent} /> : null}

            <div className="task-draft-actions">
              <input ref={fileInputRef} type="file" multiple hidden data-testid="draft-upload-file-input" onChange={e => { const fs = Array.from(e.target.files ?? []); if (fs.length > 0) images.add(fs); e.target.value = '' }} />
              <button type="button" className="ib" data-testid="draft-upload-file-btn" title={CHAT_UI.uploadFileHint} aria-label={CHAT_UI.uploadFileBtn} disabled={!ready || formLocked} onClick={() => fileInputRef.current?.click()}><Icon name="clip" /></button>
              <button type="button" className="btn sm" disabled={runningSetup} onClick={onDismiss}>{TASK_UI.draftCancel}</button>
              <button type="button" className="btn sm pri" title={images.uploading ? CHAT_UI.imageWaitUpload : undefined} disabled={!canSubmit} onClick={handleSubmit}>
                {busy ? <span className="spin" aria-hidden="true" /> : null}
                {mode === 'task' ? TASK_UI.draftSend : TASK_UI.draftSendSession}
              </button>
            </div>
          </div>
        </div>

        {/* 引擎快速选择 + 高级选项折叠开关 */}
        <div className="task-draft-inline-meta">
          {engines.length === 0 ? (
            <div className="cnotice warn" role="status" style={{ width: '100%' }}>
              <Icon name="warn" />
              <span className="grow">当前设备已停用全部 Agent，请先在 Agent 配置中启用。</span>
              {onOpenEngineSettings !== undefined ? (
                <button type="button" className="btn sm" onClick={onOpenEngineSettings}>
                  {CHAT_UI.openEngineSettings}
                </button>
              ) : null}
            </div>
          ) : (
            <div id="draft-engine" className="task-engine-chips" aria-label="Agent 引擎">
              {engines.map(item => {
                const st = engineState(device, item)
                const disabled = st !== 'ready' || formLocked
                return (
                  <button
                    key={item}
                    type="button"
                    className={`chip${engine === item ? ' on' : ''}`}
                    disabled={disabled}
                    title={st === 'ready' ? KIND_LABEL[item] : engineStateHint(st, item)}
                    onClick={() => { setEngine(item); setSelectedAccountId('') }}
                  >
                    <Icon name={item} />
                    {KIND_LABEL[item]}
                  </button>
                )
              })}
            </div>
          )}

          <DraftAccountSelect accounts={subAccounts} deviceId={deviceId} engine={engine} value={selectedAccountId} disabled={formLocked} onChange={setSelectedAccountId} />

          {mode === 'task' ? (
            <button
              type="button"
              className="task-draft-adv-btn"
              data-testid="draft-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(open => !open)}
            >
              <Icon name="chev" className={`chev${advancedOpen ? ' open' : ''}`} />
              <span>高级选项</span>
              <small className="muted">{advancedSummary}</small>
            </button>
          ) : null}
        </div>

        {gitHint !== null ? (
          <div className="cnotice warn" role="status">
            <Icon name="warn" />
            <span>{gitHint}</span>
          </div>
        ) : null}

        {mode === 'task' ? (
          <div className="task-draft-fields">
            <TaskDraftWorkspaceSection
              inspect={inspect}
              branches={branches}
              branchesLoading={branchesLoading}
              baseRef={baseRef}
              onBaseRefChange={setBaseRef}
              fetchRemote={fetchRemote}
              onFetchRemoteChange={setFetchRemote}
              branchName={branchName}
              onBranchNameChange={setBranchName}
              setupCommand={setupCommand}
              onSetupCommandChange={setSetupCommand}
              emptyRepoStrategy={emptyRepoStrategy}
              onEmptyRepoStrategyChange={setEmptyRepoStrategy}
              nonGitMode={!nonGitModeManual && (taskIntent === 'explore' || taskIntent === 'plan') ? 'inplace' : nonGitMode}
              onNonGitModeChange={m => { setNonGitMode(m); setNonGitModeManual(true) }}
              taskIntent={taskIntent}
              allowSharedInplace={allowSharedInplace}
              onAllowSharedInplaceChange={setAllowSharedInplace}
              projectDeliveryMode={projectDeliveryMode}
              deliveryModeOverride={deliveryModeOverride}
              onDeliveryModeOverrideChange={setDeliveryModeOverride}
              forceDraftPr={forceDraftPr}
              onForceDraftPrChange={setForceDraftPr}
              formLocked={formLocked}
              showAdvancedFields={advancedOpen}
              {...(onOpenTask !== undefined ? { onOpenTask } : {})}
              onGitInit={async createInitialCommit => {
                if (connection === null) return
                await connection.projectGitInit(deviceId, {
                  projectPath,
                  createInitialCommit,
                })
                onNotice(
                  createInitialCommit
                    ? '已初始化 Git 仓库并创建初始提交，现可使用 Worktree 隔离'
                    : '已初始化 Git 仓库',
                )
                setInspectRev(v => v + 1)
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('starhive:project-git-init'))
                }
              }}
            />
          </div>
        ) : null}

        {activeOpId !== null ? (
          <WorktreeSetupCard
            progress={progress}
            workspaceMode={
              inspect?.vcsKind === 'non-git'
                ? (!nonGitModeManual && (taskIntent === 'explore' || taskIntent === 'plan') ? 'inplace' : nonGitMode)
                : inspect?.vcsKind === 'git-empty'
                  ? emptyRepoStrategy === 'init-commit' ? 'worktree' : 'inplace'
                  : 'worktree'
            }
            {...(inspect?.vcsKind !== 'non-git' && branchName.trim() !== '' ? { branchHint: branchName.trim() } : {})}
            cancelling={cancelling}
            onCancel={handleCancelSetup}
            onRetry={() => { setActiveOpId(null); setProgress(null); void launchTask() }}
            onFallbackSession={() => { setActiveOpId(null); setProgress(null); setMode('session'); void launchSession() }}
          />
        ) : null}

        {errorMsg !== null && activeOpId === null ? (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <span>{errorMsg}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}
