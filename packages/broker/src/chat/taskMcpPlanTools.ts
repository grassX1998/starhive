const MISSION_STAGE_ITEM_SCHEMA = {
  type: 'object',
  required: ['id', 'title', 'prompt', 'projectPath'],
  properties: {
    id: { type: 'string' },
    kind: {
      type: 'string',
      enum: ['execute', 'verify'],
      description: 'execute（默认实施）| verify（终态只读验收）',
    },
    title: { type: 'string' },
    description: { type: 'string', description: '一句话阶段目标（≤300字）' },
    prompt: { type: 'string' },
    projectPath: { type: 'string' },
    dependsOn: { type: 'array', items: { type: 'string' } },
    advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
    deliveryOverride: { type: 'object' },
    baseRef: { type: 'string' },
    branch: { type: 'string' },
    engine: { type: 'string' },
    model: { type: 'string' },
    workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
    deviceId: { type: 'string' },
  },
} as const

export const PLAN_MISSION_TOOLS = [
  {
    name: 'propose_mission',
    description:
      '为当前 Plan Task 提议多阶段 Mission（仅 plan 意图可调；有有效用户授权令牌时直接启动，否则创建 planning 草案待审）。',
    inputSchema: {
      type: 'object',
      required: ['goal', 'stages'],
      properties: {
        goal: { type: 'string', description: '编排总体目标' },
        title: { type: 'string', description: '短标题（默认取 goal 前 80 字）' },
        projectPath: { type: 'string', description: '主项目路径（默认当前项目）' },
        stages: {
          type: 'array',
          description: 'DAG 阶段数组（1..32 项）',
          items: MISSION_STAGE_ITEM_SCHEMA,
        },
        deliveryOverride: { type: 'object', description: 'Mission 级默认 PR 交付策略覆盖' },
        verificationPolicy: {
          type: 'object',
          description: '可选自动验收策略（mode="skip" 时须填非空 skipReason，且禁用短宽限期自动归档）',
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
          description: '预算护栏 {maxChildTasks<=12, maxAutoTurns<=10, autoAdvanceEnabled?, expiresAt?}',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_managed_mission',
    description: '查询当前 Plan Task 绑定的 Mission 账本、阶段进度与触发器（仅 plan 意图可调）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_mission_stages',
    description:
      '修订当前 Plan Task 绑定 Mission 的 DAG 拓扑（仅 plan 意图在 planning/paused 态可改 pending/failed 或增删未执行阶段）。',
    inputSchema: {
      type: 'object',
      required: ['stages'],
      properties: {
        missionChatId: { type: 'string', description: '目标 Mission ID（默认当前绑定 Mission）' },
        reason: { type: 'string', description: '改图原因' },
        stages: {
          type: 'array',
          description: '完整目标 DAG（1..32 项；非 pending/failed 阶段须原样保留）',
          items: MISSION_STAGE_ITEM_SCHEMA,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'control_mission',
    description:
      '受控监护当前绑定 Mission（仅 plan 意图可调；支持 pause / resume[paused] / skip_stage[paused] / escalate；禁 start/cancel）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        missionChatId: { type: 'string', description: '目标 Mission ID（默认当前绑定 Mission）' },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'skip_stage', 'escalate'],
          description: '受控动作',
        },
        reason: { type: 'string', description: '操作原因（escalate 必填）' },
        stageId: { type: 'string', description: 'skip_stage 必填；resume/escalate 可选' },
        retryFailedStages: { type: 'boolean', description: 'resume 时是否重试失败阶段（默认 true）' },
        recommendation: { type: 'string', description: 'escalate 附带建议方案' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'request_workspace_promotion',
    description:
      '发送工作区晋升确认卡（仅 explore/plan 意图可调；申请 inplace → worktree/copy/inplace-write，未经用户确认不修改工作区）。',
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
