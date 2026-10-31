/**
 * Shared polling helpers for acceptance/assertion scripts.
 *
 * Condition polling replaces fixed sleeps: every wait has a deadline and a
 * label, so a timeout names the condition that never became true.
 *
 * @module scripts/lib/wait
 */

export function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** Poll `predicate` every `intervalMs` until it is truthy or `timeoutMs` ends. */
export async function waitFor(predicate, timeoutMs = 3_000, label = 'condition', intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(intervalMs)
  }
}

/** Poll until `predicate` returns false or the deadline ends (cleanup waits). */
export async function waitUntilGone(predicate, timeoutMs = 3_000, label = 'condition', intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await predicate())) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label} to disappear`)
    await sleep(intervalMs)
  }
}
