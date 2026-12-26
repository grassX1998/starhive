import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'

import { EngineError } from './installerFs.js'

export const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 5 * 60 * 1000
const OUTPUT_LIMIT = 4000

export interface NpmInstallRequest {
  stagingDir: string
  packageName: string
  version: string
  proxyEnv: Readonly<Record<string, string | undefined>>
  timeoutMs: number
}

export type NpmInstallExecutor = (request: NpmInstallRequest) => Promise<void>

function appendClipped(current: string, chunk: string): string {
  if (current.length >= OUTPUT_LIMIT) return current
  const remaining = OUTPUT_LIMIT - current.length
  return current + chunk.slice(0, remaining)
}

/**
 * 在独立暂存目录内执行隔离前缀 `npm install`，绝不触碰全局 npm/bin 目录：
 * `npm install --prefix <stagingDir> --omit=dev --no-audit --no-fund --no-package-lock <pkg>@<ver>`
 */
export async function defaultNpmInstallExecutor(request: NpmInstallRequest): Promise<void> {
  const { stagingDir, packageName, version, proxyEnv, timeoutMs } = request
  await mkdir(stagingDir, { recursive: true, mode: 0o700 })

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const args = [
    'install',
    '--prefix',
    stagingDir,
    '--omit=dev',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    `${packageName}@${version}`,
  ]

  const env: NodeJS.ProcessEnv = {
    ...proxyEnv,
    npm_config_prefix: stagingDir,
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let stderr = ''
    let stdout = ''
    let timedOut = false
    let settled = false

    const child = spawn(npmCmd, args, {
      cwd: stagingDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(process.platform === 'win32' ? { shell: true } : {}),
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 3000).unref()
    }, timeoutMs)
    timer.unref()

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendClipped(stdout, chunk)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendClipped(stderr, chunk)
    })

    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(
        new EngineError('INTERNAL', `npm install failed to start: ${error.message}`),
      )
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (timedOut) {
        rejectPromise(
          new EngineError(
            'INTERNAL',
            `npm install ${packageName}@${version} timed out after ${timeoutMs}ms`,
          ),
        )
        return
      }
      if (code === 0) {
        resolvePromise()
        return
      }
      const detail = (stderr.trim() || stdout.trim()).slice(0, 300)
      rejectPromise(
        new EngineError(
          'INTERNAL',
          `npm install ${packageName}@${version} failed (exit=${code ?? signal ?? 'unknown'})${detail !== '' ? `: ${detail}` : ''}`,
        ),
      )
    })
  })
}
