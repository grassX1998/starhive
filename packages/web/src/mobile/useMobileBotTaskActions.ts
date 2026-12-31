import type {
  BotDefinition,
  ChatSummary,
  HostAgentTaskDigest,
  ScenarioFlow,
  ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  batchArchiveMerged,
  type BatchArchiveProgress,
} from '../components/hostAgent/batchArchiveMerged'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'

export interface MobileArchiveTarget {
  chatId: string
  deviceId?: string
  kind?: ChatSummary['kind']
  archiveOwnerPlan?: boolean
  ownerPlanChatId?: string
  ownerPlanDeviceId?: string
}

function formatMobileArchiveBlockedToast(
  blocked?: { reason?: string; message?: string },
): string {
  if (blocked?.reason === 'active_mission') {
    return blocked.message ?? '该方案仍绑定活跃 Mission，请先归档对应 Mission'
  }
  return blocked?.message ?? blocked?.reason ?? '归档被门禁拦截，请进入任务详情确认'
}

export interface MobileReopenTarget {
  chatId: string
  title: string
  deviceId?: string
  kind?: ChatSummary['kind']
}

export interface UseMobileBotTaskActionsOptions {
  bot: Pick<BotDefinition, 'id' | 'hostDeviceId'>
  connection: UiConnection | null
  online: boolean
  canWrite: boolean
  onReloadBoard?: () => Promise<void> | void
  onRefreshChats?: (deviceId: string) => void
  onToast: (message: string) => void
}

export interface UseMobileBotTaskActionsResult {
  archivingChatId: string | null
  batchArchiveProgress: BatchArchiveProgress | null
  reopeningChatId: string | null
  archivedRefreshNonce: number
  archiveTask: (target: MobileArchiveTarget) => Promise<void>
  archiveMergedTasks: (targets: readonly HostAgentTaskDigest[]) => Promise<void>
  reopenArchivedTask: (target: MobileReopenTarget) => Promise<boolean>
}

/**
 * 移动端 Bot 概览任务区的快捷归档 / 批量归档已合并 / 恢复已归档任务控制器：
 * - 单卡归档统一走 `force=false` 安全门禁，遇拦截不静默强删并向用户反馈原因；
 * - 顶栏「一键归档已合并」直接复用桌面端 `batchArchiveMerged`；
 * - 恢复已归档任务走 `reopenTask({ recyclePolicy: 'manual' })`（普通对话回落 `chatArchive(..., false)`），
 *   并在操作完成后递增 `archivedRefreshNonce` 驱动已归档折叠区同步刷新。
 */
export function useMobileBotTaskActions(
  options: UseMobileBotTaskActionsOptions,
): UseMobileBotTaskActionsResult {
  const { bot, connection, online, canWrite, onReloadBoard, onRefreshChats, onToast } = options
  const [archivingChatId, setArchivingChatId] = useState<string | null>(null)
  const [batchArchiveProgress, setBatchArchiveProgress] = useState<BatchArchiveProgress | null>(null)
  const [reopeningChatId, setReopeningChatId] = useState<string | null>(null)
  const [archivedRefreshNonce, setArchivedRefreshNonce] = useState(0)
  const batchBusyRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshAfterMutation = useCallback(
    async (deviceIds: readonly string[]): Promise<void> => {
      const uniqueDevices = new Set(deviceIds.filter(Boolean))
      for (const devId of uniqueDevices) {
        onRefreshChats?.(devId)
      }
      if (onReloadBoard !== undefined) {
        try {
          await onReloadBoard()
        } catch {
          // 状态板刷新失败不阻断已成功的归档/恢复反馈
        }
      }
      if (mountedRef.current) {
        setArchivedRefreshNonce(n => n + 1)
      }
    },
    [onRefreshChats, onReloadBoard],
  )

  const archiveTask = useCallback(
    async (target: MobileArchiveTarget): Promise<void> => {
      if (connection === null || !online || !canWrite || archivingChatId !== null) return
      const targetDeviceId = target.deviceId ?? bot.hostDeviceId
      setArchivingChatId(target.chatId)
      try {
        let archivedOwnerPlanChatId: string | undefined
        const archiveOpts =
          target.archiveOwnerPlan !== undefined
            ? { archiveOwnerPlan: target.archiveOwnerPlan }
            : undefined
        if (target.kind === 'task' && typeof connection.archiveTask === 'function') {
          const res =
            archiveOpts !== undefined
              ? await connection.archiveTask(targetDeviceId, target.chatId, false, archiveOpts)
              : await connection.archiveTask(targetDeviceId, target.chatId, false)
          if (res.archived === false) {
            onToast(formatMobileArchiveBlockedToast(res.blocked))
            return
          }
          archivedOwnerPlanChatId = res.archivedOwnerPlanChatId
        } else if (typeof connection.chatArchive === 'function') {
          await connection.chatArchive(targetDeviceId, target.chatId, true)
        } else if (typeof connection.archiveTask === 'function') {
          const res =
            archiveOpts !== undefined
              ? await connection.archiveTask(targetDeviceId, target.chatId, false, archiveOpts)
              : await connection.archiveTask(targetDeviceId, target.chatId, false)
          if (res.archived === false) {
            onToast(formatMobileArchiveBlockedToast(res.blocked))
            return
          }
          archivedOwnerPlanChatId = res.archivedOwnerPlanChatId
        } else {
          onToast('当前连接暂不支持归档操作')
          return
        }
        // 跨节点 Plan↔Mission 场景：Mission 所在节点无本地 Plan 元数据时，安全补归档远端来源 Plan（force=false）
        if (
          target.archiveOwnerPlan === true &&
          target.ownerPlanChatId !== undefined &&
          target.ownerPlanChatId !== target.chatId &&
          target.ownerPlanDeviceId !== undefined &&
          target.ownerPlanDeviceId !== targetDeviceId &&
          archivedOwnerPlanChatId === undefined &&
          typeof connection.archiveTask === 'function'
        ) {
          try {
            const planRes = await connection.archiveTask(
              target.ownerPlanDeviceId,
              target.ownerPlanChatId,
              false,
            )
            if (planRes.archived) archivedOwnerPlanChatId = target.ownerPlanChatId
          } catch {
            // 远端 Plan 归档被门禁拦截或网络异常时不阻断已完成的 Mission 归档反馈
          }
        }
        getClientBridge().haptic('success')
        onToast(archivedOwnerPlanChatId !== undefined ? '已归档 Mission 与来源 Plan' : '已归档任务')
        const refreshDeviceIds = [
          targetDeviceId,
          ...(target.ownerPlanDeviceId !== undefined ? [target.ownerPlanDeviceId] : []),
        ]
        await refreshAfterMutation(refreshDeviceIds)
      } catch (error) {
        onToast(error instanceof Error ? error.message : '归档任务失败')
      } finally {
        if (mountedRef.current) setArchivingChatId(null)
      }
    },
    [archivingChatId, bot.hostDeviceId, canWrite, connection, onToast, online, refreshAfterMutation],
  )

  const archiveMergedTasks = useCallback(
    async (targets: readonly HostAgentTaskDigest[]): Promise<void> => {
      if (
        connection === null ||
        !online ||
        !canWrite ||
        targets.length === 0 ||
        batchBusyRef.current
      ) {
        return
      }
      batchBusyRef.current = true
      setBatchArchiveProgress({
        completed: 0,
        total: targets.length,
        currentChatId: targets[0]!.chatId,
      })
      try {
        const result = await batchArchiveMerged({
          connection,
          defaultDeviceId: bot.hostDeviceId,
          tasks: targets,
          onProgress: progress => {
            if (mountedRef.current) setBatchArchiveProgress(progress)
          },
        })
        if (result.archived.length > 0) {
          getClientBridge().haptic('success')
          await refreshAfterMutation(result.archived.map(entry => entry.nodeId))
        }
        if (result.toastMessage !== '') {
          onToast(result.toastMessage)
        }
      } catch (error) {
        onToast(error instanceof Error ? error.message : '批量归档失败')
      } finally {
        batchBusyRef.current = false
        if (mountedRef.current) setBatchArchiveProgress(null)
      }
    },
    [bot.hostDeviceId, canWrite, connection, onToast, online, refreshAfterMutation],
  )

  const reopenArchivedTask = useCallback(
    async (target: MobileReopenTarget): Promise<boolean> => {
      if (connection === null || !online || !canWrite || reopeningChatId !== null) return false
      const targetDeviceId = target.deviceId ?? bot.hostDeviceId
      setReopeningChatId(target.chatId)
      try {
        if (target.kind !== 'session' && typeof connection.reopenTask === 'function') {
          const res = await connection.reopenTask(targetDeviceId, {
            chatId: target.chatId,
            recyclePolicy: 'manual',
          })
          getClientBridge().haptic('success')
          onToast(
            res.alreadyActive
              ? `任务「${target.title}」已处于活跃态`
              : `已恢复任务「${target.title}」，可继续对话`,
          )
        } else if (typeof connection.chatArchive === 'function') {
          await connection.chatArchive(targetDeviceId, target.chatId, false)
          getClientBridge().haptic('success')
          onToast(`已恢复对话「${target.title}」`)
        } else {
          onToast('当前连接暂不支持恢复操作')
          return false
        }
        await refreshAfterMutation([targetDeviceId])
        return true
      } catch (error) {
        onToast(error instanceof Error ? error.message : '恢复任务失败')
        return false
      } finally {
        if (mountedRef.current) setReopeningChatId(null)
      }
    },
    [bot.hostDeviceId, canWrite, connection, onToast, online, refreshAfterMutation, reopeningChatId],
  )

  return {
    archivingChatId,
    batchArchiveProgress,
    reopeningChatId,
    archivedRefreshNonce,
    archiveTask,
    archiveMergedTasks,
    reopenArchivedTask,
  }
}

/** 移动端 Bot Flows 列表加载与手动触发 Hook（供 `MobileBotWorkspace` 复用）。 */
export function useMobileBotFlows(params: {
  botId: string
  connection: UiConnection | null
  online: boolean
  runAction: (fn: (isStillCurrent: () => boolean) => Promise<void>) => Promise<unknown>
  onToast: (message: string) => void
}): {
  flows: readonly ScenarioFlow[]
  flowRuns: readonly ScenarioFlowRunRecord[]
  runFlowNow: (flowId: string) => Promise<void>
} {
  const { botId, connection, online, runAction, onToast } = params
  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])
  const flowsGenRef = useRef(0)

  const reloadFlows = useCallback(async () => {
    const reqGen = ++flowsGenRef.current
    if (!online || connection?.bot?.listFlows === undefined) return
    try {
      const res = await connection.bot.listFlows(botId)
      if (flowsGenRef.current !== reqGen) return
      setFlows(res.flows)
      setFlowRuns(res.recentRuns)
    } catch {
      // 静默降级至 session.crons
    }
  }, [botId, connection, online])

  useEffect(() => {
    flowsGenRef.current += 1
    setFlows([])
    setFlowRuns([])
    void reloadFlows()
  }, [botId, reloadFlows])

  const runFlowNow = useCallback(
    async (flowId: string): Promise<void> => {
      if (!online || connection?.bot?.runFlowNow === undefined) return
      await runAction(async isStillCurrent => {
        const res = await connection.bot.runFlowNow(botId, flowId)
        if (!isStillCurrent()) return
        await reloadFlows()
        if (!isStillCurrent()) return
        onToast(
          res.accepted === false || res.run.status === 'skipped'
            ? (res.run.preflightReason ?? '自动化规则正在运行中，已跳过本次触发')
            : '已在后台启动自动化规则',
        )
      })
    },
    [botId, connection, onToast, online, reloadFlows, runAction],
  )

  return { flows, flowRuns, runFlowNow }
}
