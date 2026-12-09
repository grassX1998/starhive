import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as pty from 'node-pty'
import type { IPty } from 'node-pty'

import { agyOauthTokenFilePaths } from '../../shared/agyAuth.js'

export interface LoginPtyProcess {
  onData(listener: (data: string) => void): { dispose(): void } | void
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void } | void
  write(data: string): void
  kill(signal?: string): void
}

export type LoginPtySpawner = (
  file: string,
  args: string[],
  options: {
    name: string
    cols: number
    rows: number
    cwd: string
    env: Record<string, string>
  },
) => LoginPtyProcess

export type LoopbackForwarder = (port: number, pathAndQuery: string) => Promise<void>

export function defaultForwardLoopback(port: number, pathAndQuery: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: pathAndQuery,
        method: 'GET',
        timeout: 10_000,
      },
      res => {
        res.resume()
        res.on('end', () => resolve())
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('本地回调转发超时'))
    })
    req.on('error', err => reject(err))
    req.end()
  })
}

export function defaultSpawnPty(
  file: string,
  args: string[],
  options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
): LoginPtyProcess {
  const child: IPty = pty.spawn(file, args, options)
  return {
    onData: listener => child.onData(listener),
    onExit: listener => child.onExit(listener),
    write: data => child.write(data),
    kill: signal => child.kill(signal),
  }
}

export async function agyCredMtimeMs(home: string): Promise<number> {
  let latest = 0
  for (const path of [
    ...agyOauthTokenFilePaths(home),
    join(home, '.gemini', 'oauth_creds.json'),
    join(home, '.gemini', 'google_accounts.json'),
  ]) {
    try {
      const info = await stat(path)
      if (info.isFile() && info.size > 0 && info.mtimeMs > latest) {
        latest = info.mtimeMs
      }
    } catch {
      // ignore missing file
    }
  }
  return latest
}

export interface BrowserShimOptions {
  /** 运行平台；默认 process.platform（测试可注入）。 */
  platform?: NodeJS.Platform
  /** Windows shim 调用的 Node 可执行路径；默认 process.execPath。 */
  nodeExecPath?: string
}

export interface BrowserShimResult {
  shimDir: string
  urlFile: string
  /** 注入到子进程 BROWSER 环境变量的可执行脚本路径。 */
  browserBin: string
}

const WIN_SHIM_NAMES = ['browser-shim.cmd', 'xdg-open.cmd', 'open.cmd'] as const
const POSIX_SHIM_NAMES = ['xdg-open', 'open', 'sensible-browser', 'x-www-browser'] as const

export async function createBrowserShim(
  options: BrowserShimOptions = {},
): Promise<BrowserShimResult> {
  const platform = options.platform ?? process.platform
  const shimDir = await mkdtemp(join(tmpdir(), 'starhive-login-'))
  const urlFile = join(shimDir, 'browser-url.txt')
  if (platform === 'win32') {
    const nodeExec = (options.nodeExecPath ?? process.execPath).replace(/"/g, '""')
    const helperPath = join(shimDir, 'browser-shim.cjs')
    const helperCode = [
      "'use strict'",
      "const fs = require('node:fs')",
      `const urlFile = ${JSON.stringify(urlFile)}`,
      'const args = process.argv.slice(2)',
      'const candidate = args.find(arg => /^https?:\\/\\//i.test(arg)) ?? args[0]',
      'if (candidate) fs.appendFileSync(urlFile, `${candidate}\\n`, "utf8")',
      '',
    ].join('\n')
    await writeFile(helperPath, helperCode, 'utf8')
    const safeHelper = helperPath.replace(/"/g, '""')
    const cmdScript = `@echo off\r\n"${nodeExec}" "${safeHelper}" %*\r\nexit /b 0\r\n`
    for (const name of WIN_SHIM_NAMES) {
      await writeFile(join(shimDir, name), cmdScript, 'utf8')
    }
    return { shimDir, urlFile, browserBin: join(shimDir, 'browser-shim.cmd') }
  }

  const script = `#!/bin/sh\nprintf '%s\\n' "$1" >> "${urlFile}"\nexit 0\n`
  for (const name of POSIX_SHIM_NAMES) {
    const target = join(shimDir, name)
    await writeFile(target, script, { mode: 0o755 })
    await chmod(target, 0o755)
  }
  return { shimDir, urlFile, browserBin: join(shimDir, 'xdg-open') }
}

export async function readLastShimUrl(urlFile: string): Promise<string | undefined> {
  try {
    const content = await readFile(urlFile, 'utf8')
    const lines = content
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => /^https?:\/\//i.test(line))
    return lines[lines.length - 1]
  } catch {
    return undefined
  }
}
