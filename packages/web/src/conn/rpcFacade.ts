import type {
  ChatAttachment,
  ChatBlobRef,
  ChatEngine,
  ChatMode,
  ChatSendDelivery,
  ChatSendV3Input,
  ChatSubscribeResponse,
  UiReqBody,
  UiResBody,
} from '@starhive/protocol'

import { BotRpcClient } from './botClient'
import { ChatRpcClient } from './chatClient'
import { FsGitClient } from './fsGitClient'
import { HostAgentRpcClient } from './hostAgentClient'
import { ScmRpcClient } from './scmClient'
import { TerminalChannelManager } from './terminalManager'
import type {
  ConnChannelHost,
  FsEntry,
  FsStat,
  GitDiffBranchResult,
  GitMergeCheckResult,
  GitStatusResult,
  GitWorktreeCreateResult,
  TaskArchiveResult,
  TaskCreateResult,
  TerminalRegistration,
} from './types'

/**
 * WS 子域 RPC 转发门面基类：汇总 terminal / fs / git / chat / scm 客户端方法，
 * 让 {@link UiConnection} 聚焦连接状态机、重连退避与帧分发。
 */
export class UiRpcFacade {
  protected readonly terminalMgr: TerminalChannelManager
  protected readonly fsGit: FsGitClient
  protected readonly chatClient: ChatRpcClient
  readonly scm: ScmRpcClient
  readonly hostAgent: HostAgentRpcClient
  readonly bot: BotRpcClient

  constructor(
    host: ConnChannelHost,
    terminalDeps: {
      isDeviceOnline: (deviceId: string) => boolean | undefined
      sendBinary: (bytes: Uint8Array) => void
    },
  ) {
    this.fsGit = new FsGitClient(host)
    this.chatClient = new ChatRpcClient(host)
    this.scm = new ScmRpcClient(host)
    this.hostAgent = new HostAgentRpcClient(host)
    this.bot = new BotRpcClient(host)
    this.terminalMgr = new TerminalChannelManager({
      ...host,
      ...terminalDeps,
    })
  }

  // 终端通道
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
  resizeTerminal(key: string, cols: number, rows: number, options?: { force?: boolean }): void {
    this.terminalMgr.resizeTerminal(key, cols, rows, options)
  }
  writeTerminal(key: string, data: string | Uint8Array): void {
    this.terminalMgr.writeTerminal(key, data)
  }
  reopenTerminal(key: string): void {
    this.terminalMgr.reopenTerminal(key)
  }

  // fs.* 与 git.*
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
  uploadAttachmentFile(
    deviceId: string,
    path: string,
    file: Blob,
    onProgress?: (uploadedBytes: number, totalBytes: number) => void,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    return this.fsGit.uploadAttachmentFile(deviceId, path, file, onProgress)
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
  gitWorktreeRemove(deviceId: string, root: string, path: string, force?: boolean): Promise<void> {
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
  gitBranchDelete(deviceId: string, root: string, branch: string, force?: boolean): Promise<void> {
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

  // chat.* 与 task.*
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
    accountOptions?: { accountId?: string; accountPinned?: boolean },
  ): Promise<{ chatId: string }> {
    return this.chatClient.createChat(deviceId, engine, cwd, mode, accountOptions)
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
    model: { model: string; variant?: string; effort?: string; thinking?: boolean },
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
  setTaskIntent(
    deviceId: string,
    body: Omit<UiReqBody<'task.setIntent'>, 'deviceId'>,
  ): Promise<UiResBody<'task.setIntent'>> {
    return this.chatClient.setTaskIntent(deviceId, body)
  }
  setTaskRecyclePolicy(
    deviceId: string,
    body: Omit<UiReqBody<'task.setRecyclePolicy'>, 'deviceId'>,
  ): Promise<UiResBody<'task.setRecyclePolicy'>> {
    return this.chatClient.setTaskRecyclePolicy(deviceId, body)
  }
  promoteTaskWorkspace(
    deviceId: string,
    body: Omit<UiReqBody<'task.promoteWorkspace'>, 'deviceId'>,
  ): Promise<UiResBody<'task.promoteWorkspace'>> {
    return this.chatClient.promoteTaskWorkspace(deviceId, body)
  }
  respondTaskPromotion(
    deviceId: string,
    body: Omit<UiReqBody<'task.respondPromotion'>, 'deviceId'>,
  ): Promise<UiResBody<'task.respondPromotion'>> {
    return this.chatClient.respondTaskPromotion(deviceId, body)
  }
  reopenTask(
    deviceId: string,
    body: Omit<UiReqBody<'task.reopen'>, 'deviceId'>,
  ): Promise<UiResBody<'task.reopen'>> {
    return this.chatClient.reopenTask(deviceId, body)
  }
  archiveTask(
    deviceId: string,
    chatId: string,
    force?: boolean,
    options?: {
      archiveSubtasks?: boolean
      forceSubtasks?: boolean
      archiveChildren?: boolean
      forceChildren?: boolean
      archiveOwnerPlan?: boolean
      keepBranch?: boolean
      rollbackChanges?: boolean
      dismissFindingPermanently?: boolean
      dismissFindingReason?: string
    },
  ): Promise<TaskArchiveResult> {
    return this.chatClient.archiveTask(deviceId, chatId, force, options)
  }
  executeTaskStagingDrafts(
    deviceId: string,
    body: Omit<UiReqBody<'task.executeStagingDrafts'>, 'deviceId'>,
  ): Promise<UiResBody<'task.executeStagingDrafts'>> {
    return this.chatClient.executeTaskStagingDrafts(deviceId, body)
  }
  projectInspect(
    deviceId: string,
    projectPath: string,
  ): Promise<UiResBody<'project.inspect'>> {
    return this.chatClient.projectInspect(deviceId, projectPath)
  }
  projectGitInit(
    deviceId: string,
    body: Omit<UiReqBody<'project.gitInit'>, 'deviceId'>,
  ): Promise<UiResBody<'project.gitInit'>> {
    return this.chatClient.projectGitInit(deviceId, body)
  }
  mergeTaskLocal(
    deviceId: string,
    body: Omit<UiReqBody<'task.mergeLocal'>, 'deviceId'>,
  ): Promise<UiResBody<'task.mergeLocal'>> {
    return this.chatClient.mergeTaskLocal(deviceId, body)
  }
  taskDiff(
    deviceId: string,
    chatId: string,
    opts?: Omit<UiReqBody<'task.diff'>, 'deviceId' | 'chatId'>,
  ): Promise<UiResBody<'task.diff'>> {
    return this.chatClient.taskDiff(deviceId, chatId, opts)
  }

  taskNonGitDiff(
    deviceId: string,
    chatId: string,
  ): Promise<UiResBody<'task.nonGitDiff'>> {
    return this.chatClient.taskNonGitDiff(deviceId, chatId)
  }
  taskRollback(
    deviceId: string,
    body: Omit<UiReqBody<'task.rollback'>, 'deviceId'>,
  ): Promise<UiResBody<'task.rollback'>> {
    return this.chatClient.taskRollback(deviceId, body)
  }
  taskApplyCopy(
    deviceId: string,
    body: Omit<UiReqBody<'task.applyCopy'>, 'deviceId'>,
  ): Promise<UiResBody<'task.applyCopy'>> {
    return this.chatClient.taskApplyCopy(deviceId, body)
  }
  stopChatTask(
    deviceId: string,
    chatId: string,
    toolId: string,
    childRef?: string,
  ): Promise<UiResBody<'chat.stopTask'>> {
    return this.chatClient.stopChatTask(deviceId, chatId, toolId, childRef)
  }
  muteChatStall(
    deviceId: string,
    chatId: string,
    turnId?: string,
  ): Promise<UiResBody<'chat.muteStall'>> {
    return this.chatClient.muteChatStall(deviceId, chatId, turnId)
  }
  restartChatEngine(
    deviceId: string,
    chatId: string,
  ): Promise<UiResBody<'chat.restartEngine'>> {
    return this.chatClient.restartChatEngine(deviceId, chatId)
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
  subscribeChat(deviceId: string, chatId: string, fromSeq: number): Promise<ChatSubscribeResponse> {
    return this.chatClient.subscribeChat(deviceId, chatId, fromSeq)
  }
  unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    return this.chatClient.unsubscribeChat(deviceId, chatId)
  }
}
