import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  collectDarwinPackages,
  writeJoinScript,
} from '../../packages/gateway/src/join-script.ts'
import { renderJoinScript, sha256File } from './templates.mjs'

export function log(message) {
  process.stdout.write(`[install-net] ${message}\n`)
}

export function run(command, args, options = {}) {
  log(`run: ${command} ${args.join(' ')}`)
  return execFileSync(command, args, {
    stdio: options.stdio ?? 'inherit',
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}

export function runQuiet(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      ...(options.input !== undefined ? { input: options.input } : {}),
    })
  } catch {
    return undefined
  }
}

export function atomicWrite(filePath, data, mode) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, data, { mode })
  renameSync(tmp, filePath)
  return filePath
}

export function writeUnit(dir, name, content, dryRun) {
  const target = join(dir, name)
  if (dryRun) {
    log(`[dry-run] write unit ${target}:\n${content}`)
    return target
  }
  atomicWrite(target, content, 0o644)
  log(`unit written: ${target}`)
  return target
}

export function curlHealth(url, extraArgs = []) {
  return runQuiet('curl', ['-fsSk', '--noproxy', '*', ...extraArgs, url]) !== undefined
}

export async function waitFor(description, check, timeoutMs = 60_000, intervalMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
  }
}

/* ------------------------------------------------------------------ */
/* init                                                                 */
/* ------------------------------------------------------------------ */

/** tls issue 只写 `<out>/<name>.crt|.key`；本脚本把它落到 front/control.*。 */

export function verifyTailscalePackage(path) {
  const listing = execFileSync('tar', ['-tzf', path], { encoding: 'utf8' })
  const entries = new Set(listing.split('\n').map(line => line.replace(/^\.\//, '').trim()))
  for (const required of ['tailscale', 'tailscaled']) {
    if (!entries.has(required)) {
      throw new Error(`tailscale package missing top-level ${required}: ${path}`)
    }
  }
}


export function sshArgs(options, extra = []) {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...extra,
    options.sshTarget,
  ]
}

/** 远端脚本经 `sh -c` 进入 argv（不含密钥）；密钥与二进制只经 stdin 的 tar 流送入。 */
export function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

export function runSsh(options, script, stdin) {
  return execFileSync('ssh', [...sshArgs(options), `sh -c ${shq(script)}`], {
    input: stdin ?? '',
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
  })
}

/** 把 {name: Buffer} 打成 tar.gz 内存流；私钥/authkey 不落本机明文文件。 */
export function packPayload(files) {
  const staging = mkdtempSync(join(homedir(), '.starhive-net-stage-'))
  try {
    chmodSync(staging, 0o700)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(staging, name), content, { mode: 0o600 })
    }
    return execFileSync('tar', ['-czf', '-', '-C', staging, ...Object.keys(files)], {
      maxBuffer: 128 * 1024 * 1024,
    })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}


export function rerenderJoinScript(tailnet, hub) {
  const joinScript = renderJoinScript({
    controlUrl: tailnet.controlUrl,
    controlHost: tailnet.controlHost,
    bootstrapPin: tailnet.bootstrapPin,
    tailscaleUrl: `${tailnet.controlUrl}/bootstrap/${tailnet.tailscalePackage}`,
    tailscaleSha256: sha256File(join(hub.bootstrapDir, tailnet.tailscalePackage)),
    darwinPackages: collectDarwinPackages(hub.bootstrapDir, tailnet.controlUrl),
    caPem: readFileSync(hub.caCert, 'utf8'),
    hubTailnetUrl: tailnet.hubTailnetUrl,
    hubPin: tailnet.hubPin,
  })
  writeJoinScript(hub.bootstrapDir, joinScript)
}

/* ------------------------------------------------------------------ */
/* macos：交叉编译 macOS 版 tailscale 并放进 bootstrap 目录                */
/* ------------------------------------------------------------------ */

