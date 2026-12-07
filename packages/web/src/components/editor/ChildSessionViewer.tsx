import { useMemo, type ReactNode } from 'react'

import type { ChatEngine } from '@starhive/protocol'

import { STANDARD_READONLY_FEATURES, useChildChatController } from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { createSessionBlobLoader } from '../chat/chatBlobCache'
import { StandardChatTimeline, UnifiedChatSurface } from '../chatSurface'

export interface ChildSessionViewerProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  chatId: string
  childRef: string
  engine: ChatEngine
  /** 对应子代理是否仍在运行；运行中定时刷新，结束时补拉最后一次完整结论。 */
  running: boolean
  /** 外部点击「刷新」递增的序号。 */
  refreshSeq: number
  /** 当前项目根路径（用于缩短工具卡中的绝对路径）。 */
  cwd?: string
  deviceHome?: string
  onOpenDiff: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenChildSession?: (childRef: string, title: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}

/**
 * 右侧展示区的只读子会话查看器：
 * 复用统一 useChildChatController（含 SWR 缓存与增量刷新）与 UnifiedChatSurface。
 */
export function ChildSessionViewer(props: ChildSessionViewerProps): ReactNode {
  const { connection, connectionOpen, deviceId, chatId, childRef, engine, running, refreshSeq } =
    props
  const child = useChildChatController({
    connection,
    connectionOpen,
    deviceId,
    chatId,
    childRef,
    engine,
    running,
    refreshSeq,
  })

  const loadBlob = useMemo(
    () => createSessionBlobLoader(connection, deviceId, chatId),
    [chatId, connection, deviceId],
  )

  const showLiveFoot = child.effectiveRunning && child.items.length > 0 && !child.hasActiveTail

  return (
    <UnifiedChatSurface
      variant="viewer"
      controller={child.controller}
      revalidatingLabel="正在后台刷新子会话记录…"
      timeline={
        <StandardChatTimeline
          controller={child.controller}
          items={child.items}
          engine={engine}
          {...(props.cwd === undefined ? {} : { cwd: props.cwd })}
          {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
          v3
          features={STANDARD_READONLY_FEATURES}
          loadBlob={loadBlob}
          {...(props.loadImage === undefined ? {} : { loadImage: props.loadImage })}
          onOpenDiff={props.onOpenDiff}
          {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
          {...(props.onOpenChildSession === undefined
            ? {}
            : { onOpenChildSession: props.onOpenChildSession })}
          scrollKey={child.sessionKey}
          initialPinned={running}
          ariaLabel="子会话记录"
          loadingLabel={CHAT_UI.childLoading}
          emptyTitle="暂无子会话记录"
          emptyDescription={CHAT_UI.childEmpty}
          offlineTitle="连接已断开"
          offlineDescription="连接已断开，重连后可刷新查看子会话"
          thinkingWhenEmptyAndRunning
          showLiveFoot={showLiveFoot}
        />
      }
    />
  )
}
