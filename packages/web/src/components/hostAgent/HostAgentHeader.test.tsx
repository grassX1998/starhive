import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  STARHIVE_BOT_ID,
  type DeviceSummary,
  type EngineName,
  type EngineStatusMap,
  type HostAgentDeviceOverview,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { WEB_AGENT_PLUGINS } from '../agent/plugins/registry'
import { HostAgentHeader } from './HostAgentHeader'

const ALT_ENGINE: EngineName =
  ENGINE_NAMES.find(name => name !== DEFAULT_ENGINE) ?? DEFAULT_ENGINE

function makeEngines(
  overrides: Partial<Record<EngineName, { status: 'ready' | 'missing' | 'failed'; activeVersion?: string }>>,
): EngineStatusMap {
  const map: Record<string, { status: 'ready' | 'missing' | 'failed'; activeVersion?: string }> = {}
  for (const name of ENGINE_NAMES) {
    map[name] = overrides[name] ?? { status: 'ready', activeVersion: '1.2.3' }
  }
  return map as unknown as EngineStatusMap
}

const DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-host',
    hostname: 'root-linux',
    status: 'online',
    version: '0.1.0',
    os: 'linux',
    arch: 'x64',
    lastSeenAt: null,
    engines: makeEngines({ [ALT_ENGINE]: { status: 'missing' } }),
  },
  {
    deviceId: 'dev-peer',
    hostname: 'mac-studio',
    status: 'online',
    version: '0.1.0',
    os: 'darwin',
    arch: 'arm64',
    lastSeenAt: null,
    engines: makeEngines({ [ALT_ENGINE]: { status: 'ready', activeVersion: '2.0.0' } }),
  },
]

const CLUSTER_DEVICES: HostAgentDeviceOverview[] = [
  {
    deviceId: 'dev-host',
    hostname: 'root-linux',
    isSelf: true,
    online: true,
    role: 'root',
    supportsRemoteHost: true,
    canDispatch: true,
    managedProjectsCount: 3,
    activeTasksCount: 1,
    blockedDecisionsCount: 0,
  },
  {
    deviceId: 'dev-peer',
    hostname: 'mac-studio',
    isSelf: false,
    online: true,
    role: 'member',
    supportsRemoteHost: true,
    canDispatch: true,
    managedProjectsCount: 2,
    activeTasksCount: 0,
    blockedDecisionsCount: 0,
  },
]

function Harness(props: {
  initialEngine?: EngineName
  onSelectEngine: (engine: EngineName | null) => Promise<void>
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = createRef<HTMLDivElement>()
  return (
    <HostAgentHeader
      variant="column"
      title="Starhive 研发与巡检"
      device={DEVICES[0]!}
      isRunning={false}
      ready
      unsupported={false}
      menuOpen={menuOpen}
      onToggleMenu={() => setMenuOpen(v => !v)}
      onCloseMenu={() => setMenuOpen(false)}
      menuRef={menuRef}
      clusterDevices={CLUSTER_DEVICES}
      defaultEnginePicker={{
        botId: STARHIVE_BOT_ID,
        ...(props.initialEngine !== undefined ? { defaultEngine: props.initialEngine } : {}),
        hostDeviceId: 'dev-host',
        devices: DEVICES,
        canWrite: true,
        onSelectEngine: props.onSelectEngine,
      }}
    />
  )
}

describe('HostAgentHeader Plan A', () => {
  it('removes Host Agent badge, renders default engine dropdown dynamically, and tucks cluster status into more menu', async () => {
    const onSelectEngine = vi.fn(async () => {})
    render(<Harness onSelectEngine={onSelectEngine} />)

    // 1. 移除冗余 Host Agent 徽标，顶栏无独立集群胶囊
    expect(screen.queryByText('Host Agent')).toBeNull()
    expect(screen.queryByTestId('host-agent-cluster-pill')).toBeNull()

    // 2. 默认引擎下拉胶囊展开并动态列出所有注册表引擎与可用状态
    const trigger = screen.getByTestId('bot-default-engine-trigger')
    fireEvent.click(trigger)
    const menu = screen.getByTestId('bot-default-engine-menu')
    expect(menu).toBeTruthy()
    expect(screen.getByTestId('bot-default-engine-option-default')).toBeTruthy()
    for (const plugin of WEB_AGENT_PLUGINS) {
      expect(screen.getByTestId(`bot-default-engine-option-${plugin.descriptor.id}`)).toBeTruthy()
    }
    // ALT_ENGINE 仅在集群其他节点就绪 -> 展示 1/2 节点可用
    expect(screen.getByTestId(`bot-default-engine-option-${ALT_ENGINE}`).textContent).toContain(
      '1/2 节点可用',
    )

    // 3. 点击切换默认引擎
    fireEvent.click(screen.getByTestId(`bot-default-engine-option-${ALT_ENGINE}`))
    await waitFor(() => expect(onSelectEngine).toHaveBeenCalledWith(ALT_ENGINE))

    // 4. 集群在线节点态势收纳在 ··· 菜单顶部，点击可展开节点列表
    fireEvent.click(screen.getByTestId('host-agent-menu-trigger'))
    const clusterItem = screen.getByTestId('host-agent-cluster-menu-item')
    expect(clusterItem.textContent).toContain('2/2 在线')
    fireEvent.click(clusterItem)
    const clusterPanel = screen.getByTestId('host-agent-cluster-dropdown')
    expect(clusterPanel.textContent).toContain('root-linux')
    expect(clusterPanel.textContent).toContain('mac-studio')
  })
})
