/**
 * M1 experiment host seat (one-off). Client-only plugin; this makes the DSH
 * profile loader able to resolve a Cordis plugin entry for the package.
 */
export const name = 'starhive-m1-exp-tty'

export function apply(ctx) {
  ctx.logger?.info?.('[m1-exp-tty] host apply() called')
}
