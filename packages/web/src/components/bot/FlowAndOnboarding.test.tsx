import {
  DEFAULT_FLOW_ATTENTION_GATE,
  type BotDefinition,
  type DeviceSummary,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { BotsApi } from '../../api/bots'
import type { ApiClient } from '../../api/client'
import { makeDevice } from '../../test/fixtures'
import { AddDeviceWizardModal } from '../AddDeviceWizardModal'
import { BotEditorModal } from './BotEditorModal'
import { BotRightCanvasOverview } from './BotRightCanvasOverview'
import { FlowDraftCard } from './FlowDraftCard'
import { FlowPanel } from './FlowPanel'
import { StarhiveOnboardingCards } from './OnboardingCards'
import { SessionReviewCards } from './SessionReviewCards'

describe('Phase 3 & Phase 4 Bot UI components', () => {
  it('FlowDraftCard enables drafted flow on one click', async () => {
    const onConfirmEnable = vi.fn().mockResolvedValue(true)
    const draft: ScenarioFlowUpsertInput = {
      name: '每日证书巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      steps: [
        { id: 'c1', kind: 'remote_check', target: { deviceId: 'hk-gw' }, command: 'echo ok' },
      ],
      attentionGate: { ...DEFAULT_FLOW_ATTENTION_GATE },
      createdBy: 'bot_conversation',
    }

    render(
      <FlowDraftCard
        flow={draft}
        requiresConfirmation={true}
        onConfirmEnable={onConfirmEnable}
      />,
    )

    expect(screen.getByTestId('flow-draft-card')).toBeTruthy()
    fireEvent.click(screen.getByTestId('flow-draft-confirm-btn'))
    await waitFor(() => {
      expect(onConfirmEnable).toHaveBeenCalledWith(draft)
      expect(screen.getByTestId('flow-draft-enabled-badge')).toBeTruthy()
    })
  })

  it('FlowPanel runs session review and displays flow suggestions', async () => {
    const onUpsertFlow = vi.fn().mockResolvedValue(true)
    const onReviewSessionNow = vi.fn().mockResolvedValue([
      {
        kind: 'flow_proposal',
        title: 'TLS 证书巡检',
        rationale: '近期重复巡检 3 次',
        fingerprint: 'fp1',
        draftFlow: {
          name: 'TLS 证书巡检',
          enabled: true,
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
          steps: [
            { id: 'c1', kind: 'remote_check', target: { deviceId: 'hk-gw' }, command: 'echo cert' },
          ],
          attentionGate: { ...DEFAULT_FLOW_ATTENTION_GATE },
          createdBy: 'session_review',
        },
      },
    ])

    render(
      <FlowPanel
        hostDeviceId="hk-gw"
        flows={[]}
        recentRuns={[]}
        onUpsertFlow={onUpsertFlow}
        onToggleFlow={vi.fn().mockResolvedValue(true)}
        onDeleteFlow={vi.fn().mockResolvedValue(true)}
        onRunFlowNow={vi.fn().mockResolvedValue(true)}
        onReviewSessionNow={onReviewSessionNow}
      />,
    )

    fireEvent.click(screen.getByTestId('flow-session-review-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('session-review-suggestions')).toBeTruthy()
      expect(screen.getByTestId('flow-draft-card')).toBeTruthy()
    })
  })

  it('StarhiveOnboardingCards submits ephemeral SSH credential (clears input), probes and incubates', async () => {
    const botsApi = {
      submitSshCredential: vi.fn().mockResolvedValue({ ticketId: 'ssh_cred_1', expiresAt: 9_999_999 }),
      probeOnboardingNode: vi.fn().mockResolvedValue({
        host: '192.168.1.50',
        port: 22,
        username: 'root',
        reachable: true,
        hostname: 'nas',
        os: 'linux',
        arch: 'x86_64',
        hasTailscale: true,
        diskFreeGb: 500,
        dockerDetected: true,
        discoveredDirs: ['/srv/compose'],
        suggestedDeviceId: 'nas',
      }),
      deployOnboardingNode: vi.fn().mockResolvedValue({
        ok: true,
        deviceId: 'nas',
        label: 'nas',
        role: 'untrusted',
        workspaceId: 'ws-1',
        bundleCleaned: true,
        serviceStarted: true,
        summary: '节点 nas 已入域',
      }),
      discoverOnboardingProjects: vi.fn().mockResolvedValue({
        deviceId: 'root-node',
        projects: [{ path: '/srv/compose', name: 'compose', kind: 'docker_compose' }],
        recommendedBots: [
          {
            bot: {
              kind: 'scenario',
              name: 'NAS 运维管家',
              scope: { mode: 'scoped', deviceIds: ['root-node'] },
              hostDeviceId: 'root-node',
            },
            initialFlows: [],
            rationale: '发现容器项目',
          },
        ],
      }),
      incubateOnboardingBots: vi.fn().mockResolvedValue({
        createdBots: [{ id: 'bot:scn_1' }],
        createdFlows: [],
      }),
    } as unknown as BotsApi

    const devices: DeviceSummary[] = [
      makeDevice({
        deviceId: 'root-node',
        hostname: 'Root',
        status: 'online',
      }),
    ]

    render(
      <StarhiveOnboardingCards
        botsApi={botsApi}
        rootDeviceId="root-node"
        devices={devices}
        projects={[]}
        canWrite={true}
        onToast={vi.fn()}
      />,
    )

    // 1. 打开 SSH 纳管面板并提交内存态临时凭据
    fireEvent.click(screen.getByTestId('onboarding-open-ssh-btn'))
    fireEvent.click(screen.getByTestId('onboarding-toggle-cred-btn'))
    const pwdInput = screen.getByTestId('ssh-cred-password-input') as HTMLInputElement
    fireEvent.change(pwdInput, { target: { value: 'TempPass!123' } })
    fireEvent.click(screen.getByTestId('ssh-cred-submit-btn'))

    await waitFor(() => {
      expect(botsApi.submitSshCredential).toHaveBeenCalledWith({
        authMode: 'password',
        password: 'TempPass!123',
      })
      expect(screen.queryByTestId('ssh-credential-card')).toBeNull()
    })

    // 2. 盘点并一键孵化 Scenario Bot
    fireEvent.click(screen.getByTestId('onboarding-discover-root-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('onboarding-incubate-card')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('onboarding-incubate-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('onboarding-incubated-badge')).toBeTruthy()
    })

    // 3. 配置按钮与持久化关闭引导
    const onOpenSettings = vi.fn()
    window.localStorage.clear()
    render(
      <StarhiveOnboardingCards
        botsApi={botsApi}
        rootDeviceId="root-node"
        devices={devices}
        projects={[]}
        canWrite={true}
        onToast={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    )
    fireEvent.click(screen.getByTestId('onboarding-open-settings-btn'))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getAllByTestId('onboarding-dismiss-btn')[1]!)
    expect(window.localStorage.getItem('starhive.v2.onboardingDismissed')).toBe('1')
  })

  it('SessionReviewCards 展示 memory.md 内联 Diff 并支持一键采纳与忽略状态', async () => {
    const onResolve = vi.fn().mockResolvedValue(true)
    render(
      <SessionReviewCards
        suggestions={[
          {
            kind: 'memory_update',
            title: '沉淀发布前检查规范',
            rationale: '多次强调发布前跑 verify',
            memoryAddition: '- 发布前必须运行 pnpm verify',
            fingerprint: 'fp-mem-1',
            status: 'pending',
          },
          {
            kind: 'memory_update',
            title: '已忽略建议',
            rationale: '旧建议',
            memoryAddition: '- 忽略项',
            fingerprint: 'fp-mem-2',
            status: 'dismissed',
          },
        ]}
        currentMemory="# 现有记忆\n- 禁止模糊杀进程"
        onResolveSuggestion={onResolve}
      />,
    )

    expect(screen.getAllByTestId('review-memory-diff')[0]).toHaveTextContent('+ - 发布前必须运行 pnpm verify')
    expect(screen.getByTestId('review-status-fp-mem-2')).toHaveTextContent('已忽略')
    fireEvent.click(screen.getByTestId('review-apply-fp-mem-1'))
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith('fp-mem-1', 'apply')
    })
    fireEvent.click(screen.getByTestId('review-dismiss-fp-mem-1'))
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith('fp-mem-1', 'dismiss')
    })
  })

  it('StarhiveOnboardingCards 整合 3 步就绪检查与一键导入本机配置，且 BotEditorModal 无工程术语', async () => {
    const api = {
      getAgentConfig: vi.fn().mockResolvedValue({ config: { rev: 3 } }),
      scanAgentConfigImport: vi.fn().mockResolvedValue({
        scanId: 'scan-1',
        model: { provider: 'openai' },
        skills: [],
        mcp: [],
        agents: [],
      }),
      applyAgentConfigImport: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as ApiClient
    const onToast = vi.fn()
    const devices: DeviceSummary[] = [
      makeDevice({
        deviceId: 'root-node',
        hostname: 'MyMac',
        status: 'online',
        engines: {
          claude: { status: 'missing' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
        },
      }),
    ]

    render(
      <StarhiveOnboardingCards
        api={api}
        botsApi={{} as BotsApi}
        rootDeviceId="root-node"
        devices={devices}
        projects={[]}
        dismissed={false}
        canWrite={true}
        onToast={onToast}
      />,
    )

    expect(screen.getByTestId('onboarding-readiness-checklist')).toBeTruthy()
    fireEvent.click(screen.getByTestId('onboarding-import-local-config'))
    await waitFor(() => {
      expect(api.applyAgentConfigImport).toHaveBeenCalledTimes(1)
      expect(onToast).toHaveBeenCalledWith('已一键导入本机配置')
    })

    render(
      <BotEditorModal
        allBots={[]}
        tags={{ version: 1, deviceTags: {}, projectTags: {} }}
        devices={devices}
        projects={[]}
        onSubmit={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    )
    const modalText = screen.getByTestId('bot-editor-modal').textContent ?? ''
    expect(modalText).not.toContain('hostDeviceId')
    expect(modalText).not.toContain('NS2')
    expect(modalText).not.toContain('Layer 0')
  })

  it('StarhiveOnboardingCards 缺 API Key 时唤起密钥补填向导，不直接导入失败', async () => {
    const applyAgentConfigImport = vi.fn().mockResolvedValue({ ok: true })
    const api = {
      getAgentConfig: vi.fn().mockResolvedValue({
        config: {
          rev: 4,
          model: { baseUrl: '', keySecret: { secretId: 'model.apiKey' } },
          providers: [],
          engineAuth: {},
          instructions: { text: '' },
          skills: [],
          skillSources: [],
          mcp: [],
          agents: [],
          deviceOverrides: {},
        },
      }),
      scanAgentConfigImport: vi.fn().mockResolvedValue({
        scanId: 'scan-secret-1',
        model: {
          name: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          needsSecret: true,
        },
        skills: [],
        mcp: [],
        agents: [],
        plugins: [],
        hooks: [],
      }),
      applyAgentConfigImport,
    } as unknown as ApiClient
    const onToast = vi.fn()
    const devices: DeviceSummary[] = [
      makeDevice({
        deviceId: 'root-node',
        hostname: 'MyMac',
        status: 'online',
        engines: {
          claude: { status: 'missing' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
        },
      }),
    ]

    render(
      <StarhiveOnboardingCards
        api={api}
        botsApi={{} as BotsApi}
        rootDeviceId="root-node"
        devices={devices}
        projects={[]}
        dismissed={false}
        canWrite={true}
        onToast={onToast}
      />,
    )

    fireEvent.click(screen.getByTestId('onboarding-import-local-config'))
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('检测到本机配置缺少 API Key，请补填后完成导入')
    })
    expect(applyAgentConfigImport).not.toHaveBeenCalled()
    expect(await screen.findByPlaceholderText('粘贴密钥')).toBeTruthy()
  })

  it('BotRightCanvasOverview hosts unified readiness flow, auto-collapses when ready and recalls from header', async () => {
    window.localStorage.clear()
    const applyAgentConfigImport = vi.fn().mockResolvedValue({ ok: true })
    const api = {
      bots: {
        submitSshCredential: vi.fn(),
        probeOnboardingNode: vi.fn(),
        deployOnboardingNode: vi.fn(),
        discoverOnboardingProjects: vi.fn(),
        incubateOnboardingBots: vi.fn(),
      },
      getAgentConfig: vi.fn().mockResolvedValue({ config: { rev: 2 } }),
      scanAgentConfigImport: vi.fn().mockResolvedValue({
        scanId: 'scan-r1',
        model: { defaultProvider: 'anthropic' },
        skills: [],
        mcp: [],
        agents: [],
      }),
      applyAgentConfigImport,
    } as unknown as ApiClient
    const starhiveBot: BotDefinition = {
      id: 'bot:starhive',
      kind: 'starhive',
      name: 'Starhive',
      avatar: '✦',
      description: '',
      personaPrompt: '',
      hostDeviceId: 'root-node',
      scope: { mode: 'cluster' },
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1,
      updatedAt: 1,
    }
    const coldDevice = makeDevice({
      deviceId: 'root-node',
      hostname: 'Root',
      status: 'online',
      tools: { claude: false, codex: false },
    })
    const onToast = vi.fn()

    const { rerender } = render(
      <BotRightCanvasOverview
        bot={starhiveBot}
        allBots={[starhiveBot]}
        devices={[coldDevice]}
        scopedProjects={[]}
        allProjects={[]}
        taskCount={0}
        attentionCount={0}
        enabledCronsCount={0}
        flowCount={0}
        canWrite={true}
        onboarding={{ api }}
        onToast={onToast}
        onOpenCrons={vi.fn()}
        onOpenScope={vi.fn()}
      />,
    )

    expect(screen.getByTestId('starhive-onboarding-card')).toBeInTheDocument()
    expect(screen.getByTestId('onboarding-step-device')).toHaveClass('done')
    expect(screen.getByTestId('onboarding-step-project')).not.toHaveClass('done')
    expect(screen.getByTestId('onboarding-step-engine')).not.toHaveClass('done')

    fireEvent.click(screen.getByTestId('onboarding-import-local-config'))
    await waitFor(() => expect(applyAgentConfigImport).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId('onboarding-dismiss-btn'))
    expect(screen.queryByTestId('starhive-onboarding-card')).toBeNull()
    expect(screen.getByTestId('overview-onboarding-recall')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('overview-open-ssh-btn'))
    expect(screen.getByTestId('starhive-onboarding-card')).toBeInTheDocument()
    expect(screen.getByTestId('ssh-onboarding-panel')).toBeInTheDocument()

    window.localStorage.clear()
    const readyDevice = makeDevice({
      deviceId: 'root-node',
      hostname: 'Root',
      status: 'online',
      tools: { claude: true, codex: false },
    })
    rerender(
      <BotRightCanvasOverview
        key="ready"
        bot={starhiveBot}
        allBots={[starhiveBot]}
        devices={[readyDevice]}
        scopedProjects={[{ deviceId: 'root-node', path: '/srv/app', addedAt: '2026-01-01T00:00:00Z' }]}
        allProjects={[{ deviceId: 'root-node', path: '/srv/app', addedAt: '2026-01-01T00:00:00Z' }]}
        taskCount={0}
        attentionCount={0}
        enabledCronsCount={0}
        flowCount={0}
        canWrite={true}
        onboarding={{ api }}
        onToast={onToast}
        onOpenCrons={vi.fn()}
        onOpenScope={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('starhive-onboarding-card')).toBeNull()
    expect(screen.getByTestId('overview-reopen-onboarding-btn')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('overview-reopen-onboarding-btn'))
    expect(screen.getByTestId('starhive-onboarding-card')).toBeInTheDocument()
  })

  it('AddDeviceWizardModal switches between SSH onboarding and pairing/member-bundle tabs', async () => {
    const api = {
      bots: {
        submitSshCredential: vi.fn(),
        probeOnboardingNode: vi.fn(),
        deployOnboardingNode: vi.fn(),
      },
      getWorkspaceStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws_demo',
        deviceId: 'root-node',
        role: 'root',
        isRoot: true,
        canWrite: true,
        configEpoch: 1,
        pendingRequests: [],
        members: [],
        revokedCount: 0,
      }),
    } as unknown as ApiClient

    render(
      <AddDeviceWizardModal
        api={api}
        canWrite={true}
        workspaceCanWrite={true}
        now={Date.now()}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByTestId('add-device-ssh-panel')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('add-device-tab-pairing'))
    expect(screen.getByTestId('add-device-pairing-panel')).toBeInTheDocument()
    expect(await screen.findByText(/export-member/)).toBeInTheDocument()
  })
})
