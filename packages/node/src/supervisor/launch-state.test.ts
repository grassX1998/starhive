import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LaunchStateError,
  createHandshake,
  parseHandshake,
  parseLaunchState,
  parseProcStartTime,
  readLaunchState,
  resolveReleasePath,
  serializeLaunchState,
  serializeHandshake,
  verifyHandshake,
  writeLaunchState,
} from './launch-state.js'

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const NONCE = 'c'.repeat(32)

const directories: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-launch-state-'))
  directories.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('launch-state four-line format', () => {
  it('round-trips the fixed four lines and reads atomically written files', () => {
    const dir = tempDir()
    const path = join(dir, 'launch-state')
    writeLaunchState(path, {
      schemaVersion: '1',
      candidateDigest: DIGEST_A,
      lastGoodDigest: DIGEST_B,
      operationId: 'op-2026.10.31:1',
    })
    expect(readFileSync(path, 'utf8')).toBe(`1\n${DIGEST_A}\n${DIGEST_B}\nop-2026.10.31:1\n`)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readLaunchState(path).candidateDigest).toBe(DIGEST_A)
  })

  it('rejects a wrong line count, version, digest or operationId', () => {
    expect(() => parseLaunchState(`1\n${DIGEST_A}\n${DIGEST_B}\n`)).toThrow(LaunchStateError)
    expect(() => parseLaunchState(`2\n${DIGEST_A}\n${DIGEST_B}\nop-1\n`)).toThrow(
      /schemaVersion/,
    )
    expect(() => parseLaunchState(`1\n${'A'.repeat(64)}\n${DIGEST_B}\nop-1\n`)).toThrow(
      /candidateDigest/,
    )
    expect(() => parseLaunchState(`1\n${DIGEST_A}\n${DIGEST_B}\n../../etc/passwd\n`)).toThrow(
      /operationId/,
    )
    expect(() => parseLaunchState(`1\n${DIGEST_A}\n${DIGEST_B}\nop 1\n`)).toThrow(
      /operationId/,
    )
    expect(() =>
      parseLaunchState(`1\n${DIGEST_A}\n${DIGEST_B}\nop-1\nextra\n`),
    ).toThrow(/exactly 4 lines/)
  })

  it('serializes only validated values', () => {
    expect(() =>
      serializeLaunchState({
        schemaVersion: '1',
        candidateDigest: '../escape',
        lastGoodDigest: DIGEST_B,
        operationId: 'op-1',
      }),
    ).toThrow(LaunchStateError)
  })

  it('keeps release paths inside releases/ and rejects traversal', () => {
    const root = '/var/lib/starhive/supervisor/releases'
    expect(resolveReleasePath(root, DIGEST_A)).toBe(`${root}/${DIGEST_A}`)
    expect(() => resolveReleasePath(root, '../../etc')).toThrow(LaunchStateError)
    expect(() => resolveReleasePath('relative/releases', DIGEST_A)).toThrow(LaunchStateError)
  })
})

describe('startup handshake binding', () => {
  it('parses /proc/<pid>/stat field 22 even when comm contains spaces', () => {
    const stat =
      '123 (node (test) worker) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 4242 20 21'
    expect(parseProcStartTime(stat)).toBe(4242)
  })

  it('creates a handshake with this process pid, starttime and a random nonce', () => {
    const handshake = createHandshake({ pid: process.pid })
    expect(handshake.pid).toBe(process.pid)
    expect(handshake.startTime).toBeGreaterThan(0)
    expect(handshake.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(parseHandshake(`${handshake.pid}\n${handshake.startTime}\n${handshake.nonce}\n`)).toEqual(
      handshake,
    )
  })

  it('rejects stale ready markers: old pid, reused starttime and wrong nonce', () => {
    const handshake = { pid: 4242, startTime: 777, nonce: NONCE }
    const options = { handshake, expectedNonce: NONCE, readStartTime: () => 777 }
    expect(verifyHandshake(options)).toEqual({ ok: true })

    expect(
      verifyHandshake({ ...options, expectedPid: 9999 }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_PID_MISMATCH' })

    expect(
      verifyHandshake({ ...options, expectedNonce: 'd'.repeat(32) }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_NONCE_MISMATCH' })

    expect(
      verifyHandshake({ ...options, readStartTime: () => 999 }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_START_TIME_MISMATCH' })

    expect(
      verifyHandshake({ ...options, readStartTime: () => undefined }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_PROCESS_GONE' })
  })

  it('carries the broker-reported schema version as an optional fourth line', () => {
    const handshake = { pid: 4242, startTime: 777, nonce: NONCE, stateVersion: 3 }
    expect(serializeHandshake(handshake)).toBe(`4242\n777\n${NONCE}\n3\n`)
    expect(parseHandshake(serializeHandshake(handshake))).toEqual(handshake)
    expect(serializeHandshake({ pid: 4242, startTime: 777, nonce: NONCE })).toBe(
      `4242\n777\n${NONCE}\n`,
    )
  })

  it('fails closed on a malformed handshake file', () => {
    expect(() => parseHandshake('1\n2\n')).toThrow(/3 or 4 lines/)
    expect(() => parseHandshake('1\n2\nZZZ\n')).toThrow(/nonce/)
    expect(() => parseHandshake(`1\n2\n${NONCE}\nnot-a-number\n`)).toThrow(/stateVersion/)
  })

  it('does not treat a pre-existing ready file as health when the nonce differs', () => {
    const dir = tempDir()
    const ready = join(dir, 'handshake')
    writeFileSync(ready, `4242\n777\n${'e'.repeat(32)}\n`)
    const parsed = parseHandshake(readFileSync(ready, 'utf8'))
    expect(
      verifyHandshake({
        handshake: parsed,
        expectedNonce: NONCE,
        readStartTime: () => 777,
      }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_NONCE_MISMATCH' })
  })
})
