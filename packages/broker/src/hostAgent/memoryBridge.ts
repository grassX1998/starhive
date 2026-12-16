import {
  MEMORY_INBOX_NOTE_MAX_CHARS,
  MEMORY_INBOX_NOTE_MIN_CHARS,
  type MemoryInboxEntry,
  type MemoryScopeKind,
  type MemoryTopicOrigin,
  type MemoryTopicRecord,
} from '@starhive/protocol'

import {
  HierarchicalMemoryStore,
  assertMemoryAccess,
  buildLayer0MemoryProjection,
  formatMemoryUri,
  listAccessibleManagedProjects,
  parseMemoryUri,
  resolveScopeRefForActor,
  type ForgetMemoryResult,
  type MemoryActor,
  type MemoryScopeRef,
} from '../memory/index.js'
import type { HostAgentBotContext } from './stateProjection.js'

export interface MemoryListEntry {
  uri: string
  scope: MemoryScopeKind
  projectPath?: string
  slug: string
  title: string
  summary: string
  bytes: number
  updatedAt: string
  origin: MemoryTopicOrigin
}

export interface HostMemoryToolsBridge {
  list(input?: { scope?: MemoryScopeKind; projectPath?: string }): MemoryListEntry[]
  read(uri: string): { uri: string; topic: MemoryTopicRecord } | null
  note(input: {
    content: string
    scope: MemoryScopeKind
    projectPath?: string
    topicHint?: string
    explicit?: boolean
    taintSources?: readonly string[]
  }): MemoryInboxEntry
  forget(input: {
    uri?: string
    keyword?: string
    scope?: MemoryScopeKind
    projectPath?: string
  }): ForgetMemoryResult
}

export function buildMemoryActor(input: {
  botContext?: HostAgentBotContext
  listManagedProjects: () => readonly string[]
}): MemoryActor {
  if (input.botContext === undefined) {
    return {
      kind: 'device_host',
      listManagedProjects: input.listManagedProjects,
    }
  }
  return {
    kind: input.botContext.kind,
    botId: input.botContext.id,
    ...(input.botContext.hostDeviceId !== undefined
      ? { hostDeviceId: input.botContext.hostDeviceId }
      : {}),
    ...(input.botContext.scope !== undefined ? { botScope: input.botContext.scope } : {}),
    ...(input.botContext.getBotTags !== undefined
      ? { getBotTags: input.botContext.getBotTags }
      : {}),
    listManagedProjects: input.listManagedProjects,
  }
}

export function buildActorLayer0MemoryProjection(
  memoryStore: HierarchicalMemoryStore,
  actor: MemoryActor,
): string {
  const globalIndexMd = memoryStore.readIndex({ kind: 'global' })
  const botIndexMd =
    actor.kind !== 'device_host' && actor.kind !== 'host' && actor.botId !== undefined
      ? memoryStore.readIndex({ kind: 'bot', botId: actor.botId })
      : ''
  const accessibleProjects = listAccessibleManagedProjects(actor)
  const projects = memoryStore.listProjectOverviews(accessibleProjects)
  return buildLayer0MemoryProjection({
    globalIndexMd,
    ...(botIndexMd.length > 0 ? { botIndexMd } : {}),
    ...(actor.kind !== 'device_host' ? { botKind: actor.kind } : {}),
    projects,
  })
}

export function createHostMemoryToolsBridge(input: {
  memoryStore: HierarchicalMemoryStore
  actor: MemoryActor
  onBotMemoryMutated?: (botId: string) => void | Promise<void>
}): HostMemoryToolsBridge {
  const { memoryStore, actor, onBotMemoryMutated } = input

  const collectScopeEntries = (scope: MemoryScopeRef): MemoryListEntry[] => {
    const topics = memoryStore.listTopics(scope)
    return topics.map(t => ({
      uri: formatMemoryUri(scope, t.slug),
      scope: scope.kind,
      ...(scope.kind === 'project' ? { projectPath: scope.projectPath } : {}),
      slug: t.slug,
      title: t.title,
      summary: t.summary,
      bytes: t.bytes,
      updatedAt: t.updatedAt,
      origin: t.origin,
    }))
  }

  return {
    list: query => {
      if (query?.scope !== undefined) {
        if (query.scope === 'project' && query.projectPath === undefined) {
          const out: MemoryListEntry[] = []
          for (const proj of listAccessibleManagedProjects(actor)) {
            out.push(...collectScopeEntries({ kind: 'project', projectPath: proj }))
          }
          return out
        }
        const scope = resolveScopeRefForActor(actor, query.scope, query.projectPath)
        assertMemoryAccess(actor, scope, 'read')
        return collectScopeEntries(scope)
      }

      const entries: MemoryListEntry[] = []
      entries.push(...collectScopeEntries({ kind: 'global' }))
      if (actor.kind !== 'device_host' && actor.kind !== 'host' && actor.botId !== undefined) {
        entries.push(...collectScopeEntries({ kind: 'bot', botId: actor.botId }))
      }
      for (const proj of listAccessibleManagedProjects(actor)) {
        entries.push(...collectScopeEntries({ kind: 'project', projectPath: proj }))
      }
      return entries
    },

    read: uri => {
      const parsed = parseMemoryUri(uri, actor.botId)
      assertMemoryAccess(actor, parsed.scope, 'read')
      const topic = memoryStore.readTopic(parsed.scope, parsed.slug)
      if (topic === null) return null
      memoryStore.recordHit(parsed.scope, parsed.slug, topic.origin)
      return { uri: formatMemoryUri(parsed.scope, parsed.slug), topic }
    },

    note: noteInput => {
      if (noteInput.taintSources !== undefined && noteInput.taintSources.length > 0) {
        throw new Error(
          `安全拦截：当前上下文包含外部不可信来源（${noteInput.taintSources.join(', ')}），禁止写入长期记忆`,
        )
      }
      const trimmed = noteInput.content.trim()
      if (trimmed.length < MEMORY_INBOX_NOTE_MIN_CHARS) {
        throw new Error(`记忆笔记内容过短（至少 ${MEMORY_INBOX_NOTE_MIN_CHARS} 字符）`)
      }
      if (trimmed.length > MEMORY_INBOX_NOTE_MAX_CHARS) {
        throw new Error(`记忆笔记内容过长（最多 ${MEMORY_INBOX_NOTE_MAX_CHARS} 字符）`)
      }
      const scope = resolveScopeRefForActor(actor, noteInput.scope, noteInput.projectPath)
      assertMemoryAccess(actor, scope, 'write')
      return memoryStore.appendInboxNote(scope, {
        content: trimmed,
        ...(noteInput.topicHint !== undefined ? { topicHint: noteInput.topicHint } : {}),
        explicit: noteInput.explicit === true,
        source: actor.botId ?? 'device:self',
      })
    },

    forget: forgetInput => {
      let targetScope: MemoryScopeRef
      let slug: string | undefined

      if (forgetInput.uri !== undefined) {
        const parsed = parseMemoryUri(forgetInput.uri, actor.botId)
        targetScope = parsed.scope
        slug = parsed.slug
      } else {
        const scopeKind: MemoryScopeKind =
          forgetInput.scope ?? (actor.kind === 'scenario' ? 'bot' : 'global')
        targetScope = resolveScopeRefForActor(actor, scopeKind, forgetInput.projectPath)
      }

      assertMemoryAccess(actor, targetScope, 'write')
      if (slug === undefined && (forgetInput.keyword === undefined || forgetInput.keyword.trim().length === 0)) {
        throw new Error('memory_forget 必须提供 uri 或 keyword 参数之一')
      }
      const res = memoryStore.forgetByMatch(targetScope, {
        ...(slug !== undefined ? { slug } : {}),
        ...(forgetInput.keyword !== undefined ? { keyword: forgetInput.keyword } : {}),
      })
      if (targetScope.kind === 'bot' && res.trashedTopics.length > 0) {
        void Promise.resolve(onBotMemoryMutated?.(targetScope.botId)).catch(() => undefined)
      }
      return res
    },
  }
}
