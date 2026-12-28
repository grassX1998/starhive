import type { MemoryScopeKind } from '@starhive/protocol'

import { asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function asMemoryScopeKind(value: unknown): MemoryScopeKind | undefined {
  return value === 'global' || value === 'bot' || value === 'project' ? value : undefined
}

/**
 * 构建分层记忆 Explore 4 原语工具集：
 * - `memory_list`: 浏览当前主体可见的记忆主题目录
 * - `memory_read`: 按 URI 读取指定 L1 主题全文（并递增 hits 统计，不修改 L0）
 * - `memory_note`: 将新线索/显式规则追加至 L2 inbox（不修改 L0，零 Cache 失效）
 * - `memory_forget`: 按 URI 或关键词遗忘 L1 主题（移入 .trash）或 L2 暂存，并重建 L0 索引
 */
export function buildMemoryExploreTools(backend: HostToolsBackend): HostToolDefinition[] {
  if (backend.memory === undefined) return []
  return [
    {
      name: 'memory_list',
      description: 'List memory topics.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['global', 'bot', 'project'] },
          projectPath: { type: 'string' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        if (backend.memory === undefined) {
          return { text: '分层记忆子系统尚未初始化', isError: true }
        }
        const scope = asMemoryScopeKind(input.scope)
        const projectPath = asString(input.projectPath)
        try {
          const entries = backend.memory.list({
            ...(scope !== undefined ? { scope } : {}),
            ...(projectPath !== undefined ? { projectPath } : {}),
          })
          if (entries.length === 0) {
            return { text: '当前作用域下暂无分层记忆主题。' }
          }
          return { text: JSON.stringify(entries) }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      },
    },
    {
      name: 'memory_read',
      description: 'Read memory (global|bot/<slug> or project:<path>/<slug>).',
      inputSchema: {
        type: 'object',
        required: ['uri'],
        properties: {
          uri: { type: 'string' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        if (backend.memory === undefined) {
          return { text: '分层记忆子系统尚未初始化', isError: true }
        }
        const uri = asString(input.uri)
        if (uri === undefined) {
          return { text: '缺少必填参数 uri', isError: true }
        }
        try {
          const res = backend.memory.read(uri)
          if (res === null) {
            return { text: `未找到记忆主题 "${uri}"`, isError: true }
          }
          const t = res.topic
          return {
            text: [
              `# ${t.title} (${res.uri})`,
              `origin: ${t.origin} | confidence: ${t.confidence} | updated_at: ${t.updatedAt}`,
              `summary: ${t.summary}`,
              '',
              t.body,
            ].join('\n'),
          }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      },
    },
    {
      name: 'memory_note',
      description: 'Note to L2 inbox (10..1000 chars; project needs projectPath).',
      inputSchema: {
        type: 'object',
        required: ['content', 'scope'],
        properties: {
          content: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'bot', 'project'] },
          projectPath: { type: 'string' },
          topicHint: { type: 'string' },
          explicit: { type: 'boolean' },
        },
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        if (backend.memory === undefined) {
          return { text: '分层记忆子系统尚未初始化', isError: true }
        }
        const content = asString(input.content)
        const scope = asMemoryScopeKind(input.scope)
        if (content === undefined || scope === undefined) {
          return { text: '缺少必填参数 content 或合法的 scope (global/bot/project)', isError: true }
        }
        const projectPath = asString(input.projectPath)
        const topicHint = asString(input.topicHint)
        const explicit = input.explicit === true
        try {
          const entry = backend.memory.note({
            content,
            scope,
            ...(projectPath !== undefined ? { projectPath } : {}),
            ...(topicHint !== undefined ? { topicHint } : {}),
            explicit,
            ...(ctx.taintSources !== undefined ? { taintSources: ctx.taintSources } : {}),
          })
          return {
            text: `已记录记忆线索 (${scope}${projectPath ? `:${projectPath}` : ''}, id=${entry.id}${explicit ? ', explicit=true' : ''})，将在空闲期自动整理归档。`,
          }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      },
    },
    {
      name: 'memory_forget',
      description: 'Forget memory by uri/keyword.',
      inputSchema: {
        type: 'object',
        properties: {
          uri: { type: 'string' },
          keyword: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'bot', 'project'] },
          projectPath: { type: 'string' },
        },
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.memory === undefined) {
          return { text: '分层记忆子系统尚未初始化', isError: true }
        }
        const uri = asString(input.uri)
        const keyword = asString(input.keyword)
        const scope = asMemoryScopeKind(input.scope)
        const projectPath = asString(input.projectPath)
        try {
          const res = backend.memory.forget({
            ...(uri !== undefined ? { uri } : {}),
            ...(keyword !== undefined ? { keyword } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(projectPath !== undefined ? { projectPath } : {}),
          })
          if (res.trashedTopics.length === 0 && res.removedInboxEntries === 0) {
            return { text: '未找到匹配的记忆主题或暂存条目。' }
          }
          return {
            text: `已遗忘 ${res.trashedTopics.length} 个主题（${res.trashedTopics.join(', ') || '无'}）与 ${res.removedInboxEntries} 条暂存笔记${res.indexRebuilt ? '，并已重建索引' : ''}。`,
          }
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      },
    },
  ]
}
