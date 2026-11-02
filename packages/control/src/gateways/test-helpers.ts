/**
 * Shared fixtures for gateway tests: a tiny packed release and a disposable
 * store with a control-instance row.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { StoreService } from '../core/store/index.js'
import { openGatewaysRepository } from './instance.js'
import { packGatewayRelease, type GatewayReleaseManifest } from './release-installer.js'

export function writeMode(path: string, body: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body, { mode })
  chmodSync(path, mode)
}

/** Minimal gateway build output + fake node; enough for pack/verify tests. */
export function fakeGatewayDir(root: string): string {
  const dir = join(root, 'gateway-package')
  writeMode(join(dir, 'lib', 'index.js'), 'export const name = "fixture"\n', 0o644)
  writeMode(join(dir, 'lib', 'app.js'), 'export const app = true\n', 0o644)
  writeMode(join(dir, 'app', 'gateway.mjs'), '#!/usr/bin/env node\nprocess.exit(0)\n', 0o755)
  writeMode(
    join(dir, 'assets', 'starhive-gateway.service'),
    '[Unit]\nDescription=fixture\n',
    0o644,
  )
  writeMode(join(root, 'fake-node'), '#!/bin/sh\nexit 0\n', 0o755)
  return dir
}

export function makeGatewayRelease(
  root: string,
  options: {
    id?: string
    directory?: string
    gatewayDir?: string
    compatibleUpTo?: readonly string[]
  } = {},
): GatewayReleaseManifest {
  const gatewayDir = options.gatewayDir ?? fakeGatewayDir(root)
  return packGatewayRelease({
    directory: join(root, options.directory ?? 'release'),
    gatewayDir,
    nodePath: join(root, 'fake-node'),
    id: options.id ?? 'gateway-fixture',
    ...(options.compatibleUpTo === undefined
      ? {}
      : { compatibleUpTo: options.compatibleUpTo }),
  })
}

export interface TempGatewayStore {
  readonly store: StoreService
  readonly repo: ReturnType<typeof openGatewaysRepository>
  close(): void
}

export function tempGatewayStore(root: string): TempGatewayStore {
  const store = new StoreService({ home: root })
  const repo = openGatewaysRepository(store)
  store.withTx(() =>
    repo.run(
      'insert_control_instance',
      `ci_${'a'.repeat(32)}`,
      'b'.repeat(64),
      new Date(0).toISOString(),
      null,
    ),
  )
  return { store, repo, close: () => store.close() }
}
