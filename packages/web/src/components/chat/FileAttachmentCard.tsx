import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon, type IconName } from '../../icons'
import { formatAttachmentSize, isTextPreviewableAttachment } from './chatAttachments'

export interface FileAttachmentCardTarget {
  path: string
  name?: string
  sizeBytes?: number
  mimeType?: string
}

export interface FileAttachmentCardProps {
  /** 文件显示名（缺省时从 path 取 basename）。 */
  name: string
  /** 远端路径（已发送/已落盘态提供；草稿上传中可省略）。 */
  path?: string
  sizeBytes?: number
  mimeType?: string
  /** 草稿态状态。 */
  status?: 'uploading' | 'ready' | 'error'
  /** 草稿态上传进度 0..1。 */
  progress?: number
  /** 草稿态错误信息。 */
  error?: string
  disabled?: boolean
  compact?: boolean
  /** 草稿态移除回调。 */
  onRemove?: () => void
  /** 已发送态：受控纯文本预览器打开（仅文本/代码/SVG/HTML/XML 源码走此分支）。 */
  onOpenFile?: (path: string) => void
  /** 已发送态：强制 `application/octet-stream` Blob + `<a download>` 安全下载。 */
  onDownload?: (target: FileAttachmentCardTarget) => Promise<void> | void
}

function fileExtensionOf(name: string, path?: string): string {
  const source = name.trim() !== '' ? name : (path?.split(/[\\/]/).pop() ?? '')
  const clean = source.split(/[?#]/)[0] ?? source
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return ''
  return clean.slice(dot + 1).toLowerCase()
}

function resolveFileVisual(
  name: string,
  path?: string,
  mimeType?: string,
): { icon: IconName; badge: string } {
  const ext = fileExtensionOf(name, path)
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (ext === 'pdf' || mime === 'application/pdf') {
    return { icon: 'book', badge: 'PDF' }
  }
  if (
    ext === 'zip' ||
    ext === 'tar' ||
    ext === 'gz' ||
    ext === 'tgz' ||
    ext === '7z' ||
    ext === 'rar' ||
    mime === 'application/zip' ||
    mime === 'application/gzip'
  ) {
    return { icon: 'archive', badge: ext !== '' ? ext.toUpperCase().slice(0, 4) : 'ZIP' }
  }
  if (
    isTextPreviewableAttachment(path ?? name, mimeType) ||
    ext === 'svg' ||
    ext === 'html' ||
    ext === 'htm'
  ) {
    return { icon: 'code', badge: ext !== '' ? ext.toUpperCase().slice(0, 4) : 'TXT' }
  }
  if (mime.startsWith('audio/') || mime.startsWith('video/')) {
    return { icon: 'run', badge: ext !== '' ? ext.toUpperCase().slice(0, 4) : 'MEDIA' }
  }
  return { icon: 'file', badge: ext !== '' ? ext.toUpperCase().slice(0, 4) : 'FILE' }
}

/**
 * 统一通用文件附件卡片（供 Composer、Task 消息流、Bot 消息流、移动端与 Idea List 复用）：
 * - 草稿态展示文件图标/类型标签、文件名、格式化体积、上传进度条/错误态与移除按钮；
 * - 已发送态严格防 XSS：文本/代码（含 SVG/HTML/XML 源码）走受控纯文本预览，其余二进制文件走强制
 *   `application/octet-stream` Blob + `<a download>` 安全下载，绝不使用 `<a href={blobUrl} target="_blank">`。
 */
export function FileAttachmentCard({
  name,
  path,
  sizeBytes,
  mimeType,
  status = 'ready',
  progress,
  error,
  disabled = false,
  compact = false,
  onRemove,
  onOpenFile,
  onDownload,
}: FileAttachmentCardProps): ReactNode {
  const [downloading, setDownloading] = useState(false)
  const displayName = name.trim() !== '' ? name.trim() : (path?.split(/[\\/]/).pop() ?? 'attachment')
  const sizeLabel = formatAttachmentSize(sizeBytes)
  const { icon, badge } = resolveFileVisual(displayName, path, mimeType)
  const isDraft = onRemove !== undefined
  const isTextPreviewable =
    path !== undefined && isTextPreviewableAttachment(path, mimeType)
  const canPreviewText = !isDraft && path !== undefined && isTextPreviewable && onOpenFile !== undefined
  const canDownload = !isDraft && path !== undefined && onDownload !== undefined
  const pct =
    status === 'uploading' && progress !== undefined
      ? Math.max(0, Math.min(100, Math.round(progress * 100)))
      : undefined

  const triggerDownload = (): void => {
    if (!canDownload || path === undefined || downloading) return
    setDownloading(true)
    void Promise.resolve(
      onDownload({
        path,
        name: displayName,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
      }),
    ).finally(() => setDownloading(false))
  }

  const handlePrimaryClick = (): void => {
    if (path === undefined) return
    if (canPreviewText) {
      onOpenFile(path)
      return
    }
    if (canDownload) {
      triggerDownload()
    }
  }

  const titleText =
    error ??
    (status === 'uploading'
      ? CHAT_UI.fileUploading
      : canPreviewText
        ? `以纯文本查看：${displayName}`
        : canDownload
          ? `安全下载：${displayName}`
          : (path ?? displayName))

  const cardInner = (
    <>
      <span className="cfile-icon" aria-hidden="true">
        {status === 'error' ? (
          <Icon name="alert" />
        ) : status === 'uploading' ? (
          <span className="spin" />
        ) : (
          <Icon name={icon} />
        )}
        <span className="cfile-badge">{badge}</span>
      </span>
      <span className="cfile-meta">
        <span className="cfile-name">{displayName}</span>
        <span className="cfile-sub">
          {status === 'error' ? (
            <span className="cfile-err-text" role="alert">
              {error ?? CHAT_UI.fileUploadFailed}
            </span>
          ) : status === 'uploading' ? (
            <span role="status" aria-label={CHAT_UI.fileUploading}>
              {pct !== undefined ? `${pct}%` : CHAT_UI.fileUploading}
              {sizeLabel !== '' ? ` · ${sizeLabel}` : ''}
            </span>
          ) : (
            <span>
              {sizeLabel !== '' ? sizeLabel : badge}
              {canPreviewText ? ' · 查看' : canDownload ? ' · 下载' : ''}
            </span>
          )}
        </span>
        {status === 'uploading' ? (
          <span
            className="cfile-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? 0}
          >
            <span className="cfile-progress-fill" style={{ width: `${pct ?? 15}%` }} />
          </span>
        ) : null}
      </span>
    </>
  )

  return (
    <div
      className={`cfile-card ${status}${compact ? ' compact' : ''}${canPreviewText || canDownload ? ' clickable' : ''}`}
      data-testid="file-attachment-card"
      data-attachment-status={status}
      title={titleText}
    >
      {canPreviewText || canDownload ? (
        <button
          type="button"
          className="cfile-main"
          disabled={disabled || downloading}
          onClick={handlePrimaryClick}
        >
          {cardInner}
        </button>
      ) : (
        <div className="cfile-main">{cardInner}</div>
      )}

      {canPreviewText && canDownload ? (
        <button
          type="button"
          className="ib cfile-act"
          aria-label={`下载 ${displayName}`}
          title={`下载 ${displayName}`}
          disabled={disabled || downloading}
          onClick={triggerDownload}
        >
          {downloading ? <span className="spin" aria-hidden="true" /> : <Icon name="download" />}
        </button>
      ) : null}

      {onRemove !== undefined ? (
        <button
          type="button"
          className="ib x cfile-act"
          aria-label={CHAT_UI.removeFile}
          title={CHAT_UI.removeFile}
          disabled={disabled}
          onClick={onRemove}
        >
          <Icon name="x" />
        </button>
      ) : null}
    </div>
  )
}
