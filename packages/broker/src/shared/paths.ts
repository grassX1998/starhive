import { join } from 'node:path'

/** `~` / `~/...` 展开为设备 home；`~user` 不做展开。 */
export function expandHomeCwd(cwd: string, home: string): string {
  if (cwd === '~') return home
  if (cwd.startsWith('~/')) return join(home, cwd.slice(2))
  return cwd
}
