/**
 * OTA kind×phase copy and progress (WP13, gateway-enrollment §4.4).
 *
 * Upgrade, explicit rollback and uninstall have distinct paths and success
 * meanings. `uninstalling` is deliberately absent: it is a prototype display
 * node, not a wire state. Cleanup is a separate dimension from result success.
 *
 * @module @starhive/web/views/device/lifecycle
 */
import type { CleanupStateView, DeploymentOperationView } from '../../api/types'

export type OtaKind = 'upgrade' | 'rollback' | 'uninstall'

export interface OtaCopy {
  readonly title: string
  readonly copy: string
}

export const OTA_PATHS: Readonly<Record<OtaKind, readonly string[]>> = {
  upgrade: [
    'queued',
    'probing',
    'staging',
    'verifying',
    'installing',
    'activating',
    'awaiting_connection',
    'succeeded',
  ],
  rollback: ['queued', 'probing', 'verifying', 'rolling_back', 'awaiting_connection', 'succeeded'],
  uninstall: ['queued', 'probing', 'awaiting_final_receipt', 'succeeded'],
}

export const OTA_PATH_LABELS: Readonly<Record<OtaKind, readonly string[]>> = {
  upgrade: ['排队', '检查', '准备', '校验', '安装', '切换', '等待激活', '升级完成'],
  rollback: ['排队', '检查条件', '核验旧版本', '切换旧版本', '等待旧版本 active', '回滚完成'],
  uninstall: ['排队', '检查引用', '等待回执', '计划完成'],
}

export function kindLabel(kind: OtaKind): string {
  return kind === 'upgrade' ? '升级' : kind === 'rollback' ? '回滚' : '卸载'
}

const UPGRADE_COPY: Readonly<Record<string, OtaCopy>> = {
  queued: {
    title: '升级已排队',
    copy: '控制面已受理，尚未收到设备开始执行；不把离线写成 probing。',
  },
  probing: { title: '检查升级条件', copy: '检查环境、空间、版本与数据兼容性。' },
  staging: { title: '准备更新文件', copy: '传输并准备已发布制品；不虚构百分比。' },
  verifying: { title: '校验更新文件', copy: '核对 manifest 与 digest，不执行未经校验的文件。' },
  installing: {
    title: '安装新版本',
    copy: '安装候选文件，尚不表示 current 已切换或业务 active。',
  },
  activating: { title: '切换业务版本', copy: '开始切换目标版本，尚未通过业务就绪验证。' },
  awaiting_connection: {
    title: '等待目标版本激活',
    copy: '只有目标 digest 的 broker active 才能完成；继续占用槽位。',
  },
  rolling_back: {
    title: '升级失败，正在回滚',
    copy: '真实执行回退并核验，不把所有失败都写成已回滚。',
  },
  rolled_back: {
    title: '已恢复原可用版本',
    copy: '升级未成功；已核验原版本 active，current 恢复原 digest。',
  },
  rollback_failed: {
    title: '自动回滚失败',
    copy: '请人工核对当前安装；不提供一键重试。',
  },
  recovery_required: {
    title: '需要人工恢复',
    copy: '安装记录与实际状态矛盾，保持维护占用，等待明确处理。',
  },
  succeeded: {
    title: '升级已完成',
    copy: '目标 release 的 broker 已 active，current 已更新到目标 digest。',
  },
  failed: { title: '升级失败', copy: '文件校验失败，停止本次升级；不自动重放操作。' },
  awaiting_final_receipt: {
    title: '升级状态待确认',
    copy: '卸载回执状态不适用于升级；刷新同一操作，不重新提交。',
  },
}

const ROLLBACK_COPY: Readonly<Record<string, OtaCopy>> = {
  queued: { title: '回滚已排队', copy: '已受理回滚，等待维护端开始。' },
  probing: { title: '检查回滚条件', copy: '检查上一已验证版本与数据兼容性。' },
  verifying: { title: '校验回滚目标', copy: '核验上一 release 的完整文件与摘要。' },
  rolling_back: {
    title: '正在回滚',
    copy: '正在切换到上一已验证 release，尚未证实目标业务 active。',
  },
  awaiting_connection: {
    title: '等待回滚版本激活',
    copy: '等待旧 digest 对应 broker active；操作仍占用槽位。',
  },
  succeeded: {
    title: '回滚已完成',
    copy: '已核验旧版本 broker active；current 指向回滚目标，不能写成升级完成。',
  },
  rollback_failed: {
    title: '回滚失败',
    copy: '未能恢复已验证版本；请人工核对，不盲目重试。',
  },
  recovery_required: {
    title: '回滚需要人工恢复',
    copy: '回滚记录与本地事实有矛盾；保持槽位直至明确处理。',
  },
  failed: {
    title: '回滚未完成',
    copy: '本次回滚有明确失败结果；请核对实际版本后再决定下一步。',
  },
  awaiting_final_receipt: {
    title: '回滚状态待确认',
    copy: '卸载回执状态不适用于回滚；刷新同一操作。',
  },
}

const UNINSTALL_COPY: Readonly<Record<string, OtaCopy>> = {
  queued: {
    title: '卸载已排队',
    copy: '已受理卸载，等待维护端接收；尚未停止业务或删除文件。',
  },
  probing: {
    title: '检查卸载条件',
    copy: '核对权限、计划、实时受管会话与引用；不是检查目标版本激活。',
  },
  awaiting_final_receipt: {
    title: '等待卸载回执',
    copy: '缺少最终认证回执；设备离线不能作为卸载完成证据。',
  },
  succeeded: {
    title: '计划内卸载已完成',
    copy: '已收到设备认证回执。最后清理独立展示，不声称远程证明执行者已自删除。',
  },
  failed: {
    title: '卸载失败',
    copy: '本次卸载有明确失败结果。实际残留需核对，不从失败推导业务已恢复。',
  },
  recovery_required: {
    title: '卸载需要人工恢复',
    copy: '卸载计划与观测事实有矛盾；保持操作占用，不重复卸载。',
  },
}

const UNKNOWN_COPY: OtaCopy = { title: '状态待确认', copy: '刷新同一操作，不重新提交。' }

export function phaseCopy(kind: OtaKind | undefined, phase: string | undefined): OtaCopy {
  if (phase === undefined) return UNKNOWN_COPY
  const table =
    kind === 'upgrade' ? UPGRADE_COPY : kind === 'rollback' ? ROLLBACK_COPY : kind === 'uninstall' ? UNINSTALL_COPY : undefined
  return table?.[phase] ?? UNKNOWN_COPY
}

export function phaseProgress(
  kind: OtaKind,
  phase: string | undefined,
): { readonly index: number; readonly labels: readonly string[] } {
  const path = OTA_PATHS[kind]
  const index = phase === undefined ? -1 : path.indexOf(phase)
  return { index, labels: OTA_PATH_LABELS[kind] }
}

export function operationKind(operation: DeploymentOperationView | null | undefined): OtaKind | undefined {
  if (operation === null || operation === undefined) return undefined
  if (operation.kind === 'upgrade' || operation.kind === 'rollback' || operation.kind === 'uninstall') {
    return operation.kind
  }
  return undefined
}

export interface CleanupCopy extends OtaCopy {
  readonly state: CleanupStateView
}

export function cleanupCopy(state: CleanupStateView | undefined): CleanupCopy | undefined {
  if (state === undefined) return undefined
  switch (state) {
    case 'confirmed':
      return {
        state,
        title: '清理已确认',
        copy: '计划内可核验项已确认；不声称远程证明最后执行者已自删除。',
      }
    case 'pending':
      return { state, title: '清理待确认', copy: '保留收尾记录，不重复卸载。' }
    case 'unverified':
      return { state, title: '清理未核验', copy: '请在设备本地只读复核残留。' }
  }
}

/** Uninstall success removes current; the UI must not show a fresh sample. */
export function isUninstalled(operation: DeploymentOperationView | null | undefined): boolean {
  return operation?.kind === 'uninstall' && operation.state === 'succeeded'
}

/** Terminal failure states never offer a blind retry. */
export function isRecoveryBlocked(operation: DeploymentOperationView | null | undefined): boolean {
  return (
    operation !== null &&
    operation !== undefined &&
    (operation.state === 'recovery_required' || operation.state === 'rollback_failed')
  )
}
