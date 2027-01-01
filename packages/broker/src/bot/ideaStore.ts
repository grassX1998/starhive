import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { lstat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  BOT_IDEA_IMAGE_DIR,
  BOT_IDEAS_MAX_ITEMS,
  botIdeasFileSchema,
  safeBotIdeaDirName,
  type BotIdeaAttachment,
  type BotIdeaImage,
  type BotIdeaItem,
  type BotIdeasFile,
  type BotIdeasUpsertPayload,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import { safeBotDirName } from './uiWorkspace.js'

/** 单 Bot ideas.json 序列化总字节软上限（预留 256 KiB 给 MAX_TEXT_FRAME_BYTES = 1 MiB WS 信封）。 */
export const BOT_IDEAS_MAX_SERIALIZED_BYTES = 768 * 1024

export interface BotIdeaStoreDeps {
  brokerRoot: string
  homeDir?: string
  onIdeasChanged?: (botId: string, ideas: BotIdeaItem[], updatedAt: number) => void
  now?: () => Date
}

function normalizeIdeaImages(images: readonly BotIdeaImage[]): BotIdeaImage[] | undefined {
  const out: BotIdeaImage[] = []
  for (const img of images) {
    const path = img.path.trim()
    if (path.length === 0) continue
    const name = img.name?.trim()
    out.push({
      path,
      mimeType: img.mimeType,
      ...(name !== undefined && name.length > 0 ? { name } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeIdeaAttachments(
  attachments: readonly BotIdeaAttachment[],
): BotIdeaAttachment[] | undefined {
  const out: BotIdeaAttachment[] = []
  for (const att of attachments) {
    const path = att.path.trim()
    if (path.length === 0) continue
    const name = att.name?.trim()
    const mimeType = att.mimeType?.trim()
    out.push({
      kind: att.kind,
      path,
      ...(mimeType !== undefined && mimeType.length > 0 ? { mimeType } : {}),
      ...(name !== undefined && name.length > 0 ? { name } : {}),
      ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function collectIdeaAttachmentPaths(item: BotIdeaItem): string[] {
  const paths: string[] = []
  for (const img of item.images ?? []) paths.push(img.path)
  for (const att of item.attachments ?? []) paths.push(att.path)
  return paths
}

export type BotIdeaBeginPromoteOutcome =
  | { outcome: 'started'; idea: BotIdeaItem; ideas: BotIdeaItem[] }
  | { outcome: 'already_linked'; idea: BotIdeaItem; ideas: BotIdeaItem[] }
  | { outcome: 'already_promoting'; idea: BotIdeaItem; ideas: BotIdeaItem[] }

/**
 * 原生 Bot Idea List 持久化存储：
 * - 存储路径：`<brokerRoot>/state/bots/<safeBotId>/ideas.json`；
 * - per-bot 串行锁避免并发写覆盖，临时文件原子写（atomic rename）防止半写损坏；
 * - 任意写变更后通过 `onIdeasChanged` 广播 `ideas_changed` 实现多端实时同步。
 */
export class BotIdeaStore {
  private readonly baseDir: string
  private readonly homeDir: string
  private readonly now: () => Date
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: BotIdeaStoreDeps) {
    this.baseDir = join(deps.brokerRoot, 'state', 'bots')
    this.homeDir = deps.homeDir ?? homedir()
    this.now = deps.now ?? (() => new Date())
  }

  filePathFor(botId: string): string {
    return join(this.baseDir, safeBotDirName(botId), 'ideas.json')
  }

  imageDirFor(botId: string): string {
    return resolve(this.homeDir, BOT_IDEA_IMAGE_DIR, safeBotIdeaDirName(botId))
  }

  list(botId: string): { ideas: BotIdeaItem[]; updatedAt: number } {
    const file = this.readFile(botId)
    return { ideas: file.ideas, updatedAt: file.updatedAt }
  }

  get(botId: string, ideaId: string): BotIdeaItem | undefined {
    return this.readFile(botId).ideas.find(item => item.id === ideaId)
  }

  upsert(
    botId: string,
    input: BotIdeasUpsertPayload,
  ): Promise<{ idea: BotIdeaItem; ideas: BotIdeaItem[] }> {
    return this.withLock(botId, () => {
      const file = this.readFile(botId)
      const nowMs = this.now().getTime()
      const ideas = [...file.ideas]

      if (input.id !== undefined) {
        const idx = ideas.findIndex(item => item.id === input.id)
        if (idx === -1) {
          throw new BrokerRequestError('NOT_FOUND', `未找到 Idea "${input.id}"`)
        }
        const cur = ideas[idx]!
        let nextTitle = cur.title
        if (input.title !== undefined) {
          nextTitle = input.title.trim()
          if (nextTitle.length === 0) {
            throw new BrokerRequestError('BAD_REQUEST', 'Idea 内容不能为空')
          }
        }
        const nextStatus = input.status ?? cur.status
        const next: BotIdeaItem = {
          id: cur.id,
          title: nextTitle,
          priority: input.priority ?? cur.priority,
          status: nextStatus,
          createdAt: cur.createdAt,
          updatedAt: nowMs,
        }
        const notes = input.notes === undefined ? cur.notes : input.notes === null ? undefined : input.notes.trim()
        if (notes !== undefined && notes.length > 0) next.notes = notes
        const nextImages =
          input.images === undefined
            ? cur.images
            : input.images === null
              ? undefined
              : normalizeIdeaImages(input.images)
        if (nextImages !== undefined && nextImages.length > 0) {
          next.images = nextImages
        }
        const nextAttachments =
          input.attachments === undefined
            ? cur.attachments
            : input.attachments === null
              ? undefined
              : normalizeIdeaAttachments(input.attachments)
        if (nextAttachments !== undefined && nextAttachments.length > 0) {
          next.attachments = nextAttachments
        }
        const projectPath =
          input.projectPath === undefined
            ? cur.projectPath
            : input.projectPath === null
              ? undefined
              : input.projectPath.trim()
        if (projectPath !== undefined && projectPath.length > 0) next.projectPath = projectPath
        const deviceId =
          input.deviceId === undefined
            ? cur.deviceId
            : input.deviceId === null
              ? undefined
              : input.deviceId.trim()
        if (deviceId !== undefined && deviceId.length > 0) next.deviceId = deviceId
        const linkedTaskChatId =
          input.linkedTaskChatId === undefined
            ? cur.linkedTaskChatId
            : input.linkedTaskChatId === null
              ? undefined
              : input.linkedTaskChatId.trim()
        if (linkedTaskChatId !== undefined && linkedTaskChatId.length > 0) {
          next.linkedTaskChatId = linkedTaskChatId
        }
        const linkedTaskDeviceId =
          input.linkedTaskDeviceId === undefined
            ? cur.linkedTaskDeviceId
            : input.linkedTaskDeviceId === null
              ? undefined
              : input.linkedTaskDeviceId.trim()
        if (linkedTaskDeviceId !== undefined && linkedTaskDeviceId.length > 0) {
          next.linkedTaskDeviceId = linkedTaskDeviceId
        }
        if (nextStatus === 'promoting') {
          next.promotingAt = cur.promotingAt ?? nowMs
        }
        if (nextStatus === 'promoted') {
          next.promotedAt = cur.promotedAt ?? nowMs
        } else if (cur.promotedAt !== undefined && nextStatus === 'archived') {
          next.promotedAt = cur.promotedAt
        }
        ideas[idx] = next
        this.writeFile(botId, ideas, nowMs, { enforceSizeLimit: true })
        const prevPaths = collectIdeaAttachmentPaths(cur)
        if (prevPaths.length > 0) {
          this.scheduleOrphanImageCleanup(botId, prevPaths, ideas)
        }
        return { idea: next, ideas }
      }

      if (ideas.length >= BOT_IDEAS_MAX_ITEMS) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `Idea List 已达上限（${BOT_IDEAS_MAX_ITEMS} 条），请先清理旧条目`,
        )
      }
      const title = input.title?.trim() ?? ''
      if (title.length === 0) {
        throw new BrokerRequestError('BAD_REQUEST', 'Idea 内容不能为空')
      }
      const created: BotIdeaItem = {
        id: `idea_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        title,
        priority: input.priority ?? 'p1',
        status: input.status ?? 'backlog',
        createdAt: nowMs,
        updatedAt: nowMs,
      }
      if (typeof input.notes === 'string' && input.notes.trim().length > 0) {
        created.notes = input.notes.trim()
      }
      if (Array.isArray(input.images)) {
        const normalizedImages = normalizeIdeaImages(input.images)
        if (normalizedImages !== undefined) created.images = normalizedImages
      }
      if (Array.isArray(input.attachments)) {
        const normalizedAttachments = normalizeIdeaAttachments(input.attachments)
        if (normalizedAttachments !== undefined) created.attachments = normalizedAttachments
      }
      if (typeof input.projectPath === 'string' && input.projectPath.trim().length > 0) {
        created.projectPath = input.projectPath.trim()
      }
      if (typeof input.deviceId === 'string' && input.deviceId.trim().length > 0) {
        created.deviceId = input.deviceId.trim()
      }
      if (created.status === 'promoting') created.promotingAt = nowMs
      if (created.status === 'promoted') created.promotedAt = nowMs
      ideas.unshift(created)
      this.writeFile(botId, ideas, nowMs, { enforceSizeLimit: true })
      return { idea: created, ideas }
    })
  }

  delete(botId: string, ideaId: string): Promise<{ deleted: boolean; ideas: BotIdeaItem[] }> {
    return this.withLock(botId, () => {
      const file = this.readFile(botId)
      const target = file.ideas.find(item => item.id === ideaId)
      if (target === undefined) {
        return { deleted: false, ideas: file.ideas }
      }
      const next = file.ideas.filter(item => item.id !== ideaId)
      const nowMs = this.now().getTime()
      this.writeFile(botId, next, nowMs)
      const removedPaths = collectIdeaAttachmentPaths(target)
      if (removedPaths.length > 0) {
        this.scheduleOrphanImageCleanup(botId, removedPaths, next)
      }
      return { deleted: true, ideas: next }
    })
  }

  /**
   * 原子推进 Idea 至 `promoting`（幂等防重）：
   * - 已关联 `linkedTaskChatId` 且处于 `promoted` → 返回 `already_linked`；
   * - 已处于 `promoting` → 返回 `already_promoting`；
   * - 否则原子写入 `promoting` + `promotingAt` 并广播 `ideas_changed`。
   */
  beginPromote(botId: string, ideaId: string): Promise<BotIdeaBeginPromoteOutcome> {
    return this.withLock(botId, () => {
      const file = this.readFile(botId)
      const ideas = [...file.ideas]
      const idx = ideas.findIndex(item => item.id === ideaId)
      if (idx === -1) {
        throw new BrokerRequestError('NOT_FOUND', `未找到 Idea "${ideaId}"`)
      }
      const cur = ideas[idx]!
      if (cur.status === 'promoted' && cur.linkedTaskChatId !== undefined) {
        return { outcome: 'already_linked', idea: cur, ideas }
      }
      if (cur.status === 'promoting') {
        return { outcome: 'already_promoting', idea: cur, ideas }
      }
      const nowMs = this.now().getTime()
      const next: BotIdeaItem = {
        ...cur,
        status: 'promoting',
        promotingAt: nowMs,
        updatedAt: nowMs,
      }
      ideas[idx] = next
      this.writeFile(botId, ideas, nowMs)
      return { outcome: 'started', idea: next, ideas }
    })
  }

  /** 若派发唤醒失败，立即原子回滚至 `backlog` 并广播 `ideas_changed`。 */
  rollbackPromote(
    botId: string,
    ideaId: string,
    expectedPromotingAt?: number,
  ): Promise<BotIdeaItem | null> {
    return this.withLock(botId, () => {
      const file = this.readFile(botId)
      const ideas = [...file.ideas]
      const idx = ideas.findIndex(item => item.id === ideaId)
      if (idx === -1) return null
      const cur = ideas[idx]!
      if (cur.status !== 'promoting') return null
      if (expectedPromotingAt !== undefined && cur.promotingAt !== expectedPromotingAt) {
        return null
      }
      const nowMs = this.now().getTime()
      const next: BotIdeaItem = { ...cur, status: 'backlog', updatedAt: nowMs }
      delete next.promotingAt
      ideas[idx] = next
      this.writeFile(botId, ideas, nowMs)
      return next
    })
  }

  /** `create_task(..., ideaId)` 成功后由 Broker 确定性回填 `linkedTaskChatId` 并置为 `promoted`。 */
  markPromoted(
    botId: string,
    ideaId: string,
    link: { chatId: string; deviceId?: string },
  ): Promise<BotIdeaItem | null> {
    return this.withLock(botId, () => {
      const file = this.readFile(botId)
      const ideas = [...file.ideas]
      const idx = ideas.findIndex(item => item.id === ideaId)
      if (idx === -1) return null
      const cur = ideas[idx]!
      const nowMs = this.now().getTime()
      const next: BotIdeaItem = {
        ...cur,
        status: 'promoted',
        linkedTaskChatId: link.chatId,
        ...(link.deviceId !== undefined && link.deviceId.trim().length > 0
          ? { linkedTaskDeviceId: link.deviceId.trim() }
          : {}),
        promotedAt: nowMs,
        updatedAt: nowMs,
      }
      delete next.promotingAt
      ideas[idx] = next
      this.writeFile(botId, ideas, nowMs)
      return next
    })
  }

  private readFile(botId: string): BotIdeasFile {
    const path = this.filePathFor(botId)
    if (!existsSync(path)) {
      return { version: 1, ideas: [], updatedAt: 0 }
    }
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const parsed = botIdeasFileSchema.safeParse(raw)
      if (parsed.success) return parsed.data
    } catch {
      // 文件损坏时退回空列表，避免阻塞 Bot 运行
    }
    return { version: 1, ideas: [], updatedAt: 0 }
  }

  private writeFile(
    botId: string,
    ideas: BotIdeaItem[],
    updatedAt: number,
    options?: { enforceSizeLimit?: boolean },
  ): void {
    const payload: BotIdeasFile = { version: 1, ideas, updatedAt }
    if (options?.enforceSizeLimit === true) {
      const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
      if (serializedBytes > BOT_IDEAS_MAX_SERIALIZED_BYTES) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          'Idea List 存储空间接近上限，请先清理部分已转或归档条目',
        )
      }
    }
    const dir = join(this.baseDir, safeBotDirName(botId))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(join(dir, 'ideas.json'), payload)
    this.deps.onIdeasChanged?.(botId, ideas, updatedAt)
  }

  /** 仅允许解析并命中 `~/.cache/starhive/bot-ideas/<safeBotId>/` 内部的常规文件路径，杜绝路径穿越误删。 */
  private resolveManagedImagePath(botId: string, rawPath: string): string | null {
    const trimmed = rawPath.trim()
    if (trimmed.length === 0) return null
    let expanded: string
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      expanded = resolve(this.homeDir, trimmed.slice(2))
    } else if (isAbsolute(trimmed)) {
      expanded = resolve(trimmed)
    } else {
      return null
    }
    const allowedDir = this.imageDirFor(botId)
    const rel = relative(allowedDir, expanded)
    if (rel === '' || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
      return null
    }
    return expanded
  }

  private scheduleOrphanImageCleanup(
    botId: string,
    candidatePaths: readonly string[],
    remainingIdeas: readonly BotIdeaItem[],
  ): void {
    const stillReferenced = new Set<string>()
    for (const item of remainingIdeas) {
      for (const rawPath of collectIdeaAttachmentPaths(item)) {
        const resolved = this.resolveManagedImagePath(botId, rawPath)
        if (resolved !== null) stillReferenced.add(resolved)
      }
    }
    const toDelete = new Set<string>()
    for (const rawPath of candidatePaths) {
      const resolved = this.resolveManagedImagePath(botId, rawPath)
      if (resolved !== null && !stillReferenced.has(resolved)) {
        toDelete.add(resolved)
      }
    }
    for (const targetPath of toDelete) {
      void lstat(targetPath)
        .then(stats => {
          if (stats.isFile()) return unlink(targetPath)
          return undefined
        })
        .catch(() => undefined)
    }
  }

  private withLock<T>(botId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.locks.get(botId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(botId, tail)
    void tail.finally(() => {
      if (this.locks.get(botId) === tail) {
        this.locks.delete(botId)
      }
    })
    return run
  }
}
