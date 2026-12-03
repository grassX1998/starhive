import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PREFS_FILENAME = 'desktop-prefs.json'

export type DesktopPreferredMode = 'attached' | 'paired'

export interface DesktopPreferences {
  /** 启动时检测到本机常驻 broker 时是否自动免密挂载（默认 true）。 */
  autoAttachLocalBroker: boolean
  /** 上次挂载成功的本机 broker 根目录（未指定时回落平台默认目录）。 */
  localBrokerRoot?: string
  /** 上次成功接入的模式，用于在内置已配对身份与本机常驻 broker 之间决定启动优先级。 */
  preferredMode?: DesktopPreferredMode
}

const DEFAULT_PREFERENCES: DesktopPreferences = {
  autoAttachLocalBroker: true,
}

function normalizePreferences(raw: unknown): DesktopPreferences {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_PREFERENCES }
  const obj = raw as Record<string, unknown>
  const autoAttachLocalBroker =
    typeof obj['autoAttachLocalBroker'] === 'boolean' ? obj['autoAttachLocalBroker'] : true
  const localBrokerRoot =
    typeof obj['localBrokerRoot'] === 'string' && obj['localBrokerRoot'].trim().length > 0
      ? obj['localBrokerRoot'].trim()
      : undefined
  const preferredMode: DesktopPreferredMode | undefined =
    obj['preferredMode'] === 'attached' || obj['preferredMode'] === 'paired'
      ? obj['preferredMode']
      : undefined

  return {
    autoAttachLocalBroker,
    ...(localBrokerRoot !== undefined ? { localBrokerRoot } : {}),
    ...(preferredMode !== undefined ? { preferredMode } : {}),
  }
}

/**
 * 桌面端公开偏好持久化存储（位于 `userData/desktop-prefs.json`）：
 * - 覆盖安装或自动更新 `.app` 后路径保持不变，避免重装丢失「自动挂载本机节点」偏好；
 * - 仅保存非敏感配置，严禁写入任何密钥或会话凭据。
 */
export class DesktopPreferencesStore {
  readonly filePath: string

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, PREFS_FILENAME)
  }

  load(): DesktopPreferences {
    if (!existsSync(this.filePath)) return { ...DEFAULT_PREFERENCES }
    try {
      const text = readFileSync(this.filePath, 'utf8')
      if (text.trim().length === 0) return { ...DEFAULT_PREFERENCES }
      return normalizePreferences(JSON.parse(text) as unknown)
    } catch {
      return { ...DEFAULT_PREFERENCES }
    }
  }

  update(patch: Partial<DesktopPreferences>): DesktopPreferences {
    const current = this.load()
    const merged: DesktopPreferences = {
      autoAttachLocalBroker:
        patch.autoAttachLocalBroker !== undefined
          ? patch.autoAttachLocalBroker
          : current.autoAttachLocalBroker,
      ...(patch.localBrokerRoot !== undefined
        ? patch.localBrokerRoot.trim().length > 0
          ? { localBrokerRoot: patch.localBrokerRoot.trim() }
          : {}
        : current.localBrokerRoot !== undefined
          ? { localBrokerRoot: current.localBrokerRoot }
          : {}),
      ...(patch.preferredMode !== undefined
        ? { preferredMode: patch.preferredMode }
        : current.preferredMode !== undefined
          ? { preferredMode: current.preferredMode }
          : {}),
    }
    this.save(merged)
    return merged
  }

  save(prefs: DesktopPreferences): void {
    const normalized = normalizePreferences(prefs)
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmpPath, this.filePath)
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore cleanup error
      }
      throw error
    }
  }
}
