/**
 * Attachment registry helpers.
 *
 * The map itself is owned by `TtyApiService` (single owner of attachments and
 * input-control state); these functions only operate on the map passed in.
 */
import type { TtyAttachMode, TtyFrame } from '@starhive/contracts'
import type { TtyAttachmentBuffer } from './buffer-cursor.js'
import { TtyApiError } from './types.js'

export interface Attachment {
  readonly attachId: string
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly mode: TtyAttachMode
  generation: number
  inputGeneration: number
  readonly connectionEpoch?: string
  readonly attachedAt: string
  readonly queue: TtyAttachmentBuffer
  readonly unsubscribe: () => void
}

export function requireAttachment(
  attachments: Map<string, Attachment>,
  attachId: string,
): Attachment {
  const attachment = attachments.get(attachId)
  if (attachment === undefined) {
    throw new TtyApiError('attach_not_found', 'tty attachment does not exist', {
      attachId,
    })
  }
  return attachment
}

export function attachmentFor(
  attachments: Map<string, Attachment>,
  deviceId: string,
  streamId: string,
): Attachment | undefined {
  for (const attachment of attachments.values()) {
    if (attachment.deviceId === deviceId && attachment.streamId === streamId) {
      return attachment
    }
  }
  return undefined
}

export function attachmentsFor(
  attachments: Map<string, Attachment>,
  deviceId: string,
  streamId: string,
): Attachment[] {
  return [...attachments.values()].filter(
    (attachment) => attachment.deviceId === deviceId && attachment.streamId === streamId,
  )
}

export function noteFrames(
  attachment: Attachment,
  queue: TtyAttachmentBuffer,
  frames: readonly TtyFrame[],
): void {
  if (queue.generation !== undefined) attachment.generation = queue.generation
  for (const frame of frames) {
    if (frame.kind === 'control' && frame.inputGeneration !== undefined) {
      attachment.inputGeneration = frame.inputGeneration
    }
  }
}

/** Unsubscribe and forget one attachment (idempotent for its own entry). */
export function releaseAttachment(
  attachments: Map<string, Attachment>,
  attachment: Attachment,
): void {
  attachment.unsubscribe()
  attachments.delete(attachment.attachId)
}
