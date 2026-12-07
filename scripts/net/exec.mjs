import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { sha256File, shellQuote as shq, waitFor } from '../lib/common.mjs'
import { collectDarwinPackages, writeJoinScript } from './join-script.mjs'
import { renderJoinScript } from './templates.mjs'

export { shq, waitFor }

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i

/**
 * 校验下载文件或内存缓冲区的 SHA-256 摘要（fail-closed：拒绝空摘要或非法格式）。
 */
export function verifySha256Hex(actualHex, expectedSha256, label) {
  const expected = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : ''
  if (!SHA256_HEX_PATTERN.test(expected)) {
    throw new Error(
      `refusing unverified download for ${label}: pinned SHA-256 is missing or invalid`,
    )
  }
  const actual = String(actualHex).trim().toLowerCase()
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`,
    )
  }
}

/**
 * 先下载到临时文件、校验固定 SHA-256 通过后再原子重命名到目标路径（或返回 Buffer）。
 */
export function downloadVerifiedFile(url, expectedSha256, options = {}) {
  const label = options.label ?? url
  const expected = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : ''
  if (!SHA256_HEX_PATTERN.test(expected)) {
    throw new Error(
      `refusing unverified download for ${label}: pinned SHA-256 is missing or invalid`,
    )
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'starhive-net-dl-'))
  const tmpFile = join(stageDir, 'payload.tmp')
  try {
    const exec = options.execFile ?? execFileSync
    exec('curl', ['-fsSL', '--retry', '3', '-o', tmpFile, url], { stdio: options.stdio ?? 'inherit' })
    const buf = readFileSync(tmpFile)
    const actual = createHash('sha256').update(buf).digest('hex')
    verifySha256Hex(actual, expected, label)
    if (options.destPath !== undefined) {
      atomicWrite(options.destPath, buf, options.mode ?? 0o600)
    }
    return buf
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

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


export function assertSafeSshTarget(target) {
  if (
    typeof target !== 'string' ||
    target.length === 0 ||
    target.startsWith('-') ||
    /[\s\r\n\0]/.test(target)
  ) {
    throw new Error(`unsafe ssh target: ${String(target)}`)
  }
  return target
}

export function sshArgs(options, extra = []) {
  const target = assertSafeSshTarget(options.sshTarget)
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...extra,
    '--',
    target,
  ]
}

/** 远端脚本经 `sh -c` 进入 argv（不含密钥）；密钥与二进制只经 stdin 的 tar 流送入。 */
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
  const caCertPath = existsSync(hub.caCert) ? hub.caCert : join(hub.bootstrapDir, 'ca.crt')
  const joinScript = renderJoinScript({
    controlUrl: tailnet.controlUrl,
    controlHost: tailnet.controlHost,
    bootstrapPin: tailnet.bootstrapPin,
    tailscaleUrl: `${tailnet.controlUrl}/bootstrap/${tailnet.tailscalePackage}`,
    tailscaleSha256: sha256File(join(hub.bootstrapDir, tailnet.tailscalePackage)),
    darwinPackages: collectDarwinPackages(hub.bootstrapDir, tailnet.controlUrl),
    caPem: readFileSync(caCertPath, 'utf8'),
    hubTailnetUrl: tailnet.hubTailnetUrl,
    hubPin: tailnet.hubPin,
  })
  writeJoinScript(hub.bootstrapDir, joinScript)
}

/* ------------------------------------------------------------------ */
/* macos：交叉编译 macOS 版 tailscale 并放进 bootstrap 目录                */
/* ------------------------------------------------------------------ */

