import type { AgentConfig, DeviceSummary, ImportScan } from '@starhive/protocol'
import { Suspense, useCallback, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import { lazyWithRecovery } from '../../lazy'
import { importLocalAgentConfig } from './readiness'

const ImportWizard = lazyWithRecovery(() =>
  import('../agent/ImportWizard').then(module => ({ default: module.ImportWizard })),
)

interface SecretWizardState {
  scan: ImportScan
  config: AgentConfig
  expectedRev: number
  sourceId: string
}

export interface UseLocalAgentImportParams {
  api: ApiClient | undefined
  devices: readonly DeviceSummary[]
  deviceId: string | undefined
  canWrite: boolean
  successMessage?: string
  onToast?: (message: string) => void
  onOpenAgentConfig?: () => void
}

export interface UseLocalAgentImportResult {
  importing: boolean
  handleImportLocalConfig: () => Promise<void>
  secretWizardNode: ReactNode
}

/**
 * 共享的「一键导入本机 Agent 配置」逻辑：
 * - 扫描本机配置并在缺 API Key 时唤起 `ImportWizard` 第 3 步补填流；
 * - 供 `StarhiveOnboardingCards` 与 `EmptyState` 复用，避免两端导入行为漂移。
 */
export function useLocalAgentImport(params: UseLocalAgentImportParams): UseLocalAgentImportResult {
  const { api, devices, deviceId, canWrite, successMessage, onToast, onOpenAgentConfig } = params
  const [importing, setImporting] = useState(false)
  const [secretWizard, setSecretWizard] = useState<SecretWizardState | null>(null)

  const handleImportLocalConfig = useCallback(async (): Promise<void> => {
    if (importing) return
    setImporting(true)
    try {
      await importLocalAgentConfig({
        api,
        deviceId,
        ...(successMessage !== undefined ? { successMessage } : {}),
        ...(onToast !== undefined ? { onToast } : {}),
        ...(onOpenAgentConfig !== undefined ? { onOpenAgentConfig } : {}),
        onNeedsSecret: ctx => {
          setSecretWizard({
            scan: ctx.scan,
            config: ctx.config,
            expectedRev: ctx.expectedRev,
            sourceId: ctx.deviceId,
          })
        },
      })
    } finally {
      setImporting(false)
    }
  }, [api, deviceId, importing, onOpenAgentConfig, onToast, successMessage])

  const secretWizardNode =
    secretWizard !== null && api !== undefined ? (
      <Suspense fallback={null}>
        <ImportWizard
          api={api}
          devices={[...devices]}
          config={secretWizard.config}
          expectedRev={secretWizard.expectedRev}
          canWrite={canWrite}
          initialStep={3}
          initialScan={secretWizard.scan}
          initialSourceId={secretWizard.sourceId}
          onClose={() => setSecretWizard(null)}
          onImported={() => {
            setSecretWizard(null)
            onOpenAgentConfig?.()
          }}
          onToast={message => onToast?.(message)}
        />
      </Suspense>
    ) : null

  return { importing, handleImportLocalConfig, secretWizardNode }
}
