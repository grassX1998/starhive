import { readFile } from 'node:fs/promises'

import { codeReviewReportSchema, type CodeReviewReport } from '@starhive/protocol'

import { chatPaths, ensureChatDir, writeJsonAtomic } from '../chat/storage/paths.js'

const MAX_STORED_REVIEWS = 20

export interface StoredTaskCodeReviews {
  latest: CodeReviewReport | null
  history: CodeReviewReport[]
}

/** 读取指定 Task 持久化的评审报告列表（按最新优先排序）。 */
export async function readTaskCodeReviews(
  brokerRoot: string,
  chatId: string,
): Promise<StoredTaskCodeReviews> {
  try {
    const raw = JSON.parse(
      await readFile(chatPaths(brokerRoot, chatId).reviewsPath, 'utf8'),
    ) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { latest: null, history: [] }
    }
    const record = raw as { version?: unknown; history?: unknown }
    if (record.version !== 1 || !Array.isArray(record.history)) {
      return { latest: null, history: [] }
    }
    const history: CodeReviewReport[] = []
    for (const item of record.history) {
      if (history.length >= MAX_STORED_REVIEWS) break
      const parsed = codeReviewReportSchema.safeParse(item)
      if (parsed.success) history.push(parsed.data)
    }
    return {
      latest: history[0] ?? null,
      history,
    }
  } catch {
    return { latest: null, history: [] }
  }
}

/** 将最新评审报告原子写入 `<root>/state/chats/<chatId>/reviews.json`（保留最近 20 条）。 */
export async function appendTaskCodeReview(
  brokerRoot: string,
  chatId: string,
  report: CodeReviewReport,
): Promise<StoredTaskCodeReviews> {
  const validated = codeReviewReportSchema.parse(report)
  const existing = await readTaskCodeReviews(brokerRoot, chatId)
  const history = [
    validated,
    ...existing.history.filter(item => item.reviewId !== validated.reviewId),
  ].slice(0, MAX_STORED_REVIEWS)

  const paths = await ensureChatDir(brokerRoot, chatId)
  await writeJsonAtomic(paths.reviewsPath, {
    version: 1 as const,
    history,
  })
  return { latest: history[0] ?? null, history }
}
