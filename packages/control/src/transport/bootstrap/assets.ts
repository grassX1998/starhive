/**
 * Static bootstrap assets served on the public enrollment listener (WP05).
 *
 * The install script and the packed bootstrap artifact are ordinary files on
 * the control host. Both are loaded once at startup, hashed, and exposed as
 * immutable byte blobs. There is no directory root: only these two exact
 * buffers can ever be served, so a path-traversal attempt cannot reach the
 * filesystem.
 *
 * @module @starhive/control/transport/bootstrap/assets
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export interface BootstrapAsset {
  readonly sha256: string
  readonly size: number
  readonly bytes: Buffer
}

export interface BootstrapAssets {
  readonly installScript?: BootstrapAsset
  readonly bootstrapArtifact?: BootstrapAsset
}

export interface BootstrapAssetFiles {
  readonly installScriptPath?: string
  readonly bootstrapArtifactPath?: string
}

function load(path: string): BootstrapAsset {
  const bytes = readFileSync(path)
  if (bytes.length === 0) {
    throw new Error(`bootstrap asset is empty: ${path}`)
  }
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    bytes,
  }
}

/** Load whichever assets are configured; a missing configured file fails hard. */
export function loadBootstrapAssets(files: BootstrapAssetFiles): BootstrapAssets {
  return {
    ...(files.installScriptPath === undefined
      ? {}
      : { installScript: load(files.installScriptPath) }),
    ...(files.bootstrapArtifactPath === undefined
      ? {}
      : { bootstrapArtifact: load(files.bootstrapArtifactPath) }),
  }
}
