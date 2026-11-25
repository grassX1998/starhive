import type { ChatAttachment } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { PendingChatImage } from './chatImages'
import { attachmentLabel } from './composerUtils'

export interface ComposerAttachmentsProps {
  images: readonly PendingChatImage[]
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
  return (
    <>
      {images.length === 0 ? null : (
        <div className="cimages">
          {images.map(image => (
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
