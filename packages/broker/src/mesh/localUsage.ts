import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { usageLedgerRecordSchema, type UsageLedgerRecord } from '@starhive/protocol'

function usageKey(chatId: string, seq: number): string {
  return `${chatId}\u0000${seq}`
}

/**
 * 设备本地持久化 Token 用量账本（`<root>/state/usage-ledger.jsonl`）。
 * 分布式架构下，每台设备独立保存自身明细，支持任意 Web 节点通过 `usage.query` 联邦聚合。
 */
export class LocalUsageStore {
  private readonly filePath: string
  private readonly records = new Map<string, UsageLedgerRecord>()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private writeChain: Promise<void> = Promise.resolve()

  constructor(root: string) {
    this.filePath = join(root, 'state', 'usage-ledger.jsonl')
  }

  record(entry: UsageLedgerRecord): void {
    const parsed = usageLedgerRecordSchema.safeParse(entry)
    if (!parsed.success) return
    const key = usageKey(parsed.data.chatId, parsed.data.seq)
    if (this.records.has(key)) return
    this.records.set(key, parsed.data)
    const line = `${JSON.stringify(parsed.data)}\n`
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
        await appendFile(this.filePath, line, { mode: 0o600 })
      })
      .catch(() => {
        // 本地落盘失败不阻断对话主链路。
      })
  }

  async query(sinceMs?: number): Promise<UsageLedgerRecord[]> {
    await this.ensureLoaded()
    await this.writeChain
    const out: UsageLedgerRecord[] = []
    for (const item of this.records.values()) {
      if (sinceMs !== undefined) {
        const ts = Date.parse(item.ts)
        if (!Number.isFinite(ts) || ts < sinceMs) continue
      }
      out.push(item)
    }
    out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    return out
  }

  async flush(): Promise<void> {
    await this.writeChain
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise !== null) return this.loadPromise
    this.loadPromise = (async () => {
      try {
        const text = await readFile(this.filePath, 'utf8')
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          try {
            const parsed = usageLedgerRecordSchema.safeParse(JSON.parse(trimmed) as unknown)
            if (!parsed.success) continue
            const key = usageKey(parsed.data.chatId, parsed.data.seq)
            if (!this.records.has(key)) this.records.set(key, parsed.data)
          } catch {
            // 忽略单行损坏。
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          // 读取异常不阻断查询。
        }
      } finally {
        this.loaded = true
      }
    })()
    return this.loadPromise
  }
}
