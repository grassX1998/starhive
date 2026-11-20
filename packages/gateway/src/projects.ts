import type { Project } from '@starhive/protocol'

import type { ProjectRow } from './store.js'

/**
 * 规范化项目路径：合并重复 `/`，去掉尾部 `/`，根 `/` 保留。
 * 不做 `~` 展开（设备 home 在 broker 侧才知道），也不访问设备文件系统。
 */
export function normalizeProjectPath(path: string): string {
  const stripped = path.replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  return stripped === '' ? '/' : stripped
}

/** Store 行 → REST/WS DTO：addedAt 由 epoch 毫秒转为 ISO 8601。 */
export function projectDto(row: ProjectRow): Project {
  return {
    deviceId: row.deviceId,
    path: row.path,
    addedAt: new Date(row.addedAt).toISOString(),
  }
}

export function projectDtos(rows: readonly ProjectRow[]): Project[] {
  return rows.map(projectDto)
}
