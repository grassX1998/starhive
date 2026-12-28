import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type {
  AndroidNotificationChannel,
  ClientBridge,
  NativeNotificationSettings,
  NativeNotificationSettingsPatch,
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
  permissionGranted: false,
  batteryOptimizationIgnored: false,
  serviceRunning: false,
}

/** 移动端设置页「系统通知与后台提醒」卡片：双向同步原生 FGS 保活、双渠道开关与系统权限/电池优化引导。 */
export function MobileNotificationSettingsCard(
  props: MobileNotificationSettingsCardProps,
): ReactNode {
  const { bridge, onToast } = props
  const [settings, setSettings] = useState<NativeNotificationSettings>(DEFAULT_SETTINGS)
  const [loading, setLoading] = useState(true)
  const [savingKey, setSavingKey] = useState<string | null>(null)

  const refreshSettings = useCallback(async (): Promise<void> => {
    try {
      const next = await bridge.getNotificationSettings()
      setSettings(next)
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
        </div>

        {bridge.supportsBackgroundSync ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="m-card-meta">
              <span data-testid="mobile-battery-opt-status">
                电池优化：
                {settings.batteryOptimizationIgnored
                  ? '已忽略优化（后台稳定）'
                  : '受系统限制（建议关闭电池优化防断连）'}
              </span>
            </div>
            <div className="m-inline-actions">
              <Button
                size="sm"
                data-testid="btn-open-notif-settings"
                onClick={() => void handleOpenChannelSettings()}
              >
                系统通知渠道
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
