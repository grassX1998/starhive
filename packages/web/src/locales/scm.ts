/** SCM（远端仓库凭据、项目设置与 PR/MR）UI 中文文案。 */

export const SCM_SETTINGS_UI = {
  navLabel: '远端仓库',
  title: '远端仓库账号与凭据',
  subtitle: '访问令牌（PAT）仅保存在对应设备 Broker 的私有状态文件（0600）中，Gateway 与浏览器不落盘明文密钥。',
  deviceLabel: '目标设备',
  offlineBadge: '离线',
  noDevices: '暂无设备，请先接入设备后再配置远端仓库凭据。',
  noAccounts: '当前设备尚未绑定 GitHub / GitLab 访问令牌。',
  loading: '正在读取设备凭据列表…',
  addBtn: '新增账号',
  editBtn: '编辑',
  deleteBtn: '删除',
  deleteConfirm: '确认删除该远端账号及设备上的密钥吗？',
  cancelBtn: '取消',
  confirmDeleteBtn: '确认删除',
  testBtn: '测试连接',
  testingBtn: '测试中…',
  saveBtn: '保存账号',
  savingBtn: '保存中…',
  formAddTitle: '新增远端账号',
  formEditTitle: '编辑远端账号',
  providerLabel: '托管平台',
  providerGithub: 'GitHub',
  providerGitlab: 'GitLab',
  nameLabel: '账号别名',
  namePlaceholder: '如：公司 GitLab / 个人 GitHub',
  hostLabel: 'Host',
  hostPlaceholder: 'github.com 或 git.company.com',
  apiBaseLabel: 'API Base URL（可选）',
  apiBasePlaceholder: '留空自动推导（GitHub api.github.com / 自建 /api/v3 或 /api/v4）',
  tokenLabel: '访问令牌（PAT）',
  tokenRequiredPlaceholder: '输入 Personal Access Token（仅发送至目标 Broker）',
  tokenEditPlaceholder: '留空表示保留设备 Broker 上原有密钥',
  proxyModeLabel: '网络代理策略',
  proxyAuto: '自动（遵循设备代理与 no_proxy）',
  proxyDirect: '直连（跳过 http_proxy / https_proxy）',
  proxyForce: '强制走代理（未配代理则报错）',
  syncDevicesLabel: '同时保存到其他在线设备',
  tokenNotSet: '未设置密钥',
  testSuccess: (username: string, ms?: number, scopes?: string[]) =>
    `连通正常：@${username}${scopes && scopes.length > 0 ? `（Scopes: ${scopes.join(', ')}）` : ''}${ms !== undefined ? ` · ${ms}ms` : ''}`,
  testFailed: (error: string) => `测试失败：${error}`,
  savedToast: (okCount: number, totalCount: number) =>
    totalCount > 1 ? `已保存账号到 ${okCount}/${totalCount} 台设备` : '已保存远端账号',
  deletedToast: '已从设备移除该远端账号',
} as const

export const PROJECT_SCM_UI = {
  title: '项目远端与 Task 默认配置',
  subtitle: (path: string) => path,
  loading: '正在读取仓库 remote 与配置…',
  detectedTitle: '已探测到的 Git Remotes',
  noRemotes: '当前仓库未配置 Git remote。',
  defaultBranchBadge: (branch: string) => `默认分支：${branch}`,
  remoteNameLabel: '默认 Remote',
  accountLabel: '绑定远端账号',
  accountAutoMatch: '按 Host 自动匹配（缺省推荐）',
  manageAccountsBtn: '管理远端账号 ↗',
  preferHttpsLabel: '当 remote 为 SSH 时，使用 HTTPS + Token 执行 Fetch/Push（解决无 SSH Key 机器推拉）',
  defaultBranchLabel: '默认 PR/MR 目标分支',
  defaultBranchPlaceholder: '如：main / master（留空使用探测值）',
  worktreeIncludeLabel: '新建 Worktree 自动复制（.worktreeinclude 模式，每行一项）',
  worktreeIncludePlaceholder: '.env.local\napps/web/.env*',
  setupCommandLabel: '新建 Task 默认 Setup 脚本（可选）',
  setupCommandPlaceholder: '如：pnpm install --frozen-lockfile',
  ciMonitorLabel: '为关联此项目的 Task 自动监控远端 PR/MR 与 CI 状态',
  deliverySectionTitle: 'PR 交付自治策略与 CI 托管',
  deliveryInheritanceChain: '优先级：任务覆写 > 项目设置 > 节点默认 > 全局默认（全自动直交）',
  deliveryModeLabel: '项目自治档位',
  deliveryModeInherit: '继承默认',
  deliveryModeAutopilot: '全自动直交',
  deliveryModePrompt: '提交前确认',
  deliveryModeManual: '仅手动',
  deliveryModeAutopilotDesc: '验证通过后直接提交、创建 PR 并按下方策略自动托管（全局默认）；本地触发不因高危路径降级，仅外部不可信触发来源命中高危路径时降级为 Draft PR。',
  deliveryModePromptDesc: '收尾前先通过提问卡确认提交、PR 与托管策略。',
  deliveryModeManualDesc: '仅完成本地开发与验证，不主动弹窗，由你手动触发提交与 PR。',
  deliverySourceLabel: (source: 'task' | 'project' | 'node' | 'global') =>
    source === 'task'
      ? '任务覆写'
      : source === 'project'
        ? '项目设置'
        : source === 'node'
          ? '节点默认'
          : '全局默认',
  nodeDeliveryTitle: '节点级默认交付策略',
  nodeDeliverySubtitle:
    '作用于当前节点下未单独覆盖的远端 Git 项目（持久化在节点本地 state 目录；非 Git 与纯本地 Git 项目按各自本地回写/合并规则运行）',
  nodeDeliveryInheritGlobal: '继承全局（全自动直交）',
  nodeDeliverySaveBtn: '保存节点默认',
  nodeDeliverySavingBtn: '保存中…',
  nodeDeliverySavedToast: '已保存当前节点默认交付策略',
  nodeDeliveryOpenBtn: '节点默认设置 ↗',
  deliveryAutoMergeLabel: '自动合并（CI 通过且无冲突时自动合并）',
  deliveryAutoFixCiLabel: '自动修复 CI（CI 失败时自动唤醒 Agent 修复）',
  deliveryAutoFixConflictLabel: '自动修复冲突（出现合并冲突时自动处理）',
  deliveryHighRiskPathsLabel: '外部触发自定义高危路径（可选，每行一条 glob，仅外部来源命中时降级 Draft PR）',
  deliveryHighRiskPathsPlaceholder: 'packages/core/billing/**\ninfra/prod/**',
  deliveryBuiltinHighRiskHint: (count: number) =>
    `内置高危路径保护仅对外部触发来源生效（共 ${count} 条，覆盖 CI 工作流、auth/security、sudo、CODEOWNERS 等），外部来源命中将强制降级为 Draft PR 并禁用自动合并；本地触发任务不受此限制。`,
  deliveryPromptLabel: 'Task 接近结束时自动弹窗询问是否提交、创建 PR 及开启托管',
  defaultMergeMethodLabel: '默认 PR 合并方式',
  mergeMethodSquash: 'Squash Merge（推荐）',
  mergeMethodMerge: 'Merge Commit',
  mergeMethodRebase: 'Rebase Merge',
  allowFallbackMergeLabel: '仓库未开启原生 Auto-merge 时，允许 Broker 在 CI 全绿后自动合并',
  conflictStrategyLabel: '代码冲突自动解决策略',
  conflictStrategyMerge: 'git merge（安全，无需强推）',
  conflictStrategyRebase: 'git rebase（线性历史，--force-with-lease）',
  maxCiFixRoundsLabel: 'CI 自动修复上限（轮）',
  maxConflictRoundsLabel: '冲突自动解决上限（轮）',
  saveBtn: '保存项目配置',
  savingBtn: '保存中…',
  savedToast: '已保存项目远端与 Task 配置',
  cancelBtn: '关闭',
} as const

export const PR_DIALOG_UI = {
  title: '创建 Pull / Merge Request',
  prTitleLabel: '标题',
  prTitlePlaceholder: '简要描述本次改动',
  bodyLabel: '描述（可选）',
  bodyPlaceholder: '改动说明、测试情况或关联 Issue',
  baseBranchLabel: '目标基准分支',
  baseBranchPlaceholder: 'main',
  draftLabel: '创建为草稿（Draft PR / MR）',
  autoMergeLabel: '开启自动合并（CI 通过且无冲突时自动合并）',
  autoFixCiLabel: 'CI 失败或出现代码冲突时自动唤醒 Agent 修复',
  submitBtn: '提交创建',
  submittingBtn: '创建中…',
  cancelBtn: '取消',
  createdToast: (num: number) => `已创建 PR/MR #${num}`,
} as const

export const SCM_REMOTE_BAR_UI = {
  fetchBtn: '拉取',
  fetchingBtn: '拉取中…',
  pushBtn: '推送',
  pushingBtn: '推送中…',
  createPrBtn: '创建 PR',
  openPrLabel: (num: number) => `PR #${num}`,
  projectSettingsTitle: '项目远端与 Task 设置',
  fetchedNotice: '已从远端拉取更新',
  pushedNotice: (remote: string, branch: string) => `已推送 ${branch} → ${remote}`,
} as const

export const TASK_CI_UI = {
  prOpen: (n: number) => `PR #${n}`,
  prDraft: (n: number) => `PR #${n} 草稿`,
  prMerged: (n: number) => `PR #${n} 已合并`,
  prClosed: (n: number) => `PR #${n} 已关闭`,
  ciRunning: (done: number, total: number) => (total > 0 ? `CI 运行中 ${done}/${total}` : 'CI 运行中'),
  ciPending: 'CI 排队中',
  ciPassed: (passed: number, total: number) => `CI 通过 ${passed}/${total}`,
  ciFailed: (failed: number, total: number) => `CI 失败 ${failed}/${total}`,
  ciCancelled: 'CI 已取消',
  ciNone: '无 CI',
  checksTitle: 'CI 检查明细',
  openInBrowser: '在浏览器查看',
  fixWithAgentBtn: '让 Agent 修复 CI',
  fetchingLog: '读取日志中…',
  fixPromptHeader: (opts: {
    branch: string
    checkName: string
    prNumber?: number
    prUrl?: string
    checkUrl?: string
  }) => {
    const lines = [`请协助排查并修复分支 \`${opts.branch}\` 上失败的 CI 检查「${opts.checkName}」：`]
    if (opts.prNumber !== undefined) {
      lines.push(`- PR/MR：#${opts.prNumber}${opts.prUrl !== undefined ? ` (${opts.prUrl})` : ''}`)
    }
    if (opts.checkUrl !== undefined) lines.push(`- Check 链接：${opts.checkUrl}`)
    return lines.join('\n')
  },
  rateLimited: '远端 API 限流退避中',
  sidebarRecyclable: '可回收',
  sidebarRecycleTitle: '已合并 · 点击手动回收 Worktree',
  prConflictBadge: '存在冲突',
  deliveryWatching: '托管中',
  deliveryWatchingAutoMerge: '托管 · 自动合并',
  deliveryWaitingCiTitle: '已开启自动合并，等待 CI 通过后自动合并',
  deliveryFixingCi: (done: number, max: number) => `自动修 CI ${done}/${max}`,
  deliveryResolvingConflict: (done: number, max: number) => `自动解冲突 ${done}/${max}`,
  deliveryMerging: '自动合并中…',
  deliveryMerged: '已合并',
  deliveryPaused: '托管已暂停',
  deliveryConfigureBtn: '交付托管',
  deliveryPopoverTitle: 'PR 自动合并与 CI 托管',
  deliveryAutoMergeToggle: '自动合并 PR/MR',
  deliveryAutoFixCiToggle: 'CI 失败自动修复',
  deliveryAutoResolveConflictToggle: '代码冲突自动解决',
  deliveryPauseBtn: '暂停托管',
  deliveryResumeBtn: '恢复托管',
  deliveryEmergencyStopBtn: '急停并接管',
  deliveryEmergencyStopConfirm: '确认接管',
  deliveryEmergencyStopCancel: '取消',
  deliveryEmergencyStopTitle: '立即暂停自动合并与自动修复托管，切回人工接管',
  deliveryEmergencyStopReason: '用户一键急停并接管',
  deliveryEmergencyStoppedToast: '已急停自动托管并切回人工接管',
  deliveryResumedToast: '已恢复自动交付托管',
  deliveryUpdatedToast: '已更新 Task 交付托管策略',
  deliverNowBtn: '交付 PR',
  deliverNowPrompt: '当前任务改动已就绪，请按 starhive-task-delivery 规范向我确认提交、创建 PR 与自动合并/CI 托管策略，然后完成交付。',
  archiveRemoteMergedHint: (n?: number) =>
    n !== undefined
      ? `远端 PR/MR #${n} 已合并（含 Squash/Rebase Merge），可直接安全回收 worktree 与本地分支。`
      : '远端 PR/MR 已合并（含 Squash/Rebase Merge），可直接安全回收 worktree 与本地分支。',
} as const
