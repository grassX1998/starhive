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

export async function createBrowserShim(): Promise<{ shimDir: string; urlFile: string }> {
  const shimDir = await mkdtemp(join(tmpdir(), 'starhive-login-'))
  const urlFile = join(shimDir, 'browser-url.txt')
  const script = `#!/bin/sh\nprintf '%s\\n' "$1" >> "${urlFile}"\nexit 0\n`
  for (const name of ['xdg-open', 'open', 'sensible-browser', 'x-www-browser']) {
    const target = join(shimDir, name)
    await writeFile(target, script, { mode: 0o755 })
    await chmod(target, 0o755)
  }
  return { shimDir, urlFile }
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
