import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { ChatMode } from '@starhive/protocol'

import type { AdapterEvent, EngineRuntime, EngineStartOptions } from '../../contracts.js'
import { buildPlanEnv } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'
import { appendTail, cleanupExitedProcessGroup, terminateChildProcess, waitForExit } from '../shared/process.js'
import {
  OPENCODE_LEGACY_PLACEHOLDER_TITLE,
  buildOpencodeCreateSessionBody,
  buildOpencodeSpawnEnv,
  delay,
  normalizeOpencodeSessionTitle,
  parseOpencodeModelLimits,
  prepareOpencodeTaskConfig,
  syncOpencodeSubscriptionAuth,
} from './helpers.js'
import type { OpencodeHttpClient, OpencodeHttpResponse } from './httpClient.js'
import { dataArrayOf, modelRefOf, type OpencodeModelRef } from './protocol.js'
import {
  OpencodeStartError,
  READY_TIMEOUT_MS,
  READY_TIMEOUT_WITH_PLUGINS_MS,
  TERMINATE_GRACE_MS,
  describe,
} from './types.js'

export interface OpencodeLifecycleHost {
  http: OpencodeHttpClient
  getRuntime(): EngineRuntime | null
  getCwd(): string
  getMode(): ChatMode
  getSessionId(): string | null
  getTempDir(): string | null
  clearTempDir(): void
  getFamilyDir(): string | null
  getServerPassword(): string
  isClosing(): boolean
  isChildExited(): boolean
  setChild(child: ChildProcess): void
  getChild(): ChildProcess | null
  onChildSpawnError(error: Error): void
  getSpawnError(): Error | null
  onChildExit(code: number | null): void
  getStderrTail(): string
  appendStderr(chunk: string): void
  setHasOrchestrator(value: boolean): void
  setCurrentAgent(agent: string): void
  noteCurrentModel(model: OpencodeModelRef, emit: boolean): void
  noteSessionTitle(title: string): void
  markLegacyPlaceholderTitle(): void
  triggerTitleGeneration(): void
  discoverRunningChildren(raw: unknown): void
  setModelLimits(parsed: Map<string, number>): void
  destroyEventStream(): void
  emit(event: AdapterEvent): void
}

export async function spawnOpencodeServer(
  host: OpencodeLifecycleHost,
  options: EngineStartOptions,
): Promise<void> {
  const runtime = options.runtime
  const tempDir = host.getTempDir() as string
  const storageDir = host.getFamilyDir() ?? tempDir
  const hostHome = process.env.HOME ?? homedir()
  const hostDataHome = process.env.XDG_DATA_HOME ?? join(hostHome, '.local', 'share')
  const dataDir = join(storageDir, 'data')
  await syncOpencodeSubscriptionAuth(dataDir, hostDataHome, runtime.authMode === 'subscription')
  const cacheDir = runtime.sharedCacheDir ?? join(storageDir, 'cache')
  if (runtime.sharedCacheDir !== undefined) {
    await mkdir(runtime.sharedCacheDir, { recursive: true, mode: 0o700 })
  }
  const configFile = await prepareOpencodeTaskConfig(runtime, tempDir)
  const env = buildOpencodeSpawnEnv({
    runtime,
    tempDir,
    storageDir,
    dataDir,
    cacheDir,
    serverPassword: host.getServerPassword(),
    planEnv: buildPlanEnv(options.chatId, options.planDir),
    ...(configFile !== undefined ? { configFile } : {}),
  })

  if (host.isClosing() || options.signal.aborted) {
    throw new Error('opencode adapter closed before spawn')
  }
  const child = spawn(
    runtime.binPath,
    ['serve', '--hostname', '127.0.0.1', '--port', String(host.http.port)],
    {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    },
  )
  host.setChild(child)
  child.stdout?.on('data', () => undefined)
  child.stderr?.on('data', data => {
    const text = typeof data === 'string' ? data : data.toString('utf8')
    host.appendStderr(text)
  })
  child.once('error', error => host.onChildSpawnError(error))
  child.once('exit', code => {
    void cleanupExitedProcessGroup(child)
    host.onChildExit(code)
  })
}

export async function waitOpencodeReady(host: OpencodeLifecycleHost): Promise<void> {
  const timeoutMs =
    host.getRuntime()?.hasPlugins === true ? READY_TIMEOUT_WITH_PLUGINS_MS : READY_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (host.isClosing()) {
      throw new Error('OpenCode 启动已取消')
    }
    if (host.isChildExited()) {
      const spawnError = host.getSpawnError()
      const detail =
        spawnError !== null ? describe(spawnError) : host.getStderrTail().trim() || '进程已退出'
      throw new Error(`OpenCode 启动失败：${detail}`)
    }
    try {
      const response = await host.http.request('GET', '/api/session')
      if (response.status >= 200 && response.status < 300) return
      if (response.status === 401 || response.status === 403) {
        throw new Error('OpenCode 鉴权失败（OPENCODE_SERVER_PASSWORD）')
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('鉴权失败')) throw error
    }
    await delay(200)
  }
  throw new Error(`OpenCode 启动超时：${host.getStderrTail().trim() || '未就绪'}`)
}

/** 启用插件时等待插件加载完成并探测原生 primary agent（检测 omo-slim 是否注册了 orchestrator）。 */
export async function detectOpencodePrimaryAgents(host: OpencodeLifecycleHost): Promise<boolean> {
  host.setHasOrchestrator(false)
  const runtime = host.getRuntime()
  if (runtime?.hasPlugins !== true) return false
  const expectOrchestrator = runtime.omoSlimEnabled === true
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && !host.isChildExited() && !host.isClosing()) {
    try {
      const list = dataArrayOf(await host.http.getJson('/api/agent')).filter(isRecord)
      if (
        list.some(
          a => a.hidden !== true && a.mode !== 'subagent' && stringField(a.id) === 'orchestrator',
        )
      ) {
        host.setHasOrchestrator(true)
        return true
      }
      if (!expectOrchestrator && list.length > 0) return false
    } catch {
      // 插件冷安装期间可能尚未就绪，稍后重试
    }
    await delay(300)
  }
  if (expectOrchestrator && !host.isChildExited() && !host.isClosing()) {
    host.emit({
      type: 'notice',
      level: 'warn',
      code: 'opencode_plugin_fallback',
      message: 'oh-my-opencode-slim 插件加载超时，已回落至默认构建模式（请检查设备网络/代理）',
    })
  }
  return false
}

export async function createOpencodeSession(host: OpencodeLifecycleHost): Promise<string> {
  const body = buildOpencodeCreateSessionBody(
    host.getCwd(),
    host.getMode(),
    host.getRuntime() as EngineRuntime,
  )
  const response = await host.http.request('POST', '/api/session', body)
  if (response.status === 401 || response.status === 403) {
    throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${response.status}）`)
  }
  if (response.status < 200 || response.status >= 300) {
    throw new OpencodeStartError('engine', `创建 OpenCode 会话失败（HTTP ${response.status}）`)
  }
  const parsed = host.http.parseJson(response.body)
  const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
  if (id === undefined) {
    throw new OpencodeStartError('engine', '创建 OpenCode 会话失败：响应缺少 session id')
  }
  return id
}

export async function resolveOpencodeSession(
  host: OpencodeLifecycleHost,
  resumeId: string | undefined,
): Promise<string> {
  if (resumeId !== undefined && resumeId.length > 0) {
    let existing: OpencodeHttpResponse
    try {
      existing = await host.http.request('GET', `/api/session/${encodeURIComponent(resumeId)}`)
    } catch (error) {
      throw new OpencodeStartError('network', `恢复 OpenCode 会话失败：${describe(error)}`)
    }
    if (existing.status >= 200 && existing.status < 300) {
      const parsed = host.http.parseJson(existing.body)
      const id =
        isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
      return id ?? resumeId
    }
    if (existing.status === 404) {
      const created = await createOpencodeSession(host)
      host.emit({
        type: 'error',
        kind: 'engine',
        message: '引擎原有上下文已丢失，已开始新的上下文',
      })
      return created
    }
    if (existing.status === 401 || existing.status === 403) {
      throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${existing.status}）`)
    }
    throw new OpencodeStartError('engine', `恢复 OpenCode 会话失败（HTTP ${existing.status}）`)
  }
  return createOpencodeSession(host)
}

export async function loadOpencodeModelLimits(host: OpencodeLifecycleHost): Promise<void> {
  const parsed = parseOpencodeModelLimits(await host.http.getJson('/api/model'))
  if (parsed.size === 0) return
  host.setModelLimits(parsed)
}

export async function refreshOpencodeSessionState(host: OpencodeLifecycleHost): Promise<void> {
  const sessionId = host.getSessionId()
  if (sessionId === null) return
  const raw = await host.http.getJson(`/api/session/${encodeURIComponent(sessionId)}`)
  const info = isRecord(raw) && isRecord(raw.data) ? raw.data : null
  const model = info !== null ? modelRefOf(info.model) : undefined
  const runtimeModel = host.getRuntime()?.model
  if (model !== undefined) {
    host.noteCurrentModel(model, true)
  } else if (runtimeModel !== undefined) {
    host.noteCurrentModel({ id: runtimeModel }, true)
  }
  const agent = info !== null ? stringField(info.agent) : undefined
  if (agent !== undefined) host.setCurrentAgent(agent)
  const rawTitle = info !== null ? stringField(info.title) : undefined
  const title = normalizeOpencodeSessionTitle(rawTitle)
  if (title !== undefined) {
    host.noteSessionTitle(title)
  } else if (rawTitle === OPENCODE_LEGACY_PLACEHOLDER_TITLE) {
    host.markLegacyPlaceholderTitle()
    host.triggerTitleGeneration()
  }
  const sessionsRaw = await host.http.getJson('/api/session').catch(() => undefined)
  if (sessionsRaw !== undefined) host.discoverRunningChildren(sessionsRaw)
}

export async function terminateOpencodeChild(host: OpencodeLifecycleHost): Promise<void> {
  const child = host.getChild()
  if (child !== null && !host.isChildExited()) {
    await terminateChildProcess(child, {
      endStdin: false,
      event: 'exit',
      waitForExit: ms => (host.isChildExited() ? Promise.resolve(true) : waitForExit(child, ms, 'exit')),
      sigtermMs: TERMINATE_GRACE_MS,
    })
  } else if (child !== null) {
    await cleanupExitedProcessGroup(child)
  }
  host.destroyEventStream()
}

export async function removeOpencodeTempDir(host: OpencodeLifecycleHost): Promise<void> {
  const dir = host.getTempDir()
  host.clearTempDir()
  if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

export function appendOpencodeStderrTail(current: string, chunk: string): string {
  return appendTail(current, chunk, 8_000)
}
