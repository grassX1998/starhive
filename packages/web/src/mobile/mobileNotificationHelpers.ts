import type {
  ClientBridge,
  NativeNotificationSettings,
  NativePowerModeState,
  TestNotificationResult,
} from '../lib/clientBridge'

export const REQUIRED_ANDROID_URGENT_CHANNEL_ID = 'starhive_urgent_v3'

export function isAndroidNotificationShellOutdated(
  bridge: Pick<ClientBridge, 'supportsBackgroundSync' | 'supportsNotificationDiagnostics'>,
  settings: NativeNotificationSettings,
  loading: boolean,
): boolean {
  if (!bridge.supportsBackgroundSync) return false
  if (!bridge.supportsNotificationDiagnostics) return true
  if (loading) return false
  return (
    settings.urgentChannelId !== REQUIRED_ANDROID_URGENT_CHANNEL_ID ||
    settings.urgentChannelVibrationEnabled === undefined ||
    settings.urgentChannelSoundEnabled === undefined
  )
}

export function formatPowerTierLabel(state: NativePowerModeState): string {
  const tierText =
    state.tier === 'L0_DEEP_SLEEP'
      ? 'L0 深度休眠'
      : state.tier === 'L1_LOW_POWER_LIVE'
        ? 'L1 低功耗监听'
        : 'L2 前台活跃'
  return state.lanBypassActive ? `${tierText} · LAN 直连省电` : tierText
}

export function formatWsStateLabel(settings: NativeNotificationSettings): string {
  switch (settings.wsState) {
    case 'connected':
      return settings.activeNodeLabel ? `已连接 ${settings.activeNodeLabel}` : '已连接集群'
    case 'connecting':
      return '正在连接集群…'
    case 'offline':
      return '无可用网络'
    case 'disconnected':
    default:
      return settings.serviceRunning ? '已断开（等待重连）' : '未连接'
  }
}

export function formatSyncTimeLabel(ts?: number): string {
  if (!ts || ts <= 0) return '尚未同步'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} 秒前`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function formatUrgentChannelSummary(settings: NativeNotificationSettings): {
  text: string
  warn: boolean
} {
  if (settings.notificationsEnabled === false) {
    return { text: '系统总通知开关已关闭（请点「应用通知总设置」开启）', warn: true }
  }
  const imp = settings.urgentChannelImportance
  const canHeadsUp =
    settings.urgentChannelCanHeadsUp ?? (imp === undefined ? !settings.urgentChannelMuted : imp >= 4)
  if (settings.urgentChannelMuted || (imp !== undefined && imp < 3)) {
    return { text: `已被系统静音/降级（importance=${imp ?? '?'}，请点「高优渠道设置」恢复）`, warn: true }
  }
  const impTag = imp !== undefined ? `importance=${imp}` : ''
  const headsUpLabel = canHeadsUp
    ? `允许横幅${impTag ? `(${impTag})` : ''}`
    : `无横幅(${impTag || '仅通知栏'})`
  const vibLabel =
    settings.urgentChannelVibrationEnabled === false
      ? '震动已关'
      : settings.urgentChannelVibrationEnabled === true
        ? '震动已开'
        : '震动未知'
  const soundLabel =
    settings.urgentChannelSoundEnabled === false
      ? '提示音静音'
      : settings.urgentChannelSoundEnabled === true
        ? '提示音已开'
        : '提示音未知'
  const deviceFlags: string[] = []
  if (settings.dndActive) deviceFlags.push('手机勿扰模式开启')
  if (settings.deviceRingerMode === 'silent') deviceFlags.push('手机处于静音')
  else if (settings.deviceRingerMode === 'vibrate') deviceFlags.push('手机仅震动')
  const suffix = deviceFlags.length > 0 ? ` · ${deviceFlags.join(' / ')}` : ''
  const warn =
    !canHeadsUp ||
    settings.urgentChannelVibrationEnabled === false ||
    settings.urgentChannelSoundEnabled === false ||
    settings.dndActive === true ||
    settings.deviceRingerMode === 'silent'
  return {
    text: `${headsUpLabel} · ${vibLabel} · ${soundLabel}${suffix}`,
    warn,
  }
}

export function formatOemGuidance(settings: NativeNotificationSettings): string | null {
  switch (settings.oemRomFamily) {
    case 'hyperos':
      return '小米 HyperOS 提示：Android 系统 API 无法检测小米独立的悬浮通知开关，即使显示 importance=4 仍需在应用总通知页与『高优待办与消息提醒』类别中两级手动勾选悬浮通知与振动，并可点「延迟 3 秒测试」切回桌面验证。'
    case 'coloros':
    case 'originos':
    case 'harmonyos':
      return '系统提示：若通知仅出现在下拉栏而无顶部横幅或震动，请分别打开「应用通知总设置」与「高优渠道设置」确认横幅/悬浮通知与振动已开启，并可用「延迟 3 秒测试」切回桌面验证。'
    default:
      return null
  }
}

export function formatTestNotificationToast(
  res: TestNotificationResult,
  delayMs?: number,
): string {
  const isDelayed = typeof delayMs === 'number' && delayMs > 0
  if (res.sent && res.reason === 'channel_muted') {
    return '测试通知已发出，但高优渠道被系统静音/降级，请检查「高优渠道设置」'
  }
  if (res.sent && res.reason === 'heads_up_disabled') {
    return '测试通知已发出，但高优渠道重要性不足（无横幅），请在「高优渠道设置」调为紧急/允许悬浮'
  }
  if (res.sent && res.reason === 'vibration_disabled') {
    return '测试通知已发出，但高优渠道震动已关闭，请在「高优渠道设置」开启震动'
  }
  if (res.sent && res.reason === 'sound_disabled') {
    return '测试通知已发出，但高优渠道提示音已静音，请在「高优渠道设置」开启提示音'
  }
  if (res.sent && res.reason === 'ringer_silent') {
    return '测试通知已发出，但手机当前处于静音模式，请关闭静音或调高响铃音量'
  }
  if (res.sent && isDelayed) {
    return `已预约 ${Math.round(delayMs / 1000)} 秒后发送测试通知，请立即切回桌面或锁屏查看横幅与震动`
  }
  if (res.sent) {
    return '测试通知已发送，请查看系统通知栏'
  }
  if (res.reason === 'shell_outdated') {
    return '当前 Android 外壳版本过旧，请先更新安装包（APK）后再测试通知'
  }
  if (res.reason === 'permission_denied') {
    return '未授予系统通知权限，请在系统设置中开启后重试'
  }
  if (res.reason === 'notifications_disabled') {
    return '系统已关闭应用总通知开关，请先在「应用通知总设置」中开启'
  }
  return '发送测试通知失败，请检查系统通知权限与渠道设置'
}
