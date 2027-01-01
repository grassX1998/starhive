import type { ChatAttachment } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { PendingChatAttachment } from './chatAttachments'
import { attachmentLabel } from './composerUtils'
import { FileAttachmentCard } from './FileAttachmentCard'

export interface ComposerAttachmentsProps {
  images: readonly PendingChatAttachment[]
  attachments: readonly ChatAttachment[]
  disabled?: boolean
  onRemoveImage?: (id: string) => void
  onRemoveAttachment: (index: number) => void
}

export function ComposerAttachments({
  images,
  attachments,
  disabled = false,
  onRemoveImage,
  onRemoveAttachment,
}: ComposerAttachmentsProps): ReactNode {
  const pendingImages = images.filter(item => item.kind !== 'attachment')
  const pendingFiles = images.filter(item => item.kind === 'attachment')

  return (
    <>
      {pendingImages.length === 0 ? null : (
        <div className="cimages">
          {pendingImages.map(image => (
            <span
              className={`cimage ${image.status}`}
              key={image.id}
              title={image.error ?? (image.status === 'uploading' ? CHAT_UI.imageUploading : image.name)}
            >
              {image.previewUrl === undefined ? (
                <Icon name="image" />
              ) : (
                <img src={image.previewUrl} alt={image.name} />
              )}
              {image.status === 'uploading' ? (
                <span className="cimage-state" role="status" aria-label={CHAT_UI.imageUploading}>
                  <span className="spin" aria-hidden="true" />
                </span>
              ) : null}
              {image.status === 'error' ? (
                <span className="cimage-state" role="alert" aria-label={image.error}>
                  <Icon name="alert" />
                </span>
              ) : null}
              <button
                type="button"
                className="ib x"
                aria-label={CHAT_UI.removeImage}
                disabled={disabled}
                onClick={() => onRemoveImage?.(image.id)}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
        </div>
      )}
      {pendingFiles.length === 0 ? null : (
        <div className="cfiles">
          {pendingFiles.map(file => (
            <FileAttachmentCard
              key={file.id}
              name={file.name}
              {...(file.attachment?.path !== undefined ? { path: file.attachment.path } : {})}
              {...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {})}
              {...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {})}
              status={file.status}
              {...(file.progress !== undefined ? { progress: file.progress } : {})}
              {...(file.error !== undefined ? { error: file.error } : {})}
              disabled={disabled}
              onRemove={() => onRemoveImage?.(file.id)}
            />
          ))}
        </div>
      )}
      {attachments.length === 0 ? null : (
        <div className="cchips">
          {attachments.map((attachment, index) => (
            <span className="cchip" key={`${attachment.path}-${index}`} title={attachment.path}>
              <Icon name={attachment.kind === 'selection' ? 'code' : 'file'} />
              {attachmentLabel(attachment)}
              <button
                type="button"
                className="ib x"
                aria-label={CHAT_UI.removeAttachment}
                disabled={disabled}
                onClick={() => onRemoveAttachment(index)}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
        </div>
      )}
    </>
  )
}
