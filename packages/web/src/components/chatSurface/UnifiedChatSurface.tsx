import type { ReactNode, Ref } from 'react'

import type { UnifiedChatController } from '../../chatCore'
import { Button } from '../../ui'
import { UnifiedChatBanners } from './UnifiedChatBanners'
import styles from './UnifiedChatSurface.module.css'

export interface UnifiedChatChildBreadcrumb {
  title: string
  backLabel?: string
  onBack: () => void
  testId?: string
}

export interface UnifiedChatSurfaceProps {
  /** 统一会话控制器，驱动公共同步横幅、错误重试与场景自适应。 */
  controller: UnifiedChatController
  /** 场景形态：workspace(主对话) / preview(总控预览) / viewer(只读查看器) / host(Host Agent)。 */
  variant?: 'workspace' | 'preview' | 'viewer' | 'host'
  rootRef?: Ref<HTMLDivElement>
  className?: string
  mainColumnClassName?: string
  bodyClassName?: string
  testId?: string
  mainColumnTestId?: string
  header?: ReactNode
  compactTabs?: ReactNode
  /** 场景自定义顶部横幅（如 ChatViewBanners / 待确认决策区）。 */
  banners?: ReactNode
  /** 是否显示内置 SWR 同步/错误横幅（已有专用横幅的场景可传 false）。 */
  showBuiltInStatusBanner?: boolean
  revalidatingLabel?: string
  childBreadcrumb?: UnifiedChatChildBreadcrumb
  /** 主时间线内容（传 null 表示紧凑模式下当前切到了右侧状态 Tab）。 */
  timeline: ReactNode
  interactionDock?: ReactNode
  footer?: ReactNode
  /** 可选右侧状态栏（例如任务预览的 HostTaskStatusSidebar）。 */
  sideRail?: ReactNode
  /** 悬浮弹层 / Modal（如 CatalogSheet / HostAgentExtrasModal）。 */
  overlays?: ReactNode
}

/**
 * 统一自适应 Chat 外壳组件：
 * 通过声明式插槽（header / banners / childBreadcrumb / timeline / interactionDock / footer / sideRail）
 * 将 Task/Session Chat、设备总控任务预览、SubtaskViewer、ChildSessionViewer 与 HostAgentView
 * 收拢到同一套布局契约与同步状态流。
 */
export function UnifiedChatSurface({
  controller,
  variant = 'workspace',
  rootRef,
  className,
  mainColumnClassName,
  bodyClassName,
  testId,
  mainColumnTestId,
  header,
  compactTabs,
  banners,
  showBuiltInStatusBanner = true,
  revalidatingLabel,
  childBreadcrumb,
  timeline,
  interactionDock,
  footer,
  sideRail,
  overlays,
}: UnifiedChatSurfaceProps): ReactNode {
  const showMain = timeline !== null || interactionDock !== undefined || footer !== undefined

  return (
    <div
      ref={rootRef}
      className={className ? `${styles.surface} ${className}` : styles.surface}
      data-chat-surface={variant}
      data-chat-kind={controller.kind}
      data-chat-phase={controller.loadPhase}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
    >
      {header}
      {compactTabs}
      <div className={bodyClassName ? `${styles.body} ${bodyClassName}` : styles.body}>
        {showMain ? (
          <div
            className={
              mainColumnClassName ? `${styles.mainColumn} ${mainColumnClassName}` : styles.mainColumn
            }
            {...(mainColumnTestId === undefined ? {} : { 'data-testid': mainColumnTestId })}
          >
            {banners}
            {showBuiltInStatusBanner ? (
              <UnifiedChatBanners
                controller={controller}
                {...(revalidatingLabel === undefined ? {} : { revalidatingLabel })}
              />
            ) : null}
            {childBreadcrumb !== undefined ? (
              <div
                className={styles.childBreadcrumb}
                {...(childBreadcrumb.testId === undefined
                  ? {}
                  : { 'data-testid': childBreadcrumb.testId })}
              >
                <Button size="sm" onClick={childBreadcrumb.onBack}>
                  {childBreadcrumb.backLabel ?? '← 返回主会话'}
                </Button>
                <span className={styles.childBreadcrumbTitle} title={childBreadcrumb.title}>
                  {childBreadcrumb.title}
                </span>
              </div>
            ) : null}
            {timeline !== null ? <div className={styles.timelineSlot}>{timeline}</div> : null}
            {interactionDock}
            {footer}
          </div>
        ) : null}
        {sideRail}
      </div>
      {overlays}
    </div>
  )
}

export interface ReadOnlyChatFooterProps {
  running?: boolean
  statusText: string
  actions?: ReactNode
  className?: string
}

/** 公共只读会话底栏：用于设备总控任务预览、Subtask 只读查看器等场景。 */
export function ReadOnlyChatFooter({
  running = false,
  statusText,
  actions,
  className,
}: ReadOnlyChatFooterProps): ReactNode {
  return (
    <footer className={className ? `${styles.roFooter} ${className}` : styles.roFooter}>
      <div className={styles.roFooterLeft}>
        {running ? <span className={styles.pulseDot} aria-hidden="true" /> : null}
        <span className={styles.roFooterText}>{statusText}</span>
      </div>
      {actions !== undefined ? <div className={styles.roFooterActions}>{actions}</div> : null}
    </footer>
  )
}
