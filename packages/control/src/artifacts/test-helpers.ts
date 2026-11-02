/** Test-only release fixtures for the artifacts domain (not exported publicly). */
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalJson } from '@starhive/contracts'
import type { ReleaseManifest } from './catalog.js'

export type ReleaseRecipe = Record<string, [string, number]>

export function makeRelease(
  root: string,
  recipe: ReleaseRecipe = {},
  options: {
    minimumGlibc?: string
    arch?: 'x64' | 'arm64'
    compatibleUpTo?: readonly string[]
  } = {},
): ReleaseManifest {
  const contents: ReleaseRecipe = {
    'runtime/node/node': ['#!/bin/sh\nexit 0\n', 0o755],
    'runtime/supervisor/supervisor.mjs': ['// supervisor fixture\n', 0o644],
    ...recipe,
  }
  const files = Object.entries(contents)
    .map(([path, [content, mode]]) => {
      const target = join(root, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, { mode })
      chmodSync(target, mode)
      return {
        mode: `0${mode.toString(8).padStart(3, '0')}`,
        path,
        sha256: createHash('sha256').update(content).digest('hex'),
        size: Buffer.byteLength(content),
      }
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const body = {
    schemaVersion: 1 as const,
    target: {
      os: 'linux' as const,
      arch: options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64'),
      libc: 'glibc' as const,
      minimumGlibc: options.minimumGlibc ?? '2.28',
    },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    ...(options.compatibleUpTo === undefined
      ? {}
      : { compatibleUpTo: [...options.compatibleUpTo] }),
    files,
  }
  const releaseDigest = createHash('sha256').update(canonicalJson(body)).digest('hex')
  const manifest: ReleaseManifest = { ...body, releaseDigest }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
  return manifest
}
