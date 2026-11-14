import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Tests spawn the bundled lib/launcher.mjs as a real process, so build it first.
export default function setup(): void {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  execFileSync('pnpm', ['exec', 'tsup'], { cwd: pkgRoot, stdio: 'inherit' })
}
