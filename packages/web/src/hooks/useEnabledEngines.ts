import type { AgentConfig, ChatEngine, DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { ApiClient } from '../api/client'
import { enabledEnginesForDevice } from '../components/agent/agentModel'
import type { UiConnection } from '../conn/UiConnection'
import type { AppState } from '../state/appState'

/**
 * 订阅 Hub 的 Agent 配置并按设备计算已启用的 Agent 引擎集合；
 * 用于实时同步新建对话 / 新建 Task / 侧栏菜单中的单机引擎过滤。
 */
export function useEnabledEngines(
  api: ApiClient,
  auth: AppState['auth'],
  connection: UiConnection | null,
  devices: readonly DeviceSummary[],
): Record<string, ReadonlySet<ChatEngine>> | undefined {
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null)

  const loadAgentConfig = useCallback(() => {
    if (typeof api.getAgentConfig !== 'function') return
    void api
      .getAgentConfig()
      .then(res => setAgentConfig(res.config))
      .catch(() => undefined)
  }, [api])

  useEffect(() => {
    if (auth !== 'authed') {
      setAgentConfig(null)
      return
    }
    loadAgentConfig()
  }, [auth, loadAgentConfig])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe(event => {
      if (event.type === 'agent-config-changed') {
        loadAgentConfig()
      }
    })
  }, [connection, loadAgentConfig])

  return useMemo(() => {
    if (agentConfig === null) return undefined
    const map: Record<string, ReadonlySet<ChatEngine>> = {}
    for (const device of devices) {
      const enabled = enabledEnginesForDevice(agentConfig, device.deviceId)
      if (enabled !== undefined) map[device.deviceId] = enabled
    }
    return map
  }, [agentConfig, devices])
}
