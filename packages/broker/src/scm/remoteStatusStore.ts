import { readFile } from 'node:fs/promises'

import { taskRemoteStatusSchema, type TaskRemoteStatus } from '@starhive/protocol'

import { chatPaths, ensureChatDir, writeJsonAtomic } from '../chat/storage/paths.js'

export async function readTaskRemoteStatus(
  brokerRoot: string,
  chatId: string,
): Promise<TaskRemoteStatus | null> {
  try {
    const raw = await readFile(chatPaths(brokerRoot, chatId).remoteStatusPath, 'utf8')
    const parsed = taskRemoteStatusSchema.safeParse(JSON.parse(raw) as unknown)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function writeTaskRemoteStatus(
  brokerRoot: string,
  chatId: string,
  status: TaskRemoteStatus,
): Promise<void> {
  const paths = await ensureChatDir(brokerRoot, chatId)
  await writeJsonAtomic(paths.remoteStatusPath, status)
}
