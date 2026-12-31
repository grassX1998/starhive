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
import {
  formatFcmStatusSummary,
  formatFcmWakeSummary,
  formatOemGuidance,
  formatPowerTierLabel,
  formatSyncTimeLabel,
  formatTestNotificationToast,
  formatUrgentChannelSummary,
  formatWsStateLabel,
  isAndroidNotificationShellOutdated,
} from './mobileNotificationHelpers'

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
        bridge.supportsBackgroundSync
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
      onToast(formatTestNotificationToast(res, delayMs))
      await refreshSettings()
    } catch (error) {
      onToast(error instanceof Error ? error.message : '发送测试通知失败')
    } finally {
      setSavingKey(null)
    }
  }

  const repliesEnabled = settings.repliesEnabled ?? true
  const shellOutdated = isAndroidNotificationShellOutdated(bridge, settings, loading)
  const urgentDiag = formatUrgentChannelSummary(settings)
  const fcmDiag = formatFcmStatusSummary(settings)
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

            {!shellOutdated && bridge.supportsNotificationDiagnostics ? (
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
                <div
                  data-testid="diag-fcm-status"
                  style={{ color: fcmDiag.warn ? 'var(--warn, #e5a000)' : undefined }}
                >
                  云推送（FCM）：{fcmDiag.text}
                </div>
                {fcmDiag.guidance ? (
                  <div
                    data-testid="diag-fcm-guidance"
                    className="muted"
                    style={{ fontSize: 11, lineHeight: 1.45 }}
                  >
                    {fcmDiag.guidance}
                  </div>
                ) : null}
                <div data-testid="diag-fcm-wake">
                  最近云唤醒：{formatFcmWakeSummary(settings)}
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
                <div style={{ fontWeight: 600 }}>当前 Android 客户端外壳版本过旧，需覆盖安装最新 APK</div>
                <div className="muted">
                  当前原生壳{shellVersion ? `（v${shellVersion}）` : ''}
                  {settings.urgentChannelId
                    ? `仍使用旧通知渠道（${settings.urgentChannelId}），`
                    : ''}
                  缺少新版高优横幅渠道（starhive_urgent_v3）、后台回复提醒与震动/提示音实时诊断能力，后台通知可能无声无震动或遗漏。请下载并覆盖安装最新
                  Android 安装包（APK）。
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
              {!shellOutdated && bridge.supportsNotificationDiagnostics ? (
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
