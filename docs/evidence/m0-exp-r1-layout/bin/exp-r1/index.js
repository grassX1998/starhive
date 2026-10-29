/**
 * M0 experiment host seat.
 *
 * The experiment is a client-only plugin; this seat exists so the DSH profile
 * loader has a resolvable Cordis plugin entry for the package.
 */
export const name = 'starhive-m0-exp-r1'

export function apply(ctx) {
  ctx.logger?.info?.('[m0-exp-r1] host apply() called')
}
