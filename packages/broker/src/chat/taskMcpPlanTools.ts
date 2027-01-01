import {
  MISSION_AC_VERIFY_KINDS,
  MISSION_STAGE_KINDS,
  MISSION_STAGE_WORKSPACE_TARGETS,
} from '@starhive/protocol'

const TIME_GATE_SCHEMA = {
  type: 'object',
  description: '时间门禁配置（kind="time_gate" 必填；notBefore 与 allowedWindow 至少提供其一）',
  properties: {
    notBefore: { type: 'string', description: '不早于指定 ISO 时间戳放行' },
    allowedWindow: {
      type: 'object',
      required: ['startHour', 'endHour'],
      properties: {
        startHour: { type: 'number', description: '允许开始小时（0..23）' },
        endHour: { type: 'number', description: '允许结束小时（0..23，支持跨午夜）' },
        timezone: { type: 'string', description: 'IANA 时区名称（默认 UTC）' },
        daysOfWeek: {
          type: 'array',
          items: { type: 'number' },
          description: '允许星期几列表（0=周日..6=周六）',
        },
      },
      additionalProperties: false,
    },
    reason: { type: 'string', description: '等待说明（≤300字）' },
  },
  additionalProperties: false,
} as const

const COMPACT_TIME_GATE_SCHEMA = {
  type: 'object',
  properties: {
    notBefore: { type: 'string' },
    allowedWindow: {
      type: 'object',
      required: ['startHour', 'endHour'],
      properties: {
        startHour: { type: 'number' },
        endHour: { type: 'number' },
        timezone: { type: 'string' },
        daysOfWeek: { type: 'array', items: { type: 'number' } },
      },
      additionalProperties: false,
    },
    reason: { type: 'string' },
  },
  additionalProperties: false,
} as const

const ACCEPTANCE_CRITERIA_SCHEMA = {
  type: 'array',
  description:
    '可选需求追踪矩阵（RTM，1..50 项；≥3 个实施阶段建议填写），建单/改图强制认领校验并在 __verify__ 启用 Fail-Closed 门禁。',
  items: {
    type: 'object',
    required: ['id', 'summary', 'ownerStageId', 'verifyKind'],
    properties: {
      id: { type: 'string', description: '验收条目 ID（如 AC-1）' },
      summary: { type: 'string', description: '可验证验收标准描述（≤500字）' },
      ownerStageId: { type: 'string', description: '认领该项的非 verify 实施阶段 ID' },
      verifyKind: { type: 'string', enum: [...MISSION_AC_VERIFY_KINDS], description: '验收手段分类' },
      mandatory: { type: 'boolean', description: '是否必达（默认 true；mandatory=true 禁自动豁免）' },
    },
    additionalProperties: false,
  },
} as const

const COMPACT_ACCEPTANCE_CRITERIA_SCHEMA = {
  type: 'array',
  description: '可选需求追踪矩阵（字段同 propose_mission.acceptanceCriteria）',
  items: {
    type: 'object',
    required: ['id', 'summary', 'ownerStageId', 'verifyKind'],
    properties: {
      id: { type: 'string' },
      summary: { type: 'string' },
      ownerStageId: { type: 'string' },
      verifyKind: { type: 'string', enum: [...MISSION_AC_VERIFY_KINDS] },
      mandatory: { type: 'boolean' },
    },
    additionalProperties: false,
  },
} as const

const MISSION_STAGE_ITEM_SCHEMA = {
  type: 'object',
  required: ['id', 'title'],
  properties: {
    id: { type: 'string' },
    kind: {
      type: 'string',
      enum: [...MISSION_STAGE_KINDS],
      description: 'execute（默认）| verify（终态只读验收）| time_gate（时间门禁）',
    },
    title: { type: 'string' },
    description: { type: 'string', description: '阶段目标说明（≤300字）' },
    prompt: { type: 'string', description: '非 time_gate 阶段必填' },
    workspaceTarget: {
      type: 'string',
      enum: [...MISSION_STAGE_WORKSPACE_TARGETS],
      description: 'project（默认，必填 projectPath）| device_workspace | bot_ui（后两者禁传 projectPath）',
    },
    projectPath: { type: 'string', description: '目标项目路径（workspaceTarget 为 project/缺省时必填）' },
    dependsOn: { type: 'array', items: { type: 'string' } },
    allowParallelRoot: { type: 'boolean', description: '允许非首阶段作为无依赖并行根阶段' },
    advanceOn: {
      type: 'string',
      enum: ['pr_merged', 'completed'],
      description:
        'pr_merged（git-remote worktree PR 阶段强制）| completed（仅 verify/time_gate/non-git/git-local/inplace/跨工作区允许）',
    },
    timeGate: TIME_GATE_SCHEMA,
    deliveryOverride: { type: 'object' },
    baseRef: { type: 'string' },
    branch: { type: 'string' },
    engine: { type: 'string' },
    model: { type: 'string' },
    workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
    deviceId: { type: 'string' },
  },
} as const

const COMPACT_STAGE_ITEM_SCHEMA = {
  type: 'object',
  required: ['id', 'title'],
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: [...MISSION_STAGE_KINDS] },
    title: { type: 'string' },
    description: { type: 'string' },
    prompt: { type: 'string' },
    workspaceTarget: { type: 'string', enum: [...MISSION_STAGE_WORKSPACE_TARGETS] },
    projectPath: { type: 'string' },
    dependsOn: { type: 'array', items: { type: 'string' } },
    allowParallelRoot: { type: 'boolean' },
    advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
    timeGate: COMPACT_TIME_GATE_SCHEMA,
    deliveryOverride: { type: 'object' },
    baseRef: { type: 'string' },
    branch: { type: 'string' },
    engine: { type: 'string' },
    model: { type: 'string' },
    workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
    deviceId: { type: 'string' },
  },
} as const

/** 仅对顶层 explore / plan Task 条件暴露的 Plan Mission 与工作区晋升 MCP 工具定义。 */
export const PLAN_MISSION_TOOLS = [
  {
    name: 'propose_mission',
    description:
      '为当前 Plan Task 提议多阶段 Mission（仅 plan 意图可用；有用户授权令牌时原子启动，否则 phase=planning 待审阅）。',
    inputSchema: {
      type: 'object',
      required: ['goal', 'stages'],
      properties: {
        goal: { type: 'string', description: '总体目标' },
        title: { type: 'string', description: '短标题（默认 goal 前 80 字）' },
        projectPath: { type: 'string', description: '主项目路径（默认当前项目）' },
        stages: {
          type: 'array',
          description: 'DAG 阶段数组（1..32 项）',
          items: MISSION_STAGE_ITEM_SCHEMA,
        },
        acceptanceCriteria: ACCEPTANCE_CRITERIA_SCHEMA,
        deliveryOverride: { type: 'object', description: 'Mission 级默认 PR 交付策略覆盖' },
        verificationPolicy: {
          type: 'object',
          description: '自动验收策略（mode="skip" 必填 skipReason，且禁用短宽限期自动归档）',
          properties: {
            mode: { type: 'string', enum: ['auto', 'skip'] },
            skipReason: { type: 'string' },
            depth: { type: 'string', enum: ['auto', 'standard', 'e2e'] },
            onFail: { type: 'string', enum: ['pause', 'auto_fix'] },
            maxFixRounds: { type: 'number' },
          },
          additionalProperties: false,
        },
        maxStageFailures: { type: 'number', description: '单阶段连续失败熔断阈值（1-2，默认 2）' },
        budget: {
          type: 'object',
          description:
            '预算护栏 {maxChildTasks（默认<=12，按阶段数与auto_fix动态放宽<=64）, maxAutoTurns<=10, autoAdvanceEnabled?, expiresAt?}',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_managed_mission',
    description: '查询当前 Plan Task 绑定的 Mission 账本、阶段进度与触发器（仅 plan 意图可用）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_mission_stages',
    description:
      '动态修订绑定 Mission 阶段拓扑（仅 plan 意图且 planning/paused 态可用；非 pending/failed 阶段原样保留；paused 态禁删/降级 mandatory AC）。',
    inputSchema: {
      type: 'object',
      required: ['stages'],
      properties: {
        missionChatId: { type: 'string', description: '目标 Mission ID（默认当前绑定 Mission）' },
        reason: { type: 'string', description: '改图原因' },
        stages: {
          type: 'array',
          description: '完整目标 DAG（1..32 项，字段同 propose_mission.stages；非 pending/failed 阶段须原样保留）',
          items: COMPACT_STAGE_ITEM_SCHEMA,
        },
        acceptanceCriteria: COMPACT_ACCEPTANCE_CRITERIA_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'control_mission',
    description:
      '受控监护绑定 Mission（仅 plan 意图可用；支持 pause / resume[paused] / skip_stage[paused] / rerun_verify / escalate；禁 start/cancel；resume/rerun_verify 支持有界扩容 maxChildTasks）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        missionChatId: { type: 'string', description: '目标 Mission ID（默认当前绑定 Mission）' },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'skip_stage', 'rerun_verify', 'escalate'],
          description: '受控动作',
        },
        reason: { type: 'string', description: '操作原因（escalate 与扩容 maxChildTasks 时必填）' },
        stageId: { type: 'string', description: 'skip_stage 必填；resume/escalate 可选' },
        retryFailedStages: { type: 'boolean', description: 'resume 时是否重试失败阶段（默认 true）' },
        maxChildTasks: {
          type: 'number',
          description:
            '仅 resume/rerun_verify 可用，单调小步扩容子任务预算上限（必填 reason，单次 ≤ +4，总上限 ≤ min(64, 动态基线+8)，超限请改用 escalate）',
        },
        recommendation: { type: 'string', description: 'escalate 附带建议方案' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'request_workspace_promotion',
    description:
      '发送工作区晋升确认卡（仅 explore/plan 意图可用；申请 inplace → worktree/copy/inplace-write，未经用户确认不修改工作区）。',
    inputSchema: {
      type: 'object',
      required: ['reason'],
      properties: {
        targetMode: {
          type: 'string',
          enum: ['worktree', 'copy', 'inplace-write'],
          description: '目标模式（缺省按项目 VCS 自动推导）',
        },
        reason: { type: 'string', description: '晋升原因' },
        baseRef: { type: 'string', description: '建议基准分支' },
        branch: { type: 'string', description: '建议新分支名' },
        suggestedMessage: { type: 'string', description: '晋升后交接说明' },
      },
      additionalProperties: false,
    },
  },
] as const

export const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(PLAN_MISSION_TOOLS.map(tool => tool.name))
