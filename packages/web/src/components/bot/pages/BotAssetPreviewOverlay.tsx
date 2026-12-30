import type { BotUiBundleFile } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  isTopOverlayLayer,
  OverlayPortal,
  usePreviewOverlayContainer,
} from '../../../layout/OverlayPortal'
import { triggerBrowserDownload } from '../../editor/fileDownload'
import { decodeBundleFileBytes } from './pageBridge'
import styles from './pageHost.module.css'

export interface BotAssetPreviewState {
  file: BotUiBundleFile
  filename: string
  previewKind: 'pdf' | 'image'
}

export interface BotAssetPreviewOverlayProps {
  asset: BotAssetPreviewState | null
  onClose: () => void
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function isIosBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/iPad|iPhone|iPod/i.test(ua)) return true
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1
}

/**
 * 宿主侧 Bot 页面静态资源预览遮罩：
 * - 桌面端通过 `usePreviewOverlayContainer()` 挂载至右侧主视窗 `bot-preview-overlay-host`，绝不阻断左侧 ChatUI；
 * - 移动端回退全局浮层根并标记 `data-overlay-layer="true"` 融入顶层遮罩栈；
 * - Blob URL 随关闭/切换立即 `URL.revokeObjectURL()` 释放防内存泄漏。
 */
export function BotAssetPreviewOverlay(props: BotAssetPreviewOverlayProps): ReactNode {
  const { asset, onClose } = props
  const scopedOverlayContainer = usePreviewOverlayContainer()
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const decodedBytesRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const iosMobile = useMemo(() => isIosBrowser(), [])

  useEffect(() => {
    if (asset === null) {
      decodedBytesRef.current = null
      setBlobUrl(null)
      return
    }
    const bytes = decodeBundleFileBytes(asset.file)
    decodedBytesRef.current = bytes
    const safeMime =
      asset.previewKind === 'pdf'
        ? 'application/pdf'
        : asset.file.mimeType.split(';', 1)[0]?.trim().toLowerCase() || 'image/png'
    const blob = new Blob([bytes], { type: safeMime })
    const url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : null
    setBlobUrl(url)
    return () => {
      decodedBytesRef.current = null
      if (url !== null && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url)
      }
    }
  }, [asset])

  useEffect(() => {
    if (asset === null) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return
      if (!isTopOverlayLayer(overlayRef.current)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [asset, onClose])

  const handleDownload = useCallback(() => {
    if (asset === null) return
    const bytes = decodedBytesRef.current ?? decodeBundleFileBytes(asset.file)
    triggerBrowserDownload([bytes], asset.filename)
  }, [asset])

  const handleOpenNewWindow = useCallback(() => {
    if (blobUrl === null) return
    window.open(blobUrl, '_blank', 'noopener,noreferrer')
  }, [blobUrl])

  if (asset === null) return null

  const sizeLabel = formatByteSize(asset.file.sizeBytes)

  return (
    <OverlayPortal container={scopedOverlayContainer}>
      <div
        ref={overlayRef}
        className={styles.assetOverlay}
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${asset.filename}`}
        data-testid="bot-asset-preview-overlay"
        data-scoped={scopedOverlayContainer !== null ? 'true' : 'false'}
        data-overlay-layer="true"
        data-preview-kind={asset.previewKind}
        onClick={onClose}
      >
        <div className={styles.assetDialog} onClick={e => e.stopPropagation()}>
          <div className={styles.assetBar}>
            <div className={styles.assetMeta}>
              <span className={styles.assetTitle} title={asset.filename} data-testid="bot-asset-preview-filename">
                {asset.filename}
              </span>
              <span className={styles.assetSize} data-testid="bot-asset-preview-size">
                {sizeLabel}
              </span>
            </div>
            <div className={styles.assetActions}>
              <button
                type="button"
                className={styles.assetBtn}
                data-testid="bot-asset-preview-download"
                onClick={handleDownload}
              >
                下载
              </button>
              {asset.previewKind === 'pdf' && blobUrl !== null ? (
                <button
                  type="button"
                  className={styles.assetBtn}
                  data-testid="bot-asset-preview-open-tab"
                  onClick={handleOpenNewWindow}
                >
                  新窗口打开
                </button>
              ) : null}
              <button
                type="button"
                className={styles.assetBtn}
                data-testid="bot-asset-preview-close"
                onClick={onClose}
              >
                关闭
              </button>
            </div>
          </div>

          <div className={styles.assetStage}>
            {asset.previewKind === 'pdf' ? (
              iosMobile ? (
                <div className={styles.assetIosFallback} data-testid="bot-asset-preview-ios-fallback">
                  <div className={styles.assetFallbackTitle}>{asset.filename}</div>
                  <div className={styles.assetFallbackHint}>
                    iOS 浏览器内嵌多页 PDF 滚动受限，可直接在新标签页打开或下载到本地查看（{sizeLabel}）。
                  </div>
                  <div className={styles.assetFallbackActions}>
                    {blobUrl !== null ? (
                      <button
                        type="button"
                        className={`${styles.assetBtn} ${styles.assetBtnPrimary}`}
                        onClick={handleOpenNewWindow}
                      >
                        在新标签页打开 PDF
                      </button>
                    ) : null}
                    <button type="button" className={styles.assetBtn} onClick={handleDownload}>
                      下载 PDF
                    </button>
                  </div>
                </div>
              ) : blobUrl !== null ? (
                <iframe
                  src={blobUrl}
                  title={asset.filename}
                  className={styles.assetPdfFrame}
                  data-testid="bot-asset-preview-pdf-frame"
                />
              ) : (
                <div className={styles.assetIosFallback}>正在准备 PDF 预览…</div>
              )
            ) : blobUrl !== null ? (
              <img
                src={blobUrl}
                alt={asset.filename}
                className={styles.assetImage}
                data-testid="bot-asset-preview-image"
              />
            ) : (
              <div className={styles.assetIosFallback}>正在加载图片…</div>
            )}
          </div>
        </div>
      </div>
    </OverlayPortal>
  )
}
