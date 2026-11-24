import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatPlanState } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildPlanEnv,
  extractInlinePlanToolPayload,
  materializeInlinePlanDoc,
  parsePlanMarkdown,
  SessionPlanWatcher,
} from './planWatcher.js'

const tempDirs: string[] = []
const prevBrainRoot = process.env.STARHIVE_AGY_BRAIN_ROOT

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-plan-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (prevBrainRoot === undefined) delete process.env.STARHIVE_AGY_BRAIN_ROOT
  else process.env.STARHIVE_AGY_BRAIN_ROOT = prevBrainRoot
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('parsePlanMarkdown', () => {
  it('提取 H1 标题、二级步骤与 Markdown checklist（忽略代码块内假任务）', () => {
    const md = [
      '# 认证模块重构方案',
      '',
      '## 1. 接口定义',
      '- [x] 梳理现有协议',
      '- [/] 编写 schema',
      '- [ ] 补充单测',
      '',
      '```markdown',
      '# 代码块里的假标题',
      '## 假步骤',
      '- [ ] 不应被提取',
      '```',
      '',
      '## 2. 灰度上线',
      '- [X] 确认回滚路径',
    ].join('\n')

    const parsed = parsePlanMarkdown(md)
    expect(parsed.title).toBe('认证模块重构方案')
    expect(parsed.steps).toEqual(['1. 接口定义', '2. 灰度上线'])
    expect(parsed.tasks).toEqual([
      { text: '梳理现有协议', status: 'completed' },
      { text: '编写 schema', status: 'in_progress' },
      { text: '补充单测', status: 'pending' },
      { text: '确认回滚路径', status: 'completed' },
    ])
  })

  it('当 H2 仅为容器标题且 H3 包含多个 Step 时优先提取 H3 步骤并忽略尾注标题', () => {
    const md = [
      '# Phase 1 + Phase 2 实施计划',
      '',
      '## 执行顺序与精确改动清单',
      '### Step 1：创建主题引擎',
      '### Step 2：接入外观状态',
      '### Step 3：ESLint 与单测',
      '## 注意事项与已知坑点',
      '## Re-plan if:',
    ].join('\n')

    const parsed = parsePlanMarkdown(md)
    expect(parsed.title).toBe('Phase 1 + Phase 2 实施计划')
    expect(parsed.steps).toEqual([
      'Step 1：创建主题引擎',
      'Step 2：接入外观状态',
      'Step 3：ESLint 与单测',
    ])
  })
})

describe('extractInlinePlanToolPayload & materializeInlinePlanDoc', () => {
  it('识别 exit_plan_mode / update_plan 内联计划与文件路径', () => {
    expect(
      extractInlinePlanToolPayload(
        'exit_plan_mode',
        JSON.stringify({ plan: '# 实施计划\n\n## Step 1\n' }),
      ),
    ).toEqual({ plan: '# 实施计划\n\n## Step 1\n' })

    expect(
      extractInlinePlanToolPayload(
        'ExitPlanMode',
        JSON.stringify({ plan: '# Plan', filePath: '/tmp/claude-plan.md' }),
      ),
    ).toEqual({ plan: '# Plan', filePath: '/tmp/claude-plan.md' })

    expect(extractInlinePlanToolPayload('read_file', JSON.stringify({ plan: '# Ignored' }))).toBeNull()
  })

  it('将内联计划原子落盘到 plan/plan.md 且内容未变时不重复写盘', async () => {
    const root = await makeTempDir()
    const planDir = join(root, 'plan')
    const markdown = '# Phase 1 方案\n\n### Step 1：创建主题\n### Step 2：接入面板'

    const written = await materializeInlinePlanDoc(planDir, markdown)
    expect(written).toBe(join(planDir, 'plan.md'))
    expect(await readFile(written!, 'utf8')).toBe(`${markdown}\n`)

    // 内容一致时幂等返回
    const again = await materializeInlinePlanDoc(planDir, markdown)
    expect(again).toBe(written)
  })
})

describe('buildPlanEnv', () => {
  it('按会话计划目录生成四个环境变量', () => {
    expect(buildPlanEnv('chat-1', undefined)).toEqual({})
    expect(buildPlanEnv('chat-1', '/state/chats/chat-1/plan')).toEqual({
      STARHIVE_CHAT_ID: 'chat-1',
      STARHIVE_PLAN_DIR: '/state/chats/chat-1/plan',
      STARHIVE_PLAN_FILE: '/state/chats/chat-1/plan/plan.md',
      STARHIVE_TASKS_FILE: '/state/chats/chat-1/plan/tasks.md',
    })
  })
})

describe('SessionPlanWatcher', () => {
  it('共享计划目录：空白不发射，写入 plan.md 与 tasks.md 后实时解析并去重', async () => {
    const root = await makeTempDir()
    const planDir = join(root, 'plan')
    const states: ChatPlanState[] = []

    const watcher = new SessionPlanWatcher({
      planDir,
      getEngine: () => 'opencode',
      getResumeId: () => undefined,
      getPlanFiles: () => [],
      onState: state => {
        states.push(state)
      },
      debounceMs: 20,
    })

    try {
      await watcher.start()
      expect(states).toHaveLength(0)

      await writeFile(
        join(planDir, 'plan.md'),
        '# OpenCode 方案\n\n## 第一步\n## 第二步\n',
        'utf8',
      )
      await writeFile(
        join(planDir, 'tasks.md'),
        '# 任务列表\n\n- [x] 设计协议\n- [/] 实现 watcher\n- [ ] 跑测试\n',
        'utf8',
      )
      await watcher.scanNow()
      expect(states).toHaveLength(1)
      const first = states[0]!
      expect(first.planDir).toBe(planDir)
      expect(first.nativeDir).toBeUndefined()
      expect(first.docs.map(d => d.name).sort()).toEqual(['plan.md', 'tasks.md'])
      expect(first.docs.find(d => d.name === 'plan.md')?.title).toBe('OpenCode 方案')
      expect(first.docs.find(d => d.name === 'plan.md')?.source).toBe('shared')
      expect(first.docs.find(d => d.name === 'plan.md')?.steps).toEqual(['第一步', '第二步'])
      expect(first.tasksFilePath).toBe(join(planDir, 'tasks.md'))
      expect(first.tasks).toEqual([
        { text: '设计协议', status: 'completed' },
        { text: '实现 watcher', status: 'in_progress' },
        { text: '跑测试', status: 'pending' },
      ])

      // 内容无变化时不重复发射
      await watcher.scanNow()
      expect(states).toHaveLength(1)
    } finally {
      watcher.close()
    }
  })

  it('Antigravity 原生目录优先于共享目录，并按最新 mtime 选任务文件', async () => {
    const root = await makeTempDir()
    const brainRoot = join(root, 'brain')
    const convId = 'conv-123'
    const nativeDir = join(brainRoot, convId)
    const planDir = join(root, 'plan')
    await mkdir(nativeDir, { recursive: true })
    await mkdir(join(nativeDir, 'scratch'), { recursive: true })
    process.env.STARHIVE_AGY_BRAIN_ROOT = brainRoot

    await writeFile(join(nativeDir, 'implementation_plan.md'), '# 原生计划\n\n## 架构\n', 'utf8')
    await writeFile(join(nativeDir, 'task.md'), '- [x] 原生已完成\n- [ ] 原生待办\n', 'utf8')
    // scratch 下文件应被忽略
    await writeFile(join(nativeDir, 'scratch', 'note.md'), '# 草稿\n', 'utf8')
    await mkdir(planDir, { recursive: true })
    const sharedTasksPath = join(planDir, 'tasks.md')
    await writeFile(sharedTasksPath, '- [ ] 旧共享任务\n', 'utf8')
    // 确保共享任务时间早于原生任务
    const past = new Date(Date.now() - 60_000)
    await utimes(sharedTasksPath, past, past)

    const states: ChatPlanState[] = []
    const watcher = new SessionPlanWatcher({
      planDir,
      getEngine: () => 'agy',
      getResumeId: () => convId,
      getPlanFiles: () => [],
      onState: state => {
        states.push(state)
      },
      debounceMs: 20,
    })

    try {
      await watcher.start()
      expect(states).toHaveLength(1)
      const state = states[0]!
      expect(state.nativeDir).toBe(nativeDir)
      expect(state.docs[0]?.source).toBe('native')
      expect(state.docs.some(d => d.name === 'note.md')).toBe(false)
      expect(state.tasksFilePath).toBe(join(nativeDir, 'task.md'))
      expect(state.tasks).toEqual([
        { text: '原生已完成', status: 'completed' },
        { text: '原生待办', status: 'pending' },
      ])
    } finally {
      watcher.close()
    }
  })

  it('Claude 原生 planFiles 可被跟踪并标记为 native', async () => {
    const root = await makeTempDir()
    const claudePlansDir = join(root, 'claude-plans')
    const planDir = join(root, 'plan')
    await mkdir(claudePlansDir, { recursive: true })
    const claudePlanFile = join(claudePlansDir, 'sunny-breeze.md')
    await writeFile(claudePlanFile, '# Claude Plan\n\n## 步骤一\n- [ ] 改文件\n', 'utf8')

    let trackedFiles: string[] = []
    const states: ChatPlanState[] = []
    const watcher = new SessionPlanWatcher({
      planDir,
      getEngine: () => 'claude',
      getResumeId: () => 'session-1',
      getPlanFiles: () => trackedFiles,
      onState: state => {
        states.push(state)
      },
      debounceMs: 20,
    })

    try {
      await watcher.start()
      expect(states).toHaveLength(0)

      trackedFiles = [claudePlanFile]
      await watcher.scanNow()
      expect(states).toHaveLength(1)
      expect(states[0]?.docs[0]).toMatchObject({
        path: claudePlanFile,
        name: 'sunny-breeze.md',
        title: 'Claude Plan',
        source: 'native',
        steps: ['步骤一'],
      })
      expect(states[0]?.tasks).toEqual([{ text: '改文件', status: 'pending' }])
    } finally {
      watcher.close()
    }
  })
})
