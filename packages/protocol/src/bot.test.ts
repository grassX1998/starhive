import { describe, expect, it } from 'vitest'

import {
  BOT_LATERAL_ALLOWED_OPS,
  STARHIVE_BOT_ID,
  botDefinitionSchema,
  botRegistryRecordSchema,
  createBuiltinHostBot,
  createGenesisStarhiveBot,
  hostAgentRemoteTaskCreateBodySchema,
  hostBotIdForDevice,
  isBotScopeEnforced,
  isTargetAllowedForBot,
  isTargetInBotScope,
  parseHostBotDeviceId,
  taskOrchestratorRefSchema,
  type BotDefinition,
  type BotTagsRecord,
} from './index.js'

describe('bot domain schemas and scope matching', () => {
  it('creates valid genesis starhive bot and builtin host bot', () => {
    const genesis = createGenesisStarhiveBot('dev-root', 1000)
    expect(botDefinitionSchema.parse(genesis)).toMatchObject({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      hostDeviceId: 'dev-root',
      scope: { mode: 'cluster' },
      pinned: true,
    })

    const hostBot = createBuiltinHostBot('dev-wsl', 'ivo-wsl', 2000)
    expect(hostBot.id).toBe(hostBotIdForDevice('dev-wsl'))
    expect(parseHostBotDeviceId(hostBot.id)).toBe('dev-wsl')
    expect(parseHostBotDeviceId(STARHIVE_BOT_ID)).toBeNull()
    expect(botRegistryRecordSchema.parse({ version: 1, bots: { [genesis.id]: genesis, [hostBot.id]: hostBot } }).version).toBe(1)
  })

  const scopedBot: BotDefinition = {
    id: 'bot:scn_proxy',
    kind: 'scenario',
    name: 'Proxy Ops',
    description: '代理运维场景',
    personaPrompt: '',
    hostDeviceId: 'ivo-wsl',
    scope: {
      mode: 'scoped',
      deviceIds: ['hk-gw'],
      projects: [{ deviceId: 'nas', projectPath: '/srv/proxy-sync/' }],
      tags: ['domain:proxy'],
      excludeProjects: [{ deviceId: 'hk-gw', projectPath: '/etc/secret-vault' }],
    },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1,
    updatedAt: 1,
  }

  const tags: BotTagsRecord = {
    version: 1,
    deviceTags: { 'jp-gw': ['domain:proxy', 'env:prod'] },
    projectTags: { 'nas:/srv/caddy': ['domain:proxy'] },
  }

  it.each([
    { name: 'explicit deviceId match', target: { deviceId: 'hk-gw', projectPath: '/srv/sing-box' }, expected: true },
    { name: 'excluded project overrides deviceId', target: { deviceId: 'hk-gw', projectPath: '/etc/secret-vault/' }, expected: false },
    { name: 'excluded project blocks dot segment bypass', target: { deviceId: 'hk-gw', projectPath: '/etc/secret-vault/.' }, expected: false },
    { name: 'excluded project blocks parent traversal bypass', target: { deviceId: 'hk-gw', projectPath: '/etc/public/../secret-vault' }, expected: false },
    { name: 'excluded project blocks redundant slashes and nested ..', target: { deviceId: 'hk-gw', projectPath: '/etc//secret-vault/sub/..' }, expected: false },
    { name: 'explicit project match with trailing slash normalization', target: { deviceId: 'nas', projectPath: '/srv/proxy-sync' }, expected: true },
    { name: 'explicit project match rejects traversal to sibling', target: { deviceId: 'nas', projectPath: '/srv/proxy-sync/../private' }, expected: false },
    { name: 'device-level discovery allowed when project on device is in scope', target: { deviceId: 'nas' }, expected: true },
    { name: 'other project on same device rejected', target: { deviceId: 'nas', projectPath: '/srv/private' }, expected: false },
    { name: 'device tag match', target: { deviceId: 'jp-gw', projectPath: '/opt/any' }, expected: true },
    { name: 'project tag match', target: { deviceId: 'nas', projectPath: '/srv/caddy' }, expected: true },
    { name: 'unrelated device rejected', target: { deviceId: 'unknown-box', projectPath: '/tmp' }, expected: false },
  ])('isTargetInBotScope: $name', ({ target, expected }) => {
    expect(isTargetInBotScope(scopedBot, target, tags)).toBe(expected)
  })

  it('allows all targets by default via isTargetAllowedForBot and enforces scope only when enforceScope=true', () => {
    expect(isBotScopeEnforced(scopedBot)).toBe(false)
    expect(isTargetAllowedForBot(scopedBot, { deviceId: 'unknown-box', projectPath: '/tmp' }, tags)).toBe(true)
    expect(isTargetAllowedForBot(scopedBot, { deviceId: 'hk-gw', projectPath: '/etc/secret-vault' }, tags)).toBe(true)

    const restrictedBot: BotDefinition = {
      ...scopedBot,
      scope: { ...scopedBot.scope, enforceScope: true },
    }
    expect(isBotScopeEnforced(restrictedBot)).toBe(true)
    expect(isTargetAllowedForBot(restrictedBot, { deviceId: 'unknown-box', projectPath: '/tmp' }, tags)).toBe(false)
    expect(isTargetAllowedForBot(restrictedBot, { deviceId: 'nas', projectPath: '/srv/proxy-sync' }, tags)).toBe(true)
  })

  it('excludes admin ops from BOT_LATERAL_ALLOWED_OPS and preserves backward-compatible orchestrator/remote schemas', () => {
    expect(BOT_LATERAL_ALLOWED_OPS.has('hostAgent.remote.taskCreate')).toBe(true)
    expect(BOT_LATERAL_ALLOWED_OPS.has('hostAgent.remote.delegate')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('broker.directUpdate')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('sudo.exec')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('exec.start')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('node.webConfig.set')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('flow.remoteCheck')).toBe(false)

    const orch = taskOrchestratorRefSchema.parse({
      deviceId: 'ivo-wsl',
      hostId: 'bot:scn_proxy',
      botId: 'bot:scn_proxy',
      botName: 'Proxy Ops',
      flowRunId: 'run-1',
      boundAt: '2026-12-09T08:00:00.000Z',
    })
    expect(orch.botId).toBe('bot:scn_proxy')

    const remoteBody = hostAgentRemoteTaskCreateBodySchema.parse({
      projectPath: '/srv/proxy-sync',
      title: 'Check cert',
      prompt: 'check tls expiry',
      callerBotId: 'bot:scn_proxy',
      callerBotName: 'Proxy Ops',
    })
    expect(remoteBody.callerBotId).toBe('bot:scn_proxy')
  })
})
