import { describe, expect, it } from 'vitest'
import {
  notEvaluableReviewResult,
  reviewConfigSchema,
  reviewResultSchema,
  reviewTargetKey,
} from './review.js'

const AGENT = 'agt_expert'
const DEVICE = 'dev_control'
const PROJECT = 'prj_starhive'

function config(overrides: Record<string, unknown> = {}) {
  return {
    targets: [{ kind: 'project', projectId: PROJECT }],
    expertAgentDefId: AGENT,
    expertDeviceId: DEVICE,
    evidenceSources: ['logs:/var/log/starhive', 'res_metrics'],
    schedule: { kind: 'interval', intervalMs: 86_400_000, catchUp: 'skip' },
    ...overrides,
  }
}

describe('reviewConfigSchema', () => {
  it('accepts project and repo targets and reuses the flow trigger schema', () => {
    const parsed = reviewConfigSchema.parse(
      config({
        name: 'weekly',
        targets: [
          { kind: 'project', projectId: PROJECT },
          { kind: 'repo', repoPath: '/srv/repos/starhive' },
        ],
      }),
    )
    expect(parsed.targets).toHaveLength(2)
    expect(parsed.schedule.kind).toBe('interval')
    expect(parsed.targets.map(reviewTargetKey)).toEqual([
      `project:${PROJECT}`,
      'repo:/srv/repos/starhive',
    ])
  })

  it('rejects an empty target list and malformed ids', () => {
    expect(reviewConfigSchema.safeParse(config({ targets: [] })).success).toBe(false)
    expect(
      reviewConfigSchema.safeParse(config({ expertAgentDefId: 'not-an-agent' })).success,
    ).toBe(false)
    expect(
      reviewConfigSchema.safeParse(config({ expertDeviceId: 'not-a-device' })).success,
    ).toBe(false)
  })

  it('rejects a schedule that violates flow trigger rules', () => {
    expect(
      reviewConfigSchema.safeParse(config({ schedule: { kind: 'cron', catchUp: 'skip' } }))
        .success,
    ).toBe(false)
  })
})

describe('reviewResultSchema superRefine', () => {
  it('accepts an evidence-backed verdict', () => {
    const parsed = reviewResultSchema.parse({
      evidenceSufficient: true,
      findings: [
        { title: 'missing metrics', severity: 'medium', evidenceRefs: ['art_metrics'] },
      ],
      evidenceRefs: ['art_metrics'],
      conclusion: '可评估',
    })
    expect(parsed.conclusion).toBe('可评估')
  })

  it('accepts the insufficient-evidence side only with 不可评估', () => {
    const parsed = reviewResultSchema.parse({
      evidenceSufficient: false,
      findings: [],
      evidenceRefs: [],
      conclusion: '不可评估',
    })
    expect(parsed.evidenceSufficient).toBe(false)
  })

  it('rejects evidenceSufficient=false with an evaluable conclusion', () => {
    const result = reviewResultSchema.safeParse({
      evidenceSufficient: false,
      findings: [],
      evidenceRefs: [],
      conclusion: '可评估',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.join('.') === 'conclusion')).toBe(
        true,
      )
    }
  })

  it('rejects unknown fields and unknown conclusions', () => {
    expect(
      reviewResultSchema.safeParse({
        evidenceSufficient: true,
        findings: [],
        evidenceRefs: [],
        conclusion: '健康',
      }).success,
    ).toBe(false)
    expect(
      reviewResultSchema.safeParse({
        evidenceSufficient: true,
        findings: [],
        evidenceRefs: [],
        conclusion: '可评估',
        extra: true,
      }).success,
    ).toBe(false)
  })

  it('offers a conservative non-evaluable fallback', () => {
    expect(notEvaluableReviewResult()).toEqual({
      evidenceSufficient: false,
      findings: [],
      evidenceRefs: [],
      conclusion: '不可评估',
    })
  })
})
