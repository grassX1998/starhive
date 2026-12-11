import { ENGINE_NAMES, type EngineName } from '@starhive/protocol'

import type { UpsertSkillSourceInput } from './skillSourcesAdmin.js'
import { asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function asBooleanEngineMap(
  value: unknown,
): Partial<Record<EngineName, boolean>> | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'invalid'
  const out: Partial<Record<EngineName, boolean>> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (!(ENGINE_NAMES as readonly string[]).includes(key) || typeof val !== 'boolean') {
      return 'invalid'
    }
    out[key as EngineName] = val
  }
  return out
}

/** 构建项目注册与 Skills 订阅源管理控制面工具（Skills 订阅源工具仅向具备写权限的管理节点 / 总控 Bot 暴露；写操作严禁后台 event Turn）。 */
export function buildAdminControlTools(backend: HostToolsBackend): HostToolDefinition[] {
  const allowSkillSources =
    backend.canManageSkillSources !== undefined
      ? backend.canManageSkillSources()
      : backend.listSkillSources !== undefined ||
        backend.upsertSkillSource !== undefined ||
        backend.syncSkillSource !== undefined ||
        backend.deleteSkillSource !== undefined

  const tools: HostToolDefinition[] = [
    {
      name: 'list_projects',
      description:
        '查询本机、指定远端设备或全集群在线设备（deviceId="*"）已托管的项目列表及活跃任务/待决策统计。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: '可选目标设备 ID；省略表示本机，传入 "*" 返回全部在线节点托管项目摘要',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        if (deviceId !== undefined) {
          if (backend.listClusterProjects === undefined) {
            return { text: '当前环境未启用跨设备托管项目查询能力', isError: true }
          }
          const projects = await backend.listClusterProjects(deviceId)
          return { text: JSON.stringify({ projects }, null, 2) }
        }
        if (backend.listProjects === undefined) {
          if (backend.listClusterProjects !== undefined) {
            const projects = await backend.listClusterProjects()
            return { text: JSON.stringify({ projects }, null, 2) }
          }
          return { text: '当前环境未启用托管项目查询能力', isError: true }
        }
        const projects = await backend.listProjects()
        return { text: JSON.stringify({ projects }, null, 2) }
      },
    },
    {
      name: 'register_project',
      description:
        '将本机指定目录注册为 Starhive 托管项目（校验路径满足工作区白名单安全边界；支持 createDir=true 在白名单内安全新建不存在的目录、scaffold=true 非破坏性生成 README.md/.gitignore、initGit=true 自动初始化 Git 仓库及初始提交，注册后立即生效并刷新状态板）。',
      inputSchema: {
        type: 'object',
        required: ['projectPath'],
        properties: {
          projectPath: {
            type: 'string',
            description: '本机项目绝对路径（或 ~/...），必须位于允许的工作区白名单子目录内',
          },
          name: { type: 'string', description: '可选自定义项目显示名称' },
          createDir: {
            type: 'boolean',
            description: '可选：目录不存在时是否在白名单内自动创建（默认 false）',
          },
          initGit: {
            type: 'boolean',
            description: '可选：若目录尚非 Git 仓库或无初始 commit，自动初始化 Git 并创建初始提交',
          },
          scaffold: {
            type: 'boolean',
            description: '可选：是否生成基础 README.md 与 .gitignore（绝不覆盖已有文件，默认 false）',
          },
          description: {
            type: 'string',
            description: '可选：写入 README.md 的项目简介（配合 scaffold=true 使用）',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.registerProject === undefined) {
          return { text: '当前设备未启用托管项目注册能力', isError: true }
        }
        const projectPath = asString(input.projectPath)
        if (projectPath === undefined) {
          return { text: '缺少必填参数 projectPath', isError: true }
        }
        if (input.createDir !== undefined && typeof input.createDir !== 'boolean') {
          return { text: '参数无效：createDir 必须为布尔值', isError: true }
        }
        if (input.initGit !== undefined && typeof input.initGit !== 'boolean') {
          return { text: '参数无效：initGit 必须为布尔值', isError: true }
        }
        if (input.scaffold !== undefined && typeof input.scaffold !== 'boolean') {
          return { text: '参数无效：scaffold 必须为布尔值', isError: true }
        }
        const name = asString(input.name)
        const description = asString(input.description)
        const res = await backend.registerProject({
          projectPath,
          ...(name !== undefined ? { name } : {}),
          ...(input.createDir !== undefined ? { createDir: input.createDir } : {}),
          ...(input.initGit !== undefined ? { initGit: input.initGit } : {}),
          ...(input.scaffold !== undefined ? { scaffold: input.scaffold } : {}),
          ...(description !== undefined ? { description } : {}),
        })
        return { text: JSON.stringify(res, null, 2) }
      },
    },
  ]

  if (!allowSkillSources) return tools

  tools.push(
    {
      name: 'list_skill_sources',
      description:
        '查看当前 Workspace 已配置的 Skills Git 订阅源列表（仓库地址、分支、扫描子目录、鉴权方式、默认引擎启停、定时同步间隔与最近同步状态）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async () => {
        if (backend.listSkillSources === undefined) {
          return { text: '当前节点未启用 Skills 订阅源查询能力', isError: true }
        }
        const res = await backend.listSkillSources()
        return { text: JSON.stringify(res, null, 2) }
      },
    },
    {
      name: 'upsert_skill_source',
      description:
        '新增或更新 Workspace Skills Git 订阅源（对齐 Web 端「Agent 配置 → Skills」结构；仅 Root/Trusted 管理节点可写，支持 syncNow 保存后立即拉取同步）。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '可选订阅源 ID（更新既有源或指定新源 ID）' },
          name: { type: 'string', description: '可选展示名称' },
          repoUrl: {
            type: 'string',
            description: 'Git 仓库地址（仅允许 https://、ssh:// 或 user@host:path）',
          },
          url: { type: 'string', description: 'repoUrl 别名' },
          branch: { type: 'string', description: '分支 / Tag / Commit（传空字符串可清空并追踪默认分支）' },
          ref: { type: 'string', description: 'branch 别名' },
          subdir: { type: 'string', description: '仓库内扫描相对子目录（默认 skills，空串表示仓库根）' },
          authType: { type: 'string', enum: ['ssh', 'token'], description: '鉴权方式（默认 ssh）' },
          tokenSecretId: { type: 'string', description: 'authType=token 时引用的 Secret ID' },
          enabled: {
            type: 'boolean',
            description: '便捷开关：批量设置默认启用的全部引擎（claude/codex/opencode/agy）',
          },
          defaultEngines: {
            type: 'object',
            description: '按引擎细粒度设置默认启停（会覆盖 enabled 的批量值）',
            properties: {
              claude: { type: 'boolean' },
              codex: { type: 'boolean' },
              opencode: { type: 'boolean' },
              agy: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          autoSyncIntervalMin: {
            type: ['number', 'null'],
            description: '自动同步间隔（分钟，5..10080；传 null 或 0 关闭自动同步）',
          },
          pullNode: {
            type: 'string',
            description: '兼容参数（Zero-Hub 下由任意 Root/Trusted 管理节点拉取并全网同步）',
          },
          syncNow: { type: 'boolean', description: '保存后是否立即执行一次同步（默认 false）' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.upsertSkillSource === undefined) {
          return { text: '当前节点未启用 Skills 订阅源管理能力', isError: true }
        }
        if (input.authType !== undefined && input.authType !== 'ssh' && input.authType !== 'token') {
          return { text: '参数无效：authType 仅支持 ssh 或 token', isError: true }
        }
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
          return { text: '参数无效：enabled 必须为布尔值', isError: true }
        }
        if (input.syncNow !== undefined && typeof input.syncNow !== 'boolean') {
          return { text: '参数无效：syncNow 必须为布尔值', isError: true }
        }
        if (
          input.autoSyncIntervalMin !== undefined &&
          input.autoSyncIntervalMin !== null &&
          typeof input.autoSyncIntervalMin !== 'number'
        ) {
          return { text: '参数无效：autoSyncIntervalMin 必须为数字或 null', isError: true }
        }
        const defaultEngines = asBooleanEngineMap(input.defaultEngines)
        if (defaultEngines === 'invalid') {
          return {
            text: '参数无效：defaultEngines 仅允许 claude/codex/opencode/agy 布尔键值',
            isError: true,
          }
        }

        const payload: UpsertSkillSourceInput = {
          ...(asString(input.id) !== undefined ? { id: asString(input.id) } : {}),
          ...(asString(input.name) !== undefined ? { name: asString(input.name) } : {}),
          ...(asString(input.repoUrl) !== undefined ? { repoUrl: asString(input.repoUrl) } : {}),
          ...(asString(input.url) !== undefined ? { url: asString(input.url) } : {}),
          ...(typeof input.branch === 'string' ? { branch: input.branch } : {}),
          ...(typeof input.ref === 'string' ? { ref: input.ref } : {}),
          ...(typeof input.subdir === 'string' ? { subdir: input.subdir } : {}),
          ...(input.authType !== undefined ? { authType: input.authType } : {}),
          ...(asString(input.tokenSecretId) !== undefined
            ? { tokenSecretId: asString(input.tokenSecretId) }
            : {}),
          ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
          ...(defaultEngines !== undefined ? { defaultEngines } : {}),
          ...(input.autoSyncIntervalMin !== undefined
            ? { autoSyncIntervalMin: input.autoSyncIntervalMin as number | null }
            : {}),
          ...(asString(input.pullNode) !== undefined ? { pullNode: asString(input.pullNode) } : {}),
          ...(typeof input.syncNow === 'boolean' ? { syncNow: input.syncNow } : {}),
        }
        const res = await backend.upsertSkillSource(payload)
        return { text: JSON.stringify(res, null, 2) }
      },
    },
    {
      name: 'sync_skill_source',
      description: '手动触发同步指定的 Skills Git 订阅源并更新 Workspace Skills 与本地渲染配置。',
      inputSchema: {
        type: 'object',
        required: ['sourceId'],
        properties: {
          sourceId: { type: 'string', description: 'Skills 订阅源 ID' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.syncSkillSource === undefined) {
          return { text: '当前节点未启用 Skills 订阅源同步能力', isError: true }
        }
        const sourceId = asString(input.sourceId)
        if (sourceId === undefined) {
          return { text: '缺少必填参数 sourceId', isError: true }
        }
        const res = await backend.syncSkillSource(sourceId)
        return { text: JSON.stringify(res, null, 2), ...(res.ok ? {} : { isError: true }) }
      },
    },
    {
      name: 'delete_skill_source',
      description: '删除指定的 Skills Git 订阅源，并清理该源托管的 Skills、设备覆盖记录及本地缓存。',
      inputSchema: {
        type: 'object',
        required: ['sourceId'],
        properties: {
          sourceId: { type: 'string', description: 'Skills 订阅源 ID' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.deleteSkillSource === undefined) {
          return { text: '当前节点未启用 Skills 订阅源删除能力', isError: true }
        }
        const sourceId = asString(input.sourceId)
        if (sourceId === undefined) {
          return { text: '缺少必填参数 sourceId', isError: true }
        }
        const res = await backend.deleteSkillSource(sourceId)
        return { text: JSON.stringify(res, null, 2) }
      },
    },
  )

  return tools
}
