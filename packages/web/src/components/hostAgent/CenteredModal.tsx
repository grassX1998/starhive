import { useEffect, useRef, type ReactNode } from 'react'

import {
  OverlayPortal,
  isTopOverlayLayer,
  usePreviewOverlayContainer,
} from '../../layout'
import styles from './CenteredModal.module.css'

/**
 * 进程内模态弹窗滚动锁引用计数：
 * 当多层弹窗叠加（例如子 Task 弹窗上再叠开文档预览弹窗）时，
 * 仅在最后一层模态弹窗关闭后才恢复 `document.body.style.overflow`。
 */
let bodyLockCount = 0
let savedBodyOverflow: string | null = null

function lockBodyScroll(): () => void {
  if (typeof document === 'undefined') return () => undefined
  if (bodyLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  bodyLockCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    bodyLockCount = Math.max(0, bodyLockCount - 1)
    if (bodyLockCount === 0) {
      document.body.style.overflow = savedBodyOverflow ?? ''
      savedBodyOverflow = null
    }
  }
}

export interface CenteredModalProps {
  label: string
  size: 'doc' | 'task'
  layer?: 'base' | 'top'
  expanded?: boolean
  testId?: string
  disableEscapeClose?: boolean
  onClose: () => void
  children: ReactNode
}

/**
 * 统一居中模态弹窗壳层（文档预览弹窗 & Scenario 子 Task 弹窗共享）：
 * - 通过 `OverlayPortal` 挂载至顶层容器，避免局部 `overflow: hidden` 裁切；
 * - 遮罩点击关闭，且记录弹窗内 mousedown 防止拖选文本到遮罩外松开时误关；
 * - `Esc` 按最顶层 `[aria-modal="true"]` 分层关闭，支持弹窗自然叠层；
 * - 引用计数锁定背景滚动，并在关闭后归还原焦点。
 */
export function CenteredModal(props: CenteredModalProps): ReactNode {
  const {
    label,
    size,
    layer = 'base',
    expanded = false,
    testId,
    disableEscapeClose = false,
    onClose,
    children,
  } = props

  const scopedContainer = usePreviewOverlayContainer()
  const isScoped = scopedContainer !== null
  const overlayRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const ignoreBackdropClickRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const releaseScroll = isScoped ? () => undefined : lockBodyScroll()
    const overlayEl = overlayRef.current
    const previousFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!isScoped) {
      dialogRef.current?.focus({ preventScroll: true })
    }
    return () => {
      releaseScroll()
      const active = document.activeElement
      const shouldRestoreFocus =
        active === null ||
        active === document.body ||
        (overlayEl !== null && overlayEl.contains(active))
      if (shouldRestoreFocus && previousFocused !== null && previousFocused.isConnected) {
        previousFocused.focus({ preventScroll: true })
      }
    }
  }, [isScoped])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        disableEscapeClose
      ) {
        return
      }
      if (!isTopOverlayLayer(overlayRef.current)) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [disableEscapeClose])

  const layerClass = layer === 'top' ? styles.layerTop : styles.layerBase
  const sizeClass = size === 'task' ? styles.sizeTask : styles.sizeDoc
  const overlayClass = [
    styles.overlay,
    isScoped ? styles.overlayScoped : '',
    expanded ? styles.overlayExpanded : '',
    layerClass,
  ]
    .filter(Boolean)
    .join(' ')
  const dialogClass = [styles.dialog, sizeClass, expanded ? styles.dialogExpanded : '']
    .filter(Boolean)
    .join(' ')

  return (
    <OverlayPortal container={scopedContainer}>
      <div
        ref={overlayRef}
        className={overlayClass}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-scoped={isScoped ? 'true' : 'false'}
        data-overlay-layer="true"
        {...(testId !== undefined ? { 'data-testid': testId } : {})}
        onMouseDown={event => {
          ignoreBackdropClickRef.current = event.target !== event.currentTarget
        }}
        onClick={event => {
          const shouldIgnore = ignoreBackdropClickRef.current
          ignoreBackdropClickRef.current = false
          if (!shouldIgnore && event.target === event.currentTarget) {
            onCloseRef.current()
          }
        }}
      >
        <div ref={dialogRef} className={dialogClass} tabIndex={-1}>
          {children}
        </div>
      </div>
    </OverlayPortal>
  )
}
