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
export function buildAdminControlTools(
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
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
      description: '将目标节点白名单内目录注册为托管项目（可选建目录/脚手架/初始化 Git）。',
      inputSchema: {
        type: 'object',
        required: ['projectPath'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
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
        const deviceId = asString(input.deviceId)
        if (options.isRemoteDelegatedTurn === true && deviceId !== undefined) {
          return {
            text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
            isError: true,
          }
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
          ...(deviceId !== undefined ? { deviceId } : {}),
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
      name: 'manage_skill_source',
      description: '管理 Workspace Skills Git 订阅源（action: upsert/sync/delete，仅管理节点可写）。',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['upsert', 'sync', 'delete'] },
          sourceId: { type: 'string', description: 'sync/delete 必填' },
          id: { type: 'string', description: 'upsert 源 ID' },
          name: { type: 'string' },
          repoUrl: { type: 'string', description: 'https://、ssh:// 或 user@host:path' },
          branch: { type: 'string', description: '分支/Tag/Commit（空串追踪默认分支）' },
          subdir: { type: 'string', description: '子目录（默认 skills，空串为根）' },
          authType: { type: 'string', enum: ['ssh', 'token'], description: '默认 ssh' },
          tokenSecretId: { type: 'string' },
          enabled: { type: 'boolean' },
          defaultEngines: { type: 'object', description: '按引擎名（claude/codex/opencode/agy/dsh）的布尔映射' },
          autoSyncIntervalMin: { type: ['number', 'null'], description: '5..10080，null/0 关闭' },
          syncNow: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const action = asString(input.action)
        if (action === 'sync') {
          if (backend.syncSkillSource === undefined) {
            return { text: '当前节点未启用 Skills 订阅源同步能力', isError: true }
          }
          const sourceId = asString(input.sourceId) ?? asString(input.id)
          if (sourceId === undefined) {
            return { text: '缺少必填参数 sourceId', isError: true }
          }
          const res = await backend.syncSkillSource(sourceId)
          return { text: JSON.stringify(res, null, 2), ...(res.ok ? {} : { isError: true }) }
        }
        if (action === 'delete') {
          if (backend.deleteSkillSource === undefined) {
            return { text: '当前节点未启用 Skills 订阅源删除能力', isError: true }
          }
          const sourceId = asString(input.sourceId) ?? asString(input.id)
          if (sourceId === undefined) {
            return { text: '缺少必填参数 sourceId', isError: true }
          }
          const res = await backend.deleteSkillSource(sourceId)
          return { text: JSON.stringify(res, null, 2) }
        }
        if (action !== 'upsert') {
          return { text: '参数无效：action 仅支持 upsert、sync 或 delete', isError: true }
        }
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
            text: `参数无效：defaultEngines 仅允许 ${ENGINE_NAMES.join('/')} 布尔键值`,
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
  )

  return tools
}
