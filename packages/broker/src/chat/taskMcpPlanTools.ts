import {
  MISSION_AC_VERIFY_KINDS,
  MISSION_STAGE_KINDS,
  MISSION_STAGE_WORKSPACE_TARGETS,
} from '@starhive/protocol'

const TIME_GATE_SCHEMA = {
  type: 'object',
  description:
    '可选：时间门禁配置（仅 kind="time_gate" 必填；notBefore 与 allowedWindow 至少提供其一）',
  properties: {
    notBefore: { type: 'string', description: '不早于指定 ISO 时间戳放行' },
    allowedWindow: {
      type: 'object',
      required: ['startHour', 'endHour'],
      properties: {
        startHour: { type: 'number', description: '允许开始小时（0..23）' },
        endHour: { type: 'number', description: '允许结束小时（0..23，支持跨午夜如 22..6）' },
        timezone: { type: 'string', description: '可选 IANA 时区名称（默认 UTC）' },
        daysOfWeek: {
          type: 'array',
          items: { type: 'number' },
          description: '可选允许的星期几列表（0=周日..6=周六）',
        },
      },
      additionalProperties: false,
    },
    reason: { type: 'string', description: '等待说明（≤300字）' },
  },
  additionalProperties: false,
} as const

const ACCEPTANCE_CRITERIA_SCHEMA = {
  type: 'array',
  description:
    '可选：需求追踪矩阵（RTM，1..50 项；≥3 个实施阶段强烈建议填写）。非空时建单/改图 100% 强制静态认领校验，并在 __verify__ 启用 0-Token Fail-Closed 门禁。',
  items: {
    type: 'object',
    required: ['id', 'summary', 'ownerStageId', 'verifyKind'],
    properties: {
      id: { type: 'string', description: '唯一验收条目 ID（如 AC-1）' },
      summary: { type: 'string', description: '简洁明确的可验证验收标准描述（≤500字）' },
      ownerStageId: { type: 'string', description: '认领该验收项的非 verify 实施阶段 ID' },
      verifyKind: {
        type: 'string',
        enum: [...MISSION_AC_VERIFY_KINDS],
        description: '验收手段分类（unit / runtime_e2e / cutover / ui_e2e）',
      },
      mandatory: {
        type: 'boolean',
        description: '是否为必达项（默认 true；mandatory=true 禁止自动豁免放行）',
      },
    },
    additionalProperties: false,
  },
} as const

/** 顶层 Task（explore / plan / execute / ops）开放的 Plan Mission 与工作区晋升 MCP 工具定义。 */
export const PLAN_MISSION_TOOLS = [
  {
    name: 'propose_mission',
    description:
      '为当前 Plan Task 提议多阶段 Mission（仅当任务当前意图为 plan 时可调用；存在有效用户授权令牌时原子创建并启动，否则强制 phase=planning 等待用户审阅启动）。',
    inputSchema: {
      type: 'object',
      required: ['goal', 'stages'],
      properties: {
        goal: { type: 'string', description: '长程编排总体目标' },
        title: { type: 'string', description: '短标题（默认取 goal 前 80 字）' },
        projectPath: { type: 'string', description: '主项目路径（默认当前项目）' },
        stages: {
          type: 'array',
          description: 'DAG 阶段数组（1..32 项，支持串行与并行扇出/扇入）',
          items: {
            type: 'object',
            required: ['id', 'title'],
            properties: {
              id: { type: 'string' },
              kind: {
                type: 'string',
                enum: [...MISSION_STAGE_KINDS],
                description:
                  '阶段类型：execute（默认实施阶段）、verify（终态只读验收阶段）或 time_gate（0-Token 持久化时间门禁）',
              },
              title: { type: 'string' },
              description: { type: 'string', description: '简洁的一句话阶段目标说明（≤300字）' },
              prompt: { type: 'string', description: '非 time_gate 阶段必填；time_gate 可选占位' },
              workspaceTarget: {
                type: 'string',
                enum: [...MISSION_STAGE_WORKSPACE_TARGETS],
                description:
                  '阶段目标工作区：project（默认，必填 projectPath）、device_workspace（本机设备工作区，严禁传 projectPath，默认 inplace+completed）或 bot_ui（归属 Bot 私有 UI 工作区，严禁传 projectPath，默认 inplace+completed）',
              },
              projectPath: {
                type: 'string',
                description:
                  '目标项目路径（仅 workspaceTarget 为 project 或缺省时必填；device_workspace / bot_ui 严禁传入）',
              },
              dependsOn: { type: 'array', items: { type: 'string' } },
              allowParallelRoot: {
                type: 'boolean',
                description:
                  '可选：多阶段 Mission 中是否显式允许该非首阶段作为并行根阶段（dependsOn 为空）',
              },
              advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
              timeGate: TIME_GATE_SCHEMA,
              deliveryOverride: { type: 'object' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
              deviceId: { type: 'string' },
            },
          },
        },
        acceptanceCriteria: ACCEPTANCE_CRITERIA_SCHEMA,
        deliveryOverride: { type: 'object', description: 'Mission 级默认 PR 交付策略覆盖' },
        verificationPolicy: {
          type: 'object',
          description:
            '可选：自动测试验收策略 {mode?: "auto"|"skip", skipReason?: string, depth?: "auto"|"standard"|"e2e", onFail?: "pause"|"auto_fix", maxFixRounds?: number}（mode="skip" 时必须提供非空 skipReason，且跳过验收的 Mission 禁止短宽限期自动归档）',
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
    description: '查询当前 Plan Task 绑定的 Mission 账本、阶段进度与关联触发器（仅当任务当前意图为 plan 时可调用）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_mission_stages',
    description:
      '动态修订当前 Plan Task 绑定的 Mission 阶段拓扑（仅当任务当前意图为 plan 时可调用；仅允许在 planning / paused 态修改 pending / failed 阶段或增删未执行阶段，严禁篡改已运行/已合并阶段；paused 态禁止删除或降级已有 mandatory AC）。',
    inputSchema: {
      type: 'object',
      required: ['stages'],
      properties: {
        missionChatId: {
          type: 'string',
          description: '可选：目标 Mission ID（默认取当前绑定 Mission，不匹配将越权拒绝）',
        },
        reason: { type: 'string', description: '本次改图原因说明' },
        stages: {
          type: 'array',
          description: '完整目标 DAG 阶段数组（1..32 项；所有非 pending/failed 阶段必须原样保留）',
          items: {
            type: 'object',
            required: ['id', 'title'],
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: [...MISSION_STAGE_KINDS] },
              title: { type: 'string' },
              description: { type: 'string' },
              prompt: { type: 'string' },
              workspaceTarget: {
                type: 'string',
                enum: [...MISSION_STAGE_WORKSPACE_TARGETS],
                description:
                  '阶段目标工作区：project（默认，必填 projectPath）、device_workspace（本机设备工作区，严禁传 projectPath）或 bot_ui（归属 Bot 私有 UI 工作区，严禁传 projectPath）',
              },
              projectPath: {
                type: 'string',
                description:
                  '目标项目路径（仅 workspaceTarget 为 project 或缺省时必填；device_workspace / bot_ui 严禁传入）',
              },
              dependsOn: { type: 'array', items: { type: 'string' } },
              allowParallelRoot: {
                type: 'boolean',
                description:
                  '可选：多阶段 Mission 中是否显式允许该非首阶段作为并行根阶段（dependsOn 为空）',
              },
              advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
              timeGate: TIME_GATE_SCHEMA,
              deliveryOverride: { type: 'object' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
              deviceId: { type: 'string' },
            },
          },
        },
        acceptanceCriteria: ACCEPTANCE_CRITERIA_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'control_mission',
    description:
      '对当前 Plan Task 绑定的 Mission 执行受控监护操作（仅当任务当前意图为 plan 时可调用；支持 pause / resume[仅 paused 态] / skip_stage[仅 paused 态] / rerun_verify[原子跳过未完成 verify-fix-* 并重跑验收] / escalate[向 HostAgent 上报需人工决策]；严禁 start 或 cancel）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        missionChatId: {
          type: 'string',
          description: '可选：目标 Mission ID（默认取当前绑定 Mission，不匹配将越权拒绝）',
        },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'skip_stage', 'rerun_verify', 'escalate'],
          description: '受控控制动作',
        },
        reason: { type: 'string', description: '暂停/跳过/上报人工决策的原因说明（escalate 必填）' },
        stageId: { type: 'string', description: 'skip_stage 必填；resume / escalate 可选指定阶段 ID' },
        retryFailedStages: {
          type: 'boolean',
          description: 'resume 时是否重置并重试失败阶段（默认 true）',
        },
        recommendation: {
          type: 'string',
          description: 'escalate 时附带的建议方案（如建议跳过/取消/修改高危路径）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'request_workspace_promotion',
    description:
      '向用户发送工作区晋升确认卡（仅当任务当前意图为 explore 或 plan 时可调用；申请 inplace → worktree/copy/inplace-write；仅弹确认卡，不经用户确认绝不创建分支或解除只读）。',
    inputSchema: {
      type: 'object',
      required: ['reason'],
      properties: {
        targetMode: {
          type: 'string',
          enum: ['worktree', 'copy', 'inplace-write'],
          description: '目标工作区模式（缺省按项目 VCS 与副本阈值自动推导）',
        },
        reason: { type: 'string', description: '向用户说明为何需要晋升为可写隔离工作区' },
        baseRef: { type: 'string', description: '建议的基准分支' },
        branch: { type: 'string', description: '建议的新分支名' },
        suggestedMessage: { type: 'string', description: '晋升后建议立即执行的交接说明' },
      },
      additionalProperties: false,
    },
  },
] as const
