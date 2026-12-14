import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'

import { sudoExecRequestSchema, type SudoExecRequest } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

export interface SudoClusterNodeInfo {
  deviceId: string
  hostname: string
  role: string
  online: boolean
  isSelf: boolean
}

export interface SudoBridgeDispatcher {
  listNodes(): Promise<SudoClusterNodeInfo[]>
  getStatus(targetNode?: string, opts?: { isSubtask?: boolean }): Promise<unknown>
  exec(
    req: SudoExecRequest,
    opts: { targetNode?: string; isSubtask: boolean },
  ): Promise<unknown>
  audit(opts: { targetNode?: string; limit?: number; isSubtask: boolean }): Promise<unknown>
}

interface BridgeSession {
  chatId: string
  token: string
  isSubtask: boolean
}

export interface SudoBridgeIssueResult {
  socketPath: string
  token: string
  binDir: string
}

const MAX_BODY_BYTES = 128 * 1024

function renderSudoBridgeCliScript(): string {
  return `#!/usr/bin/env node
'use strict';
const http = require('node:http');

const socketPath = process.env.STARHIVE_SUDO_BRIDGE_SOCKET || '';
const token = process.env.STARHIVE_SUDO_BRIDGE_TOKEN || '';

function die(msg, code = 1) {
  process.stderr.write(String(msg).trimEnd() + '\\n');
  process.exit(code);
}

if (!socketPath || !token) {
  die('starhive-sudo: 缺少 STARHIVE_SUDO_BRIDGE_SOCKET 或 STARHIVE_SUDO_BRIDGE_TOKEN（仅限 Starhive Agent 会话内使用）');
}

function callBridge(action, params) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ action, params });
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: 'Bearer ' + token,
        },
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text);
            if (!parsed.ok) {
              reject(new Error(parsed.error || ('HTTP ' + res.statusCode)));
              return;
            }
            resolve(parsed.body);
          } catch {
            reject(new Error('invalid bridge response: ' + text));
          }
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function printHelp() {
  process.stdout.write([
    'Usage: starhive-sudo <command> [options]',
    '',
    'Commands:',
    '  status [--node <id|host>] [--json]              查询本机或远端节点免密 sudo 状态',
    '  nodes [--json]                                  列出域内节点与角色',
    '  exec [--node <id|host>] [--cwd <dir>] [--timeout <sec>] [--reason <text>] [--json] -- <cmd> [args...]',
    '  exec [--node <id|host>] --shell "<script>" [--cwd <dir>] [--timeout <sec>] [--reason <text>] [--json]',
    '  audit [--node <id|host>] [--limit <n>] [--json] 查询本机或远端节点审计日志',
    '',
  ].join('\\n'));
}

async function main() {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return;
  }

  let targetNode;
  let cwd;
  let timeoutSec;
  let reason;
  let shell;
  let limit;
  let asJson = false;
  let argv;

  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      argv = args.slice(i + 1);
      break;
    }
    if (a === '--json') {
      asJson = true;
    } else if (a === '--node' && args[i + 1]) {
      targetNode = args[++i];
    } else if (a === '--cwd' && args[i + 1]) {
      cwd = args[++i];
    } else if (a === '--timeout' && args[i + 1]) {
      timeoutSec = Number(args[++i]);
    } else if (a === '--reason' && args[i + 1]) {
      reason = args[++i];
    } else if (a === '--shell' && args[i + 1]) {
      shell = args[++i];
    } else if (a === '--limit' && args[i + 1]) {
      limit = Number(args[++i]);
    } else if (sub === 'exec' && !a.startsWith('-')) {
      argv = args.slice(i);
      break;
    } else {
      die('starhive-sudo: 未知参数 ' + a);
    }
  }

  if (sub === 'status') {
    const res = await callBridge('status', { targetNode });
    process.stdout.write(JSON.stringify(res, null, 2) + '\\n');
    return;
  }
  if (sub === 'nodes') {
    const res = await callBridge('nodes', {});
    process.stdout.write(JSON.stringify(res, null, 2) + '\\n');
    return;
  }
  if (sub === 'audit') {
    const res = await callBridge('audit', { targetNode, limit });
    process.stdout.write(JSON.stringify(res, null, 2) + '\\n');
    return;
  }
  if (sub === 'exec') {
    const body = {};
    if (argv && argv.length > 0) body.argv = argv;
    if (shell) body.shell = shell;
    if (cwd) body.cwd = cwd;
    if (Number.isFinite(timeoutSec) && timeoutSec > 0) body.timeoutMs = Math.round(timeoutSec * 1000);
    if (reason) body.reason = reason;
    const res = await callBridge('exec', { targetNode, request: body });
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\\n');
    } else {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
    }
    process.exit(typeof res.exitCode === 'number' ? res.exitCode : 1);
  }
  die('starhive-sudo: 未知子命令 ' + sub);
}

main().catch(err => die('starhive-sudo: ' + (err && err.message ? err.message : String(err))));
`
}

/**
 * 为 Agent 会话提供受限桥接通道 `starhive-sudo`：
 * 复用 `TaskBridgeServer` 的 UDS + 会话级 Bearer Token 模式，不向 Agent 暴露底层凭据。
 */
export class SudoBridgeServer {
  private readonly root: string
  private readonly socketPath: string
  private readonly binDir: string
  private readonly dispatcher: SudoBridgeDispatcher
  private readonly logger: Logger
  private readonly sessionsByToken = new Map<string, BridgeSession>()
  private readonly tokenByChatId = new Map<string, string>()
  private server: Server | null = null
  private listenPromise: Promise<void> | null = null

  constructor(options: {
    root: string
    dispatcher: SudoBridgeDispatcher
    logger?: Logger
  }) {
    this.root = resolve(options.root)
    this.socketPath = join(this.root, 'state', 'sudo-bridge.sock')
    this.binDir = join(this.root, 'state', 'sudo-bridge-bin')
    this.dispatcher = options.dispatcher
    this.logger = options.logger ?? silentLogger
  }

  async ensureStarted(): Promise<void> {
    if (process.platform === 'win32') return
    if (this.server !== null) return
    if (this.listenPromise !== null) return this.listenPromise
    this.listenPromise = this.doStart().finally(() => {
      this.listenPromise = null
    })
    return this.listenPromise
  }

  private async doStart(): Promise<void> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 })
    mkdirSync(this.binDir, { recursive: true, mode: 0o700 })
    const scriptPath = join(this.binDir, 'starhive-sudo')
    writeFileSync(scriptPath, renderSudoBridgeCliScript(), { mode: 0o700 })
    try {
      chmodSync(scriptPath, 0o700)
    } catch {
      // ignore
    }

    if (existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath)
      } catch {
        // ignore stale socket
      }
    }

    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(this.socketPath, () => {
        server.off('error', rejectListen)
        try {
          chmodSync(this.socketPath, 0o600)
        } catch {
          // ignore
        }
        this.server = server
        resolveListen()
      })
    })
  }

  async issueForChat(chatId: string, isSubtask: boolean): Promise<SudoBridgeIssueResult | null> {
    if (process.platform === 'win32') return null
    await this.ensureStarted()
    const existingToken = this.tokenByChatId.get(chatId)
    if (existingToken !== undefined) {
      return { socketPath: this.socketPath, token: existingToken, binDir: this.binDir }
    }
    const token = randomBytes(24).toString('hex')
    this.tokenByChatId.set(chatId, token)
    this.sessionsByToken.set(token, { chatId, token, isSubtask })
    return { socketPath: this.socketPath, token, binDir: this.binDir }
  }

  revokeForChat(chatId: string): void {
    const token = this.tokenByChatId.get(chatId)
    if (token === undefined) return
    this.tokenByChatId.delete(chatId)
    this.sessionsByToken.delete(token)
  }

  async close(): Promise<void> {
    this.sessionsByToken.clear()
    this.tokenByChatId.clear()
    const srv = this.server
    this.server = null
    if (srv !== null) {
      await new Promise<void>(resolveClose => srv.close(() => resolveClose()))
    }
    if (existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath)
      } catch {
        // ignore
      }
    }
  }

  private authenticate(req: IncomingMessage): BridgeSession | null {
    const header = req.headers.authorization ?? ''
    if (!header.startsWith('Bearer ')) return null
    const provided = header.slice('Bearer '.length).trim()
    if (provided.length === 0) return null
    const providedBuf = Buffer.from(provided, 'utf8')
    for (const [expected, session] of this.sessionsByToken) {
      const expectedBuf = Buffer.from(expected, 'utf8')
      if (
        providedBuf.byteLength === expectedBuf.byteLength &&
        timingSafeEqual(providedBuf, expectedBuf)
      ) {
        return session
      }
    }
    return null
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sendJson = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body)
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      })
      res.end(payload)
    }

    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(404, { ok: false, error: 'not found' })
      return
    }
    const session = this.authenticate(req)
    if (session === null) {
      sendJson(401, { ok: false, error: 'unauthorized bridge token' })
      return
    }

    let rawBody = ''
    try {
      rawBody = await readBody(req, MAX_BODY_BYTES)
    } catch (error) {
      sendJson(413, { ok: false, error: (error as Error).message })
      return
    }

    let parsed: { action?: string; params?: Record<string, unknown> }
    try {
      parsed = JSON.parse(rawBody) as { action?: string; params?: Record<string, unknown> }
    } catch {
      sendJson(400, { ok: false, error: 'invalid JSON body' })
      return
    }

    const params = parsed.params ?? {}
    const targetNode =
      typeof params['targetNode'] === 'string' && params['targetNode'].trim().length > 0
        ? params['targetNode'].trim()
        : undefined

    try {
      switch (parsed.action) {
        case 'status': {
          const body = await this.dispatcher.getStatus(targetNode, {
            isSubtask: session.isSubtask,
          })
          sendJson(200, { ok: true, body })
          return
        }
        case 'nodes': {
          const body = { nodes: await this.dispatcher.listNodes() }
          sendJson(200, { ok: true, body })
          return
        }
        case 'audit': {
          const limit = typeof params['limit'] === 'number' ? params['limit'] : undefined
          const body = await this.dispatcher.audit({
            ...(targetNode !== undefined ? { targetNode } : {}),
            ...(limit !== undefined ? { limit } : {}),
            isSubtask: session.isSubtask,
          })
          sendJson(200, { ok: true, body })
          return
        }
        case 'exec': {
          const checked = sudoExecRequestSchema.safeParse(params['request'])
          if (!checked.success) {
            sendJson(400, { ok: false, error: checked.error.issues[0]?.message ?? 'invalid request' })
            return
          }
          const body = await this.dispatcher.exec(checked.data, {
            ...(targetNode !== undefined ? { targetNode } : {}),
            isSubtask: session.isSubtask,
          })
          sendJson(200, { ok: true, body })
          return
        }
        default:
          sendJson(400, { ok: false, error: `unsupported action: ${String(parsed.action)}` })
      }
    } catch (error) {
      this.logger.warn(`sudo bridge action ${String(parsed.action)} failed: ${(error as Error).message}`)
      sendJson(400, { ok: false, error: (error as Error).message })
    }
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        rejectPromise(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
    req.once('error', rejectPromise)
  })
}
