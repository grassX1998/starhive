import {
  parseUiFrame,
  parseUiResponse,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMode,
  type ChatSendDelivery,
  type ChatSendV3Input,
  type ChatSubscribeResponse,
  type DeviceSummary,
  type EngineStatusMap,
  type FrameId,
  type Project,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiReqBody,
  type UiReqOp,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import { ChatRpcClient } from './chatClient'
import { FsGitClient } from './fsGitClient'
import {
  base64ToBytes,
  bytesOf,
  bytesToBase64,
  concatBytes,
  defaultSocketFactory,
  withUiFeatures,
} from './helpers'
import { ProjectsRestClient } from './projectsRest'
import { ScmRpcClient } from './scmClient'
import { TerminalChannelManager } from './terminalManager'
import {
  ConnectionError,
  UI_FEATURES,
  type ConnChannelHost,
  type ConnectionEvent,
  type ConnectionState,
  type FileChangeKind,
  type FsEntry,
  type FsStat,
  type GitBranch,
  type GitChange,
  type GitDiffBranchResult,
  type GitMergeCheckResult,
  type GitPushResponse,
  type GitRemoteEntry,
  type GitRemoteInfoResponse,
  type GitStatusResult,
  type GitWorktreeCreateResult,
  type GitWorktreeInfo,
  type ProjectListResult,
  type ProjectScmConfig,
  type ScmAccountPutBody,
  type ScmAccountSummary,
  type ScmAccountTestResponse,
  type ScmPrCreateBody,
  type ScmPrCreateResponse,
  type ScmProjectGetResponse,
  type ScmProvider,
  type ScmProxyMode,
  type SocketFactory,
  type SocketLike,
  type TaskArchiveResult,
  type TaskCreateResult,
  type TaskPrInfo,
  type TaskRemoteStatus,
  type TaskSetupProgress,
  type TerminalRegistration,
  type UiConnectionOptions,
} from './types'

export {
  base64ToBytes,
  bytesToBase64,
  concatBytes,
  ConnectionError,
  defaultSocketFactory,
  UI_FEATURES,
  type ConnectionEvent,
  type FileChangeKind,
  type FsEntry,
  type FsStat,
  type GitBranch,
  type GitChange,
  type GitDiffBranchResult,
  type GitMergeCheckResult,
  type GitPushResponse,
  type GitRemoteEntry,
  type GitRemoteInfoResponse,
  type GitStatusResult,
  type GitWorktreeCreateResult,
  type GitWorktreeInfo,
  type ProjectListResult,
  type ProjectScmConfig,
  type ScmAccountPutBody,
  type ScmAccountSummary,
  type ScmAccountTestResponse,
  type ScmPrCreateBody,
  type ScmPrCreateResponse,
  type ScmProjectGetResponse,
  type ScmProvider,
  type ScmProxyMode,
  type SocketFactory,
  type SocketLike,
  type TaskArchiveResult,
  type TaskCreateResult,
  type TaskPrInfo,
  type TaskRemoteStatus,
  type TaskSetupProgress,
  type TerminalRegistration,
  type UiConnectionOptions,
}

interface PendingRequest {
  op: UiReqOp
  resolve: (body: unknown) => void
  reject: (error: ConnectionError) => void
}

/**
 * 单一连接状态机：/ws/ui 连接、退避重连、resume 协调与各子域客户端门面。
 *
 * - 终端通道注册表由 {@link TerminalChannelManager} 管理；
 * - 文件与 Git 分块读写及 watch 引用计数由 {@link FsGitClient} 管理；
 * - 对话 RPC 与回放屏障由 {@link ChatRpcClient} 管理；
 * - 项目列表 REST 由 {@link ProjectsRestClient} 管理。
 */
export class UiConnection {
  private readonly url: string
  private readonly createSocket: SocketFactory
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly pending = new Map<FrameId, PendingRequest>()
  private readonly deviceOnline = new Map<string, boolean>()
  private readonly terminalMgr: TerminalChannelManager
  private readonly fsGit: FsGitClient
  private readonly chatClient: ChatRpcClient
  private readonly projectsRest: ProjectsRestClient
  readonly scm: ScmRpcClient
  private socket: SocketLike | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private attempt = 0
  private requestSeq = 0
  private hasOpened = false
  private disposed = false
  private currentState: ConnectionState = 'idle'
  /** 连接代次：每次 socket 打开或关闭都递增，用于丢弃跨连接的迟到响应。 */
  private connGen = 0
  /** 兜底 Blob 二进制帧的串行 FIFO 队列，确保异步解包不打乱帧顺序。 */
  private binaryQueue: Promise<void> = Promise.resolve()

  constructor(options: UiConnectionOptions) {
    this.url = withUiFeatures(options.url)
    this.createSocket = options.createSocket
    this.reconnectBaseMs = options.reconnectBaseMs ?? 500
    this.reconnectMaxMs = options.reconnectMaxMs ?? 8000
    const fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        if (typeof fetch !== 'function') {
          return Promise.reject(new TypeError('fetch is not available'))
        }
        return fetch(input, init)
      })
    this.projectsRest = new ProjectsRestClient(fetchImpl)

    const host: ConnChannelHost = {
      isOpen: () => this.isOpen,
      connGen: () => this.connGen,
      request: (op, body) => this.request(op, body),
      emit: event => this.emit(event),
    }
    this.fsGit = new FsGitClient(host)
    this.chatClient = new ChatRpcClient(host)
    this.scm = new ScmRpcClient(host)
    this.terminalMgr = new TerminalChannelManager({
      ...host,
      isDeviceOnline: deviceId => this.deviceOnline.get(deviceId),
      sendBinary: bytes => this.socket?.send(bytes),
    })
  }

  get state(): ConnectionState {
    return this.currentState
  }

  get isOpen(): boolean {
    return this.socket !== undefined && this.socket.readyState === 1
  }

  subscribe(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 只订阅项目列表的全量推送；返回取消函数。 */
  subscribeProjects(listener: (projects: Project[]) => void): () => void {
    return this.subscribe(event => {
      if (event.type === 'projects') listener(event.projects)
    })
  }

  connect(): void {
    if (this.disposed) return
    this.setState('connecting')
    this.openSocket()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.chatClient.dispose()
    this.rejectPending()
    const socket = this.socket
    this.socket = undefined
    try {
      socket?.close()
    } catch {
      // 已关闭的 socket 忽略。
    }
    this.setState('idle')
    this.binaryQueue = Promise.resolve()
    this.listeners.clear()
    this.terminalMgr.dispose()
  }

  // -------------------------------------------------------------------------
  // 终端通道（委托 TerminalChannelManager）
  // -------------------------------------------------------------------------

  subscribeTerminalData(key: string, listener: (data: Uint8Array) => void): () => void {
    return this.terminalMgr.subscribeTerminalData(key, listener)
  }

  addTerminal(registration: TerminalRegistration): void {
    this.terminalMgr.addTerminal(registration)
  }

  attachTerminal(key: string): void {
    this.terminalMgr.attachTerminal(key)
  }

  detachTerminal(key: string): void {
    this.terminalMgr.detachTerminal(key)
  }

  removeTerminal(key: string, sendClose: boolean): void {
    this.terminalMgr.removeTerminal(key, sendClose)
  }

  resizeTerminal(
    key: string,
    cols: number,
    rows: number,
    options?: { force?: boolean },
  ): void {
    this.terminalMgr.resizeTerminal(key, cols, rows, options)
  }

  writeTerminal(key: string, data: string | Uint8Array): void {
    this.terminalMgr.writeTerminal(key, data)
  }

  reopenTerminal(key: string): void {
    this.terminalMgr.reopenTerminal(key)
  }

  // -------------------------------------------------------------------------
  // fs.* 与 git.*（委托 FsGitClient）
  // -------------------------------------------------------------------------

  listDirectory(deviceId: string, path: string): Promise<FsEntry[]> {
    return this.fsGit.listDirectory(deviceId, path)
  }

  statFile(deviceId: string, path: string): Promise<FsStat> {
    return this.fsGit.statFile(deviceId, path)
  }

  readFile(deviceId: string, path: string): Promise<{ content: string; totalSize: number }> {
    return this.fsGit.readFile(deviceId, path)
  }

  readFileChunks(
    deviceId: string,
    path: string,
    maxBytes?: number,
  ): Promise<Uint8Array<ArrayBuffer>[]> {
    return this.fsGit.readFileChunks(deviceId, path, maxBytes)
  }

  readFileBytes(
    deviceId: string,
    path: string,
    maxBytes?: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    return this.fsGit.readFileBytes(deviceId, path, maxBytes)
  }

  writeFile(
    deviceId: string,
    path: string,
    content: string,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    return this.fsGit.writeFile(deviceId, path, content, baseSha256)
  }

  writeFileBytes(
    deviceId: string,
    path: string,
    bytes: Uint8Array,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    return this.fsGit.writeFileBytes(deviceId, path, bytes, baseSha256)
  }

  makeDirectory(deviceId: string, path: string, recursive = true): Promise<void> {
    return this.fsGit.makeDirectory(deviceId, path, recursive)
  }

  renamePath(deviceId: string, from: string, to: string): Promise<void> {
    return this.fsGit.renamePath(deviceId, from, to)
  }

  deletePath(deviceId: string, path: string, recursive = true): Promise<void> {
    return this.fsGit.deletePath(deviceId, path, recursive)
  }

  watchFile(deviceId: string, path: string): Promise<string> {
    return this.fsGit.watchFile(deviceId, path)
  }

  unwatchFile(deviceId: string, path: string): Promise<void> {
    return this.fsGit.unwatchFile(deviceId, path)
  }

  gitStatus(deviceId: string, root: string): Promise<GitStatusResult> {
    return this.fsGit.gitStatus(deviceId, root)
  }

  gitBranches(deviceId: string, root: string): Promise<UiResBody<'git.branches'>> {
    return this.fsGit.gitBranches(deviceId, root)
  }

  gitCheckout(deviceId: string, root: string, branch: string): Promise<void> {
    return this.fsGit.gitCheckout(deviceId, root, branch)
  }

  gitStage(deviceId: string, root: string, paths: string[]): Promise<void> {
    return this.fsGit.gitStage(deviceId, root, paths)
  }

  gitUnstage(deviceId: string, root: string, paths: string[]): Promise<void> {
    return this.fsGit.gitUnstage(deviceId, root, paths)
  }

  gitDiscard(deviceId: string, root: string, paths: string[]): Promise<void> {
    return this.fsGit.gitDiscard(deviceId, root, paths)
  }

  gitCommit(deviceId: string, root: string, message: string): Promise<void> {
    return this.fsGit.gitCommit(deviceId, root, message)
  }

  gitDiffBase(
    deviceId: string,
    root: string,
    path: string,
    ref: 'HEAD' | 'INDEX' | 'MERGE_BASE',
    baseRef?: string,
  ): Promise<string> {
    return this.fsGit.gitDiffBase(deviceId, root, path, ref, baseRef)
  }

  gitWorktreeList(deviceId: string, root: string): Promise<UiResBody<'git.worktreeList'>> {
    return this.fsGit.gitWorktreeList(deviceId, root)
  }

  gitWorktreeCreate(
    deviceId: string,
    body: Omit<UiReqBody<'git.worktreeCreate'>, 'deviceId'>,
  ): Promise<GitWorktreeCreateResult> {
    return this.fsGit.gitWorktreeCreate(deviceId, body)
  }

  gitWorktreeRemove(
    deviceId: string,
    root: string,
    path: string,
    force?: boolean,
  ): Promise<void> {
    return this.fsGit.gitWorktreeRemove(deviceId, root, path, force)
  }

  gitBranchRename(
    deviceId: string,
    root: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    return this.fsGit.gitBranchRename(deviceId, root, oldName, newName)
  }

  gitBranchDelete(
    deviceId: string,
    root: string,
    branch: string,
    force?: boolean,
  ): Promise<void> {
    return this.fsGit.gitBranchDelete(deviceId, root, branch, force)
  }

  gitDiffBranch(deviceId: string, root: string, baseRef: string): Promise<GitDiffBranchResult> {
    return this.fsGit.gitDiffBranch(deviceId, root, baseRef)
  }

  gitMergeCheck(
    deviceId: string,
    root: string,
    branch: string,
    baseRef: string,
  ): Promise<GitMergeCheckResult> {
    return this.fsGit.gitMergeCheck(deviceId, root, branch, baseRef)
  }

  // -------------------------------------------------------------------------
  // chat.*（委托 ChatRpcClient）
  // -------------------------------------------------------------------------

  listChats(
    deviceId: string,
    options?: { includeClosed?: boolean; includeArchived?: boolean; cursor?: string },
  ): Promise<UiResBody<'chat.list'>> {
    return this.chatClient.listChats(deviceId, options)
  }

  createChat(
    deviceId: string,
    engine: ChatEngine,
    cwd: string,
    mode?: ChatMode,
  ): Promise<{ chatId: string }> {
    return this.chatClient.createChat(deviceId, engine, cwd, mode)
  }

  sendChat(
    deviceId: string,
    chatId: string,
    text: string,
    attachments?: ChatAttachment[],
  ): Promise<void> {
    return this.chatClient.sendChat(deviceId, chatId, text, attachments)
  }

  interruptChat(deviceId: string, chatId: string): Promise<void> {
    return this.chatClient.interruptChat(deviceId, chatId)
  }

  approveChat(
    deviceId: string,
    chatId: string,
    requestId: string,
    decision: UiReqBody<'chat.approve'>['decision'],
    options?: {
      proposalId?: string
      message?: string
      edited?: { proposalId: string; text: string }
      nextMode?: ChatMode
    },
  ): Promise<void> {
    return this.chatClient.approveChat(deviceId, chatId, requestId, decision, options)
  }

  sendChatV3(
    deviceId: string,
    chatId: string,
    body: {
      clientMessageId: string
      input: ChatSendV3Input
      delivery?: ChatSendDelivery
      revertVersion?: number
    },
  ): Promise<void> {
    return this.chatClient.sendChatV3(deviceId, chatId, body)
  }

  chatAnswer(
    deviceId: string,
    chatId: string,
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> {
    return this.chatClient.chatAnswer(deviceId, chatId, requestId, answer)
  }

  chatSetModel(
    deviceId: string,
    chatId: string,
    model: {
      model: string
      variant?: string
      effort?: string
      thinking?: boolean
    },
  ): Promise<void> {
    return this.chatClient.chatSetModel(deviceId, chatId, model)
  }

  chatQueueEdit(
    deviceId: string,
    chatId: string,
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<void> {
    return this.chatClient.chatQueueEdit(deviceId, chatId, clientMessageId, version, op, text)
  }

  setChatMode(deviceId: string, chatId: string, mode: ChatMode): Promise<void> {
    return this.chatClient.setChatMode(deviceId, chatId, mode)
  }

  catalogChat(deviceId: string, chatId: string): Promise<UiResBody<'chat.catalog'>> {
    return this.chatClient.catalogChat(deviceId, chatId)
  }

  chatFork(
    deviceId: string,
    chatId: string,
    body: { opId?: string; messageId: string; files?: boolean; rewindFiles?: boolean },
  ): Promise<UiResBody<'chat.fork'>> {
    return this.chatClient.chatFork(deviceId, chatId, body)
  }

  chatRewindFiles(
    deviceId: string,
    chatId: string,
    messageId: string,
    opId?: string,
  ): Promise<UiResBody<'chat.rewindFiles'>> {
    return this.chatClient.chatRewindFiles(deviceId, chatId, messageId, opId)
  }

  chatRevert(
    deviceId: string,
    chatId: string,
    body: { opId?: string; op: 'stage' | 'clear' | 'commit'; messageId?: string; version?: number },
  ): Promise<UiResBody<'chat.revert'>> {
    return this.chatClient.chatRevert(deviceId, chatId, body)
  }

  chatCompact(deviceId: string, chatId: string): Promise<UiResBody<'chat.compact'>> {
    return this.chatClient.chatCompact(deviceId, chatId)
  }

  chatRename(deviceId: string, chatId: string, title: string): Promise<UiResBody<'chat.rename'>> {
    return this.chatClient.chatRename(deviceId, chatId, title)
  }

  chatArchive(
    deviceId: string,
    chatId: string,
    archived: boolean,
  ): Promise<UiResBody<'chat.archive'>> {
    return this.chatClient.chatArchive(deviceId, chatId, archived)
  }

  createTask(
    deviceId: string,
    body: Omit<UiReqBody<'task.create'>, 'deviceId'>,
  ): Promise<TaskCreateResult> {
    return this.chatClient.createTask(deviceId, body)
  }

  cancelTaskSetup(deviceId: string, opId: string): Promise<{ cancelled: boolean }> {
    return this.chatClient.cancelTaskSetup(deviceId, opId)
  }

  archiveTask(deviceId: string, chatId: string, force?: boolean, options?: { archiveSubtasks?: boolean; forceSubtasks?: boolean }): Promise<TaskArchiveResult> {
    return this.chatClient.archiveTask(deviceId, chatId, force, options)
  }

  stopChatTask(deviceId: string, chatId: string, toolId: string, childRef?: string): Promise<UiResBody<'chat.stopTask'>> {
    return this.chatClient.stopChatTask(deviceId, chatId, toolId, childRef)
  }

  chatMcp(
    deviceId: string,
    chatId: string,
    body: { op: 'status' | 'toggle' | 'reconnect'; name?: string; enabled?: boolean },
  ): Promise<UiResBody<'chat.mcp'>> {
    return this.chatClient.chatMcp(deviceId, chatId, body)
  }

  chatExport(
    deviceId: string,
    chatId: string,
    format: 'markdown' | 'json',
  ): Promise<UiResBody<'chat.export'>> {
    return this.chatClient.chatExport(deviceId, chatId, format)
  }

  chatDiff(
    deviceId: string,
    chatId: string,
    body: { scope: 'turn' | 'chat'; messageId?: string },
  ): Promise<UiResBody<'chat.diff'>> {
    return this.chatClient.chatDiff(deviceId, chatId, body)
  }

  chatChildHistory(
    deviceId: string,
    chatId: string,
    body: { childRef: string; cursor?: string },
  ): Promise<UiResBody<'chat.childHistory'>> {
    return this.chatClient.chatChildHistory(deviceId, chatId, body)
  }

  chatHistory(
    deviceId: string,
    chatId: string,
    body: { beforeSeq: number; limitTurns?: number },
  ): Promise<UiResBody<'chat.history'>> {
    return this.chatClient.chatHistory(deviceId, chatId, body)
  }

  getChatBlobChunk(
    deviceId: string,
    chatId: string,
    blobId: string,
    offset: number,
    length: number,
  ): Promise<UiResBody<'chat.blobGet'>> {
    return this.chatClient.getChatBlobChunk(deviceId, chatId, blobId, offset, length)
  }

  fetchChatBlob(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options?: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    },
  ): Promise<Uint8Array> {
    return this.chatClient.fetchChatBlob(deviceId, chatId, blobRef, options)
  }

  fetchChatBlobText(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options?: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    },
  ): Promise<string> {
    return this.chatClient.fetchChatBlobText(deviceId, chatId, blobRef, options)
  }

  closeChat(deviceId: string, chatId: string): Promise<void> {
    return this.chatClient.closeChat(deviceId, chatId)
  }

  subscribeChat(
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<ChatSubscribeResponse> {
    return this.chatClient.subscribeChat(deviceId, chatId, fromSeq)
  }

  unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    return this.chatClient.unsubscribeChat(deviceId, chatId)
  }

  // -------------------------------------------------------------------------
  // /api/projects REST（委托 ProjectsRestClient）
  // -------------------------------------------------------------------------

  listProjects(): Promise<ProjectListResult> {
    return this.projectsRest.listProjects()
  }

  addProject(deviceId: string, path: string): Promise<Project> {
    return this.projectsRest.addProject(deviceId, path)
  }

  removeProject(deviceId: string, path: string): Promise<void> {
    return this.projectsRest.removeProject(deviceId, path)
  }

  // -------------------------------------------------------------------------
  // WebSocket 生命周期、重连、resume 与事件分发
  // -------------------------------------------------------------------------

  private openSocket(): void {
    if (this.disposed) return
    let socket: SocketLike
    try {
      socket = this.createSocket(this.url)
    } catch {
      this.handleClose()
      return
    }
    this.socket = socket
    socket.onopen = () => this.handleOpen()
    socket.onmessage = event => this.handleMessage(event.data)
    socket.onclose = () => this.handleClose()
    socket.onerror = () => {
      // onclose 随后到达；这里不重复改状态。
    }
  }

  private handleOpen(): void {
    if (this.disposed) return
    this.attempt = 0
    this.connGen += 1
    this.setState('open')
    const resuming = this.hasOpened
    this.hasOpened = true
    if (resuming) {
      this.resume()
      return
    }
    void this.request('devices.subscribe', {})
      .then(body => {
        const { devices } = body as UiResBody<'devices.subscribe'>
        this.rememberDevices(devices)
        this.emit({ type: 'devices', devices })
        this.terminalMgr.openAllAttached()
      })
      .catch(() => {
        // 订阅失败时连接状态仍由后续帧/关闭事件决定。
      })
  }

  private resume(): void {
    const connGen = this.connGen
    const { targets, generations, terminals } = this.terminalMgr.collectForResume(connGen)
    const { requestedWatches, watches } = this.fsGit.collectForResume()
    const { chatGenerations, chats } = this.chatClient.collectForResume(connGen)
    const body: UiReqBody<'resume'> = {}
    if (terminals.length > 0) body.terminals = terminals
    if (watches.length > 0) body.watches = watches
    if (chats.length > 0) body.chats = chats
    void this.request('resume', body)
      .then(response => {
        this.rememberDevices(response.devices)
        this.emit({ type: 'devices', devices: response.devices })
        this.emit({ type: 'updates', updates: response.updates })
        this.terminalMgr.applyResume(response, generations, connGen)
        this.fsGit.applyResume(response, requestedWatches, connGen)
        this.chatClient.applyResume(response, connGen, chatGenerations)
      })
      .catch(() => {
        this.chatClient.failResume(connGen)
        this.terminalMgr.failResume(targets, generations)
      })
  }

  private rememberDevices(devices: DeviceSummary[]): void {
    for (const device of devices) this.deviceOnline.set(device.deviceId, device.status === 'online')
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed) return
    if (typeof raw === 'string') {
      this.handleText(raw)
      return
    }
    const bytes = bytesOf(raw)
    if (bytes !== undefined) {
      this.terminalMgr.handleBinary(bytes)
      return
    }
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      const gen = this.connGen
      const read = raw.arrayBuffer()
      this.binaryQueue = this.binaryQueue
        .then(() => read)
        .then(buffer => {
          if (this.disposed || this.connGen !== gen) return
          this.terminalMgr.handleBinary(new Uint8Array(buffer))
        })
        .catch(() => {
          // 忽略单个损坏 Blob 读取失败，避免中断后续帧链。
        })
    }
  }

  private handleText(text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok) return
    const frame = parsed.frame
    if (frame.t === 'res') {
      const pending = this.pending.get(frame.id)
      if (pending === undefined) return
      this.pending.delete(frame.id)
      const response = parseUiResponse(pending.op, text)
      if (!response.ok) {
        pending.reject(new ConnectionError('BAD_REQUEST', response.error.message))
        return
      }
      if (response.frame.ok) pending.resolve(response.frame.body)
      else pending.reject(new ConnectionError(response.frame.error.code, response.frame.error.message))
      return
    }
    if (frame.t === 'evt') this.handleEvent(frame.op, frame.body)
  }

  private handleEvent(op: UiEvtOp, body: unknown): void {
    switch (op) {
      case 'device.status': {
        const { device } = body as { device: DeviceSummary }
        this.deviceOnline.set(device.deviceId, device.status === 'online')
        this.emit({ type: 'device', device })
        if (device.status === 'online') this.terminalMgr.retryDevice(device.deviceId)
        break
      }
      case 'update.status': {
        const { update } = body as { update: UpdateRecord }
        this.emit({ type: 'update', update })
        break
      }
      case 'projects': {
        const { projects } = body as { projects: Project[] }
        this.emit({ type: 'projects', projects })
        break
      }
      case 'exec.output': {
        this.emit({
          type: 'exec-output',
          ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-output' }>, 'type'>),
        })
        break
      }
      case 'exec.exit': {
        this.emit({
          type: 'exec-exit',
          ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-exit' }>, 'type'>),
        })
        break
      }
      case 'term.closed': {
        this.terminalMgr.handleTermClosed(body as { channel: number; reason: TermClosedReason })
        break
      }
      case 'fs.changed': {
        const changed = body as {
          deviceId: string
          watchId: string
          path: string
          kind: FileChangeKind
        }
        this.emit({
          type: 'fs-changed',
          deviceId: changed.deviceId,
          watchId: changed.watchId,
          path: changed.path,
          kind: changed.kind,
        })
        break
      }
      case 'device.removed': {
        const { deviceId } = body as { deviceId: string }
        this.deviceOnline.delete(deviceId)
        this.emit({ type: 'device-removed', deviceId })
        break
      }
      case 'chat.event': {
        this.chatClient.handleChatEvent(body)
        break
      }
      case 'chats.changed': {
        const { deviceId } = body as { deviceId: string }
        this.emit({ type: 'chats-changed', deviceId })
        break
      }
      case 'agentConfig.changed': {
        const { rev } = body as UiEvtBody<'agentConfig.changed'>
        this.emit({ type: 'agent-config-changed', rev })
        break
      }
      case 'agentConfig.deviceStatus': {
        const status = body as UiEvtBody<'agentConfig.deviceStatus'>
        this.emit({
          type: 'agent-config-device-status',
          deviceId: status.deviceId,
          ...(status.appliedRev === undefined ? {} : { appliedRev: status.appliedRev }),
          ...(status.pendingRev === undefined ? {} : { pendingRev: status.pendingRev }),
          ...(status.error === undefined ? {} : { error: status.error }),
        })
        break
      }
      case 'engines.status': {
        const status = body as { deviceId: string; engines: EngineStatusMap }
        this.emit({
          type: 'engines-status',
          deviceId: status.deviceId,
          engines: status.engines,
        })
        break
      }
      case 'task.setupProgress': {
        const progress = body as UiEvtBody<'task.setupProgress'>
        this.emit({
          type: 'task-setup-progress',
          ...progress,
        })
        break
      }
      case 'task.remoteStatus': {
        const remote = body as UiEvtBody<'task.remoteStatus'>
        this.emit({
          type: 'task-remote-status',
          ...remote,
        })
        break
      }
      default:
        break
    }
  }

  private handleClose(): void {
    this.socket = undefined
    this.connGen += 1
    this.binaryQueue = Promise.resolve()
    this.rejectPending()
    if (this.disposed) return
    this.terminalMgr.resetOnClose()
    this.fsGit.resetOnClose()
    this.chatClient.resetOnClose()
    this.setState('reconnecting')
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.timer !== undefined || this.disposed) return
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** this.attempt)
    this.attempt += 1
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed) return
      this.openSocket()
    }, delay)
  }

  private rejectPending(): void {
    for (const pending of this.pending.values()) {
      pending.reject(new ConnectionError('INTERNAL', 'connection closed'))
    }
    this.pending.clear()
  }

  private request<T extends UiReqOp>(op: T, body: UiReqBody<T>): Promise<UiResBody<T>> {
    if (!this.isOpen || this.socket === undefined) {
      return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    }
    const id = ++this.requestSeq
    return new Promise<UiResBody<T>>((resolve, reject) => {
      this.pending.set(id, {
        op,
        resolve: value => resolve(value as UiResBody<T>),
        reject,
      })
      try {
        this.socket?.send(JSON.stringify({ t: 'req', id, op, body }))
      } catch {
        this.pending.delete(id)
        reject(new ConnectionError('INTERNAL', 'failed to send frame'))
      }
    })
  }

  private setState(state: ConnectionState): void {
    if (this.currentState === state) return
    this.currentState = state
    this.emit({ type: 'state', state })
  }

  private emit(event: ConnectionEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
