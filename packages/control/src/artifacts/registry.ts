/**
 * Read-only packed-release inventory (oracle-plan §9.1, WP07).
 *
 * Moved from `transport/toolchain.ts`; the devices domain and packer CLI read
 * releases through this registry instead of importing transport internals.
 *
 * @module @starhive/control/artifacts/registry
 */
import { join } from 'node:path'
import {
  hashTree,
  readToolchainManifest,
  type ToolchainItemId,
  type ToolchainItemRecord,
  type ToolchainManifest,
} from './manifest.js'
/** Where the registry gets manifests: one release directory or explicit rows. */
export interface ToolchainRegistryOptions {
  /** Packed release directory containing `manifest.json` (WP05 output). */
  readonly directory?: string
  /** Explicitly registered manifests (tests / multi-release control hosts). */
  readonly manifests?: readonly ToolchainManifest[]
}

/**
 * Read-only inventory of packed releases.
 *
 * `devices/manifests` and enrollment defaults read this registry instead of
 * reaching for a filesystem path directly. A single control host normally has
 * one release directory; additional manifests can be registered explicitly.
 */
export class ToolchainRegistry {
  readonly #manifests = new Map<string, ToolchainManifest>()

  constructor(options: ToolchainRegistryOptions = {}) {
    for (const manifest of options.manifests ?? []) this.register(manifest)
    if (options.directory !== undefined) this.register(readToolchainManifest(options.directory))
  }

  register(manifest: ToolchainManifest): void {
    this.#manifests.set(manifest.id, manifest)
  }

  list(): ToolchainManifest[] {
    return [...this.#manifests.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  get(id: string): ToolchainManifest | undefined {
    return this.#manifests.get(id)
  }

  /** First registered manifest; callers fall back to the synthetic default. */
  defaultManifest(): ToolchainManifest | undefined {
    return this.list()[0]
  }

  defaultId(): string | undefined {
    return this.defaultManifest()?.id
  }
}

/** Recompute every packed item; returns the mismatching item ids. */
export function verifyReleaseDirectory(
  directory: string,
  manifest: ToolchainManifest,
): string[] {
  const mismatched: string[] = []
  for (const item of manifest.items) {
    if (item.kind === 'system' || item.installPath === undefined) continue
    try {
      const tree = hashTree(join(directory, item.installPath))
      if (tree.sha256 !== item.sha256) mismatched.push(item.id)
    } catch {
      mismatched.push(item.id)
    }
  }
  return mismatched
}

/** Item lookup helper for the adapter. */
export function toolchainItem(
  manifest: ToolchainManifest,
  id: ToolchainItemId,
): ToolchainItemRecord | undefined {
  return manifest.items.find((item) => item.id === id)
}

