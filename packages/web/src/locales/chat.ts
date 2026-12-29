export function formatDurationSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

/** 对话消息相对时间（「刚刚 / N 秒前 / N 分钟前 / N 小时前 / N 天前」）；无效时间戳返回 null。 */
export function formatMessageRelativeTime(
  iso: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (iso === null || iso === undefined || iso === '') return null
  const seen = Date.parse(iso)
  if (Number.isNaN(seen)) return null
  const seconds = Math.max(0, Math.floor((now - seen) / 1000))
  if (seconds < 5) return '刚刚'
  if (seconds < 60) return `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return `${Math.floor(seconds / 86400)} 天前`
}

export const CHAT_UI = {
  upcomingHint: '对话界面正在准备中。上线后可以在这里阅读分析、审查改动，并把建议一键应用到编辑器。',
  outdatedHint: '更新这台设备后，就能使用图形化对话。',
  label: '对话',
  untitled: '新对话',
  placeholder: (engine: string): string =>
    `向 ${engine} 提问，或描述想修改的内容…（Enter 发送，Shift+Enter 换行）`,
  send: '发送',
  stop: '停止',
  stopTitle: '停止这一轮生成',
  attachCurrent: '引用当前文件',
  attachSelection: '引用选区',
  attachHint: '把编辑器里的文件或选中内容附加到这条消息',
  noAttachment: '先在右侧编辑器打开一个文件',
  removeAttachment: '移除引用',
  fileAttachment: (name: string): string => name,
  selectionAttachment: (name: string, start: number, end: number): string => `${name} · L${start}–${end}`,
  pastedImage: '粘贴的图片',
  removeImage: '移除图片',
  removeFile: '移除附件',
  uploadFileBtn: '上传文件或图片',
  uploadFileHint: '上传本地文件或图片（支持粘贴或拖拽，单文件 ≤ 25 MiB）',
  fileUploading: '附件上传中…', fileUploadFailed: '附件上传失败，请移除后重试',
  fileTooLarge: (name: string, maxMiB: number): string => `文件「${name}」超过 ${maxMiB} MiB 限制`,
  filesTotalTooLarge: (maxMiB: number): string => `单条消息附件总大小不能超过 ${maxMiB} MiB`,
  attachmentLimit: (max: number): string => `一条消息最多附带 ${max} 个附件`,
  attachmentWaitUpload: '附件还在上传，稍等再发送', dropFilesHint: '松开即可添加文件或图片',
  imageUploading: '图片上传中…',
  imageUploadFailed: '图片上传失败，请移除后重试',
  imageTooLarge: '图片太大，无法压缩到可发送的大小',
  imageUnsupported: '不支持这种图片格式（支持 PNG、JPEG、GIF、WebP）',
  imageLimit: (max: number): string => `一条消息最多附带 ${max} 张图片`,
  imageWaitUpload: '图片还在上传，稍等再发送',
  imageUnsupportedDevice: '这台设备版本较旧，不支持发送图片，请先更新设备',
  imageLoadFailed: '图片无法加载',
  modeLabel: '权限模式',
  modeBusy: '对话进行中，先停止或等这一轮结束后再切换模式',
  reconnectBar: '连接已断开，正在重连… 对话仍在设备上运行，恢复后将自动同步',
  syncingBar: '正在同步对话…',
  offlineBar: '设备离线，恢复后可以继续对话',
  historyTruncated: '较早的记录已折叠',
  draftTruncated: '当前回复较长，只显示了最近的内容',
  eventGap: '有一段内容未能同步，正在重新整理…',
  unsupportedEvent: '部分内容来自更新的版本，当前页面无法显示',
  turnRejected: '已拒绝，本轮已停止',
  turnInterrupted: '已停止生成',
  reasoning: '思考过程',
  thinking: '正在思考…',
  /** 思考耗时（协议还没有 reasoning_end 时由前端按增量到达时间估算）。 */
  reasoned: (seconds: number): string => `思考了 ${formatDurationSeconds(seconds)}`,
  reasoningSummary: (rounds: number, seconds?: number, thinking = false): string => {
    if (thinking) {
      if (rounds <= 1) return '正在思考…'
      return seconds === undefined
        ? `正在思考（第 ${rounds} 轮）`
        : `正在思考（第 ${rounds} 轮 · 已用 ${formatDurationSeconds(seconds)}）`
    }
    if (rounds <= 1) {
      return seconds === undefined ? '思考过程' : `思考了 ${formatDurationSeconds(seconds)}`
    }
    return seconds === undefined
      ? `思考 ${rounds} 轮`
      : `思考 ${rounds} 轮 · 共 ${formatDurationSeconds(seconds)}`
  },
  reasoningRoundLabel: (round: number, seconds?: number, draft = false): string => {
    if (draft) return `第 ${round} 轮 · 思考中…`
    return seconds === undefined
      ? `第 ${round} 轮`
      : `第 ${round} 轮 · ${formatDurationSeconds(seconds)}`
  },
  codeCopy: '复制',
  codeCopied: '已复制',
  codeCopyFailed: '复制失败',
  /** 没有语言标注的代码块。 */
  codePlain: 'text',
  mermaidDiagram: '图表',
  mermaidSource: '源码',
  mermaidRendering: '正在渲染图表…',
  mermaidRenderFailed: '图表语法暂无法渲染，已保留源码',
  mermaidZoomIn: '放大',
  mermaidZoomOut: '缩小',
  mermaidZoomReset: '重置缩放',
  mermaidExpand: '大图查看',
  mermaidCloseModal: '关闭大图',
  mermaidModalHint: '滚轮缩放 · 拖拽平移 · Esc 关闭',
  carouselPreview: '预览',
  carouselSource: '源码',
  carouselPrev: '上一页',
  carouselNext: '下一页',
  carouselGoto: (index: number, total: number): string => `第 ${index} / ${total} 页`,
  carouselRegion: '轮播预览',
  toolStarted: '正在处理',
  toolRunning: '处理中',
  toolSucceeded: '已完成',
  toolFailed: '失败',
  toolCancelled: '已结束',
  toolDone: '完成',
  toolExitCode: (code: number): string => `退出码 ${code}`,
  toolSeconds: (seconds: number): string => formatDurationSeconds(seconds),
  toolRead: '读取',
  toolSearch: '搜索',
  toolShell: '命令',
  toolWrite: '写入',
  toolEdit: '修改',
  toolWeb: '网页',
  toolOther: '工具',
  toolUnknown: '未识别工具',
  toolGroupFailed: (count: number): string => `${count} 项失败`,
  toolGroupSummary: (
    files: number,
    searches: number,
    commands = 0,
    writes = 0,
    edits = 0,
    webs = 0,
    others = 0,
  ): string => {
    const parts: string[] = []
    if (commands > 0) parts.push(`运行 ${commands} 条命令`)
    if (files > 0) parts.push(`读取 ${files} 个文件`)
    if (searches > 0) parts.push(`搜索 ${searches} 次`)
    if (writes > 0) parts.push(`写入 ${writes} 个文件`)
    if (edits > 0) parts.push(`修改 ${edits} 处文件`)
    if (webs > 0) parts.push(`访问 ${webs} 个网页`)
    if (others > 0) parts.push(`调用 ${others} 个工具`)
    return parts.length > 0 ? parts.join('，') : '读取 0 个文件'
  },
  toolParams: '参数',
  toolOutput: '输出',
  toolOutputFull: '查看完整输出',
  toolOutputLoading: (percent: number): string => `正在加载 ${percent}%`,
  toolOutputCancel: '取消',
  toolOutputRetry: '重试',
  toolOutputFailed: '完整输出加载失败',
  diffLoad: '查看改动',
  diffLoading: (percent: number): string => `正在加载改动 ${percent}%`,
  diffLoadFailed: '改动加载失败',
  toolInputLoad: '查看参数',
  toolInputFailed: '参数加载失败',
  toolAgent: '子代理',
  toolDetailCommand: '命令',
  toolDetailFile: '文件',
  toolDetailWeb: '网页',
  /** chat.v3：待办条。 */
  todoTitle: (done: number, total: number): string => `待办 ${done}/${total}`,
  todoNow: (text: string): string => `正在：${text}`,
  todoDone: '全部完成',
  /** 运行中后台任务条（子代理 + 后台命令/任务）。 */
  bgTasksTitle: (count: number): string => `后台任务（${count}）`,
  bgTasksHeader: (subagents: number, bgTasks: number): string => {
    if (subagents > 0 && bgTasks === 0) return `子 Agent 运行中（${subagents}）`
    if (subagents > 0 && bgTasks > 0) return `子 Agent（${subagents}）· 后台任务（${bgTasks}）`
    return `后台任务（${bgTasks}）`
  },
  bgTaskAgent: '子代理',
  bgTaskShell: '后台命令',
  bgTaskOther: '后台任务',
  bgTaskView: '查看',
  bgTaskLocate: '定位',
  bgTaskStop: '停止',
  bgTaskStopping: '停止中…',
  bgTaskStopFailed: '停止后台任务失败，请稍后再试',
  bgTaskSteps: (count: number): string => `${count} 步`,
  bgTaskSyncingSubagents: (count: number): string => `${count} 个子 Agent 正在后台运行，等待同步详情…`,
  /** chat.v3：上下文环与详情。 */
  contextTitle: '上下文',
  contextUsage: (percent: number): string => `已用 ${percent}%`,
  contextUsageUnknown: (tokens: string): string => `已用 ${tokens} tokens`,
  contextLimitKnown: (used: string, limit: string): string =>
    `${used} / ${limit} tokens · 接近上限时会自动压缩`,
  contextLimitUnknown: '上限：未知（模型目录里没有填写上下文上限）',
  contextInput: '输入',
  contextLastInput: '末步上下文',
  contextCumulativeInput: (steps?: number): string =>
    steps !== undefined && steps > 1 ? `本轮累计输入（${steps} 步）` : '本轮累计输入',
  contextHostUsageNote: '末步上下文与累计输入均按含缓存总输入口径统计（统一 Anthropic / OpenAI）。',
  contextOutput: '输出',
  contextThinking: '思考',
  contextCacheRead: '缓存读取',
  contextCacheWrite: '缓存写入',
  contextCost: '本对话费用估算',
  contextCostValue: (cost: number): string => `≈ $${cost.toFixed(2)}`,
  contextCostNote: '费用是引擎按公开价自行估算，经 hub 模型服务时可能与实际不符，仅供参考。',
  /** chat.v3：压缩分隔线。 */
  compactionStarted: '正在压缩上下文…',
  compactionDone: (trigger: 'auto' | 'manual'): string =>
    trigger === 'auto'
      ? '上下文已自动压缩 · 保留摘要，之前的消息仍可回看'
      : '已手动压缩（/compact）· 保留摘要，之前的消息仍可回看',
  compactionFailed: '上下文压缩失败',
  /** chat.v3：catalog 不可用 / 旧 host。 */
  catalogReopen: '这个对话在设备更新前就开始了，重新打开后才能用排队、问题卡等新功能。对话记录不受影响。',
  unsupportedInteraction: '此请求需要更新后的界面处理，当前不会执行',
  /** chat.v3 问题卡。 */
  questionTitle: (engine: string, count: number): string => `${engine} 有 ${count} 个问题想确认`,
  questionProgress: (done: number, total: number): string => `${done}/${total}`,
  questionFallbackTitle: (index: number): string => `问题 ${index}`,
  questionMulti: '可多选',
  questionSingle: '选一项',
  questionOther: '其他',
  questionOtherHint: '自己写答案',
  questionOtherPlaceholder: '写下你的想法',
  questionSubmit: '提交回答',
  questionCancel: '跳过，不回答',
  questionLeft: (count: number): string => `还差 ${count} 题；切换问题不会丢失已选内容`,
  questionReady: '都答好了，可以提交',
  questionCancelled: '你跳过了这些问题，AI 会按自己的判断继续。',
  questionExpired: '这些问题已失效',
  answeredTitle: (count: number): string => `你回答了 ${count} 个问题`,
  answeredSummary: '摘要',
  /** chat.v3 单次提案审阅。 */
  proposalTitle: (engine: string): string => `${engine} 想修改`,
  proposalIntent: (why: string | undefined): string => (why === undefined ? '' : `目的：${why}`),
  proposalAccept: '接受',
  proposalEditAccept: '编辑后接受',
  proposalReject: '拒绝…',
  proposalRejectTitle: '告诉它为什么不行、希望怎么改（可选）',
  proposalRejectPlaceholder: '告诉它为什么不行、希望怎么改（可选）',
  proposalRejectSend: '拒绝并告诉它',
  proposalRejectOnly: '只拒绝',
  proposalBack: '返回',
  proposalCancel: '取消',
  proposalSaveAndAccept: '保存并接受',
  proposalEditHint: '保存后按你改过的内容写入，它会收到「用户修改后接受」及最终内容。',
  proposalWriteWarn: '新建或覆盖文件时，若文件在此期间被外部修改，内容可能被覆盖；提交前会再核对一次底稿。',
  proposalOpenDiff: '在编辑器对比全文',
  proposalLinesMore: (count: number): string => `展开其余 ${count} 行`,
  proposalLinesLess: '收起',
  proposalFileChanged: '文件已变化，旧的修改提案已失效。',
  proposalStale: '这个文件在提案生成后被改过，下面的对比已过期，请重新审阅。',
  proposalExpiredHint: '修改提案已失效，不会再执行',
  proposalSubmitting: '正在提交…',
  /** chat.v3 模型选择器。 */
  modelMenuTitle: '模型 · 来自 hub 模型服务',
  modelUnavailable: '模型目录为空',
  modelRunningHint: '运行中切换：从下一轮开始生效。',
  modelIdleHint: '只列出 Agent 配置 › Provider 里的模型目录。',
  modelNoOptions: '这个模型没有可调的思考或力度。',
  modelNoVariant: '这个模型没有可选 variant。',
  modelThinking: '思考（Thinking）',
  modelThinkingHint: '先想清楚再回答，耗时与用量更多',
  modelEffort: '力度（Effort）',
  modelEffortHint: '越高越仔细，也越慢',
  modelVariant: 'Variant',
  modelVariantHint: '同一模型的不同推理档位',
  modelCapThinking: '思考',
  modelCapEffort: '力度',
  modelCapVariant: 'variant',
  modelCapUnknownLimit: '上限未知',
  modelDefaultVariant: '默认',
  modelFailed: '模型没有切换成功，已恢复原来的设置',
  effortLow: '低',
  effortMedium: '中',
  effortHigh: '高',
  effortMax: '最高',
  /** chat.v3 运行中模式切换。 */
  modeRunningNow: '从下一步开始生效',
  modeRunningNext: '下一条消息生效',
  /** chat.v3 排队与发送策略。 */
  queueTitle: (count: number): string => `排队 ${count} 条 · 这一轮结束后按顺序发送`,
  queueSteerTitle: (count: number): string => `插话 ${count} 条 · 将在下一步送达`,
  queueStopped: (count: number): string => `已停止 · 排队的 ${count} 条不会自动发送`,
  queueEmptyPreview: '（图片）',
  queueCancel: '取消',
  queueSteer: '插话',
  queueReplace: '改为排队',
  queueCancelFailed: '取消排队没有完成，请稍后再试',
  queueSteerFailed: '插话没有完成，请稍后再试',
  queueState: {
    queued: '排队中',
    sending: '发送中',
    delivered: '已发送',
    cancelled: '已取消',
    failed: '发送失败',
  },
  queueStatePaused: '已暂停',
  sendQueue: '排队',
  sendNow: '立即发送',
  sendSteer: '插话',
  sendMenuTitle: '这一轮还在进行',
  sendQueueDesc: '这一轮结束后发送',
  sendNowDesc: '会停止当前这一轮，然后立刻发送',
  sendSteerDesc: '不打断当前这一轮，AI 在下一步就能看到',
  sendQueued: '已加入排队',
  sendSteerQueued: '已插话，AI 在下一步就能看到',
  sendNowStarted: '已停止当前这一轮，改发你的新消息。',
  /** chat.v3 命令、提及与 shell。 */
  slashTitle: '命令',
  slashNoMatch: '没有匹配的命令',
  slashHint: '↑↓ 选择 · Enter 确认 · Esc 关闭',
  mentionTitle: '引用文件',
  mentionNoMatch: '没有匹配的文件',
  mentionHint: '选中后把文件路径带入消息',
  shellHint: '命令模式：在项目目录直接运行，输出会进入对话 · Esc 退出',
  shellPlaceholder: '输入命令，例如 git status',
  shellBadge: '命令',
  composerHintIdle: 'Enter 发送',
  composerHintRunning: 'Enter 排队',
  composerHintRunningSteer: 'Enter 插话（不打断）',
  composerHintQueue: (mod: string): string => `${mod}Enter 排队`,
  composerHintNow: (mod: string): string => `${mod}Enter 立即发送（会停止这一轮）`,
  composerHintSteer: (mod: string): string => `${mod}Enter 插话（不打断）`,
  composerHintModeCycle: 'Shift+Tab 切换模式',
  composerPlaceholderSteer: '继续输入，会直接插话，AI 在下一步就能看到…',
  composerPlaceholderQueue: '继续输入，会排队到这一轮结束后发送…',
  sheetClose: '关闭',
  sheetMcpTitle: 'MCP 服务 · 本对话',
  sheetSkillsTitle: 'Skills（只读）',
  mcpStateConnected: '已连接',
  mcpStatePending: '连接中',
  mcpStateFailed: '连接失败',
  mcpStateDisabled: '本对话已断开',
  mcpTools: (count: number): string => `${count} 个工具`,
  mcpReadonlyNote: '这里只读。本批不提供断开或重连；管理服务请到 Agent 配置 › MCP 服务。',
  mcpEmpty: '没有 MCP 服务',
  skillsReadonlyNote: '这里只读。新增、停用或按设备覆盖请到 Agent 配置 › Skills。',
  skillsEmpty: '没有可用的 Skills',
  diffOpen: '在编辑器打开',
  diffExpand: '展开全部',
  diffCollapse: '收起',
  approvalTitle: '需要你的确认',
  approvalKinds: {
    command: '运行命令',
    file: '修改文件',
    tool: '调用工具',
    other: '操作',
    edit: '修改文件',
    plan: '计划',
  },
  approvalChoices: {
    once: '允许一次',
    session: '本对话都允许',
    reject: '拒绝',
  },
  approvalExpired: '已失效',
  approvalExpiredHint: '这个确认请求已失效，不会再执行',
  approvalStale: '已在其他窗口处理',
  approvalOffline: '连接已断开，此操作保持等待，不会自动执行',
  approvalReconnected: '重连后等待确认',
  approvalWaiting: '等待你的确认',
  approvalSubmitting: '正在提交…',
  errorAuth: '引擎登录或模型服务凭据无效，请在 Agent 配置里检查',
  errorNetwork: '模型服务暂时不可用或连接异常，请稍后重试或检查代理配置',
  errorEngine: '引擎进程异常，已停止本轮',
  errorUnsupported: '当前引擎暂不支持这个操作',
  errorInternal: '对话没有完成，请稍后再试',
  errorRetry: '重试上一条',
  errorDismiss: '关闭提示',
  sendFailed: '消息没有发出去，请稍后再试',
  sendBusy: '对话正在生成中，已刷新状态，请插话、排队或等本轮结束后再发送',
  interruptFailed: '停止没有完成，请稍后再试',
  approveFailed: '确认没有完成，请稍后再试',
  modeFailed: '模式没有切换成功，请稍后再试',
  createFailed: '新建对话没有完成，请稍后再试',
  listFailed: '对话列表读取失败，稍后会重试',
  busy: '对话正在生成，等这一轮结束再发送',
  oldDeviceTitle: '这台设备需要更新',
  oldDeviceBody: '更新后就能在这里和 Antigravity、Codex、OpenCode 对话。文件、编辑和终端照常可用。',
  updateTo: (version: string): string => `更新到 ${version}`,
  viewUpdates: '查看版本与更新',
  engineInstalling: '引擎准备中…',
  engineInstallingHint: '这台设备正在安装引擎，装好后就能开始对话',
  engineFailed: '引擎安装失败',
  engineFailedHint: '引擎没有装好，去「Agent 配置 › 引擎与版本」看看原因',
  engineMissing: '未安装',
  engineNotReady: '引擎还没有准备好',
  /** 系统引擎由设备自己安装与登录，界面不提供安装。 */
  systemEngineMissing: '在设备上安装 agy 并登录后可用',
  systemEngineMissingFor: (binary: string): string => `在设备上安装 ${binary} 并登录后可用`,
  openEngineSettings: '打开 Agent 配置 › 引擎与版本',
  newChat: '新建对话',
  newChatTitle: (engine: string): string => `新建 ${engine} 对话`,
  projectChats: '本项目的对话',
  closeChat: '结束当前对话',
  closeChatConfirm: '结束后这个对话的引擎进程会退出，进行中的回复会停止，历史记录仍保留在设备上。确定结束吗？',
  closeChatFailed: '结束对话没有完成，请稍后再试',
  engineMenu: '对话引擎',
  expand: '展开对话',
  focusInput: '聚焦对话输入框',
  collapse: '收起对话列',
  pendingBadge: '等待确认',
  loadOlder: '加载更早的记录',
  loadOlderLoading: '正在加载更早历史…',
  historyLoadFailed: '加载更早历史失败，请重试',
  loadOlderCount: (count: number): string => `加载更早的记录（还有 ${count} 条）`,
  jumpToBottom: '回到底部',
  /** chat.v3 第三批：计划审阅卡。 */
  planTitle: '计划待审阅',
  planTag: '只做计划',
  planNote: '批准前不会修改任何文件。可选择批准后的执行方式，或直接修改计划正文。',
  planApprove: '批准并执行',
  planEditApprove: '编辑后批准',
  planSaveAndApprove: '保存并批准',
  planExecMenu: '执行方式',
  planExecAcceptEdits: '执行时自动接受编辑',
  planExecDefault: '执行时逐项询问',
  planExecRecommended: '推荐',
  planRevise: '要求修改',
  planRevisePlaceholder: '告诉它还要改什么…',
  planReviseSend: '发送修改意见',
  planLoadFull: '加载完整计划',
  planExpiredHint: '计划审阅已失效，不会再执行',
  /** chat.v3 第三批：消息操作菜单（分叉 / 回退）。 */
  msgActions: '消息操作',
  msgUpdatedAt: (dateTime: string): string => `上次更新：${dateTime}`,
  msgCopy: '复制',
  msgCopied: '已复制这条消息',
  msgFork: '从这里分叉',
  msgForkDesc: '新开一个对话，带上这条消息之前的内容；文件保持现在的样子',
  msgForkOcDesc: '新建会话，带上这条消息之前的内容；这条消息放回输入框，可改写后再发',
  msgRewindFiles: '仅回退代码',
  msgRewindFilesDesc: '对话不变，把文件恢复到发这条消息之前',
  msgForkAndRewind: '分叉并回退代码',
  msgForkAndRewindDesc: '新开对话，同时把文件恢复到发这条消息之前',
  msgRevert: '回退到这里',
  msgRevertDesc: '撤销这条消息及之后的回复和文件改动；下次发送才永久生效',
  msgBashWarn: '只回退用编辑工具改过的文件；命令行（Bash）造成的改动不会回退。',
  msgConfirmRewind: '将把文件恢复到发这条消息之前的样子，当前内容会被覆盖。命令行（Bash）造成的改动不会回退。',
  msgConfirmForkRewind: '将新开一个对话，并把文件恢复到发这条消息之前的样子，当前内容会被覆盖。命令行（Bash）造成的改动不会回退。',
  msgConfirmYes: '确定回退',
  msgConfirmCancel: '取消',
  msgForked: '已从这条消息分叉为新对话',
  msgRewound: (count: number): string =>
    `已恢复 ${count} 个文件。命令行（Bash）造成的改动不会回退。`,
  msgRewoundPartial: (restored: number, failed: number): string =>
    `已恢复 ${restored} 个文件，${failed} 个文件未能回退（命令行 Bash 造成的改动不会回退）：`,
  msgReverted: '已暂存回退到这里，下次发送才永久生效',
  msgActionFailed: '操作没有完成，请稍后再试',
  /** chat.v3 第三批：OpenCode 暂存回退横幅。 */
  revertBanner: (files: number): string =>
    files > 0
      ? `已回退到这里（含 ${files} 个文件改动）· 下次发送将永久提交回退`
      : '已回退到这里 · 下次发送将永久提交回退',
  revertRestore: '恢复',
  revertRestored: '已恢复回退前的内容',
  revertStagedError: '当前处于回退暂存状态，请再次发送以确认提交回退，或先点「恢复」',
  /** chat.v3 第三批：排队项编辑（replace）。 */
  queueEdit: '编辑',
  queueEditSave: '保存',
  queueEditCancel: '取消',
  queueEditFailed: '修改排队内容没有完成，请稍后再试',
  queueStaleHint: '该消息已被修改，保存可能失败',
  /** chat.v3 第三批：主动压缩。 */
  contextCompact: '立即压缩',
  contextCompactRunning: '正在压缩…',
  contextCompactFailed: '触发上下文压缩失败，请稍后再试',
  /** chat.v3 第三批：MCP 会话级控制。 */
  mcpConnect: '启用',
  mcpDisconnect: '断开',
  mcpReconnect: '重连',
  mcpControlNote: '这里的启停与重连只影响本对话；全局配置请到 Agent 配置 › MCP 服务。',
  mcpControlFailed: 'MCP 操作没有完成，请稍后再试',
  /** chat.v3 第三批：改动抽屉与会话导出。 */
  changesButton: '改动',
  sheetChangesTitle: '改动与导出',
  changesScopeTurn: '最近一轮',
  changesScopeChat: '整个对话',
  changesEmpty: '暂无文件改动',
  changesLoading: '正在读取改动…',
  changesFailed: '读取改动失败，请稍后再试',
  exportMarkdown: '导出 Markdown',
  exportJson: '导出 JSON',
  exportDone: '已导出对话',
  exportFailed: '导出对话失败，请稍后再试',
  /** chat.v3 第三批：子会话只读下钻。 */
  childEnter: '查看子会话',
  childBack: '返回主对话',
  childBanner: (title: string): string => `正在查看子会话（只读）：${title}`,
  childReadonlyPlaceholder: '子会话只能查看，返回主对话继续输入',
  childLoading: '正在加载子会话记录…',
  childEmpty: '子会话暂无消息记录',
  childFailed: '读取子会话失败，请稍后再试',
  /** chat.v3 第三批：历史面板（搜索 / 归档 / 重命名 / 未读）。 */
  historySearchPlaceholder: '搜索对话…',
  historyNoMatch: '没有匹配的对话',
  historyActiveTab: '进行中',
  historyArchivedTab: '已归档',
  historyRename: '重命名',
  historyRenameSave: '保存',
  historyRenameCancel: '取消',
  historyRenameFailed: '重命名没有完成，请稍后再试',
  historyArchive: '归档',
  historyUnarchive: '取消归档',
  historyArchiveNeedClose: '请先结束这个对话，再归档',
  historyArchiveConfirmTitle: '结束会话并归档',
  historyArchiveConfirmBody: (label: string, runningSubagents = 0, runningBgTasks = 0): string => {
    const extras: string[] = []
    if (runningSubagents > 0) extras.push(`${runningSubagents} 个运行中子 Agent`)
    if (runningBgTasks > 0) extras.push(`${runningBgTasks} 个后台任务`)
    const extraText = extras.length > 0 ? `以及 ${extras.join('、')}` : ''
    return `对话「${label}」尚未结束。归档前需要先结束会话（会自动停止并回收正在进行的回复${extraText}，历史记录会保留），确定要结束并归档吗？`
  },
  historyArchiveConfirmAction: '结束并归档',
  historyArchiveConfirmCancel: '取消',
  historyArchiveFailed: '归档操作没有完成，请稍后再试',
  historyUnread: '有新回复',
} as const

const ACP_MODE_LABELS: Record<string, string> = {
  default: '默认（逐项确认）', 'accept-edits': '自动接受编辑', plan: '规划', bypassPermissions: '全部放行',
}

/** 每个引擎原生权限模式的人话文案（值域来自 protocol `CHAT_ENGINE_MODES`）。 */
export const CHAT_MODE_LABELS: Record<string, Record<string, string>> = {
  codex: {
    'read-only': '只读',
    auto: '自动',
    'full-access': '完全访问',
  },
  opencode: {
    orchestrator: 'Orchestrator',
    build: '构建',
    plan: '规划',
  },
  agy: ACP_MODE_LABELS,
  dsh: { default: '默认（逐项确认）', bypassPermissions: '全部放行' },
  omo: { 'read-only': '只读', auto: '自动', 'full-access': '完全访问' },
}

const ACP_MODE_DESCRIPTIONS: Record<string, string> = {
  default: '敏感操作逐项确认', 'accept-edits': '自动接受编辑，命令仍需确认',
  plan: '仅规划方案，不修改代码', bypassPermissions: '自动批准全部工具权限请求',
}

/** 每个引擎模式的简短说明（用于模式弹出菜单副文案）。 */
export const CHAT_MODE_DESCRIPTIONS: Record<string, Record<string, string>> = {
  codex: {
    'read-only': '只读检索与分析，禁止写入',
    auto: '工作区内可写，按需审批命令',
    'full-access': '完全访问，无需审批',
  },
  opencode: {
    orchestrator: '主控编排，自动委派子代理',
    build: '直接读写代码并执行命令',
    plan: '只规划与分析，不修改代码',
  },
  agy: ACP_MODE_DESCRIPTIONS,
  dsh: { default: '敏感操作逐项确认', bypassPermissions: '自动批准全部工具权限请求' },
  omo: { 'read-only': '只读分析，禁止修改与写入', auto: '常规工作区操作，高风险确认', 'full-access': '放开全部工具与写入权限' },
}

/** Task / Worktree 隔离与延迟创建文案。 */
export const TASK_UI = {
  tasksSection: 'Tasks',
  sessionsSection: 'Sessions · 主目录',
  newTaskEmptyBtn: '新建 Task（Worktree）',
  newSessionFallback: '改为普通 Session',
  draftBadge: 'Draft 草稿',
  draftTitle: '新建并行任务（延迟创建）',
  draftHint: '先设定目标与配置；发送第一条消息后才会在设备上创建独立 Git Worktree，不提前产生空目录或空分支。',
  modeTask: 'Task · 新 Worktree',
  modeSession: 'Session · 主目录',
  modeTaskDesc: '独立 Git Worktree 工作区与分支，严格隔离编辑器、SCM 与底部终端',
  modeSessionDesc: '直接在项目主目录中运行普通对话，不创建新分支或 worktree',
  baseBranchLabel: '基线分支',
  fetchRemoteLabel: '从远端最新拉起',
  branchNameLabel: '分支名（可选）',
  branchNamePlaceholder: '留空自动生成，例如 feat/fix-auth',
  setupCommandLabel: '初始化脚本（可选）',
  setupCommandPlaceholder: '例如 pnpm install --frozen-lockfile',
  nonGitHint: '当前目录不是 Git 仓库，已切换为「Session · 主目录」模式',
  unsupportedHint: '这台设备尚未升级到支持 Task Worktree 的版本，已回退为主目录 Session',
  loadingBranches: '正在读取分支…',
  draftPromptPlaceholder: '描述这项任务的目标，按 Enter 发送并初始化 Worktree…',
  draftSend: '发送并创建 Task',
  draftSendSession: '发送并开始对话',
  draftCancel: '取消',
  setupTitle: '正在准备隔离 Worktree',
  setupTitleCopy: '正在准备隔离副本',
  setupTitleInplace: '正在准备主目录工作区',
  setupCancelledTitle: '已取消创建并回滚',
  setupFailedTitle: 'Worktree 初始化失败',
  setupFailedTitleCopy: '隔离副本初始化失败',
  setupFailedTitleInplace: '主目录工作区初始化失败',
  setupCancelBtn: '取消并回滚',
  setupCancellingBtn: '正在取消…',
  setupRetryBtn: '重试',
  setupFallbackSessionBtn: '改用主目录 Session',
  setupStageLabels: { fetch: '拉取远端最新', checkout: '创建 Worktree 与分支', files: '拷贝工作区配置', 'setup-script': '运行初始化脚本', agent: '启动 Agent 会话' },
  setupStageLabelsCopy: { fetch: '检查项目目录', checkout: '创建受控隔离副本', files: '同步工作区配置', 'setup-script': '运行初始化脚本', agent: '启动 Agent 会话' },
  setupStageLabelsInplace: { fetch: '检查主目录状态', checkout: '获取主目录写租约', files: '采集目录基线快照', 'setup-script': '运行初始化脚本', agent: '启动 Agent 会话' },
  scopeTaskBadge: 'Task Worktree',
  scopePrimaryBadge: '项目主目录',
  mergedAction: '已合并 · 归档并回收',
  archiveAction: '归档 Task',
  archivedCleaned: '工作区已回收',
  dirtyFilesCount: (count: number): string => `${count} 个未提交改动`,
  unpushedCommitsCount: (count: number): string => `${count} 个未推送提交`,
  refreshMergeStatus: '重新检查合并状态',
  archiveModalTitleMerged: '归档并回收 Worktree',
  archiveModalTitleBlocked: '警告：当前分支尚未合并',
  archiveModalTitleCleaned: '归档历史 Task 记录',
  archiveChecking: '正在检查分支合并与工作区状态…',
  archiveMergedSummary: '该分支已并入基线且工作区干净，可以安全回收物理工作区：',
  archiveNoChangesSummary: '该分支暂无新增改动且工作区干净，可以直接安全回收物理工作区：',
  archiveCheckStopHost: '停止当前 Task 的 Agent Host 运行时',
  archiveCheckStopBgTasks: (subagents: number, bgTasks: number): string => {
    const parts: string[] = []
    if (subagents > 0) parts.push(`${subagents} 个运行中子 Agent`)
    if (bgTasks > 0) parts.push(`${bgTasks} 个后台任务`)
    return `自动停止并回收 ${parts.join('、')}`
  },
  archiveCheckKillTerminals: (count: number): string =>
    count > 0 ? `关闭该 Worktree 下的 ${count} 个专属终端（tmux）` : '该 Worktree 下无活动专属终端',
  archiveCheckRemoveWorktree: (path: string): string => `移除 Worktree 目录：${path}`,
  archiveCheckDeleteBranch: (branch: string): string => `删除本地分支：${branch}`,
  archiveCheckSharedForks: (count: number): string =>
    `另有 ${count} 个未归档的分叉对话共用此 Worktree，本次将保留目录与分支，仅归档当前对话`,
  archiveCleanedNotice: 'Worktree 已回收，本次仅把对话移入已归档列表。',
  archiveBlockedSummary: (branch: string, baseBranch: string): string =>
    `检测到分支 ${branch} 尚未完全合入基线 ${baseBranch}。直接废弃将不可逆地删除工作区改动与本地分支。`,
  archiveConfirmRiskLabel: '我确认放弃未合并改动，强制销毁该 Worktree 与本地分支',
  archiveSubmitMerged: '归档并回收工作区',
  archiveSubmitCleaned: '确认归档',
  archiveSubmitForce: '强制废弃并销毁工作区',
  archiveSuccessToast: (branch: string, shared: boolean, archivedSubtasks = 0): string => {
    const suffix = archivedSubtasks > 0 ? `（含 ${archivedSubtasks} 个子任务）` : ''
    return shared
      ? `已归档 ${branch}（保留共用 Worktree）${suffix}`
      : `已归档并回收 ${branch} 的 Worktree${suffix}`
  },
  scmScopeWorkspace: '工作区改动',
  scmScopeBranch: (baseBranch: string): string => `分支总改动 vs ${baseBranch}`,
  scmBranchAheadCommits: (count: number): string => `领先基线 ${count} 个提交`,
  scmBranchClean: '相对基线暂无新增提交差异',
} as const
