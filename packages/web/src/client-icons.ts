/**
 * starhive-web-icons — the single icon entry point (docs/21 §1.3 web-icons).
 *
 * Zero business dependencies: React plus the shell-provided primitive icons.
 * The bundle registers this module as `@starhive/web-icons`; the shell module
 * requires and mounts it as a child plugin.
 */
import type { ClientContext } from './client-context'

export { Icon, type IconProps } from './icons/Icon'

export const name = 'starhive-web-icons'

export const inject: string[] = []

export function apply(_ctx: ClientContext): void {
  console.info('[starhive-web-icons] client apply() active')
}
