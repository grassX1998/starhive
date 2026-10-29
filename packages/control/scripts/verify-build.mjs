/**
 * Post-build smoke check.
 *
 * tsup's default `removeNodeProtocol` rewrites `node:sqlite` to the bare
 * package name "sqlite", which this package would fail to import at runtime.
 * tsup.config.ts pins the behaviour; this check keeps the built entry honest
 * because the unit tests exercise src/, not lib/.
 */
const entry = new URL('../lib/core/store/index.js', import.meta.url)
const mod = await import(entry.href)
if (mod.name !== 'starhive-core-store' || typeof mod.apply !== 'function') {
  console.error('[starhive-control] built entry is not a usable Cordis plugin:', entry.href)
  process.exit(1)
}
