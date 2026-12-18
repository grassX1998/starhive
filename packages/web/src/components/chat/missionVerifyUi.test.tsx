// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MISSION_VERIFY_STAGE_ID,
  type MissionGetResponse,
  type MissionStage,
  type MissionVerifyResult,
} from '@starhive/protocol'

import { MissionBoard } from './MissionBoard'
import { MissionCompletionBanner } from './MissionCompletionBanner'

afterEach(cleanup)

const NOW = '2026-12-17T10:00:00.000Z'
const PROJECT_PATH = '/workspace/starhive'

function makeStage(
  id: string,
  title: string,
  dependsOn: string[] = [],
  overrides: Partial<MissionStage> = {},
): MissionStage {
  return {
    id,
    title,
    prompt: `目标：完成 ${title}`,
    projectPath: PROJECT_PATH,
    dependsOn,
    status: 'merged',
    advanceOn: 'pr_merged',
    failureCount: 0,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeBoardData(
  stages: MissionStage[],
  overrides?: Partial<MissionGetResponse['ledger']>,
): MissionGetResponse {
  return {
    chatId: 'mission-verify-ui',
    title: 'Mission 自动测试验收展示',
    projectPath: PROJECT_PATH,
    ledger: {
      schemaVersion: 1,
      goal: '验证测试验收节点、结构化缺陷抽屉与完成横幅展示。',
      phase: 'completed',
      milestones: [],
      stages,
      budget: {
        maxAutoTurns: 8,
        autoTurnsUsed: 0,
        maxChildTasks: 10,
        childTasksCreated: stages.length,
        autoAdvanceEnabled: true,
      },
      updatedAt: NOW,
      ...overrides,
    },
    progress: {
      phase: overrides?.phase ?? 'completed',
      doneMilestones: 0,
      totalMilestones: 0,
      doneStages: stages.filter(s => s.status === 'merged' || s.status === 'completed').length,
      totalStages: stages.length,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
      failedStages: stages.filter(s => s.status === 'failed').length,
    },
  }
}

describe('Mission verification UI (stage node, drawer verdict & completion banner)', () => {
  it('renders verify stage tag, L3 tier badge, FAIL verdict and sorted P0/P1/P2 findings in drawer', () => {
    const verifyResult: MissionVerifyResult = {
      verdict: 'fail',
      tier: 'L3',
      summary: '端到端验收发现 1 项 P0、1 项 P1 与 1 项 P2 建议',
      checks: [
        { name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'all passed' },
        {
          name: 'Playwright E2E',
          command: 'node scripts/verify-mission-acceptance.mjs',
          status: 'fail',
          evidence: 'AssertionError: drawer badge missing',
        },
      ],
      findings: [
        { severity: 'P2', title: '按钮间距建议微调', detail: '窄屏下建议略微增大间距。' },
        {
          severity: 'P0',
          title: '未校验 Fail-Closed 门禁',
          detail: '缺少 checks pass 证据时被误判通过。',
          file: 'packages/broker/src/mission/verifyVerdict.ts',
        },
        {
          severity: 'P1',
          title: '抽屉未渲染缺陷清单',
          detail: 'verifyResult.findings 未在右侧抽屉展示。',
          file: 'packages/web/src/components/chat/MissionStageDrawer.tsx',
        },
      ],
      reportPath: '/tmp/verify-report.md',
    }

    const stages = [
      makeStage('s1', '实施阶段 1', [], {
        artifacts: { prNumber: 396, prState: 'MERGED', prUrl: 'https://github.com/org/repo/pull/396' },
      }),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动测试与方案验收', ['s1'], {
        kind: 'verify',
        status: 'failed',
        advanceOn: 'completed',
        errorReason: '验收未通过 [L3]：存在阻断性缺陷 P0=1/P1=1',
        artifacts: { verifyResult },
      }),
    ]

    render(
      <MissionBoard
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-verify-ui"
        initialData={makeBoardData(stages, { phase: 'paused', pausedReason: '验收未通过' })}
      />,
    )

    expect(screen.getByTestId(`mission-stage-verify-tag-${MISSION_VERIFY_STAGE_ID}`).textContent).toBe(
      '测试验收',
    )
    expect(screen.getByTestId(`mission-stage-verify-tier-${MISSION_VERIFY_STAGE_ID}`).textContent).toBe(
      'L3',
    )
    expect(
      screen.getByTestId(`mission-stage-verify-verdict-${MISSION_VERIFY_STAGE_ID}`).textContent,
    ).toBe('FAIL')

    // 失败节点默认聚焦，右侧抽屉应展示完整 checks 与按 P0 -> P1 -> P2 排序的 findings
    expect(screen.getByTestId('mission-drawer-verify-result')).toBeTruthy()
    expect(screen.getByTestId('mission-drawer-verify-checks').textContent).toContain('pnpm verify')
    expect(screen.getByTestId('mission-drawer-verify-checks').textContent).toContain(
      'AssertionError: drawer badge missing',
    )

    const findingItems = Array.from(
      screen.getByTestId('mission-drawer-verify-findings').querySelectorAll('li'),
    )
    expect(findingItems.map(el => el.getAttribute('data-severity'))).toEqual(['P0', 'P1', 'P2'])
    expect(findingItems[0]?.textContent).toContain('未校验 Fail-Closed 门禁')
  })

  it('renders PASS badge on verify node and verified-pass summary with P2 note in completion banner', () => {
    const stages = [
      makeStage('s1', 'PR 1 · 自动归档', [], {
        artifacts: { prNumber: 394, prState: 'MERGED', prUrl: 'https://github.com/org/repo/pull/394' },
      }),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动测试与方案验收', ['s1'], {
        kind: 'verify',
        status: 'completed',
        advanceOn: 'completed',
        artifacts: {
          verifyResult: {
            verdict: 'pass',
            tier: 'L2',
            summary: '构建、单测与契约核验全部通过',
            checks: [{ name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'ok' }],
            findings: [{ severity: 'P2', title: '可补充注释', detail: '非阻断建议。' }],
          },
        },
      }),
    ]

    const onAcceptArchive = vi.fn()
    render(
      <MissionBoard
        connection={null}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-1"
        chatId="mission-verify-ui"
        initialData={makeBoardData(stages)}
        onArchiveMission={onAcceptArchive}
      />,
    )

    expect(
      screen.getByTestId(`mission-stage-verify-verdict-${MISSION_VERIFY_STAGE_ID}`).textContent,
    ).toBe('PASS')
    const banner = screen.getByTestId('mission-completion-banner')
    expect(banner.textContent).toContain('已完成 · 验收通过')
    expect(screen.getByTestId('mission-completion-verify-badge').textContent).toBe('L2 PASS')
    expect(banner.textContent).toContain('构建、单测与契约核验全部通过')
    expect(banner.textContent).toContain('含 1 条 P2 非阻断建议')
    expect(banner.textContent).toContain('#394 已合并')

    fireEvent.click(screen.getByTestId(`mission-stage-${MISSION_VERIFY_STAGE_ID}`))
    expect(screen.getByTestId('mission-drawer-verify-verdict').textContent).toBe('PASS')
  })

  it('renders skipped-verification summary when verificationPolicy.mode === skip', () => {
    const stages = [
      makeStage('s1', '更新文档', [], {
        artifacts: { prNumber: 410, prState: 'MERGED' },
      }),
    ]
    render(
      <MissionCompletionBanner
        stages={stages}
        verificationPolicy={{ mode: 'skip', skipReason: '纯文档拼写修订' }}
      />,
    )
    const banner = screen.getByTestId('mission-completion-banner')
    expect(banner.textContent).toContain('已完成 · 豁免验收')
    expect(screen.getByTestId('mission-completion-verify-badge').textContent).toBe('豁免验收')
    expect(banner.textContent).toContain('纯文档拼写修订')
    expect(banner.textContent).toContain('#410 已合并')
  })
})
