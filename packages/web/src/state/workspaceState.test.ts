import type { DeviceSummary, Project, SessionInfo } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { projectKey } from './projects'
import {
  applyWorkspacePatch,
  createWorkspaceState,
  initialWorkspaceV2State,
  resolveWorkspaceLayout,
  selectAllGroups,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  selectSessionsFreshness,
  workspaceV2Reducer,
  type WorkspaceV2State,
} from './workspaceState'

const HOME = '/home/u'

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 10, 20, 0, 0, seconds)).toISOString()
}

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'd-1',
    hostname: 'node-a',
    os: 'Linux',
    arch: 'x86_64',
    version: '0.1.1',
    status: 'online',
    lastSeenAt: at(0),
    home: HOME,
    ...overrides,
  }
}

function makeProject(deviceId: string, path: string, seconds = 0): Project {
  return { deviceId, path, addedAt: at(seconds) }
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'shell-1',
    kind: 'shell',
    cwd: `${HOME}/work`,
    createdAt: at(1),
    pid: 100,
    attachedClients: 0,
    ...overrides,
  }
}

const DEVICE = makeDevice()

function connected(devices: DeviceSummary[] = [DEVICE], gen = 1): WorkspaceV2State {
  const opened = workspaceV2Reducer(initialWorkspaceV2State, {
    type: 'connection-open',
    connectionGen: gen,
  })
  return workspaceV2Reducer(opened, { type: 'devices', devices })
}

function push(state: WorkspaceV2State, projects: Project[]): WorkspaceV2State {
  return workspaceV2Reducer(state, { type: 'projects-push', projects })
}

function dirty(state: WorkspaceV2State, key: string): WorkspaceV2State {
  return workspaceV2Reducer(state, { type: 'workspace-dirty', key, dirty: true })
}

describe('项目同步：连接代次与推送序', () => {
  it('GET 与推送交错：被更新推送超越的回包直接丢弃', () => {
    const projectA = makeProject('d-1', `${HOME}/a`)
    const projectB = makeProject('d-1', `${HOME}/b`)
    let state = connected()
    state = workspaceV2Reducer(state, { type: 'projects-load-start', connectionGen: 1 })
    expect(state.projectsSync).toBe('loading')

    state = push(state, [projectA])
    expect(state.projectsSync).toBe('ready')
    expect(state.pushSeq).toBe(1)

    state = workspaceV2Reducer(state, {
      type: 'projects-loaded',
      connectionGen: 1,
      pushSeq: 0,
      projects: [projectB],
    })
    expect(state.projects).toEqual([projectA])
    expect(state.projectsSync).toBe('ready')
  })

  it('没有推送时，匹配代次与推送序的 GET 回包生效', () => {
    const project = makeProject('d-1', `${HOME}/a`)
    let state = connected()
    state = workspaceV2Reducer(state, { type: 'projects-load-start', connectionGen: 1 })
    state = workspaceV2Reducer(state, {
      type: 'projects-loaded',
      connectionGen: 1,
      pushSeq: 0,
      projects: [project],
    })
    expect(state.projects).toEqual([project])
    expect(state.projectsSync).toBe('ready')
    expect(state.load).toBeNull()
  })

  it('重连后旧连接的回包不生效，断线期间项目列表标记 stale', () => {
    const project = makeProject('d-1', `${HOME}/a`)
    let state = push(connected(), [project])
    state = workspaceV2Reducer(state, { type: 'projects-load-start', connectionGen: 1 })
    state = workspaceV2Reducer(state, { type: 'connection-closed' })
    expect(state.projectsSync).toBe('stale')
    expect(state.load).toBeNull()

    state = workspaceV2Reducer(state, { type: 'connection-open', connectionGen: 2 })
    state = workspaceV2Reducer(state, {
      type: 'projects-loaded',
      connectionGen: 1,
      pushSeq: state.pushSeq,
      projects: [],
    })
    expect(state.projects).toEqual([project])

    state = workspaceV2Reducer(state, { type: 'projects-load-start', connectionGen: 2 })
    state = workspaceV2Reducer(state, {
      type: 'projects-loaded',
      connectionGen: 2,
      pushSeq: state.pushSeq,
      projects: [project],
    })
    expect(state.projectsSync).toBe('ready')
  })

  it('POST/DELETE 回包不覆盖期间更新的列表', () => {
    const projectA = makeProject('d-1', `${HOME}/a`)
    const projectB = makeProject('d-1', `${HOME}/b`)
    const projectC = makeProject('d-1', `${HOME}/c`)
    let state = push(connected(), [projectA])
    expect(state.pushSeq).toBe(1)

    // 期间又收到一次推送（seq=2），旧回包（seq=1）必须作废。
    state = push(state, [projectA, projectB])
    state = workspaceV2Reducer(state, {
      type: 'project-added',
      project: projectC,
      pushSeq: 1,
    })
    expect(state.projects).toEqual([projectA, projectB])

    state = workspaceV2Reducer(state, {
      type: 'project-removed',
      deviceId: 'd-1',
      path: projectB.path,
      pushSeq: 1,
    })
    expect(state.projects).toEqual([projectA, projectB])

    state = workspaceV2Reducer(state, {
      type: 'project-added',
      project: projectC,
      pushSeq: 2,
    })
    expect(state.projects).toEqual([projectA, projectB, projectC])

    state = workspaceV2Reducer(state, {
      type: 'project-removed',
      deviceId: 'd-1',
      path: projectB.path,
      pushSeq: 2,
    })
    expect(state.projects).toEqual([projectA, projectC])
  })

  it('hub 不支持 /api/projects 时标记 unsupported，而不是空列表就绪', () => {
    let state = connected()
    state = workspaceV2Reducer(state, { type: 'projects-load-start', connectionGen: 1 })
    state = workspaceV2Reducer(state, {
      type: 'projects-unsupported',
      connectionGen: 1,
      pushSeq: 0,
    })
    expect(state.projectsSync).toBe('unsupported')

    const after = workspaceV2Reducer(state, {
      type: 'projects-loaded',
      connectionGen: 1,
      pushSeq: 0,
      projects: [makeProject('d-1', `${HOME}/a`)],
    })
    expect(after.projectsSync).toBe('unsupported')
    expect(after.projects).toEqual([])
  })
})

describe('项目移除与设备删除的对账', () => {
  it('移除嵌套项目后，父项目接管其会话', () => {
    const parent = makeProject('d-1', `${HOME}/work`)
    const child = makeProject('d-1', `${HOME}/work/sub`)
    const session = makeSession({ name: 'shell-1', cwd: `${HOME}/work/sub/src` })
    let state = push(connected(), [parent, child])
    state = workspaceV2Reducer(state, { type: 'sessions', deviceId: 'd-1', sessions: [session] })

    expect(
      selectDeviceGroups(state, 'd-1').groups.find(group => group.path === child.path)?.sessions,
    ).toHaveLength(1)

    state = workspaceV2Reducer(state, {
      type: 'project-removed',
      deviceId: 'd-1',
      path: child.path,
      pushSeq: state.pushSeq,
    })
    const groups = selectDeviceGroups(state, 'd-1').groups
    expect(groups.map(group => group.path)).toEqual([parent.path])
    expect(groups[0]?.sessions).toEqual([session])
  })

  it('active 指向被删的干净项目时回退到剩余项目', () => {
    const projectA = makeProject('d-1', `${HOME}/a`)
    const projectB = makeProject('d-1', `${HOME}/b`)
    let state = push(connected(), [projectA, projectB])
    state = workspaceV2Reducer(state, {
      type: 'activate-project',
      key: projectKey('d-1', projectB.path),
    })
    state = workspaceV2Reducer(state, {
      type: 'project-removed',
      deviceId: 'd-1',
      path: projectB.path,
      pushSeq: state.pushSeq,
    })
    expect(state.active).toEqual({ type: 'project', key: projectKey('d-1', projectA.path) })
  })

  it('有草稿的项目被远端移除时转为游离工作区，干净工作区直接清理', () => {
    const dirtyProject = makeProject('d-1', `${HOME}/dirty`)
    const cleanProject = makeProject('d-1', `${HOME}/clean`)
    const remaining = makeProject('d-1', `${HOME}/remaining`)
    const dirtyKey = projectKey('d-1', dirtyProject.path)
    const cleanKey = projectKey('d-1', cleanProject.path)

    let state = push(connected(), [dirtyProject, cleanProject, remaining])
    state = workspaceV2Reducer(state, {
      type: 'workspace-patch',
      key: dirtyKey,
      patch: { openFiles: [{ path: `${dirtyProject.path}/a.ts`, }] },
    })
    state = dirty(state, dirtyKey)
    state = workspaceV2Reducer(state, {
      type: 'workspace-patch',
      key: cleanKey,
      patch: { activeFile: `${cleanProject.path}/b.ts` },
    })
    state = workspaceV2Reducer(state, { type: 'activate-project', key: dirtyKey })

    state = push(state, [remaining])
    expect(state.workspaces[dirtyKey]).toMatchObject({ dirty: true, localReason: 'removed' })
    expect(state.workspaces[cleanKey]).toBeUndefined()
    expect(state.active).toEqual({ type: 'project', key: projectKey('d-1', remaining.path) })
    expect(selectOrphanWorkspaces(state).map(item => item.key)).toEqual([dirtyKey])
  })

  it('设备离线保留现场；设备删除时脏工作区保留并标记 device-deleted', () => {
    const project = makeProject('d-1', `${HOME}/a`)
    const key = projectKey('d-1', project.path)
    let state = push(connected(), [project])
    state = workspaceV2Reducer(state, { type: 'sessions', deviceId: 'd-1', sessions: [makeSession()] })
    state = dirty(state, key)
    state = workspaceV2Reducer(state, { type: 'activate-project', key })

    state = workspaceV2Reducer(state, {
      type: 'devices',
      devices: [makeDevice({ status: 'offline', lastSeenAt: at(10) })],
    })
    expect(state.projects).toEqual([project])
    expect(state.workspaces[key]?.dirty).toBe(true)
    expect(state.active).toEqual({ type: 'project', key })
    expect(selectSessionsFreshness(state, 'd-1')).toBe('stale')

    const second = makeProject('d-2', `${HOME}/b`)
    state = workspaceV2Reducer(state, {
      type: 'devices',
      devices: [makeDevice(), makeDevice({ deviceId: 'd-2', hostname: 'node-b' })],
    })
    state = push(state, [project, second])
    state = workspaceV2Reducer(state, { type: 'device-removed', deviceId: 'd-1' })

    expect(state.projects).toEqual([second])
    expect(state.workspaces[key]).toMatchObject({ dirty: true, localReason: 'device-deleted' })
    expect(state.sessions['d-1']).toBeUndefined()
    expect(state.active).toEqual({ type: 'project', key: projectKey('d-2', second.path) })
  })
})

describe('会话快照与 active', () => {
  it('拒收已删除设备的迟到 listSessions', () => {
    let state = connected()
    state = workspaceV2Reducer(state, { type: 'device-removed', deviceId: 'd-1' })
    state = workspaceV2Reducer(state, {
      type: 'sessions',
      deviceId: 'd-1',
      sessions: [makeSession()],
    })
    expect(state.sessions['d-1']).toBeUndefined()
  })

  it('active loose 的会话消失后回退', () => {
    let state = connected()
    state = workspaceV2Reducer(state, {
      type: 'sessions',
      deviceId: 'd-1',
      sessions: [makeSession({ name: 'loose-1', cwd: '/tmp/other' })],
    })
    state = workspaceV2Reducer(state, {
      type: 'activate-loose',
      deviceId: 'd-1',
      session: 'loose-1',
    })
    expect(state.active).toEqual({ type: 'loose', deviceId: 'd-1', session: 'loose-1' })

    state = workspaceV2Reducer(state, { type: 'sessions', deviceId: 'd-1', sessions: [] })
    expect(state.active).toBeNull()
  })

  it('归属按剩余项目实时重算，跨设备互不影响', () => {
    const first = makeProject('d-1', `${HOME}/a`)
    const second = makeProject('d-2', `${HOME}/a`)
    const devices = [makeDevice(), makeDevice({ deviceId: 'd-2', hostname: 'node-b' })]
    let state = push(connected(devices), [first, second])
    state = workspaceV2Reducer(state, {
      type: 'sessions',
      deviceId: 'd-1',
      sessions: [makeSession({ name: 'one', cwd: `${HOME}/a/x` })],
    })
    state = workspaceV2Reducer(state, {
      type: 'sessions',
      deviceId: 'd-2',
      sessions: [makeSession({ name: 'two', cwd: `${HOME}/a/y` })],
    })

    const all = selectAllGroups(state)
    expect(all.find(item => item.device.deviceId === 'd-1')?.groups[0]?.sessions[0]?.name).toBe('one')
    expect(all.find(item => item.device.deviceId === 'd-2')?.groups[0]?.sessions[0]?.name).toBe('two')
  })
})

describe('工作区 patch', () => {
  it('字段级合并布局，不丢其它字段与 dirty 标记', () => {
    const key = projectKey('d-1', `${HOME}/a`)
    let state = workspaceV2Reducer(initialWorkspaceV2State, {
      type: 'workspace-patch',
      key,
      patch: { layout: { chatWidth: 420 }, activeFile: '/a.ts' },
    })
    state = dirty(state, key)
    state = workspaceV2Reducer(state, {
      type: 'workspace-patch',
      key,
      patch: { layout: { treeWidth: 300 }, treeView: 'changes' },
    })

    expect(state.workspaces[key]).toMatchObject({
      activeFile: '/a.ts',
      treeView: 'changes',
      dirty: true,
      layout: { chatWidth: 420, treeWidth: 300 },
    })
  })

  it('未自定义的工作区按容器尺寸套用默认比例，手动修改过的维度保持锁定', () => {
    const fresh = createWorkspaceState()
    // 2560 大屏工作区（2270×1349）：对话 ~25%（568）、中间栏 ~16%（360）、终端 ~16.5%（223）
    expect(resolveWorkspaceLayout(fresh.layout, 2270, 1349)).toMatchObject({
      chatWidth: 568,
      treeWidth: 360,
      shellHeight: 223,
    })
    // 1440 笔记本工作区（1180×874）：按同样比例自适应，编辑器仍有充足空间
    expect(resolveWorkspaceLayout(fresh.layout, 1180, 874)).toMatchObject({
      chatWidth: 300,
      treeWidth: 189,
      shellHeight: 144,
    })

    // 仅自定义 chatWidth 后，chatWidth 固定，treeWidth / shellHeight 仍随视口按默认比例
    const customChat = applyWorkspacePatch(fresh, { layout: { chatWidth: 480 } })
    expect(resolveWorkspaceLayout(customChat.layout, 2270, 1349)).toMatchObject({
      chatWidth: 480,
      treeWidth: 360,
      shellHeight: 223,
    })
  })

  it('device-workspace 仅允许 allowHiddenTaskChat 显式进入，并在 reconcile 中保活', () => {
    const regular = makeProject('d-1', `${HOME}/a`)
    const hiddenPath = '/home/alice/.local/share/starhive-broker2/state/device-workspace'
    const hiddenKey = projectKey('d-1', hiddenPath)

    let state = push(connected(), [regular])
    state = workspaceV2Reducer(state, { type: 'activate-project', key: hiddenKey })
    expect(state.active).not.toEqual({ type: 'project', key: hiddenKey })

    state = workspaceV2Reducer(state, {
      type: 'workspace-patch',
      key: hiddenKey,
      patch: { activeChatId: 'w3e954r5srq9', layout: { chatCollapsed: false } },
    })
    state = workspaceV2Reducer(state, {
      type: 'activate-project',
      key: hiddenKey,
      allowHiddenTaskChat: true,
    })
    expect(state.active).toEqual({ type: 'project', key: hiddenKey })

    // 后续 projects-push 触发 reconcile 时不踢回该活跃隐藏任务会话
    state = push(state, [regular])
    expect(state.active).toEqual({ type: 'project', key: hiddenKey })
    expect(state.workspaces[hiddenKey]?.activeChatId).toBe('w3e954r5srq9')

    // 设备删除时正常清理并回退
    state = workspaceV2Reducer(state, { type: 'device-removed', deviceId: 'd-1' })
    expect(state.active).toBeNull()
  })
})
