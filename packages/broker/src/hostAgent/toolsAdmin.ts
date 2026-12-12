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
      description: '列出本机、指定设备或全集群（deviceId="*"）已托管项目。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: '设备 ID（省略本机，"*" 全集群）',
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
      description: '将白名单内本机目录注册为托管项目（可选建目录/脚手架/初始化 Git）。',
      inputSchema: {
        type: 'object',
        required: ['projectPath'],
        properties: {
          projectPath: { type: 'string', description: '白名单内绝对路径或 ~/...' },
          name: { type: 'string' },
          createDir: { type: 'boolean', description: '不存在时自动创建（默认 false）' },
          initGit: { type: 'boolean', description: '自动初始化 Git 与初始提交' },
          scaffold: { type: 'boolean', description: '生成 README.md/.gitignore（不覆盖已有）' },
          description: { type: 'string', description: '写入 README.md 的简介' },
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
      description: '查看 Workspace Skills Git 订阅源列表。',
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
      description: '新增或更新 Workspace Skills Git 订阅源（仅管理节点可写）。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          repoUrl: { type: 'string', description: 'https://、ssh:// 或 user@host:path' },
          branch: { type: 'string', description: '分支/Tag/Commit（空串追踪默认分支）' },
          subdir: { type: 'string', description: '扫描子目录（默认 skills，空串为根）' },
          authType: { type: 'string', enum: ['ssh', 'token'], description: '默认 ssh' },
          tokenSecretId: { type: 'string', description: 'authType=token 时的 Secret ID' },
          enabled: { type: 'boolean', description: '批量启停全部默认引擎' },
          defaultEngines: {
            type: 'object',
            description: '按引擎覆写默认启停',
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
            description: '自动同步间隔分钟（5..10080，null/0 关闭）',
          },
          syncNow: { type: 'boolean', description: '保存后立即同步（默认 false）' },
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
      description: '同步指定 Skills Git 订阅源。',
      inputSchema: {
        type: 'object',
        required: ['sourceId'],
        properties: { sourceId: { type: 'string' } },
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
      description: '删除指定 Skills Git 订阅源及关联缓存。',
      inputSchema: {
        type: 'object',
        required: ['sourceId'],
        properties: { sourceId: { type: 'string' } },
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
