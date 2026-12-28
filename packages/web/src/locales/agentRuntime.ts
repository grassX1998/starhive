import { formatEngineVersionLabel, isSystemEngineVersion } from './engineVersion'

/** Agent 配置中心：引擎运行态、导入向导、密钥与横幅文案。 */
export const AGENT_RUNTIME_UI = {
  engines: {
    title: '引擎版本',
    lead: '图形对话用到的引擎由 starhive 统一安装到各设备，只在版本变化或缺失时安装。',
    lockHint: '托管引擎锁定版本 · 系统引擎支持设备本机自更新',
    autoInstall: '自动安装',
    autoInstallHint:
      '设备上线、锁定版本变化或发现缺失时自动安装；已就绪的不会重装，进行中的对话不受影响。',
    autoOn: '开',
    autoOff: '关',
    autoOnToast: '已开启自动安装',
    autoOffToast: '已关闭自动安装，缺失的引擎需要手动安装',
    devicePolicy: (host: string): string => `在 ${host} 上`,
    devicePolicyHint: '按锁定版本安装；也可以让这台设备不安装',
    install: '安装',
    installNow: '立即安装',
    manual: '手动安装',
    dontInstall: '在此设备不安装',
    installToast: (host: string, engine: string): string => `正在 ${host} 上安装 ${engine}`,
    dontInstallToast: (host: string, engine: string): string =>
      `${host} 不再安装 ${engine}（已装的保留，不再更新）`,
    installAgainToast: (host: string, engine: string): string =>
      `${host} 将按锁定版本安装 ${engine}`,
    installStatus: '安装与运行状态',
    fails: (count: number): string => `${count} 项失败`,
    tableDevice: '设备',
    tablePlugin: 'Agent 插件',
    tableEnabled: '本机启用',
    tableInstall: '安装与版本',
    tableAuth: '登录态',
    tableOps: '操作',
    openPluginConfig: '配置 →',
    expandMissing: '展开明细',
    collapseMissing: '收起未安装项',
    searchPlaceholder: '筛选插件或设备…',
    noDevices: '暂无已接入设备。',
    noMatches: '当前筛选条件下没有匹配的插件或设备。',
    authFollowProvider: '跟随 Provider',
    clientLoginHint: '需客户端登录',
    copyError: '复制错误',
    errorCopied: (host: string, label: string): string => `已复制 ${host} · ${label} 的错误日志`,
    statusReady: '已就绪',
    statusInstalling: (progress: number): string => `安装中 ${Math.round(progress * 100)}%`,
    statusMissing: '需安装',
    statusFailed: '失败',
    statusNotInstalled: '未安装',
    statusCurrent: (version: string): string => `当前 ${version}`,
    statusLastReport: '上次报告',
    installingHint: '对话不受影响',
    offlineInstall: '离线，上线后自动安装',
    deviceOutdated: '设备端需要更新',
    deviceOutdatedHint: '更新后才能统一安装',
    notInstallCell: '不安装',
    notInstallHint: '已设置为此设备不用',
    retry: '重试',
    viewReason: '查看原因',
    legend:
      '已就绪 = 版本一致可用 · 安装中 = 正在下载或安装 · 需安装 = 缺失或版本不一致 · 失败 = 可查看原因后重试，原有版本不受影响。',
    sections: '安装状态',
    /** 托管引擎安装与版本展示文案。 */
    systemTitle: 'Antigravity（Broker 托管）',
    systemHint: (label = 'Antigravity', version?: string): string => {
      const ver = formatEngineVersionLabel(version)
      return ver === ''
        ? `${label} 由 Broker 统一托管安装到隔离目录，支持按目标版本批量下发与自动热更新。`
        : `${label} 由 Broker 统一托管安装到隔离目录（当前目标 ${ver}），支持一键下发与自动热更新。`
    },
    systemOn: '启用',
    systemOff: '停用',
    systemDevice: (host: string): string => `Antigravity 在 ${host} 上`,
    systemDeviceHint: '可以只在这台设备上启用或停用',
    systemInherit: (enabled: boolean): string => `跟随全局（${enabled ? '启用' : '停用'}）`,
    systemColumn: 'Broker 托管',
    statusSystem: (version: string | undefined): string => {
      const ver = formatEngineVersionLabel(version)
      return ver === '' ? '已安装' : `已安装 · ${ver}`
    },
    statusSystemMissing: '未安装',
    statusSystemMissingHint: (version?: string): string => {
      const ver = isSystemEngineVersion(version) ? '' : formatEngineVersionLabel(version)
      return ver === ''
        ? '尚未下发安装，可点击右侧「安装」由 Broker 一键部署'
        : `尚未下发安装，可点击「安装」由 Broker 部署 ${ver}`
    },
    statusSystemFailed: '安装失败',
    statusSystemUpdating: '安装中',
    targetVersionTag: (version: string): string => {
      const ver = formatEngineVersionLabel(version)
      return ver === '' ? '目标' : `目标 ${ver}`
    },
    syncToVersion: (version: string): string => {
      const ver = formatEngineVersionLabel(version)
      return ver === '' ? '同步' : `同步 ${ver}`
    },
    installFailedToast: (host: string, label: string): string => `向 ${host} 下发安装 ${label} 失败`,
    updateSystem: '同步',
    updatingSystem: '下发中…',
    updateSystemToast: (host: string, label = 'Agent', version?: string): string => {
      const ver = isSystemEngineVersion(version) ? '' : formatEngineVersionLabel(version)
      return ver === ''
        ? `已向 ${host} 下发安装 ${label}`
        : `已向 ${host} 下发 ${label} ${ver}`
    },
    opencodePluginsTitle: 'OpenCode 插件与轻量模型',
    opencodePluginsLead: '统一管理 OpenCode 的 small_model、oh-my-opencode-slim 编排插件与 opencode-dcp 上下文压缩插件。',
    opencodeSmallModel: '轻量模型（small_model）',
    opencodeSmallModelNone: '不单独指定',
    opencodePermissionMode: '权限确认模式',
    opencodePermissionModeHint:
      '自动允许会为所有 agent 写入 "*": "allow"（保留显式禁编辑等 deny 规则），避免访问工作区外目录时频繁询问',
    opencodePermissionAuto: '自动允许',
    opencodePermissionAsk: '按默认询问',
    opencodeOmoTitle: 'oh-my-opencode-slim',
    opencodeOmoHint: '接管主会话为 orchestrator，由上方 5 角色 Subagents 自动合成插件配置',
    opencodeOmoVersion: '插件版本',
    opencodeOmoDisabled: '停用内置角色',
    opencodeOmoDisabledHint: '逗号分隔，如 observer',
    opencodeOmoMcps: 'Orchestrator MCP 规则',
    opencodeOmoAppend: 'Orchestrator 追加策略（orchestrator_append.md）',
    opencodeOmoAppendPlaceholder: '追加到 orchestrator 系统提示词末尾的委派与计划策略',
    opencodeDcpTitle: '@tarquinen/opencode-dcp',
    opencodeDcpHint: '长对话动态上下文压缩（写入 dcp.jsonc）',
    opencodeDcpVersion: '插件版本',
    opencodeDcpMinLimit: '最小触发上下文',
    opencodeDcpMaxLimit: '最大触发上下文',
    opencodeDcpSubAgents: '允许压缩子代理上下文',
    updateSystemFailed: (cmd = 'agy update'): string => `触发 ${cmd} 失败`,
    statusSystemDisabled: '已在 Agent 配置中停用',
  },

  wizard: {
    title: '导入现有配置',
    steps: ['选择设备', '选择内容', '补填密钥', '确认导入'],
    selectDeviceHint:
      '选一台设备，读取它上面现有的 Codex、OpenCode 配置。只读取，不会改动那台设备。',
    local: '本机',
    offlineCannotRead: '离线，无法读取',
    reading: '正在读取…',
    readConfig: '读取配置',
    cancel: '取消',
    back: '上一步',
    next: '下一步',
    later: '稍后填写，下一步',
    import: '导入',
    scanning: '正在读取…',
    emptyResult: (host: string): string => `${host} 上没有找到可导入的配置`,
    emptyResultHint: '这台设备上没有 Codex 或 OpenCode 的个人配置。可以换一台设备，或从空白开始。',
    close: '关闭',
    step2Hint: (host: string): string => `在 ${host} 上找到以下内容，取消勾选的不会导入。`,
    groupCount: (count: number): string => `${count}`,
    selected: (count: number): string => `已选 ${count} 项`,
    existingTag: '已存在，勾选则覆盖',
    codexConfirmTag: 'Codex 中需确认',
    modelKeyNeeded: '密钥需要重新填写',
    skippedTitle: '已跳过 · 本期不管理',
    skippedHint: '不导入，设备上的原样保留',
    keyStepHint:
      '导入不会读取设备上的密钥原文。需要的密钥在这里重新填写，也可以稍后在对应页面填写。',
    noSecretNeeded: '所选内容不需要密钥。',
    modelKey: 'magpie 的密钥',
    modelKeyHint: '模型服务必需；不填则图形对话暂时不能用',
    mcpToken: (name: string): string => `${name} 请求头令牌`,
    mcpTokenHint: '如果这个服务需要令牌',
    filled: '已填写',
    refill: '重填',
    pasteSecret: '粘贴密钥',
    saveSecret: '保存',
    valueRequired: '请先粘贴密钥',
    targetTitle: '用在哪里',
    targetGlobal: '作为全局配置（推荐）',
    targetGlobalHint: '所有设备的图形对话都会用上；之后可以按设备单独调整',
    targetDevice: (host: string): string => `只用于 ${host}`,
    targetDeviceHint: '其他设备不会收到',
    willImport: '将导入',
    needConfirm: (count: number): string => `导入后有 ${count} 项需要你确认`,
    needConfirmBody: (names: string): string =>
      `${names} 限制了可用工具，Codex 无法表达这种限制。确认前它们不会出现在 Codex 对话里，其他引擎不受影响。`,
    keyMissingTitle: '模型服务的密钥还没填',
    keyMissingBody: '导入后到「模型服务」填写，之前图形对话暂时不能用。',
    imported: (count: number, target: string): string => `已导入 ${count} 项${target}`,
    importedGlobalTarget: '，同步到在线设备',
    importedDeviceTarget: (host: string): string => `，只用于 ${host}`,
    scanFailed: '读取配置没有完成，请稍后再试。',
    applyFailed: '导入没有完成，请稍后再试。',
  },

  secrets: {
    configured: (time: string): string => `已配置${time === '' ? '' : ` · ${time}更新`}`,
    needsValue: '需要填写',
    notSet: '未设置',
    fill: '填写',
    replace: '替换',
    clear: '清除',
    clearHint: '清除后，用到这个密钥的对话会连不上。',
    clearOk: '清除',
    save: '保存',
    cancel: '取消',
    pastePlaceholder: '粘贴新的密钥',
    valueRequired: '请先粘贴密钥',
    hintGlobal: '保存后不再显示原文',
    hintDevice: (_host: string): string => `替换后只在这台设备使用`,
    justNow: '刚刚',
  },

  empty: {
    welcomeTitle: '统一管理图形对话的 Agent 配置',
    welcomeBody:
      '模型服务、全局指令、Skills、MCP 服务和 Subagents 在这里设置一次，所有设备上的图形对话都会用上；也可以给某台设备单独调整。',
    importFrom: (host: string): string => `从 ${host} 导入现有配置`,
    startBlank: '从空白开始',
    footnote: '导入只读取那台设备上的配置，不会改动它。插件和 Hooks 本期不管理。',
    sectionSkills: '还没有 Skills',
  },

  banner: {
    readOnly: '你当前只能查看，修改需要管理员登录。',
    deviceOffline: (host: string, seen: string): string =>
      `${host} 离线（${seen}在线）。修改会先保存，它上线后自动生效。`,
    deviceOutdated: (host: string): string =>
      `${host} 的设备端版本较旧，更新后才能使用统一的 Agent 配置。`,
    update: '去更新',
    modelKeyMissing: '模型服务还没有密钥，图形对话暂时无法使用。',
    goFill: '去填写',
  },

  errors: {
    loadTitle: '暂时读不到 Agent 配置',
    loadBody: 'starhive 服务没有响应。已保存的配置不受影响，设备上的对话照常可用。',
    saveInvalid: '有需要修正的地方，先处理再保存。',
  },
} as const
