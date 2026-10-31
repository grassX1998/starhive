/**
 * Test-only provisioning settlement helper.
 *
 * Until WP15 replaces the historical SSH provisioning fixture with the real
 * bootstrap/installer flow, domain tests that only need "installation finished"
 * facts (public SPKI + a settled `install` operation) write those facts
 * directly. This never runs in production: the devices plugin does not import
 * this module.
 *
 * @module @starhive/control/devices/test-provisioning
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { RepositoryHandle } from '../core/store/index.js'
import { DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
import type { DeviceService } from './service.js'

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Settle one `install` operation with synthetic public identity facts. */
export function settleProvisioning(
  service: DeviceService,
  operationId: string,
  releaseDigest = sha256('test-release'),
): { spkiSha256: string; releaseDigest: string } {
  const repo = service.store.repo(DEVICES_REPOSITORY) as RepositoryHandle<typeof DEVICES_STATEMENTS>
  const operation = repo.get('get_operation', operationId)
  if (operation === undefined) throw new Error(`unknown operation ${operationId}`)
  const deviceId = String(operation.device_id)
  const enrollmentId =
    operation.enrollment_id === null || operation.enrollment_id === undefined
      ? undefined
      : String(operation.enrollment_id)
  const at = new Date().toISOString()
  const spkiSha256 = sha256(`test-spki:${deviceId}`)
  const remoteHome = join(service.store.home, 'bootstrap', deviceId, 'home')
  service.store.withTx(() => {
    repo.run(
      'update_operation',
      'succeeded',
      'succeeded',
      releaseDigest,
      null,
      '[]',
      null,
      at,
      operationId,
    )
    repo.run(
      'update_operation_ota',
      1,
      Number(operation.approval_revision ?? 1),
      null,
      releaseDigest,
      releaseDigest,
      releaseDigest,
      0,
      0,
      'unverified',
      new Date(Date.now() + 86_400_000).toISOString(),
      0,
      at,
      operationId,
    )
    if (enrollmentId !== undefined) {
      repo.run(
        'update_enrollment_identity',
        spkiSha256,
        '01ab',
        new Date(Date.now() + 86_400_000).toISOString(),
        remoteHome,
        JSON.stringify([remoteHome]),
        at,
        enrollmentId,
      )
    }
    // Historical provisioning reported both CLI facts as installed=false.
    for (const kind of ['claude', 'codex'] as const) {
      repo.run('upsert_tool', deviceId, kind, null, 0, 'unknown', 'untested', null, at)
    }
    service.store.audit(`device:${deviceId}`, 'deployment.succeeded', `operation:${operationId}`, {
      kind: 'install',
      state: 'succeeded',
      releaseDigest,
      testOnly: true,
    })
  })
  return { spkiSha256, releaseDigest }
}
