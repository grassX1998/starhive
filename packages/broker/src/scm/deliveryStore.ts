import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { taskDeliveryStateSchema, type TaskDeliveryState } from '@starhive/protocol'

import { chatPaths } from '../chat/log.js'

function deliveryFilePath(brokerRoot: string, chatId: string): string {
  return join(chatPaths(brokerRoot, chatId).dir, 'delivery.json')
}

export async function readTaskDeliveryState(
  brokerRoot: string,
  chatId: string,
): Promise<TaskDeliveryState | null> {
  const filePath = deliveryFilePath(brokerRoot, chatId)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = taskDeliveryStateSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function writeTaskDeliveryState(
  brokerRoot: string,
  chatId: string,
  state: TaskDeliveryState,
): Promise<void> {
  const dir = chatPaths(brokerRoot, chatId).dir
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const filePath = deliveryFilePath(brokerRoot, chatId)
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, filePath)
  await chmod(filePath, 0o600)
}
