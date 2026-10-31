import { vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 })

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SHA256_HEX_PATTERN, parseLaunchState, readHandshake } from './launch-state.js'

const BOOT_SH = new URL('../../../../scripts/deploy/supervisor/boot.sh', import.meta.url)
const NONCE = 'a'.repeat(32)
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function digest(seed: string): string {
  return createHash('sha256').update(seed).digest('hex')
}

const GOOD_NODE = `#!/usr/bin/env bash
set -euo pipefail
root="\${STARHIVE_SUPERVISOR_ROOT:?}"
release="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
printf '%s\\n' "$(basename "$release")" >> "$root/run-selected"
pid=$$
start="$(awk '{print $22}' "/proc/$pid/stat")"
tmp="$root/run/handshake.tmp.$$"
printf '%s\\n%s\\n%s\\n' "$pid" "$start" "\${STARHIVE_BOOT_NONCE:-}" > "$tmp"
mv "$tmp" "$root/run/handshake"
sleep 0.3
exit 0
`

const BAD_NODE = `#!/usr/bin/env bash
release="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
printf '%s\\n' "$(basename "$release")" >> "\${STARHIVE_SUPERVISOR_ROOT:?}/run-selected"
exit 7
`

const TIMEOUT_NODE = `#!/usr/bin/env bash
release="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
printf '%s\\n' "$(basename "$release")" >> "\${STARHIVE_SUPERVISOR_ROOT:?}/run-selected"
sleep 8
exit 0
`

const STALE_NONCE_NODE = `#!/usr/bin/env bash
set -euo pipefail
root="\${STARHIVE_SUPERVISOR_ROOT:?}"
release="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
printf '%s\\n' "$(basename "$release")" >> "$root/run-selected"
pid=$$
start="$(awk '{print $22}' "/proc/$pid/stat")"
printf '%s\\n%s\\n%s\\n' "$pid" "$start" "${'b'.repeat(32)}" > "$root/run/handshake"
sleep 0.3
exit 0
`

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-boot-'))
  roots.push(root)
  mkdirSync(join(root, 'releases'), { recursive: true })
  return root
}

function makeRelease(root: string, sha: string, nodeScript: string): string {
  const release = join(root, 'releases', sha)
  mkdirSync(join(release, 'runtime', 'node'), { recursive: true })
  mkdirSync(join(release, 'runtime', 'supervisor'), { recursive: true })
  const node = join(release, 'runtime', 'node', 'node')
  writeFileSync(node, nodeScript)
  chmodSync(node, 0o755)
  writeFileSync(join(release, 'runtime', 'supervisor', 'supervisor.mjs'), '// stub\n')
  return release
}

function writeState(root: string, candidate: string, lastGood: string, operationId = 'op-1'): void {
  writeFileSync(join(root, 'launch-state'), `1\n${candidate}\n${lastGood}\n${operationId}\n`)
}

function runBoot(root: string): ReturnType<typeof spawnSync> {
  return spawnSync('bash', [BOOT_SH.pathname], {
    env: {
      ...process.env,
      STARHIVE_SUPERVISOR_ROOT: root,
      STARHIVE_SUPERVISOR_START_TIMEOUT_SECONDS: '4',
      STARHIVE_BOOT_NONCE: NONCE,
    },
    encoding: 'utf8',
    timeout: 20_000,
  })
}

function selected(root: string): string[] {
  const path = join(root, 'run-selected')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)
}

describe('boot.sh stable entry', () => {
  it('starts the candidate and accepts only a bound handshake', () => {
    const root = makeRoot()
    const candidate = digest('candidate')
    const lastGood = digest('lastgood')
    makeRelease(root, candidate, GOOD_NODE)
    makeRelease(root, lastGood, GOOD_NODE)
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).toBe(0)
    expect(selected(root)).toEqual([candidate])
    const handshake = readHandshake(join(root, 'run', 'handshake'))
    expect(handshake.nonce).toBe(NONCE)
    expect(handshake.pid).toBeGreaterThan(0)
  })

  it('falls back to lastGood exactly once when the candidate exits', () => {
    const root = makeRoot()
    const candidate = digest('bad-candidate')
    const lastGood = digest('good-lastgood')
    makeRelease(root, candidate, BAD_NODE)
    makeRelease(root, lastGood, GOOD_NODE)
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).toBe(0)
    expect(selected(root)).toEqual([candidate, lastGood])
  })

  it('falls back once when the candidate never handshakes before timeout', () => {
    const root = makeRoot()
    const candidate = digest('timeout-candidate')
    const lastGood = digest('timeout-lastgood')
    makeRelease(root, candidate, TIMEOUT_NODE)
    makeRelease(root, lastGood, GOOD_NODE)
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).toBe(0)
    expect(selected(root)).toEqual([candidate, lastGood])
  })

  it('rejects a handshake with the wrong boot nonce and falls back', () => {
    const root = makeRoot()
    const candidate = digest('stale-nonce')
    const lastGood = digest('stale-nonce-lastgood')
    makeRelease(root, candidate, STALE_NONCE_NODE)
    makeRelease(root, lastGood, GOOD_NODE)
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).toBe(0)
    expect(selected(root)).toEqual([candidate, lastGood])
  })

  it('exits with manual_recovery_required when both releases fail', () => {
    const root = makeRoot()
    const candidate = digest('both-bad-candidate')
    const lastGood = digest('both-bad-lastgood')
    makeRelease(root, candidate, BAD_NODE)
    makeRelease(root, lastGood, BAD_NODE)
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('manual_recovery_required')
    expect(selected(root)).toEqual([candidate, lastGood])
  })

  it('rejects malformed launch-state instead of guessing', () => {
    const root = makeRoot()
    const candidate = digest('malformed-candidate')
    const lastGood = digest('malformed-lastgood')
    makeRelease(root, candidate, GOOD_NODE)

    writeFileSync(join(root, 'launch-state'), `1\n${candidate}\n${lastGood}\n`)
    expect(runBoot(root).stderr).toContain('exactly 4 lines')

    writeState(root, candidate, lastGood)
    writeFileSync(
      join(root, 'launch-state'),
      `1\n${candidate}\n${lastGood}\nop-1\nextra\n`,
    )
    expect(runBoot(root).stderr).toContain('exactly 4 lines')

    writeFileSync(join(root, 'launch-state'), `2\n${candidate}\n${lastGood}\nop-1\n`)
    expect(runBoot(root).stderr).toContain('schemaVersion')
  })

  it('rejects non-hex digests and path-like operationIds', () => {
    const root = makeRoot()
    const candidate = digest('hex-candidate')
    const lastGood = digest('hex-lastgood')
    makeRelease(root, candidate, GOOD_NODE)

    writeState(root, 'zz'.repeat(32), lastGood)
    expect(runBoot(root).stderr).toContain('candidateDigest')
    expect(SHA256_HEX_PATTERN.test('zz'.repeat(32))).toBe(false)

    writeState(root, candidate, lastGood, '../../etc/passwd')
    expect(runBoot(root).stderr).toContain('operationId')

    writeState(root, candidate, lastGood, 'op with space')
    expect(runBoot(root).stderr).toContain('operationId')
  })

  it('refuses a release path whose real path escapes releases/', () => {
    const root = makeRoot()
    const candidate = digest('escape-candidate')
    const lastGood = digest('escape-lastgood')
    // releases/<digest> is a symlink to a directory outside releases/.
    const outside = join(root, 'outside')
    mkdirSync(join(outside, 'runtime', 'node'), { recursive: true })
    mkdirSync(join(outside, 'runtime', 'supervisor'), { recursive: true })
    writeFileSync(join(outside, 'runtime', 'node', 'node'), GOOD_NODE)
    chmodSync(join(outside, 'runtime', 'node', 'node'), 0o755)
    writeFileSync(join(outside, 'runtime', 'supervisor', 'supervisor.mjs'), '// stub\n')
    mkdirSync(join(root, 'releases'), { recursive: true })
    symlinkSync(outside, join(root, 'releases', candidate))
    writeState(root, candidate, lastGood)

    const result = runBoot(root)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('manual_recovery_required')
    expect(selected(root)).toEqual([])
  })

  it('parses the four-line state independently of the boot script', () => {
    const root = makeRoot()
    const candidate = digest('parse-candidate')
    const lastGood = digest('parse-lastgood')
    writeState(root, candidate, lastGood)
    expect(parseLaunchState(readFileSync(join(root, 'launch-state'), 'utf8'))).toEqual({
      schemaVersion: '1',
      candidateDigest: candidate,
      lastGoodDigest: lastGood,
      operationId: 'op-1',
    })
  })
})
