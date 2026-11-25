import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { peerProjectItemSchema, type PeerProjectItem } from '@starhive/protocol'

const PROJECTS_FILE_VERSION = 1

interface StoredProjectsFile {
  version: number
  projects: PeerProjectItem[]
}

/** 规范化绝对路径：去掉尾部 `/`（根 `/` 保留）。 */
export function normalizeLocalProjectPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/') return '/'
  const stripped = trimmed.replace(/\/+$/, '')
  return stripped.length === 0 ? '/' : stripped
}

/**
 * 设备本地项目列表持久层（`<root>/state/projects.json`，0600 原子写）。
 * 分布式架构下，项目归属各设备自身，由本地 Web 节点连接各 Peer 后聚合展示。
 */
export class LocalProjectsStore {
  private readonly filePath: string
  private readonly items = new Map<string, PeerProjectItem>()
  private readonly listeners = new Set<(projects: PeerProjectItem[]) => void>()
  readonly existedOnDisk: boolean

  constructor(root: string) {
    this.filePath = join(root, 'state', 'projects.json')
    this.existedOnDisk = existsSync(this.filePath)
    this.load()
  }

  onChange(listener: (projects: PeerProjectItem[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list(): PeerProjectItem[] {
    return [...this.items.values()].sort((a, b) => {
      if (a.addedAt !== b.addedAt) return a.addedAt.localeCompare(b.addedAt)
      return a.path.localeCompare(b.path)
    })
  }

  add(rawPath: string, nowIso = new Date().toISOString()): { project: PeerProjectItem; changed: boolean } {
    const path = normalizeLocalProjectPath(rawPath)
    const existing = this.items.get(path)
    if (existing !== undefined) return { project: existing, changed: false }
    const project: PeerProjectItem = { path, addedAt: nowIso }
    this.items.set(path, project)
    this.persist()
    this.emit()
    return { project, changed: true }
  }

  remove(rawPath: string): boolean {
    const path = normalizeLocalProjectPath(rawPath)
    if (!this.items.delete(path)) return false
    this.persist()
    this.emit()
    return true
  }

  /** 首次升级迁移：把旧 Hub 上属于本设备的项目合入本地（已存在的保留本地时间戳）。 */
  mergeFromRemote(remote: readonly PeerProjectItem[]): boolean {
    let changed = false
    for (const item of remote) {
      const path = normalizeLocalProjectPath(item.path)
      if (this.items.has(path)) continue
      this.items.set(path, { path, addedAt: item.addedAt })
      changed = true
    }
    if (changed) {
      this.persist()
      this.emit()
    }
    return changed
  }

  /** 确保落盘（即使当前列表为空），标记一次性迁移已完成。 */
  markMigrated(): void {
    if (!existsSync(this.filePath)) {
      this.persist()
    }
  }

  private emit(): void {
    const snapshot = this.list()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // 监听器异常不影响状态落盘。
      }
    }
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredProjectsFile>
      if (parsed.version !== PROJECTS_FILE_VERSION || !Array.isArray(parsed.projects)) return
      for (const entry of parsed.projects) {
        const valid = peerProjectItemSchema.safeParse(entry)
        if (!valid.success) continue
        const path = normalizeLocalProjectPath(valid.data.path)
        this.items.set(path, { path, addedAt: valid.data.addedAt })
      }
    } catch {
      // 文件损坏时保持空集合，避免阻断启动。
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const payload: StoredProjectsFile = {
      version: PROJECTS_FILE_VERSION,
      projects: this.list(),
    }
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.filePath)
  }
}
