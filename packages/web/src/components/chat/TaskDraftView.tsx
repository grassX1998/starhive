import type { ChatEngine, DeviceSummary, TaskSetupStage } from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react'

import { ConnectionError, type ConnectionEvent, type GitBranch, type ScmProjectGetResponse, type TaskSetupProgress } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, KIND_LABEL, TASK_UI, apiErrorText, deviceCapAvailable } from '../../copy'
import { Icon } from '../../icons'
import { engineState, engineStateHint, pickerEngines, readLastEngine, writeLastEngine } from './chatCache'
import { imagesFromClipboard, useChatImages } from './chatImages'
import { ComposerAttachments } from './ComposerAttachments'
import { WorktreeSetupCard } from './WorktreeSetupCard'

export interface TaskDraftViewProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  projectPath: string
  device: DeviceSummary | undefined
  enabledEngines?: ReadonlySet<ChatEngine>
  onOpenEngineSettings?: () => void
  onDismiss: () => void
  onCreated: (chatId: string, engine: ChatEngine) => void
  onNotice: (message: string) => void
}

function makeUniqueId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function findRemoteDefaultBranch(branches: readonly GitBranch[]): string | undefined {
  const remoteNames = branches.filter(item => item.remote === true).map(item => item.name)
  for (const candidate of ['main', 'master']) {
    if (remoteNames.includes(`origin/${candidate}`)) return candidate
  }
  for (const candidate of ['main', 'master']) {
    const suffix = `/${candidate}`
    if (
      remoteNames.some(
        name => name.endsWith(suffix) && name.indexOf('/') === name.length - suffix.length,
      )
    ) {
      return candidate
    }
  }
  return undefined
}

function resolveBaseBranchOptions(
  result: { current: string | null; branches: readonly GitBranch[] },
  projectInfo: ScmProjectGetResponse | null,
): { options: GitBranch[]; preferred: string | undefined } {
  const local = result.branches.filter(item => item.remote !== true)
  const baseList: GitBranch[] = local.length > 0 ? [...local] : [...result.branches]

  const configuredDefault = projectInfo?.config.defaultBranch?.trim()
  const detectedDefault = projectInfo?.detected.defaultBranch?.trim()
  const scmDefault =
    configuredDefault !== undefined && configuredDefault !== ''
      ? configuredDefault
      : detectedDefault !== undefined && detectedDefault !== ''
        ? detectedDefault
        : undefined

  const preferred =
    scmDefault ??
    local.find(item => item.name === 'main')?.name ??
    local.find(item => item.name === 'master')?.name ??
    findRemoteDefaultBranch(result.branches) ??
    (result.current !== null && result.current !== '' ? result.current : undefined) ??
    baseList[0]?.name

  const options =
    preferred !== undefined && !baseList.some(item => item.name === preferred)
      ? [{ name: preferred, current: false }, ...baseList]
      : baseList

  return { options, preferred }
}

export function TaskDraftView({
  connection,
  connectionOpen,
  deviceId,
  projectPath,
  device,
  enabledEngines,
  onOpenEngineSettings,
  onDismiss,
  onCreated,
  onNotice,
}: TaskDraftViewProps): ReactNode {
  const engines = useMemo(() => pickerEngines(device, enabledEngines), [device, enabledEngines])
  const defaultEngine = useMemo<ChatEngine>(() => {
    const saved = readLastEngine()
    if (engines.includes(saved) && engineState(device, saved) === 'ready') return saved
    return engines.find(item => engineState(device, item) === 'ready') ?? engines[0] ?? 'agy'
  }, [device, engines])

  const gitCapable = deviceCapAvailable(device, 'git')
  const [mode, setMode] = useState<'task' | 'session'>(gitCapable ? 'task' : 'session')
  const [engine, setEngine] = useState<ChatEngine>(defaultEngine)
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [branchesLoading, setBranchesLoading] = useState(false)
  const [gitRepoOk, setGitRepoOk] = useState(gitCapable)
  const [gitHint, setGitHint] = useState<string | null>(gitCapable ? null : TASK_UI.nonGitHint)
  const [baseRef, setBaseRef] = useState('main')
  const [fetchRemote, setFetchRemote] = useState(true)
  const [branchName, setBranchName] = useState('')
  const [setupCommand, setSetupCommand] = useState('')
  const [prompt, setPrompt] = useState('')
  const [draftImageScope] = useState(() => `draft-${makeUniqueId()}`)

  const [activeOpId, setActiveOpId] = useState<string | null>(null)
  const [progress, setProgress] = useState<TaskSetupProgress | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const activeOpRef = useRef<string | null>(null)
  activeOpRef.current = activeOpId

  const images = useChatImages({
    connection,
    deviceId,
    chatId: draftImageScope,
    home: device?.home,
    onNotice,
  })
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
    if (
      !gitCapable ||
      connection === null ||
      !connectionOpen ||
      device?.status !== 'online' ||
      typeof connection.gitBranches !== 'function'
    ) {
      if (!gitCapable) {
        setGitRepoOk(false)
        setMode('session')
        setGitHint(TASK_UI.nonGitHint)
      }
      return
    }
    let cancelled = false
    setBranchesLoading(true)
    const projectInfoPromise =
      connection.scm !== undefined
        ? connection.scm.projectGet(deviceId, projectPath).catch(() => null)
        : Promise.resolve(null)
    void Promise.all([connection.gitBranches(deviceId, projectPath), projectInfoPromise])
      .then(([result, projectInfo]) => {
        if (cancelled) return
        const { options, preferred } = resolveBaseBranchOptions(result, projectInfo)
        setBranches(options)
        setGitRepoOk(true)
        setGitHint(null)
        if (preferred !== undefined) setBaseRef(preferred)
      })
      .catch(() => {
        if (cancelled) return
        setBranches([])
        setGitRepoOk(false)
        setMode('session')
        setGitHint(TASK_UI.nonGitHint)
      })
      .finally(() => {
        if (!cancelled) setBranchesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [connection, connectionOpen, device?.status, deviceId, gitCapable, projectPath])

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
      const created = await connection.createChat(deviceId, engine, projectPath)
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
        if (err instanceof ConnectionError && err.code === 'PROTOCOL_UNSUPPORTED') {
          try {
            await connection.sendChat(
              deviceId,
              created.chatId,
              trimmedPrompt,
              attachments.length > 0 ? attachments : undefined,
            )
          } catch (v2Err) {
            const msg =
              attachments.length > 0 &&
              v2Err instanceof ConnectionError &&
              v2Err.code === 'UNSUPPORTED_BY_DEVICE'
                ? CHAT_UI.imageUnsupportedDevice
                : apiErrorText(0, v2Err instanceof ConnectionError ? v2Err.code : undefined)
            onNotice(msg)
          }
        } else {
          const msg =
            attachments.length > 0 &&
            err instanceof ConnectionError &&
            err.code === 'UNSUPPORTED_BY_DEVICE'
              ? CHAT_UI.imageUnsupportedDevice
              : apiErrorText(0, err instanceof ConnectionError ? err.code : undefined)
          onNotice(msg)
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
      const customBranch = branchName.trim()
      const customSetup = setupCommand.trim()
      const created = await connection.createTask(deviceId, {
        opId,
        projectPath,
        engine,
        baseRef: baseRef.trim() || 'HEAD',
        ...(customBranch !== '' ? { branch: customBranch } : {}),
        fetchRemote,
        ...(customSetup !== '' ? { setupCommand: customSetup } : {}),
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
        (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED')
      ) {
        setGitRepoOk(false)
        setMode('session')
        setGitHint(TASK_UI.unsupportedHint)
        setActiveOpId(null)
        setProgress(null)
        setErrorMsg(TASK_UI.unsupportedHint)
      } else {
        const message = error instanceof Error ? error.message : TASK_UI.setupFailedTitle
        const terminalPhase = cancelling ? 'cancelled' : 'failed'
        setErrorMsg(message)
        setProgress(current => {
          if (current !== null && (current.phase === 'failed' || current.phase === 'cancelled')) {
            return current
          }
          if (current !== null) {
            return {
              ...current,
              phase: terminalPhase,
              stages: current.stages.map((stage: TaskSetupStage) =>
                stage.status === 'running' ? { ...stage, status: 'failed' } : stage,
              ),
              error: current.error ?? message,
            }
          }
          return {
            opId,
            phase: terminalPhase,
            stages: [
              fetchRemote
                ? { id: 'fetch', status: 'failed', detail: message }
                : { id: 'fetch', status: 'skipped' },
              fetchRemote
                ? { id: 'checkout', status: 'pending' }
                : { id: 'checkout', status: 'failed', detail: message },
              { id: 'files', status: 'pending' },
              { id: 'setup-script', status: 'skipped' },
              { id: 'agent', status: 'pending' },
            ],
            error: message,
          }
        })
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
    const files = imagesFromClipboard(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    images.add(files)
  }

  const handleCancelSetup = (): void => {
    if (connection === null || activeOpId === null || cancelling) return
    setCancelling(true)
    void connection.cancelTaskSetup(deviceId, activeOpId).catch(() => setCancelling(false))
  }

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
        <p className="task-draft-desc">{TASK_UI.draftHint}</p>

        <div className="task-draft-modes" role="radiogroup" aria-label="创建模式">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'task'}
            className={`task-mode-btn${mode === 'task' ? ' on' : ''}`}
            disabled={!gitRepoOk || formLocked}
            onClick={() => setMode('task')}
          >
            <Icon name="worktree" />
            <span>
              <strong>{TASK_UI.modeTask}</strong>
              <small>{TASK_UI.modeTaskDesc}</small>
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'session'}
            className={`task-mode-btn${mode === 'session' ? ' on' : ''}`}
            disabled={formLocked}
            onClick={() => setMode('session')}
          >
            <Icon name={engine} />
            <span>
              <strong>{TASK_UI.modeSession}</strong>
              <small>{TASK_UI.modeSessionDesc}</small>
            </span>
          </button>
        </div>

        {gitHint !== null ? (
          <div className="cnotice warn" role="status">
            <Icon name="warn" />
            <span>{gitHint}</span>
          </div>
        ) : null}

        <div className="task-draft-fields">
          <div className="task-draft-field">
            <label htmlFor="draft-engine">Agent 引擎</label>
            {engines.length === 0 ? (
              <div className="cnotice warn" role="status">
                <Icon name="warn" />
                <span className="grow">当前设备已停用全部 Agent，请先在 Agent 配置中启用。</span>
                {onOpenEngineSettings !== undefined ? (
                  <button type="button" className="btn sm" onClick={onOpenEngineSettings}>
                    {CHAT_UI.openEngineSettings}
                  </button>
                ) : null}
              </div>
            ) : (
              <div id="draft-engine" className="task-engine-chips">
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
                      onClick={() => setEngine(item)}
                    >
                      <Icon name={item} />
                      {KIND_LABEL[item]}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {mode === 'task' ? (
            <>
              <div className="task-draft-row">
                <label className="task-draft-field grow">
                  <span>{TASK_UI.baseBranchLabel}</span>
                  {branches.length > 0 ? (
                    <select
                      className="input"
                      value={baseRef}
                      disabled={formLocked}
                      onChange={event => setBaseRef(event.target.value)}
                    >
                      {branches.map(item => (
                        <option key={item.name} value={item.name}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="input"
                      value={baseRef}
                      disabled={formLocked || branchesLoading}
                      placeholder={branchesLoading ? TASK_UI.loadingBranches : 'main'}
                      onChange={event => setBaseRef(event.target.value)}
                    />
                  )}
                </label>
                <label className="task-draft-check">
                  <input
                    type="checkbox"
                    checked={fetchRemote}
                    disabled={formLocked}
                    onChange={event => setFetchRemote(event.target.checked)}
                  />
                  <span>{TASK_UI.fetchRemoteLabel}</span>
                </label>
              </div>

              <div className="task-draft-row">
                <label className="task-draft-field grow">
                  <span>{TASK_UI.branchNameLabel}</span>
                  <input
                    className="input"
                    value={branchName}
                    disabled={formLocked}
                    placeholder={TASK_UI.branchNamePlaceholder}
                    onChange={event => setBranchName(event.target.value)}
                  />
                </label>
              </div>

              <div className="task-draft-row">
                <label className="task-draft-field grow">
                  <span>{TASK_UI.setupCommandLabel}</span>
                  <input
                    className="input mono"
                    value={setupCommand}
                    disabled={formLocked}
                    placeholder={TASK_UI.setupCommandPlaceholder}
                    onChange={event => setSetupCommand(event.target.value)}
                  />
                </label>
              </div>
            </>
          ) : null}
        </div>

        {activeOpId !== null ? (
          <WorktreeSetupCard
            progress={progress}
            {...(branchName.trim() !== '' ? { branchHint: branchName.trim() } : {})}
            cancelling={cancelling}
            onCancel={handleCancelSetup}
            onRetry={() => {
              setActiveOpId(null)
              setProgress(null)
              void launchTask()
            }}
            onFallbackSession={() => {
              setActiveOpId(null)
              setProgress(null)
              setMode('session')
              void launchSession()
            }}
          />
        ) : null}

        {errorMsg !== null && activeOpId === null ? (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <span>{errorMsg}</span>
          </div>
        ) : null}
      </div>

      <div className="task-draft-composer">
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
          rows={3}
          disabled={!ready || formLocked}
          placeholder={TASK_UI.draftPromptPlaceholder}
          value={prompt}
          onChange={event => setPrompt(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              handleSubmit()
            }
          }}
        />
        <div className="task-draft-actions">
          <button
            type="button"
            className="btn sm"
            disabled={runningSetup}
            onClick={onDismiss}
          >
            {TASK_UI.draftCancel}
          </button>
          <button
            type="button"
            className="btn sm pri"
            title={images.uploading ? CHAT_UI.imageWaitUpload : undefined}
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {busy ? <span className="spin" aria-hidden="true" /> : null}
            {mode === 'task' ? TASK_UI.draftSend : TASK_UI.draftSendSession}
          </button>
        </div>
      </div>
    </div>
  )
}
