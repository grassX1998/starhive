import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'

import type { ChatEngine, TaskMergeMethod } from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import { isNamedPipePath, windowsNamedPipePath } from '../chat/socket-path.js'
import type { GitManager } from '../git/runner.js'
import { createPersistedChatTokenStore } from '../ipcTokenStore.js'
import { silentLogger, type Logger } from '../log.js'
import type { CodeReviewService } from './codeReview.js'
import type { DeliveryAutopilot } from './deliveryAutopilot.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import { readTaskRemoteStatus } from './remoteStatusStore.js'
import type { TaskMonitor } from './taskMonitor.js'

export interface TaskBridgeDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getTaskMonitor: () => TaskMonitor | null
  getDeliveryAutopilot: () => DeliveryAutopilot | null
  getCodeReview?: () => CodeReviewService | null
  nodePath?: string
  logger?: Logger
}

export interface TaskBridgeContext {
  socketPath: string
  binDir: string
  token: string
}

export interface TaskBridgeServer {
  start(): Promise<void>
  stop(): Promise<void>
  issueForChat(chatId: string): Promise<TaskBridgeContext>
  revokeForChat(chatId: string): void
}

const MAX_BODY_BYTES = 256 * 1024

function renderCliScript(nodeExecPath: string): string {
  return `#!${nodeExecPath}
'use strict'
const fs = require('node:fs')
const http = require('node:http')

const socketPath = process.env.STARHIVE_TASK_BRIDGE_SOCKET
const token = process.env.STARHIVE_TASK_BRIDGE_TOKEN

if (!socketPath || !token) {
  console.error('starhive-task: 当前会话未启用 Starhive Task 桥接上下文（仅 Task Worktree 会话可用）')
  process.exit(1)
}

function parseFlags(argv) {
  const flags = {}
  const pos = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      pos.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i += 1
    }
  }
  return { pos, flags }
}

function boolFlag(val) {
  if (val === undefined) return undefined
  if (val === true || val === 'true' || val === 'on' || val === '1') return true
  if (val === false || val === 'false' || val === 'off' || val === '0') return false
  return undefined
}

function readBodyFromFlags(flags) {
  const hasBody = flags.body !== undefined
  const hasBodyFile = flags['body-file'] !== undefined
  if (hasBody && hasBodyFile) {
    throw new Error('--body 与 --body-file 不能同时使用')
  }
  if (hasBody) {
    if (typeof flags.body !== 'string') {
      throw new Error('--body 缺少参数值')
    }
    return flags.body
  }
  if (hasBodyFile) {
    if (typeof flags['body-file'] !== 'string' || !flags['body-file'].trim()) {
      throw new Error('--body-file 缺少文件路径')
    }
    const target = flags['body-file']
    try {
      return target === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(target, 'utf8')
    } catch (err) {
      throw new Error('无法读取 --body-file (' + target + '): ' + (err instanceof Error ? err.message : String(err)))
    }
  }
  return undefined
}

function callBridge(action, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action, payload })
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed = null
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = null
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed && parsed.ok) {
            resolve(parsed.data)
          } else {
            reject(new Error((parsed && parsed.error) || text || ('HTTP ' + res.statusCode)))
          }
        })
      },
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function main() {
  const args = process.argv.slice(2)
  const cmd = args[0]
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log([
      '用法: starhive-task <subcommand> [options]',
      '  status                               查看分支、PR、CI 与托管状态',
      '  fetch                                拉取远端引用（复用 Broker 凭据）',
      '  push [--force-with-lease]            推送当前 Task 分支',
      '  pr create --title <t> [--body <b> | --body-file <path|->] [--base <b>] [--draft] [--auto-merge] [--merge-method squash|merge|rebase] [--auto-fix-ci] [--auto-resolve-conflict]',
      '  pr update [--title <t>] [--body <b> | --body-file <path|->] [--auto-merge on|off] [--merge-method ...] [--auto-fix-ci on|off] [--auto-resolve-conflict on|off]',
      '  ci-logs [--failed]                   获取失败 CI 脱敏日志',
      '  pause [--reason <text>]              暂停当前 Task 自动托管',
      '  review [--engine <claude|codex|opencode|agy>] [--base <ref>] [--focus <text>] [--latest]  按需执行跨引擎异构对抗评审或查看最近结果',
    ].join('\\n'))
    return
  }

  if (cmd === 'status') {
    const data = await callBridge('status', {})
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'fetch') {
    const data = await callBridge('fetch', {})
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'push') {
    const { flags } = parseFlags(args.slice(1))
    const data = await callBridge('push', {
      forceWithLease: Boolean(flags['force-with-lease']),
    })
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'ci-logs') {
    const data = await callBridge('ci-logs', {})
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'pause') {
    const { flags } = parseFlags(args.slice(1))
    const data = await callBridge('pause', {
      reason: typeof flags.reason === 'string' ? flags.reason : 'Agent 主动暂停自动托管',
    })
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'review') {
    const { flags } = parseFlags(args.slice(1))
    const data = await callBridge('review', {
      ...(typeof flags.engine === 'string' ? { reviewerEngine: flags.engine } : {}),
      ...(typeof flags.base === 'string' ? { baseRef: flags.base } : {}),
      ...(typeof flags.focus === 'string' ? { focus: flags.focus } : {}),
      ...(boolFlag(flags.latest) === true ? { latest: true } : {}),
    })
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (cmd === 'pr') {
    const sub = args[1]
    const { flags } = parseFlags(args.slice(2))
    if (sub === 'create') {
      if (typeof flags.title !== 'string' || !flags.title.trim()) {
        throw new Error('缺少必需参数 --title')
      }
      const body = readBodyFromFlags(flags)
      const data = await callBridge('pr.create', {
        title: flags.title,
        ...(body !== undefined ? { body } : {}),
        ...(typeof flags.base === 'string' ? { baseBranch: flags.base } : {}),
        ...(boolFlag(flags.draft) !== undefined ? { draft: boolFlag(flags.draft) } : {}),
        ...(boolFlag(flags['auto-merge']) !== undefined ? { autoMerge: boolFlag(flags['auto-merge']) } : {}),
        ...(typeof flags['merge-method'] === 'string' ? { mergeMethod: flags['merge-method'] } : {}),
        ...(boolFlag(flags['auto-fix-ci']) !== undefined ? { autoFixCi: boolFlag(flags['auto-fix-ci']) } : {}),
        ...(boolFlag(flags['auto-resolve-conflict']) !== undefined
          ? { autoResolveConflict: boolFlag(flags['auto-resolve-conflict']) }
          : {}),
      })
      console.log(JSON.stringify(data, null, 2))
      return
    }
    if (sub === 'update') {
      if (flags.title !== undefined && (typeof flags.title !== 'string' || !flags.title.trim())) {
        throw new Error('--title 不能为空')
      }
      const body = readBodyFromFlags(flags)
      const payload = {
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(boolFlag(flags['auto-merge']) !== undefined ? { autoMerge: boolFlag(flags['auto-merge']) } : {}),
        ...(typeof flags['merge-method'] === 'string' ? { mergeMethod: flags['merge-method'] } : {}),
        ...(boolFlag(flags['auto-fix-ci']) !== undefined ? { autoFixCi: boolFlag(flags['auto-fix-ci']) } : {}),
        ...(boolFlag(flags['auto-resolve-conflict']) !== undefined
          ? { autoResolveConflict: boolFlag(flags['auto-resolve-conflict']) }
          : {}),
      }
      if (Object.keys(payload).length === 0) {
        throw new Error('pr update 至少需要指定一个更新参数（--title / --body / --body-file / --auto-merge / --merge-method / --auto-fix-ci / --auto-resolve-conflict）')
      }
      const data = await callBridge('pr.update', payload)
      console.log(JSON.stringify(data, null, 2))
      return
    }
    throw new Error('未知 pr 子命令：' + String(sub))
  }
  throw new Error('未知子命令：' + cmd)
}

main().catch(err => {
  console.error('starhive-task error:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
`
}

function isValidMergeMethod(value: unknown): value is TaskMergeMethod {
  return value === 'squash' || value === 'merge' || value === 'rebase'
}

function isValidReviewEngine(value: unknown): value is ChatEngine {
  return value === 'claude' || value === 'codex' || value === 'opencode' || value === 'agy'
}

export function taskBridgeSocketPath(
  brokerRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return windowsNamedPipePath('starhive-task-bridge', brokerRoot)
  return join(brokerRoot, 'state', 'task-bridge.sock')
}

export function createTaskBridgeServer(deps: TaskBridgeDeps): TaskBridgeServer {
  const logger = deps.logger ?? silentLogger
  const stateDir = join(deps.brokerRoot, 'state')
  const socketPath = taskBridgeSocketPath(deps.brokerRoot)
  const tokenStorePath = join(stateDir, 'task-bridge-tokens.json')
  const binDir = join(stateDir, 'bin')
  const cliPath = join(binDir, 'starhive-task')
  const nodePath = deps.nodePath ?? process.execPath

  const tokenStore = createPersistedChatTokenStore(tokenStorePath, logger)
  let server: http.Server | null = null
  let startPromise: Promise<void> | null = null

  function resolveChatIdByAuth(header: string | undefined): string | null {
    if (header === undefined || !header.startsWith('Bearer ')) return null
    return tokenStore.resolve(header.slice('Bearer '.length))
  }

  async function handleAction(
    chatId: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const meta = await readChatMeta(deps.brokerRoot, chatId)
    if (meta === null) throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
    if (meta.kind !== 'task' || meta.worktree === undefined) {
      throw new ScmError('BAD_REQUEST', '仅 Task Worktree 会话支持 starhive-task 操作')
    }
    const git = deps.getGit()
    if (git === undefined) throw new ScmError('SERVICE_UNAVAILABLE', 'Git 服务未就绪')
    const workRoot = meta.worktree.path

    switch (action) {
      case 'status': {
        const [gitStatus, mergeCheck, remoteStatus, delivery] = await Promise.all([
          git.status({ root: workRoot }),
          git.mergeCheck({
            root: workRoot,
            branch: meta.worktree.branch,
            baseRef: meta.worktree.baseBranch,
          }),
          readTaskRemoteStatus(deps.brokerRoot, chatId),
          deps.getDeliveryAutopilot()?.getState(chatId) ?? Promise.resolve(null),
        ])
        return {
          branch: meta.worktree.branch,
          baseBranch: meta.worktree.baseBranch,
          dirtyFiles: mergeCheck.dirtyFiles,
          unpushedCommits: mergeCheck.unpushedCommits,
          ahead: gitStatus.ahead,
          behind: gitStatus.behind,
          headSha: mergeCheck.headSha,
          pr: remoteStatus?.pr ?? null,
          ci: remoteStatus?.ci ?? null,
          delivery: delivery ?? remoteStatus?.delivery ?? null,
        }
      }
      case 'fetch': {
        await git.fetch({ root: workRoot })
        return { ok: true, baseBranch: meta.worktree.baseBranch }
      }
      case 'push': {
        const forceWithLease = payload.forceWithLease === true
        const pushed = await git.push({
          root: workRoot,
          branch: meta.worktree.branch,
          setUpstream: true,
          ...(forceWithLease ? { forceWithLease: true } : {}),
        })
        deps.getTaskMonitor()?.triggerForChat(chatId)
        return pushed
      }
      case 'pr.create': {
        const title = typeof payload.title === 'string' ? payload.title.trim() : ''
        if (title.length === 0) throw new ScmError('BAD_REQUEST', 'PR 标题不能为空')
        const body = typeof payload.body === 'string' ? payload.body : undefined
        const baseBranch = typeof payload.baseBranch === 'string' ? payload.baseBranch.trim() : undefined
        const draft = typeof payload.draft === 'boolean' ? payload.draft : undefined
        const autoMerge = typeof payload.autoMerge === 'boolean' ? payload.autoMerge : undefined
        const mergeMethod = isValidMergeMethod(payload.mergeMethod) ? payload.mergeMethod : undefined
        const autoFixCi = typeof payload.autoFixCi === 'boolean' ? payload.autoFixCi : undefined
        const autoResolveConflict =
          typeof payload.autoResolveConflict === 'boolean' ? payload.autoResolveConflict : undefined

        const created = await deps.scm.prCreate({
          chatId,
          title,
          ...(body !== undefined ? { body } : {}),
          ...(baseBranch !== undefined && baseBranch.length > 0 ? { baseBranch } : {}),
          ...(draft !== undefined ? { draft } : {}),
          ...(autoMerge !== undefined ? { autoMerge } : {}),
          ...(mergeMethod !== undefined ? { mergeMethod } : {}),
          ...(autoFixCi !== undefined ? { autoFixCi } : {}),
          ...(autoResolveConflict !== undefined ? { autoResolveConflict } : {}),
        })

        let delivery = null
        const autopilot = deps.getDeliveryAutopilot()
        if (
          autopilot !== null &&
          (autoMerge === true || autoFixCi === true || autoResolveConflict === true)
        ) {
          delivery = await autopilot.configureAfterPr(chatId, {
            ...(autoMerge !== undefined ? { autoMerge } : {}),
            ...(mergeMethod !== undefined ? { mergeMethod } : {}),
            ...(autoFixCi !== undefined ? { autoFixCi } : {}),
            ...(autoResolveConflict !== undefined ? { autoResolveConflict } : {}),
            prNumber: created.pr.number,
            ...(created.remoteStatus.headSha !== undefined
              ? { headSha: created.remoteStatus.headSha }
              : {}),
          })
        }
        deps.getTaskMonitor()?.triggerForChat(chatId)
        return { pr: created.pr, delivery }
      }
      case 'pr.update': {
        const hasTitle = payload.title !== undefined
        const hasBody = payload.body !== undefined
        if (hasTitle && typeof payload.title !== 'string') {
          throw new ScmError('BAD_REQUEST', 'PR 标题必须为字符串')
        }
        if (hasBody && typeof payload.body !== 'string') {
          throw new ScmError('BAD_REQUEST', 'PR 描述必须为字符串')
        }
        const hasDelivery =
          typeof payload.autoMerge === 'boolean' ||
          isValidMergeMethod(payload.mergeMethod) ||
          typeof payload.autoFixCi === 'boolean' ||
          typeof payload.autoResolveConflict === 'boolean'
        if (!hasTitle && !hasBody && !hasDelivery) {
          throw new ScmError('BAD_REQUEST', 'pr.update 至少需要提供 title、body 或托管策略参数')
        }

        let pr
        if (hasTitle || hasBody) {
          const updated = await deps.scm.prUpdate({
            chatId,
            ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
            ...(typeof payload.body === 'string' ? { body: payload.body } : {}),
          })
          pr = updated.pr
          deps.getTaskMonitor()?.triggerForChat(chatId)
        }

        let delivery
        if (hasDelivery) {
          const autopilot = deps.getDeliveryAutopilot()
          if (autopilot === null) throw new ScmError('SERVICE_UNAVAILABLE', '交付托管服务未就绪')
          const res = await autopilot.handleUpdate({
            chatId,
            action: 'configure',
            ...(typeof payload.autoMerge === 'boolean' ? { autoMerge: payload.autoMerge } : {}),
            ...(isValidMergeMethod(payload.mergeMethod) ? { mergeMethod: payload.mergeMethod } : {}),
            ...(typeof payload.autoFixCi === 'boolean' ? { autoFixCi: payload.autoFixCi } : {}),
            ...(typeof payload.autoResolveConflict === 'boolean'
              ? { autoResolveConflict: payload.autoResolveConflict }
              : {}),
          })
          delivery = res.delivery
        }

        return {
          ...(pr !== undefined ? { pr } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        }
      }
      case 'ci-logs': {
        const monitor = deps.getTaskMonitor()
        if (monitor === null) throw new ScmError('SERVICE_UNAVAILABLE', 'CI 监控服务未就绪')
        const refreshed = await monitor.refreshTask(chatId, { force: true })
        const failedChecks = refreshed.remoteStatus.ci.checks
          .filter(
            check =>
              check.status === 'completed' &&
              (check.conclusion === 'failure' || check.conclusion === 'timed_out'),
          )
          .slice(0, 3)
        const logs = []
        for (const check of failedChecks) {
          const log = await monitor.failedCheckLog(chatId, check.id)
          logs.push(log)
        }
        return { ciState: refreshed.remoteStatus.ci.state, logs }
      }
      case 'pause': {
        const autopilot = deps.getDeliveryAutopilot()
        if (autopilot === null) throw new ScmError('SERVICE_UNAVAILABLE', '交付托管服务未就绪')
        const reason =
          typeof payload.reason === 'string' && payload.reason.trim().length > 0
            ? payload.reason.trim().slice(0, 512)
            : 'Agent 主动暂停自动托管'
        const delivery = await autopilot.pause(chatId, reason)
        return { delivery }
      }
      case 'review': {
        const reviewSvc = deps.getCodeReview?.() ?? null
        if (reviewSvc === null) throw new ScmError('SERVICE_UNAVAILABLE', '跨引擎评审服务未就绪')
        if (payload.latest === true) return reviewSvc.getReviews(chatId)
        if (payload.reviewerEngine !== undefined && !isValidReviewEngine(payload.reviewerEngine)) {
          throw new ScmError('BAD_REQUEST', `不支持的评审引擎：${String(payload.reviewerEngine)}`)
        }
        return reviewSvc.runReview({
          chatId,
          ...(isValidReviewEngine(payload.reviewerEngine) ? { reviewerEngine: payload.reviewerEngine } : {}),
          ...(typeof payload.baseRef === 'string' && payload.baseRef.trim().length > 0 ? { baseRef: payload.baseRef.trim() } : {}),
          ...(typeof payload.focus === 'string' && payload.focus.trim().length > 0 ? { focus: payload.focus.trim() } : {}),
        })
      }
      default:
        throw new ScmError('BAD_REQUEST', `不支持的 bridge action：${action}`)
    }
  }

  async function ensureCliScript(): Promise<void> {
    await mkdir(binDir, { recursive: true, mode: 0o700 })
    await writeFile(cliPath, renderCliScript(nodePath), { encoding: 'utf8', mode: 0o700 })
    if (process.platform === 'win32') {
      const cmdWrapper = `@echo off\r\n"${nodePath}" "%~dp0starhive-task" %*\r\n`
      await writeFile(join(binDir, 'starhive-task.cmd'), cmdWrapper, { encoding: 'utf8' })
    } else {
      await chmod(cliPath, 0o700)
    }
  }

  async function start(): Promise<void> {
    if (server !== null) return
    if (startPromise !== null) return startPromise
    startPromise = (async () => {
      const isPipe = isNamedPipePath(socketPath)
      tokenStore.reload()
      await mkdir(stateDir, { recursive: true, mode: 0o700 })
      await ensureCliScript()
      if (!isPipe) await rm(socketPath, { force: true }).catch(() => undefined)

      const srv = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/rpc') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'not found' }))
          return
        }
        const chatId = resolveChatIdByAuth(req.headers.authorization)
        if (chatId === null) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        let aborted = false
        req.on('error', () => {
          aborted = true
        })
        req.on('data', (chunk: Buffer) => {
          if (aborted) return
          total += chunk.length
          if (total > MAX_BODY_BYTES) {
            aborted = true
            if (!res.headersSent) {
              res.writeHead(413, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: 'request body too large' }))
            }
            req.destroy()
            return
          }
          chunks.push(chunk)
        })
        req.on('end', () => {
          if (aborted) return
          void (async () => {
            try {
              const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                action?: unknown
                payload?: unknown
              }
              const action = typeof raw.action === 'string' ? raw.action : ''
              const payload =
                typeof raw.payload === 'object' && raw.payload !== null
                  ? (raw.payload as Record<string, unknown>)
                  : {}
              const data = await handleAction(chatId, action, payload)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: true, data }))
            } catch (error) {
              const status = error instanceof ScmError && error.code === 'UNAUTHORIZED' ? 403 : 400
              const msg = error instanceof Error ? error.message : String(error)
              res.writeHead(status, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: msg }))
            }
          })()
        })
      })

      await new Promise<void>((resolvePromise, rejectPromise) => {
        srv.once('error', rejectPromise)
        const listenTarget = isPipe ? { path: socketPath, exclusive: true } : socketPath
        srv.listen(listenTarget, () => {
          srv.off('error', rejectPromise)
          srv.on('error', err => {
            logger.warn(`task bridge server error: ${err.message}`)
          })
          resolvePromise()
        })
      })
      if (!isPipe) await chmod(socketPath, 0o600).catch(() => undefined)
      server = srv
    })()
    try {
      await startPromise
    } finally {
      startPromise = null
    }
  }

  async function stop(): Promise<void> {
    if (startPromise !== null) {
      await startPromise.catch(() => undefined)
    }
    const srv = server
    server = null
    if (srv !== null) {
      const closed = new Promise<void>(resolvePromise => srv.close(() => resolvePromise()))
      srv.closeAllConnections?.()
      await closed
    }
    if (!isNamedPipePath(socketPath)) {
      await rm(socketPath, { force: true }).catch(() => undefined)
    }
    tokenStore.clearMemory()
    logger.debug('task bridge server stopped')
  }

  async function issueForChat(chatId: string): Promise<TaskBridgeContext> {
    await start()
    const token = tokenStore.issue(chatId)
    return { socketPath, binDir, token }
  }

  function revokeForChat(chatId: string): void {
    tokenStore.revoke(chatId)
  }

  return {
    start,
    stop,
    issueForChat,
    revokeForChat,
  }
}
