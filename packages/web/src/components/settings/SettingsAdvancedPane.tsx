import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { MemoryDiagnosticsSection } from './MemoryDiagnosticsSection'

export interface SettingsAdvancedPaneProps {
  devices: DeviceSummary[]
  api?: ApiClient
  uiConnection?: UiConnection | null
  canWrite: boolean
  onToast?: (message: string) => void
}

export function SettingsAdvancedPane({
  devices,
  uiConnection,
  canWrite,
  onToast,
}: SettingsAdvancedPaneProps): ReactNode {
  return (
    <>
      <h3>高级</h3>
      <p className="muted small">
        低频后台运维与记忆诊断兜底选项；Bot 与后台记忆整理（Dreaming）模型路由已统一收口至「Agent 配置 › 模型服务」。
      </p>

      <MemoryDiagnosticsSection
        devices={devices}
        canWrite={canWrite}
        {...(uiConnection !== undefined ? { uiConnection } : {})}
        {...(onToast !== undefined ? { onToast } : {})}
      />
    </>
  )
}
