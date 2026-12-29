import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type {
  AndroidNotificationChannel,
  AndroidPowerMode,
  ClientBridge,
  NativeNotificationSettings,
  NativeNotificationSettingsPatch,
  NativePowerModeState,
} from '../lib/clientBridge'
import { Button, StatusDot } from '../ui'

export interface MobileNotificationSettingsCardProps {
  bridge: ClientBridge
  onToast: (message: string) => void
}

const DEFAULT_SETTINGS: NativeNotificationSettings = {
  backgroundSyncEnabled: false,
  confirmationsEnabled: true,
  decisionsEnabled: true,
  repliesEnabled: true,
  permissionGranted: false,
  batteryOptimizationIgnored: false,
  serviceRunning: false,
}

const DEFAULT_POWER_STATE: NativePowerModeState = {
  mode: 'smart',
  tier: 'L2_FOREGROUND',
  runningTasksCount: 0,
  isCharging: false,
  lanBypassActive: false,
  hasHealthyWakeupChannel: false,
}

const POWER_MODE_OPTIONS: ReadonlyArray<{
  mode: AndroidPowerMode
  label: string
  hint: string
}> = [
  {
    mode: 'smart',
    label: '智能省电',
    hint: '未配置云推送时自动保持轻量长连防失联；配置云推送后在空闲 5 分钟自动深度休眠（推荐）',
  },
  {
    mode: 'extreme',
    label: '极致省电',
    hint: '切后台 20 秒即停止安全网络与常驻服务，交由系统冻结并定时短连对账',
  },
  {
    mode: 'realtime',
    label: '实时保活',
    hint: '切后台始终维持低功耗长连监听，优先保证秒级提醒响应',
  },
]

function formatPowerTierLabel(state: NativePowerModeState): string {
  const tierText =
    state.tier === 'L0_DEEP_SLEEP'
      ? 'L0 深度休眠'
      : state.tier === 'L1_LOW_POWER_LIVE'
        ? 'L1 低功耗监听'
        : 'L2 前台活跃'
  return state.lanBypassActive ? `${tierText} · LAN 直连省电` : tierText
}

function formatWsStateLabel(settings: NativeNotificationSettings): string {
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

function formatSyncTimeLabel(ts?: number): string {
  if (!ts || ts <= 0) return '尚未同步'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} 秒前`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function formatUrgentChannelSummary(settings: NativeNotificationSettings): {
  text: string
  warn: boolean
} {
  if (settings.notificationsEnabled === false) {
    return { text: '系统总通知开关已关闭（请点「应用通知总设置」开启）', warn: true }
  }
  const imp = settings.urgentChannelImportance
  const canHeadsUp = settings.urgentChannelCanHeadsUp ?? (imp === undefined ? !settings.urgentChannelMuted : imp >= 4)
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
    settings.dndActive === true
  return {
    text: `${headsUpLabel} · ${vibLabel} · ${soundLabel}${suffix}`,
    warn,
  }
}

function formatOemGuidance(settings: NativeNotificationSettings): string | null {
  switch (settings.oemRomFamily) {
    case 'hyperos':
      return '小米 HyperOS 提示：侧载应用默认限制悬浮通知与部分振动，且前台可能抑制横幅。请依次检查「应用通知总设置」与「高优渠道设置」，或点「延迟 3 秒测试」后切回桌面验证。'
    case 'coloros':
    case 'originos':
    case 'harmonyos':
      return '系统提示：若通知仅出现在下拉栏而无顶部横幅或震动，请分别打开「应用通知总设置」与「高优渠道设置」确认横幅/悬浮通知与振动已开启，并可用「延迟 3 秒测试」切回桌面验证。'
    default:
      return null
  }
}

/** 移动端设置页「系统通知与后台提醒」卡片：双向同步原生 FGS 保活、双渠道开关与系统权限/电池优化引导。 */
export function MobileNotificationSettingsCard(
  props: MobileNotificationSettingsCardProps,
): ReactNode {
  const { bridge, onToast } = props
  const [settings, setSettings] = useState<NativeNotificationSettings>(DEFAULT_SETTINGS)
  const [powerState, setPowerState] = useState<NativePowerModeState>(DEFAULT_POWER_STATE)
  const [shellVersion, setShellVersion] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [savingKey, setSavingKey] = useState<string | null>(null)

  const refreshSettings = useCallback(async (): Promise<void> => {
    try {
      const [next, nextPower, versionInfo] = await Promise.all([
        bridge.getNotificationSettings(),
        bridge.supportsBackgroundSync
          ? bridge.getPowerMode().catch(() => DEFAULT_POWER_STATE)
          : Promise.resolve(DEFAULT_POWER_STATE),
        bridge.supportsBackgroundSync && !bridge.supportsNotificationDiagnostics
          ? bridge.getVersionInfo().catch(() => ({}))
          : Promise.resolve({}),
      ])
      setSettings(next)
      setPowerState(nextPower)
      if ('shellVersion' in versionInfo || 'version' in versionInfo) {
        setShellVersion(versionInfo.shellVersion ?? versionInfo.version)
      }
    } catch (error) {
      onToast(error instanceof Error ? error.message : '读取通知设置失败')
    } finally {
      setLoading(false)
    }
  }, [bridge, onToast])

  useEffect(() => {
    void refreshSettings()
    return bridge.onAppResume(() => {
      void refreshSettings()
    })
  }, [bridge, refreshSettings])

  const applyPatch = async (
    key: string,
    patch: NativeNotificationSettingsPatch,
    successToast: string,
  ): Promise<void> => {
    setSavingKey(key)
    try {
      const updated = await bridge.setNotificationSettings(patch)
      setSettings(updated)
      onToast(successToast)
    } catch (error) {
      onToast(error instanceof Error ? error.message : '更新通知设置失败')
    } finally {
      setSavingKey(null)
    }
  }

  const handleSelectPowerMode = async (mode: AndroidPowerMode): Promise<void> => {
    if (powerState.mode === mode) return
    setSavingKey(`power:${mode}`)
    try {
      const updated = await bridge.setPowerMode(mode)
      setPowerState(updated)
      const label = POWER_MODE_OPTIONS.find(item => item.mode === mode)?.label ?? mode
      onToast(`已切换为「${label}」模式`)
    } catch (error) {
      onToast(error instanceof Error ? error.message : '切换后台省电模式失败')
    } finally {
      setSavingKey(null)
    }
  }

  const handleOpenChannelSettings = async (channel?: AndroidNotificationChannel): Promise<void> => {
    try {
      const ok = await bridge.openNotificationChannelSettings(channel)
      if (!ok) onToast('当前环境不支持跳转系统通知设置')
    } catch (error) {
      onToast(error instanceof Error ? error.message : '无法打开系统通知设置')
    }
  }

  const handleOpenBatterySettings = async (): Promise<void> => {
    try {
      const ok = await bridge.openBatteryOptimizationSettings()
      if (!ok) onToast('当前环境不支持跳转电池优化设置')
    } catch (error) {
      onToast(error instanceof Error ? error.message : '无法打开电池优化设置')
    }
  }

  const handleSendTestNotification = async (delayMs?: number): Promise<void> => {
    const isDelayed = typeof delayMs === 'number' && delayMs > 0
    setSavingKey(isDelayed ? 'test-delayed' : 'test')
    try {
      const res = await bridge.sendTestNotification(isDelayed ? { delayMs } : undefined)
      if (res.sent && res.reason === 'channel_muted') {
        onToast('测试通知已发出，但高优渠道被系统静音/降级，请检查「高优渠道设置」')
      } else if (res.sent && res.reason === 'heads_up_disabled') {
        onToast('测试通知已发出，但高优渠道重要性不足（无横幅），请在「高优渠道设置」调为紧急/允许悬浮')
      } else if (res.sent && res.reason === 'vibration_disabled') {
        onToast('测试通知已发出，但高优渠道震动已关闭，请在「高优渠道设置」开启震动')
      } else if (res.sent && isDelayed) {
        onToast(`已预约 ${Math.round(delayMs / 1000)} 秒后发送测试通知，请立即切回桌面或锁屏查看横幅与震动`)
      } else if (res.sent) {
        onToast('测试通知已发送，请查看系统通知栏')
      } else if (res.reason === 'shell_outdated') {
        onToast('当前 Android 外壳版本过旧，请先更新安装包（APK）后再测试通知')
      } else if (res.reason === 'permission_denied') {
        onToast('未授予系统通知权限，请在系统设置中开启后重试')
      } else if (res.reason === 'notifications_disabled') {
        onToast('系统已关闭应用总通知开关，请先在「应用通知总设置」中开启')
      } else {
        onToast('发送测试通知失败，请检查系统通知权限与渠道设置')
      }
      await refreshSettings()
    } catch (error) {
      onToast(error instanceof Error ? error.message : '发送测试通知失败')
    } finally {
      setSavingKey(null)
    }
  }

  const repliesEnabled = settings.repliesEnabled ?? true
  const urgentDiag = formatUrgentChannelSummary(settings)
  const oemGuidance = formatOemGuidance(settings)

  const statusTone = loading
    ? 'off'
    : bridge.supportsBackgroundSync
      ? !settings.permissionGranted
        ? 'warn'
        : settings.backgroundSyncEnabled && settings.serviceRunning
          ? 'ok'
          : settings.backgroundSyncEnabled
            ? 'warn'
            : 'off'
      : settings.confirmationsEnabled || settings.decisionsEnabled
        ? 'ok'
        : 'off'

  const statusLabel = loading
    ? '正在读取通知状态…'
    : bridge.supportsBackgroundSync
      ? !settings.permissionGranted
        ? '未授予系统通知权限'
        : settings.backgroundSyncEnabled && settings.serviceRunning
          ? '后台保活运行中'
          : settings.backgroundSyncEnabled
            ? '后台保活已开启（待连入集群）'
            : '仅前台提醒（后台保活未开启）'
      : '浏览器模式（仅 Android 客户端支持后台保活）'

  return (
    <section style={{ marginBottom: 18 }}>
      <h4 style={{ margin: '0 0 8px' }}>系统通知与后台提醒</h4>
      <div
        className="m-card"
        style={{ cursor: 'default', display: 'flex', flexDirection: 'column', gap: 12 }}
        data-testid="mobile-notification-settings-card"
      >
        <div className="m-card-row">
          <StatusDot tone={statusTone} />
          <span className="m-card-title" data-testid="mobile-notif-status">
            {statusLabel}
          </span>
          {bridge.supportsBackgroundSync ? (
            <span
              className="pill"
              data-testid="mobile-notif-permission-badge"
              style={{ fontSize: 11, padding: '2px 7px' }}
            >
              {settings.permissionGranted ? '权限已开启' : '权限未开启'}
            </span>
          ) : null}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500 }}>后台实时提醒（保活服务）</div>
              <div className="muted small">
                {bridge.supportsBackgroundSync
                  ? '退后台保持轻量长连，及时接收 Bot 待确认与待审批通知并自动撤回已消解项'
                  : '需在 Android 客户端内开启 Foreground Service 后台监听'}
              </div>
            </div>
            <Button
              size="sm"
              variant={settings.backgroundSyncEnabled ? 'primary' : 'default'}
              disabled={!bridge.supportsBackgroundSync || loading}
              loading={savingKey === 'bg'}
              aria-pressed={settings.backgroundSyncEnabled}
              data-testid="toggle-bg-sync"
              onClick={() =>
                void applyPatch(
                  'bg',
                  { backgroundSyncEnabled: !settings.backgroundSyncEnabled },
                  !settings.backgroundSyncEnabled ? '已开启后台实时提醒' : '已关闭后台实时提醒',
                )
              }
            >
              {settings.backgroundSyncEnabled ? '已开启' : '已关闭'}
            </Button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500 }}>待确认事项提醒</div>
              <div className="muted small">高优先级 Bot 任务汇报待确认时发送本地通知</div>
            </div>
            <Button
              size="sm"
              variant={settings.confirmationsEnabled ? 'primary' : 'default'}
              disabled={loading}
              loading={savingKey === 'confirmations'}
              aria-pressed={settings.confirmationsEnabled}
              data-testid="toggle-confirmations-notif"
              onClick={() =>
                void applyPatch(
                  'confirmations',
                  { confirmationsEnabled: !settings.confirmationsEnabled },
                  !settings.confirmationsEnabled ? '已开启待确认事项提醒' : '已关闭待确认事项提醒',
                )
              }
            >
              {settings.confirmationsEnabled ? '已开启' : '已关闭'}
            </Button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500 }}>待审批与异常提醒</div>
              <div className="muted small">工具审批、Mission 决策与任务异常时发送本地通知</div>
            </div>
            <Button
              size="sm"
              variant={settings.decisionsEnabled ? 'primary' : 'default'}
              disabled={loading}
              loading={savingKey === 'decisions'}
              aria-pressed={settings.decisionsEnabled}
              data-testid="toggle-decisions-notif"
              onClick={() =>
                void applyPatch(
                  'decisions',
                  { decisionsEnabled: !settings.decisionsEnabled },
                  !settings.decisionsEnabled ? '已开启待审批与异常提醒' : '已关闭待审批与异常提醒',
                )
              }
            >
              {settings.decisionsEnabled ? '已开启' : '已关闭'}
            </Button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500 }}>Bot 回复与任务汇报提醒</div>
              <div className="muted small">后台或锁屏时，Bot 回复完成或任务完成汇报立即发送通知</div>
            </div>
            <Button
              size="sm"
              variant={repliesEnabled ? 'primary' : 'default'}
              disabled={loading}
              loading={savingKey === 'replies'}
              aria-pressed={repliesEnabled}
              data-testid="toggle-replies-notif"
              onClick={() =>
                void applyPatch(
                  'replies',
                  { repliesEnabled: !repliesEnabled },
                  !repliesEnabled ? '已开启 Bot 回复与任务汇报提醒' : '已关闭 Bot 回复与任务汇报提醒',
                )
              }
            >
              {repliesEnabled ? '已开启' : '已关闭'}
            </Button>
          </div>
        </div>

        {bridge.supportsBackgroundSync ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 500 }}>后台省电模式</div>
                <span
                  className="pill"
                  data-testid="mobile-power-tier-badge"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                >
                  {formatPowerTierLabel(powerState)}
                </span>
              </div>
              <div
                style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}
                role="group"
                aria-label="后台省电模式"
              >
                {POWER_MODE_OPTIONS.map(opt => {
                  const active = powerState.mode === opt.mode
                  return (
                    <Button
                      key={opt.mode}
                      size="sm"
                      variant={active ? 'primary' : 'default'}
                      disabled={loading}
                      loading={savingKey === `power:${opt.mode}`}
                      aria-pressed={active}
                      data-testid={`power-mode-${opt.mode}`}
                      onClick={() => void handleSelectPowerMode(opt.mode)}
                    >
                      {opt.label}
                    </Button>
                  )
                })}
              </div>
              <div className="muted small" data-testid="mobile-power-mode-hint">
                {POWER_MODE_OPTIONS.find(item => item.mode === powerState.mode)?.hint}
              </div>
            </div>

            {bridge.supportsNotificationDiagnostics ? (
              <div
                data-testid="mobile-notif-diagnostics"
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>通知链路诊断</span>
                  <Button
                    size="sm"
                    disabled={loading}
                    data-testid="btn-refresh-notif-diag"
                    onClick={() => void refreshSettings()}
                  >
                    刷新
                  </Button>
                </div>
                <div
                  data-testid="diag-channel-status"
                  style={{ color: urgentDiag.warn ? 'var(--warn, #e5a000)' : undefined }}
                >
                  高优渠道：{urgentDiag.text}
                </div>
                {oemGuidance ? (
                  <div
                    data-testid="diag-oem-guidance"
                    className="muted"
                    style={{ fontSize: 11, lineHeight: 1.45 }}
                  >
                    {oemGuidance}
                  </div>
                ) : null}
                <div data-testid="diag-ws-status">
                  后台连接：{formatWsStateLabel(settings)}
                  {settings.bgPingIntervalSec ? ` · ${settings.bgPingIntervalSec}s 心跳` : ''}
                  {settings.wakeupChannelMode === 'fcm' ? ' · FCM 云唤醒' : ' · 本地防失联长连'}
                </div>
                <div data-testid="diag-last-sync">
                  最近同步：{formatSyncTimeLabel(settings.lastSyncAtMs)}
                </div>
                <div
                  data-testid="diag-last-error"
                  style={{ color: settings.lastError ? 'var(--danger, #e5484d)' : undefined }}
                >
                  最近错误：{settings.lastError ?? '无异常'}
                </div>
              </div>
            ) : (
              <div
                data-testid="mobile-notif-shell-outdated"
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--warn, #e5a000)',
                  background: 'rgba(229, 160, 0, 0.08)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  fontSize: 12,
                }}
              >
                <div style={{ fontWeight: 600 }}>当前 Android 客户端外壳版本过旧</div>
                <div className="muted">
                  当前原生壳{shellVersion ? `（v${shellVersion}）` : ''}
                  缺少高优横幅通知渠道、无云推送防休眠长连与通知链路诊断能力，后台通知可能无法送达。请升级至最新
                  Android 安装包（APK）；若检查更新提示“已是最新”，请前往发布页手动下载并覆盖安装新版 APK。
                </div>
              </div>
            )}

            <div className="m-card-meta">
              <span data-testid="mobile-battery-opt-status">
                电池优化：
                {settings.batteryOptimizationIgnored
                  ? '已忽略优化（后台稳定）'
                  : '受系统限制（建议关闭电池优化防断连）'}
              </span>
            </div>
            <div className="m-inline-actions" style={{ flexWrap: 'wrap' }}>
              {bridge.supportsNotificationDiagnostics ? (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={loading}
                    loading={savingKey === 'test'}
                    data-testid="btn-send-test-notif"
                    onClick={() => void handleSendTestNotification()}
                  >
                    发送测试通知
                  </Button>
                  <Button
                    size="sm"
                    disabled={loading}
                    loading={savingKey === 'test-delayed'}
                    data-testid="btn-send-delayed-test-notif"
                    onClick={() => void handleSendTestNotification(3000)}
                  >
                    延迟 3 秒测试
                  </Button>
                </>
              ) : null}
              <Button
                size="sm"
                variant={urgentDiag.warn ? 'primary' : 'default'}
                data-testid="btn-open-notif-settings"
                onClick={() => void handleOpenChannelSettings('urgent')}
              >
                高优渠道设置
              </Button>
              <Button
                size="sm"
                data-testid="btn-open-app-notif-settings"
                onClick={() => void handleOpenChannelSettings()}
              >
                应用通知总设置
              </Button>
              <Button
                size="sm"
                data-testid="btn-open-battery-settings"
                onClick={() => void handleOpenBatterySettings()}
              >
                电池优化设置
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )
}
