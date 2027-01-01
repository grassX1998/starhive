// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MISSION_VERIFY_STAGE_ID,
  type MissionAcceptanceCriterion,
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
          command: 'pnpm --filter @starhive/web verify:ui',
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

  it('renders RTM PASS matrix with optional waiver, completion RTM badge and ownerStageId navigation', () => {
    const acceptanceCriteria: MissionAcceptanceCriterion[] = [
      {
        id: 'AC-1',
        summary: '协议与静态认领校验完整生效',
        ownerStageId: 's1',
        verifyKind: 'unit',
        mandatory: true,
      },
      {
        id: 'AC-2',
        summary: '终态 0-Token RTM 门禁与可达性审计生效',
        ownerStageId: 's2',
        verifyKind: 'cutover',
        mandatory: true,
      },
      {
        id: 'AC-3',
        summary: 'Web UI 展示 RTM 矩阵并通过浏览器 E2E',
        ownerStageId: 's3',
        verifyKind: 'ui_e2e',
        mandatory: true,
      },
      {
        id: 'AC-4',
        summary: '可选增强：导出 Markdown 摘要',
        ownerStageId: 's3',
        verifyKind: 'runtime_e2e',
        mandatory: false,
      },
    ]

    const stages = [
      makeStage('s1', 'Stage 1 · 协议层', []),
      makeStage('s2', 'Stage 2 · 验收门禁', ['s1']),
      makeStage('s3', 'Stage 3 · Web UI', ['s1']),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动测试与方案验收', ['s2', 's3'], {
        kind: 'verify',
        status: 'completed',
        advanceOn: 'completed',
        artifacts: {
          verifyResult: {
            verdict: 'pass',
            tier: 'L3',
            summary: '全量单测、可达性审计与浏览器 E2E 全部通过',
            checks: [{ name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'ok' }],
            findings: [],
            criteriaResults: [
              { id: 'AC-1', status: 'met', evidence: 'missionRtm.test.ts 12/12 passed' },
              { id: 'AC-2', status: 'met', evidence: 'rg non-test refs verified' },
              { id: 'AC-3', status: 'met', evidence: 'Playwright E2E 2/2 passed' },
              {
                id: 'AC-4',
                status: 'waived',
                waiveReason: '可选增强项延后至 Phase 2 实现',
              },
            ],
          },
        },
      }),
    ]

    render(
      <MissionBoard
        connection={null}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-1"
        chatId="mission-rtm-pass"
        initialData={makeBoardData(stages, { acceptanceCriteria })}
      />,
    )

    expect(screen.getByTestId('mission-completion-verify-badge').textContent).toBe('L3 PASS')
    expect(screen.getByTestId('mission-completion-rtm-badge').textContent).toBe('RTM 3/4 · 1 豁免')

    // 切换至终态验收阶段查看 RTM 矩阵
    fireEvent.click(screen.getByTestId(`mission-stage-${MISSION_VERIFY_STAGE_ID}`))
    const rtmBlock = screen.getByTestId('mission-drawer-verify-rtm')
    expect(screen.getByTestId('mission-drawer-verify-rtm-summary').textContent).toBe(
      '通过 3 · 未满足 0 · 豁免 1',
    )
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-1').textContent).toBe('MET')
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-4').textContent).toBe('WAIVED')
    expect(rtmBlock.textContent).toContain('missionRtm.test.ts 12/12 passed')
    expect(rtmBlock.textContent).toContain('豁免理由：可选增强项延后至 Phase 2 实现')
    expect(screen.queryByTestId('mission-drawer-verify-rtm-mandatory-warn-AC-4')).toBeNull()

    // 点击 ownerStageId 跳转至 s1 实施阶段并展示本阶段认领的 AC
    fireEvent.click(screen.getByTestId('mission-drawer-verify-rtm-owner-AC-1'))
    expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-stage-id')).toBe('s1')
    const stageAcs = screen.getByTestId('mission-drawer-stage-acs')
    expect(stageAcs.textContent).toContain('AC-1')
    expect(stageAcs.textContent).toContain('协议与静态认领校验完整生效')
    expect(stageAcs.textContent).not.toContain('AC-2')
  })

  it('renders full-met RTM badge (RTM 2/2) when all criteria are met without waivers', () => {
    const acceptanceCriteria: MissionAcceptanceCriterion[] = [
      { id: 'AC-1', summary: '核心逻辑单测通过', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      { id: 'AC-2', summary: 'UI 交互验证通过', ownerStageId: 's1', verifyKind: 'ui_e2e', mandatory: true },
    ]
    const stages = [
      makeStage('s1', 'Stage 1', []),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动验收', ['s1'], {
        kind: 'verify',
        status: 'completed',
        advanceOn: 'completed',
        artifacts: {
          verifyResult: {
            verdict: 'pass',
            tier: 'L2',
            summary: '全部通过',
            checks: [{ name: 'pnpm verify', status: 'pass' }],
            findings: [],
            criteriaResults: [
              { id: 'AC-1', status: 'met' },
              { id: 'AC-2', status: 'met' },
            ],
          },
        },
      }),
    ]

    render(
      <MissionCompletionBanner stages={stages} acceptanceCriteria={acceptanceCriteria} />,
    )
    expect(screen.getByTestId('mission-completion-rtm-badge').textContent).toBe('RTM 2/2')
  })

  it('renders RTM FAIL with unmet, missing and mandatory-waived violation warning', () => {
    const acceptanceCriteria: MissionAcceptanceCriterion[] = [
      { id: 'AC-1', summary: '协议校验通过', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      { id: 'AC-2', summary: '非测试主入口可达性接通', ownerStageId: 's2', verifyKind: 'cutover', mandatory: true },
      { id: 'AC-3', summary: 'Playwright 浏览器实测通过', ownerStageId: 's2', verifyKind: 'ui_e2e', mandatory: true },
      { id: 'AC-4', summary: '遗漏覆盖项检测', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
    ]
    const stages = [
      makeStage('s1', 'Stage 1', []),
      makeStage('s2', 'Stage 2', ['s1']),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动测试与方案验收', ['s2'], {
        kind: 'verify',
        status: 'failed',
        advanceOn: 'completed',
        errorReason: 'RTM 门禁未通过：AC-2 未满足、AC-3 必达项禁止自动豁免、AC-4 缺失',
        artifacts: {
          verifyResult: {
            verdict: 'fail',
            tier: 'L3',
            summary: 'RTM 门禁拦截：存在未满足与必达项违规豁免',
            checks: [{ name: 'pnpm verify', status: 'pass' }],
            findings: [
              {
                severity: 'P0',
                title: 'AC-2 未接通生产主入口',
                detail: '新增模块仅被单测引用',
              },
            ],
            criteriaResults: [
              { id: 'AC-1', status: 'met', evidence: 'unit tests passed' },
              { id: 'AC-2', status: 'unmet', evidence: 'rg 非测试引用为 0' },
              {
                id: 'AC-3',
                status: 'waived',
                waiveReason: '环境未安装浏览器，尝试跳过',
              },
            ],
          },
        },
      }),
    ]

    render(
      <MissionBoard
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-rtm-fail"
        initialData={makeBoardData(stages, {
          phase: 'paused',
          pausedReason: '终态验收未通过',
          acceptanceCriteria,
        })}
      />,
    )

    expect(screen.getByTestId('mission-drawer-verify-verdict').textContent).toBe('FAIL')
    expect(screen.getByTestId('mission-drawer-verify-rtm-summary').textContent).toBe(
      '通过 1 · 未满足 1 · 豁免 1 · 缺失 1',
    )
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-1').textContent).toBe('MET')
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-2').textContent).toBe('UNMET')
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-3').textContent).toBe('WAIVED')
    expect(screen.getByTestId('mission-drawer-verify-rtm-status-AC-4').textContent).toBe('MISSING')
    expect(
      screen.getByTestId('mission-drawer-verify-rtm-mandatory-warn-AC-3').textContent,
    ).toContain('必达项禁自动豁免')
  })

  it('sorts and renders P0/P1/P2/P3/info findings in drawer and summarizes P3/info non-blocking notes in completion banner', () => {
    const stages = [
      makeStage('s1', 'Stage 1', [], { artifacts: { prNumber: 520, prState: 'MERGED' } }),
      makeStage(MISSION_VERIFY_STAGE_ID, '自动测试与方案验收', ['s1'], {
        kind: 'verify',
        status: 'completed',
        advanceOn: 'completed',
        artifacts: {
          verifyResult: {
            verdict: 'pass',
            tier: 'L2',
            summary: '全量通过，含多级非阻断建议',
            checks: [{ name: 'pnpm verify', status: 'pass', evidence: 'ok' }],
            findings: [
              { severity: 'info', title: '运行耗时', detail: '单测总耗时 9s' },
              { severity: 'P3', title: '微调注释', detail: '可选优化注释表述' },
              { severity: 'P2', title: '抽离公共常量', detail: '建议后续抽离' },
            ],
          },
        },
      }),
    ]

    render(
      <MissionBoard
        connection={null}
        connectionOpen={true}
        deviceOnline={true}
        deviceId="dev-1"
        chatId="mission-verify-p3-info"
        initialData={makeBoardData(stages)}
      />,
    )

    const banner = screen.getByTestId('mission-completion-banner')
    expect(banner.textContent).toContain('含 3 条非阻断建议：P2=1 · P3=1 · info=1')

    fireEvent.click(screen.getByTestId(`mission-stage-${MISSION_VERIFY_STAGE_ID}`))
    const counts = screen.getByTestId('mission-drawer-verify-findings-counts')
    expect(counts.textContent).toBe('P0=0 · P1=0 · P2=1 · P3=1 · info=1')
    const items = Array.from(
      screen.getByTestId('mission-drawer-verify-findings').querySelectorAll('li'),
    )
    expect(items.map(el => el.getAttribute('data-severity'))).toEqual(['P2', 'P3', 'info'])

    // 同时覆盖包含全 5 级（P0/P1/P2/P3/info）的倒序输入排序
    cleanup()
    const failStages = [
      makeStage('s1', 'Stage 1', []),
      makeStage(MISSION_VERIFY_STAGE_ID, '验收', ['s1'], {
        kind: 'verify',
        status: 'failed',
        advanceOn: 'completed',
        artifacts: {
          verifyResult: {
            verdict: 'fail',
            tier: 'L3',
            summary: '覆盖 5 级排序',
            checks: [{ name: 'test', status: 'fail' }],
            findings: [
              { severity: 'info', title: 'i', detail: 'd' },
              { severity: 'P3', title: 'p3', detail: 'd' },
              { severity: 'P1', title: 'p1', detail: 'd' },
              { severity: 'P2', title: 'p2', detail: 'd' },
              { severity: 'P0', title: 'p0', detail: 'd' },
            ],
          },
        },
      }),
    ]
    render(
      <MissionBoard
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-verify-5-levels"
        initialData={makeBoardData(failStages, { phase: 'paused' })}
      />,
    )
    const allFive = Array.from(
      screen.getByTestId('mission-drawer-verify-findings').querySelectorAll('li'),
    )
    expect(allFive.map(el => el.getAttribute('data-severity'))).toEqual(['P0', 'P1', 'P2', 'P3', 'info'])
    expect(screen.getByTestId('mission-drawer-verify-findings-counts').textContent).toBe(
      'P0=1 · P1=1 · P2=1 · P3=1 · info=1',
    )
  })
})
