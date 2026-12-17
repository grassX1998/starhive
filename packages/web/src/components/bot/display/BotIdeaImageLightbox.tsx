import type { BotIdeaImage, ChatImageMimeType } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import {
  isTopOverlayLayer,
  OverlayPortal,
  usePreviewOverlayContainer,
} from '../../../layout/OverlayPortal'
import styles from './BotIdeaListCard.module.css'
import type { DraftIdeaImage } from './useIdeaImages'

export interface IdeaLightboxItem {
  path: string
  mimeType: ChatImageMimeType
  name?: string
  previewUrl?: string
}

export interface BotIdeaImageLightboxProps {
  items: readonly IdeaLightboxItem[]
  index: number
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onChangeIndex: (nextIndex: number) => void
  onClose: () => void
}

function useResolvedImageUrl(
  path: string | undefined,
  mimeType: ChatImageMimeType | undefined,
  previewUrl: string | undefined,
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>,
): { url: string | null; failed: boolean } {
  const [loadedUrl, setLoadedUrl] = useState<string | null>(previewUrl ?? null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (previewUrl !== undefined) {
      setLoadedUrl(previewUrl)
      setFailed(false)
      return
    }
    if (path === undefined || mimeType === undefined || loadImage === undefined) {
      setLoadedUrl(null)
      return
    }
    let cancelled = false
    setFailed(false)
    void loadImage(path, mimeType).then(
      url => {
        if (!cancelled) setLoadedUrl(url)
      },
      () => {
        if (!cancelled) {
          setLoadedUrl(null)
          setFailed(true)
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [loadImage, mimeType, path, previewUrl])

  return { url: previewUrl ?? loadedUrl, failed }
}

/** 右侧主视窗局部图片预览 Lightbox（复用 PR #360 `usePreviewOverlayContainer` + `OverlayPortal`）。 */
export function BotIdeaImageLightbox(props: BotIdeaImageLightboxProps): ReactNode {
  const { items, index, loadImage, onChangeIndex, onClose } = props
  const scopedOverlayContainer = usePreviewOverlayContainer()
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const current = items[index]
  const { url, failed } = useResolvedImageUrl(
    current?.path,
    current?.mimeType,
    current?.previewUrl,
    loadImage,
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return
      if (!isTopOverlayLayer(overlayRef.current)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'ArrowLeft' && items.length > 1) {
        e.preventDefault()
        onChangeIndex((index - 1 + items.length) % items.length)
      } else if (e.key === 'ArrowRight' && items.length > 1) {
        e.preventDefault()
        onChangeIndex((index + 1) % items.length)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [index, items.length, onChangeIndex, onClose])

  if (current === undefined) return null

  const label = current.name ?? current.path.split('/').pop() ?? current.path
  const multi = items.length > 1

  return (
    <OverlayPortal container={scopedOverlayContainer}>
      <div
        ref={overlayRef}
        className={styles.lightboxOverlay}
        role="dialog"
        aria-modal="true"
        aria-label="Idea 图片预览"
        data-testid="idea-image-lightbox"
        data-scoped={scopedOverlayContainer !== null ? 'true' : 'false'}
        data-overlay-layer="true"
        onClick={onClose}
      >
        <div className={styles.lightboxBox} onClick={e => e.stopPropagation()}>
          <div className={styles.lightboxBar}>
            <span className={styles.lightboxPath} title={current.path}>
              {multi ? `${index + 1}/${items.length} · ` : ''}
              {label}
            </span>
            <div className={styles.lightboxActions}>
              {multi ? (
                <>
                  <button
                    type="button"
                    className={styles.btn}
                    data-testid="idea-lightbox-prev"
                    aria-label="上一张"
                    onClick={() => onChangeIndex((index - 1 + items.length) % items.length)}
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    data-testid="idea-lightbox-next"
                    aria-label="下一张"
                    onClick={() => onChangeIndex((index + 1) % items.length)}
                  >
                    ›
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className={styles.btn}
                data-testid="idea-lightbox-close"
                onClick={onClose}
              >
                关闭
              </button>
            </div>
          </div>
          <div className={styles.lightboxStage}>
            {url !== null ? (
              <img src={url} alt={label} className={styles.lightboxImg} />
            ) : failed ? (
              <div className={styles.lightboxFallback}>图片加载失败或缓存文件已移除</div>
            ) : (
              <div className={styles.lightboxFallback}>正在加载图片…</div>
            )}
          </div>
        </div>
      </div>
    </OverlayPortal>
  )
}

function PersistedThumb(props: {
  image: BotIdeaImage
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onOpen: () => void
}): ReactNode {
  const { image, loadImage, onOpen } = props
  const { url, failed } = useResolvedImageUrl(image.path, image.mimeType, undefined, loadImage)
  const label = image.name ?? image.path.split('/').pop() ?? '附图'

  return (
    <button
      type="button"
      className={styles.thumbBtn}
      data-testid="idea-image-thumb"
      title={`查看附图：${label}`}
      onClick={onOpen}
    >
      {url !== null ? (
        <img src={url} alt={label} className={styles.thumbImg} />
      ) : (
        <span className={styles.thumbPlaceholder}>{failed ? '!' : '…'}</span>
      )}
    </button>
  )
}

/** 展示态紧凑缩略图条（44×44 圆角，多图自动换行，点击打开右侧局部 Lightbox）。 */
export function BotIdeaImageStrip(props: {
  images: readonly BotIdeaImage[]
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onOpenLightbox: (items: readonly IdeaLightboxItem[], index: number) => void
}): ReactNode {
  const { images, loadImage, onOpenLightbox } = props
  if (images.length === 0) return null
  const lightboxItems: IdeaLightboxItem[] = images.map(img => ({
    path: img.path,
    mimeType: img.mimeType,
    ...(img.name !== undefined ? { name: img.name } : {}),
  }))
  return (
    <div className={styles.thumbStrip} data-testid="idea-image-strip">
      {images.map((img, idx) => (
        <PersistedThumb
          key={`${img.path}:${idx}`}
          image={img}
          {...(loadImage !== undefined ? { loadImage } : {})}
          onOpen={() => onOpenLightbox(lightboxItems, idx)}
        />
      ))}
    </div>
  )
}

function DraftThumb(props: {
  item: DraftIdeaImage
  disabled?: boolean
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onOpen: () => void
  onRemove: () => void
}): ReactNode {
  const { item, disabled, loadImage, onOpen, onRemove } = props
  const { url } = useResolvedImageUrl(
    item.image?.path,
    item.image?.mimeType,
    item.previewUrl,
    loadImage,
  )

  return (
    <div
      className={`${styles.draftThumbWrap} ${
        item.status === 'error' ? styles.draftThumbError : ''
      }`}
      data-testid="idea-draft-image"
      data-image-status={item.status}
      title={item.error ?? item.name}
    >
      <button
        type="button"
        className={styles.thumbBtn}
        disabled={url === null && item.image === undefined}
        onClick={onOpen}
      >
        {url !== null ? (
          <img src={url} alt={item.name} className={styles.thumbImg} />
        ) : (
          <span className={styles.thumbPlaceholder}>{item.status === 'error' ? '!' : '…'}</span>
        )}
        {item.status === 'uploading' ? (
          <span className={styles.thumbUploadingMask} aria-label="上传中">
            …
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className={styles.thumbRemoveBtn}
        data-testid="idea-draft-image-remove"
        aria-label={`移除图片 ${item.name}`}
        disabled={disabled}
        onClick={onRemove}
      >
        ×
      </button>
    </div>
  )
}

/** 录入态 / 行内编辑态待提交图片缩略图条（支持上传中指示、失败态、点击预览与 × 移除）。 */
export function BotIdeaDraftImageStrip(props: {
  items: readonly DraftIdeaImage[]
  disabled?: boolean
  loadImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onRemove: (id: string) => void
  onOpenLightbox: (items: readonly IdeaLightboxItem[], index: number) => void
}): ReactNode {
  const { items, disabled, loadImage, onRemove, onOpenLightbox } = props
  if (items.length === 0) return null

  const previewable = items.flatMap((item): Array<{ id: string; lb: IdeaLightboxItem }> => {
    if (item.image !== undefined) {
      return [
        {
          id: item.id,
          lb: {
            path: item.image.path,
            mimeType: item.image.mimeType,
            name: item.name,
            ...(item.previewUrl !== undefined ? { previewUrl: item.previewUrl } : {}),
          },
        },
      ]
    }
    if (item.previewUrl !== undefined) {
      return [
        {
          id: item.id,
          lb: {
            path: item.name,
            mimeType: 'image/png',
            name: item.name,
            previewUrl: item.previewUrl,
          },
        },
      ]
    }
    return []
  })

  return (
    <div className={styles.draftThumbStrip} data-testid="idea-draft-image-strip">
      {items.map(item => (
        <DraftThumb
          key={item.id}
          item={item}
          {...(disabled !== undefined ? { disabled } : {})}
          {...(loadImage !== undefined ? { loadImage } : {})}
          onRemove={() => onRemove(item.id)}
          onOpen={() => {
            const idx = previewable.findIndex(p => p.id === item.id)
            if (idx >= 0) {
              onOpenLightbox(
                previewable.map(p => p.lb),
                idx,
              )
            }
          }}
        />
      ))}
    </div>
  )
}
