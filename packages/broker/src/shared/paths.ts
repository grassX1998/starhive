import { join, resolve } from 'node:path'

/** `~` / `~/...` 展开为设备 home；`~user` 不做展开。 */
export function expandHomeCwd(cwd: string, home: string): string {
  if (cwd === '~') return home
  if (cwd.startsWith('~/')) return join(home, cwd.slice(2))
  return cwd
}

/** 展开 `~` / `~/...` 为以 `home` 为基准的规范路径；其他路径原样返回。 */
export function expandHome(input: string, home: string): string {
  if (input === '~') return home
  if (input.startsWith('~/')) return resolve(home, input.slice(2))
  return input
}
