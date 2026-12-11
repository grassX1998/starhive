import {
  DEFAULT_FLOW_ATTENTION_GATE,
  type DeviceSummary,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { BotsApi } from '../../api/bots'
import { makeDevice } from '../../test/fixtures'
import { FlowDraftCard } from './FlowDraftCard'
import { FlowPanel } from './FlowPanel'
import { StarhiveOnboardingCards } from './OnboardingCards'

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
})
