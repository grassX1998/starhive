/**
 * v3 roadmap seed (docs/design/v3-shell/DESIGN.md §4.2).
 *
 * The ToDo surface is the single decision plane; roadmap is one subject group
 * inside it. These 20 real rows are seeded idempotently by `dedupKey` at plugin
 * apply time:
 *   - 14 `proposed` decisions (12 P1 candidates + 2 discussion items),
 *   - 1 `deferred` item (terminal-view restoration design),
 *   - 5 read-only delivered facts (`delivered=true`, never decided).
 *
 * Every row belongs to the one real Scenario `scn_starhive_dev` ("starhive 开发").
 * No row carries a `flowRef`: there is no real Flow association yet, and the UI
 * must show "未关联 Flow" instead of inventing one.
 *
 * @module @starhive/control/todo/seed
 */
import type { TodoStatus } from '@starhive/contracts'

export interface RoadmapSeedInput {
  readonly dedupKey: string
  readonly subject: string
  readonly title: string
  readonly body: string
  readonly status: TodoStatus
  readonly scenarioId: string
  readonly flowRef?: string
  /** Delivery fact for the read-only "已交付" segment. */
  readonly delivered?: boolean
  readonly proposedAt: string
}

/** Stable timestamp so re-seeding never reorders or rewrites rows. */
const SEEDED_AT = '2026-10-30T00:00:00.000Z'
const SCENARIO = 'scn_starhive_dev'

function row(
  index: number,
  subject: string,
  title: string,
  status: TodoStatus = 'proposed',
  delivered = false,
): RoadmapSeedInput {
  return {
    dedupKey: `roadmap:2026-10-30:${index}`,
    subject,
    title,
    body: title,
    status,
    scenarioId: SCENARIO,
    proposedAt: SEEDED_AT,
    ...(delivered ? { delivered: true } : {}),
  }
}

const P1_TITLES = [
  'review LLM 输出源接线',
  'memory LLM 提取',
  'vault low 模式 node env 注入',
  'vault-broker 独立进程',
  'tty sessions 节点绑定上报',
  '浏览器 WS 推送替代轮询',
  'transport 游标持久化',
  'flowRun principal+Grant 收紧',
  '完整 cron 库',
  '冲突键跨 supersede 治理',
  'D5 域登记元规则',
  'node-core close drain',
] as const

const DISCUSSION_TITLES = ['v3 页面重设计（本原型）', 'Scenario·Flow·Device 三视图设计'] as const

const DELIVERED_TITLES = [
  'M0 基座',
  'M1 单机指挥闭环',
  'M2 待办与场景',
  'M3 跨机与 Flow',
  'M4 Review·Memory·Vault',
] as const

/** 20-row v3 roadmap seed, in the documented list order. */
export const ROADMAP_SEEDS: readonly RoadmapSeedInput[] = [
  ...P1_TITLES.map((title, index) => row(index + 1, 'P1 待办', title)),
  ...DISCUSSION_TITLES.map((title, index) => row(P1_TITLES.length + index + 1, '讨论中', title)),
  row(P1_TITLES.length + DISCUSSION_TITLES.length + 1, 'P1 / 已暂缓', '终端视图（下区 web-term）恢复设计', 'deferred'),
  ...DELIVERED_TITLES.map((title, index) =>
    row(
      P1_TITLES.length + DISCUSSION_TITLES.length + 2 + index,
      'succeeded / 已交付',
      title,
      'accepted',
      true,
    ),
  ),
]

/** Sanity guard: the design baseline is exactly 20 roadmap rows. */
export const ROADMAP_SEED_COUNT = ROADMAP_SEEDS.length
