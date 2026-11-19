import { afterEach, describe, expect, it } from 'vitest'

import { createGateway } from './index.js'
import { ADMIN_TOKEN } from './test-utils.js'
import { initTls } from './tls.js'
import {
  httpsCall,
  onCleanup,
  runCleanup,
  tempDir,
} from './tls-test-utils.js'
import { silentLogger, type Logger } from './types.js'

afterEach(async () => {
  await runCleanup()
})

function captureLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = []
  return {
    warnings,
    logger: {
      info: () => {},
      warn: (message: string) => warnings.push(message),
      error: () => {},
    },
  }
}

describe('multi-address listen', () => {
  it('serves on the available address and retries an unassigned one in the background', async () => {
    const root = tempDir('starhive-listen-root-')
    const caDir = tempDir('starhive-listen-ca-')
    initTls({ root, caDir, sans: ['127.0.0.1'] })
    const { logger, warnings } = captureLogger()

    const gateway = await createGateway({
      root,
      hosts: ['127.0.0.1', '192.0.2.1'],
      port: 0,
      adminToken: ADMIN_TOKEN,
      logger,
      caDir,
      tlsCheckIntervalMs: 0,
      listenRetryBaseMs: 20,
    })
    onCleanup(() => gateway.close())

    expect(gateway.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
    const ca = await import('node:fs/promises').then(fs =>
      fs.readFile(`${root}/state/tls/ca.crt`, 'utf8'),
    )
    const response = await httpsCall(`${gateway.url}/ca.crt`, { ca })
    expect(response.status).toBe(200)
    expect(warnings.some(message => message.includes('192.0.2.1'))).toBe(true)
  })

  it('still refuses a non-loopback address without TLS even in a host list', async () => {
    const root = tempDir('starhive-listen-plain-')
    await expect(
      createGateway({
        root,
        hosts: ['127.0.0.1', '10.156.217.13'],
        port: 0,
        adminToken: ADMIN_TOKEN,
        logger: silentLogger,
      }),
    ).rejects.toThrow(/without TLS/)
  })

  it('fails when every address is unavailable', async () => {
    const root = tempDir('starhive-listen-allbad-')
    const caDir = tempDir('starhive-listen-allbad-ca-')
    initTls({ root, caDir, sans: ['127.0.0.1'] })
    const { logger } = captureLogger()
    await expect(
      createGateway({
        root,
        hosts: ['192.0.2.1', '198.51.100.7'],
        port: 0,
        adminToken: ADMIN_TOKEN,
        logger,
        caDir,
        tlsCheckIntervalMs: 0,
        listenRetryBaseMs: 20,
      }),
    ).rejects.toThrow(/EADDRNOTAVAIL|cannot assign/i)
  })
})
