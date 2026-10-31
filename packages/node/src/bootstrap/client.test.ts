import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BootstrapPublicDescriptor } from '@starhive/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { runBootstrap, type BootstrapHttp } from './client.js'
import { BootstrapClientError } from './errors.js'
import { ensureInstallSlot, loadOrCreateIdentity, type BootstrapLogger } from './state.js'

const CA_PEM = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const SECRET = 's'.repeat(48)
const TICKET = `shj1.${'t'.repeat(16)}.${SECRET}`
const roots: string[] = []

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function descriptor(instanceId = 'ci_' + 'a'.repeat(32)): BootstrapPublicDescriptor {
  return {
    schemaVersion: 1,
    instanceId,
    routeId: 'route_main',
    bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    caPemBase64: Buffer.from(CA_PEM).toString('base64'),
    caPemSha256: createHash('sha256').update(CA_PEM).digest('hex'),
    bootstrapServerSpkiSha256: 'b'.repeat(64),
    platform: { arch: 'x64', minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1_000),
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
}

function captureLogger(): { logger: BootstrapLogger; messages: string[] } {
  const messages: string[] = []
  return {
    messages,
    logger: {
      info: (message, meta) => messages.push(`${message} ${JSON.stringify(meta ?? null)}`),
      warn: (message, meta) => messages.push(`${message} ${JSON.stringify(meta ?? null)}`),
      error: (message, meta) => messages.push(`${message} ${JSON.stringify(meta ?? null)}`),
    },
  }
}

function installLogs(dataDir: string): string {
  const path = join(dataDir, 'logs', 'bootstrap.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

describe('bootstrap orchestration boundaries', () => {
  it('refuses a descriptor whose CA digest does not match', async () => {
    const dataDir = makeRoot('starhive-client-')
    const bad = { ...descriptor(), caPemSha256: 'f'.repeat(64) }
    await expect(
      runBootstrap({
        descriptorBase64: encode(bad),
        dataDir,
        start: false,
      }),
    ).rejects.toThrow(/CA bundle digest/)
    expect(existsSync(join(dataDir, 'install-owner'))).toBe(false)
  })

  it('never adopts a slot owned by another control instance', async () => {
    const dataDir = makeRoot('starhive-client-')
    ensureInstallSlot(dataDir, 'ci_' + 'a'.repeat(32))
    await expect(
      runBootstrap({
        descriptorBase64: encode(descriptor('ci_' + 'b'.repeat(32))),
        dataDir,
        start: false,
      }),
    ).rejects.toMatchObject({ code: 'INSTALL_SLOT_CONFLICT' })
  })

  it('stops at the WP14 migration skeleton before consuming a ticket', async () => {
    const dataDir = makeRoot('starhive-client-')
    ensureInstallSlot(dataDir, 'ci_' + 'a'.repeat(32))
    loadOrCreateIdentity(dataDir)
    let called = false
    const http: BootstrapHttp = {
      post: async () => {
        called = true
        throw new Error('must not be called')
      },
    }
    await expect(
      runBootstrap({
        descriptorBase64: encode(descriptor()),
        dataDir,
        ticket: TICKET,
        migrateInstall: true,
        start: false,
        http,
      }),
    ).rejects.toMatchObject({ code: 'MIGRATION_NOT_IMPLEMENTED' })
    expect(called).toBe(false)
  })

  it('keeps the ticket and private key out of logs, cache and errors', async () => {
    const dataDir = makeRoot('starhive-client-')
    ensureInstallSlot(dataDir, 'ci_' + 'a'.repeat(32))
    const identity = loadOrCreateIdentity(dataDir)
    const capture = captureLogger()
    const http: BootstrapHttp = {
      post: async () => {
        throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'network unavailable')
      },
    }
    let message = ''
    try {
      await runBootstrap({
        descriptorBase64: encode(descriptor()),
        dataDir,
        ticket: TICKET,
        start: false,
        logger: capture.logger,
        http,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
      expect((error as BootstrapClientError).code).toBe('BOOTSTRAP_HTTP_ERROR')
    }
    const periodIndex = identity.privateKeyPem.indexOf('\n')
    const keyBody = identity.privateKeyPem.slice(periodIndex + 1, periodIndex + 41)
    const texts = [message, ...capture.messages, installLogs(dataDir)]
    for (const text of texts) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(TICKET)
      expect(text).not.toContain(keyBody)
    }
    expect(existsSync(join(dataDir, 'state/bootstrap/claim-result.json'))).toBe(false)
  })
})
