/**
 * @starhive/web — host-side seat for the starhive web plugin.
 *
 * The browser UI lives in `./client` (a DSH prebuilt client artifact, see
 * `client.tsx`). This host entry exists only so the profile row can load the
 * package and the host can serve its `dsh.client` artifact.
 *
 * @module @starhive/web
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-web'

export const inject: string[] = []

export interface Config {}

export const Config: Schema<Config> = Schema.object({})

/**
 * Host-side no-op. The five-zone shell is registered from the client bundle.
 *
 * @param ctx - Cordis context owned by this plugin's fiber.
 */
export function apply(ctx: Context, _config: Config): void {
  ctx.logger.info('[starhive-web] host seat active (client bundle served via dsh.client)')
}
