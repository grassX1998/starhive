import type { DeviceSummary, Project } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import type { PersistedTab } from './persistence'
import {
  planMigration,
  runMigration,
  type MigrationApi,
  type MigrationPlan,
  type MigrationStorage,
} from './migrateV1'
import { projectKey } from './projects'
import {
  createWorkspaceState,
  keyForProject,
  toSerializableWorkspace,
  type ActiveSelection,
  type SerializableWorkspace,
} from './workspaceState'

const HOME = '/home/u'
const AT = '2026-11-20T00:00:00.000Z'

function device(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'd-1',
    hostname: 'node-a',
    os: 'Linux',
    arch: 'x86_64',
    version: '0.1.1',
    status: 'online',
    lastSeenAt: AT,
    home: HOME,
    ...overrides,
  }
}

function project(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: AT }
}

function editor(deviceId: string, rootPath: string): PersistedTab {
  return { type: 'editor', deviceId, rootPath, label: rootPath.split('/').at(-1) ?? rootPath }
}

function chat(deviceId: string, cwd: string, chatId: string): PersistedTab {
  return { type: 'chat', deviceId, chatId, engine: 'claude', cwd, label: 'Claude' }
}

function terminal(deviceId: string, cwd: string, session: string): PersistedTab {
  return {
    type: 'terminal',
    deviceId,
    session,
    kind: 'shell',
    cwd,
    displayName: 'Shell',
  }
}

class FakeApi implements MigrationApi {
  projects: Project[] = []
  supported = true
  failList: unknown = undefined
  readonly failAdd = new Set<string>()
  readonly addCalls: string[] = []

  async listProjects(): Promise<{ supported: true; projects: Project[] } | { supported: false }> {
    if (this.failList !== undefined) throw this.failList
    if (!this.supported) return { supported: false }
    return { supported: true, projects: [...this.projects] }
  }

  async addProject(deviceId: string, path: string): Promise<Project> {
    const key = projectKey(deviceId, path)
    this.addCalls.push(key)
    if (this.failAdd.has(key)) throw new Error(`cannot add ${key}`)
    const existing = this.projects.find(item => keyForProject(item) === key)
    if (existing !== undefined) return existing
    const created = project(deviceId, path)
    this.projects.push(created)
    return created
  }
}

class FakeStorage implements MigrationStorage {
  readonly workspaces = new Map<string, SerializableWorkspace>()
  active: ActiveSelection = null
  marker = false
  failWrite = false

  readWorkspace(key: string): SerializableWorkspace | undefined {
    return this.workspaces.get(key)
  }

  writeWorkspace(key: string, workspace: SerializableWorkspace): void {
    if (this.failWrite) throw new Error('quota exceeded')
    this.workspaces.set(key, workspace)
  }

  readActive(): ActiveSelection {
    return this.active
  }

  writeActive(active: ActiveSelection): void {
    this.active = active
  }

  readMigrationMarker(): boolean {
    return this.marker
  }

  writeMigrationMarker(): void {
    if (this.failWrite) throw new Error('marker write failed')
    this.marker = true
  }

  snapshot(): { workspaces: Record<string, SerializableWorkspace>; active: ActiveSelection } {
    return { workspaces: Object.fromEntries(this.workspaces), active: this.active }
  }
}

const DEVICES = [device()]

describe('planMigration：等待快照与 hub 能力', () => {
  it('hub 快照未到 / 不支持 / 404 时都不迁移', async () => {
    const tabs = [editor('d-1', `${HOME}/a`)]
    expect(planMigration(tabs, {}, DEVICES, null)).toEqual({
      ready: false,
      reason: 'awaiting-hub',
    })
    expect(planMigration(tabs, {}, DEVICES, 'unsupported')).toEqual({
      ready: false,
      reason: 'unsupported',
    })

    const api = new FakeApi()
    api.supported = false
    const storage = new FakeStorage()
    const unsupported = planMigration(tabs, {}, DEVICES, 'unsupported')
    const outcome = await runMigration(unsupported, api, storage)
    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toBe('unsupported')

    const ready = planMigration(tabs, {}, DEVICES, [])
    expect(ready.ready).toBe(true)
    expect((await runMigration(ready, api, storage)).reason).toBe('unsupported')
    expect(api.addCalls).toEqual([])
    expect(storage.marker).toBe(false)
  })
})

describe('planMigration：editor 根目录优先，chat/terminal 按 cwd 归类', () => {
  it('只 POST 缺失项目，并生成 active/现场', async () => {
    const api = new FakeApi()
    api.projects = [project('d-1', `${HOME}/work`)]
    const storage = new FakeStorage()
    const tabs = [
      editor('d-1', `${HOME}/work/sub`),
      chat('d-1', `${HOME}/work/sub`, 'chat-1'),
      terminal('d-1', `${HOME}/work/app`, 'shell-1'),
      terminal('d-1', '/tmp/loose', 'shell-2'),
    ]

    const plan = planMigration(tabs, {}, DEVICES, api.projects)
    if (!plan.ready) throw new Error('plan should be ready')
    expect(plan.projects).toEqual([{ deviceId: 'd-1', path: `${HOME}/work/sub` }])
    expect(plan.workspaces.map(item => item.key).sort()).toEqual(
      [projectKey('d-1', `${HOME}/work`), projectKey('d-1', `${HOME}/work/sub`)].sort(),
    )
    expect(
      plan.workspaces.find(item => item.key === projectKey('d-1', `${HOME}/work/sub`))?.workspace
        .activeChatId,
    ).toBe('chat-1')
    expect(plan.active).toEqual({
      type: 'project',
      key: projectKey('d-1', `${HOME}/work/sub`),
    })

    const outcome = await runMigration(plan, api, storage)
    expect(outcome.status).toBe('done')
    expect(outcome.added).toEqual([projectKey('d-1', `${HOME}/work/sub`)])
    expect(api.addCalls).toEqual([projectKey('d-1', `${HOME}/work/sub`)])
    expect([...storage.workspaces.keys()].sort()).toEqual(
      plan.workspaces.map(item => item.key).sort(),
    )
    expect(storage.active).toEqual(plan.active)
    expect(storage.marker).toBe(true)
  })

  it('离线设备不阻塞其他设备', async () => {
    const api = new FakeApi()
    const storage = new FakeStorage()
    const devices = [device(), device({ deviceId: 'd-2', status: 'offline' })]
    const tabs = [editor('d-1', `${HOME}/a`), editor('d-2', `${HOME}/b`)]

    const plan = planMigration(tabs, {}, devices, [])
    if (!plan.ready) throw new Error('plan should be ready')
    expect(plan.projects.map(item => item.deviceId)).toEqual(['d-1', 'd-2'])
    expect((await runMigration(plan, api, storage)).status).toBe('done')
    expect(api.projects.map(item => `${item.deviceId}:${item.path}`)).toEqual([
      `d-1:${HOME}/a`,
      `d-2:${HOME}/b`,
    ])
  })

  it('兼容无 type 的旧终端，坏条目逐项跳过', () => {
    const legacy = {
      deviceId: 'd-1',
      session: 'legacy-shell',
      kind: 'shell',
      cwd: `${HOME}/work`,
      displayName: 'Shell',
    } as unknown as PersistedTab
    const tabs = [
      { type: 'editor', deviceId: 'd-1' } as unknown as PersistedTab,
      legacy,
      editor('d-1', `${HOME}/work`),
    ]

    const plan = planMigration(tabs, {}, DEVICES, [])
    if (!plan.ready) throw new Error('plan should be ready')
    expect(plan.skipped).toEqual([{ index: 0, tab: 'editor', reason: 'invalid-tab' }])
    expect(plan.projects).toEqual([{ deviceId: 'd-1', path: `${HOME}/work` }])
    expect(plan.active).toEqual({ type: 'project', key: projectKey('d-1', `${HOME}/work`) })
  })

  it('旧 preview 对话不写入 activeChatId，但仍参与项目推导', () => {
    const plan = planMigration(
      [chat('d-1', `${HOME}/preview`, 'previewclaud')],
      {},
      DEVICES,
      [],
    )
    if (!plan.ready) throw new Error('plan should be ready')
    const key = projectKey('d-1', `${HOME}/preview`)
    expect(plan.projects).toEqual([{ deviceId: 'd-1', path: `${HOME}/preview` }])
    expect(plan.workspaces[0]).toMatchObject({ key, workspace: { activeChatId: null } })
    expect(plan.active).toEqual({ type: 'project', key })
  })

  it('已有 active.v2 优先保留；没有时取 v1 首个可恢复目标', () => {
    const tabs = [
      terminal('d-1', '/tmp/loose', 'shell-1'),
      editor('d-1', `${HOME}/work`),
    ]
    const first = planMigration(tabs, {}, DEVICES, [])
    if (!first.ready) throw new Error('plan should be ready')
    expect(first.active).toEqual({ type: 'loose', deviceId: 'd-1', session: 'shell-1' })

    const kept = planMigration(tabs, {}, DEVICES, [], {
      active: { type: 'project', key: projectKey('d-1', `${HOME}/work`) },
    })
    if (!kept.ready) throw new Error('plan should be ready')
    expect(kept.active).toEqual({ type: 'project', key: projectKey('d-1', `${HOME}/work`) })
  })

  it('不覆盖已有 v2 现场，也不把 v1 dock 宽度盖到已有现场上', () => {
    const key = projectKey('d-1', `${HOME}/work`)
    const existing: SerializableWorkspace = toSerializableWorkspace(
      createWorkspaceState({ layout: { chatWidth: 500 } }),
    )
    const plan = planMigration(
      [editor('d-1', `${HOME}/work`)],
      { 'editor\u0000d-1\u0000/home/u/work': { open: true, width: 320 } },
      DEVICES,
      [],
      { workspaces: { [key]: existing } },
    )
    if (!plan.ready) throw new Error('plan should be ready')
    expect(plan.workspaces).toEqual([])
  })
})

describe('runMigration：可重试执行器', () => {
  it('GET 失败时不写标记，返回 partial', async () => {
    const api = new FakeApi()
    api.failList = new Error('network down')
    const storage = new FakeStorage()
    const plan = planMigration([editor('d-1', `${HOME}/a`)], {}, DEVICES, [])
    const outcome = await runMigration(plan, api, storage)
    expect(outcome.status).toBe('partial')
    expect(outcome.failures[0]?.step).toBe('list')
    expect(storage.marker).toBe(false)
  })

  it('部分 POST 成功后刷新再跑：补齐其余项目后才写标记', async () => {
    const api = new FakeApi()
    const storage = new FakeStorage()
    const tabs = [editor('d-1', `${HOME}/a`), editor('d-1', `${HOME}/b`)]
    const keyB = projectKey('d-1', `${HOME}/b`)
    api.failAdd.add(keyB)

    const first = await runMigration(planMigration(tabs, {}, DEVICES, []), api, storage)
    expect(first.status).toBe('partial')
    expect(first.added).toEqual([projectKey('d-1', `${HOME}/a`)])
    expect(storage.marker).toBe(false)
    expect(storage.workspaces.has(keyB)).toBe(false)
    expect(storage.workspaces.has(projectKey('d-1', `${HOME}/a`))).toBe(true)

    api.failAdd.delete(keyB)
    const second = await runMigration(
      planMigration(tabs, {}, DEVICES, api.projects, storage.snapshot()),
      api,
      storage,
    )
    expect(second.status).toBe('done')
    expect(second.added).toEqual([keyB])
    expect(second.written).toContain(keyB)
    expect(storage.marker).toBe(true)
    expect(api.projects.map(item => keyForProject(item)).sort()).toEqual(
      [projectKey('d-1', `${HOME}/a`), keyB].sort(),
    )
  })

  it('重复执行幂等：完成标记生效后不再 POST / 覆盖现场', async () => {
    const api = new FakeApi()
    const storage = new FakeStorage()
    const plan = planMigration([editor('d-1', `${HOME}/a`)], {}, DEVICES, [])
    expect((await runMigration(plan, api, storage)).status).toBe('done')
    const calls = [...api.addCalls]
    const written = [...storage.workspaces.entries()]

    expect((await runMigration(plan, api, storage)).status).toBe('already-done')
    expect(api.addCalls).toEqual(calls)
    expect([...storage.workspaces.entries()]).toEqual(written)
  })

  it('迁移完成后再移除的项目不复活', async () => {
    const api = new FakeApi()
    const storage = new FakeStorage()
    const tabs = [editor('d-1', `${HOME}/a`)]
    const plan = planMigration(tabs, {}, DEVICES, [])
    expect((await runMigration(plan, api, storage)).status).toBe('done')
    const calls = api.addCalls.length

    api.projects = []
    const again = await runMigration(
      planMigration(tabs, {}, DEVICES, api.projects, storage.snapshot()),
      api,
      storage,
    )
    expect(again.status).toBe('already-done')
    expect(api.addCalls).toHaveLength(calls)
    expect(api.projects).toEqual([])
  })

  it('两个窗口各自迁移：POST 幂等，已有现场与 active 不被覆盖', async () => {
    const api = new FakeApi()
    const first = new FakeStorage()
    const second = new FakeStorage()
    const key = projectKey('d-1', `${HOME}/a`)
    const custom = toSerializableWorkspace(createWorkspaceState({ layout: { chatWidth: 500 } }))
    second.workspaces.set(key, custom)
    second.active = { type: 'loose', deviceId: 'd-1', session: 'loose-1' }

    const tabs = [editor('d-1', `${HOME}/a`)]
    const firstPlan = planMigration(tabs, {}, DEVICES, [], first.snapshot())
    const secondPlan = planMigration(tabs, {}, DEVICES, [], second.snapshot())
    expect((await runMigration(firstPlan, api, first)).status).toBe('done')
    expect((await runMigration(secondPlan, api, second)).status).toBe('done')

    expect(api.projects.map(item => keyForProject(item))).toEqual([key])
    expect(first.workspaces.get(key)).toBeDefined()
    expect(second.workspaces.get(key)).toEqual(custom)
    expect(second.active).toEqual({ type: 'loose', deviceId: 'd-1', session: 'loose-1' })
    expect(first.marker).toBe(true)
    expect(second.marker).toBe(true)
  })

  it('现场写入失败时不写完成标记', async () => {
    const api = new FakeApi()
    const storage = new FakeStorage()
    storage.failWrite = true
    const plan: MigrationPlan = planMigration([editor('d-1', `${HOME}/a`)], {}, DEVICES, [])
    const outcome = await runMigration(plan, api, storage)
    expect(outcome.status).toBe('partial')
    expect(outcome.failures.some(item => item.step === 'workspace')).toBe(true)
    expect(storage.marker).toBe(false)
    expect(api.projects).toHaveLength(1)
  })
})
