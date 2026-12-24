import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { BROKER_FEATURES, type BrokerRequestFrame } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dispatchBrokerRequest } from '../rpc/router.js'
import { createChatManager } from './manager.js'
import { createCopyWorkspace } from './storage/copyWorkspace.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'starhive-sensitive-chat-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function setupFixture() {
  const base = await makeTempDir()
  const homeDir = join(base, 'home')
  const brokerRoot = join(base, 'broker')
  const stateDir = join(brokerRoot, 'state')
  const stateSub = join(stateDir, 'secrets')
  const defaultStateDir = join(homeDir, '.local', 'share', 'starhive-broker2', 'state')
  const safeProject = join(base, 'safe-project')

  await mkdir(homeDir, { recursive: true })
  await mkdir(stateSub, { recursive: true })
  await mkdir(defaultStateDir, { recursive: true })
  await mkdir(safeProject, { recursive: true })
  await writeFile(join(stateDir, 'credentials.json'), '{"token":"secret"}\n', 'utf8')
  await writeFile(join(stateSub, 'private.key'), 'PRIVATE-KEY\n', 'utf8')
  await writeFile(join(defaultStateDir, 'admin.token'), 'ADMIN-TOKEN\n', 'utf8')
  await writeFile(join(safeProject, 'README.md'), '# ok\n', 'utf8')

  const symToState = join(homeDir, 'link-to-state')
  const symToDefaultState = join(homeDir, 'link-to-default-state')
  await symlink(stateDir, symToState)
  await symlink(defaultStateDir, symToDefaultState)

  return {
    base,
    homeDir,
    brokerRoot,
    stateDir,
    stateSub,
    defaultStateDir,
    safeProject,
    symToState,
    symToDefaultState,
  }
}

describe('chat.create / task.create / project.* sensitive path guard', () => {
  it('router rejects chat.create, task.create, project.inspect and project.gitInit targeting sensitive roots or symlinks', async () => {
    const fx = await setupFixture()
    const chatDispatch = vi.fn(async () => ({ ok: true }))
    const ctx = {
      home: fx.homeDir,
      deniedRoots: [fx.stateDir],
      negotiated: BROKER_FEATURES,
      chatCapable: true,
      chat: { dispatch: chatDispatch },
      hasFeature: () => true,
      resolveCwd: (cwd: string) =>
        cwd === '~'
          ? fx.homeDir
          : cwd.startsWith('~/')
            ? resolve(fx.homeDir, cwd.slice(2))
            : resolve(cwd),
    } as unknown as Parameters<typeof dispatchBrokerRequest>[1]

    const badPaths = [
      fx.stateDir,
      fx.stateSub,
      fx.defaultStateDir,
      '~/.local/share/starhive-broker2/state',
      fx.symToState,
      fx.symToDefaultState,
    ]

    for (const badPath of badPaths) {
      const frames: BrokerRequestFrame[] = [
        {
          t: 'req',
          id: 'r-chat-create',
          op: 'chat.create',
          body: { cwd: badPath, engine: 'claude' },
        },
        {
          t: 'req',
          id: 'r-task-create',
          op: 'task.create',
          body: { opId: 'op-1', projectPath: badPath, engine: 'claude', workspaceMode: 'copy' },
        },
        {
          t: 'req',
          id: 'r-project-inspect',
          op: 'project.inspect',
          body: { projectPath: badPath },
        },
        {
          t: 'req',
          id: 'r-project-gitinit',
          op: 'project.gitInit',
          body: { projectPath: badPath },
        },
      ]

      for (const frame of frames) {
        await expect(dispatchBrokerRequest(frame, ctx)).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        })
      }
    }

    expect(chatDispatch).not.toHaveBeenCalled()
  })

  it('ChatManager rejects chat.create, task.create (copy/inplace), project.inspect and project.gitInit targeting sensitive roots or symlinks', async () => {
    const fx = await setupFixture()
    const manager = createChatManager({
      root: fx.brokerRoot,
      home: fx.homeDir,
      runtimeProvider: {
        resolve: async () => ({ available: false, reason: 'mock' }),
      } as never,
      launcher: {
        isAlive: async () => false,
        launch: async () => undefined,
        stop: async () => undefined,
      } as never,
      sink: { sendEvent: () => true },
      git: {
        initProject: vi.fn(async () => ({
          projectPath: '',
          defaultBranch: 'main',
          createdInitialCommit: false,
        })),
      } as never,
    })

    const badPaths = [
      fx.stateDir,
      fx.stateSub,
      fx.defaultStateDir,
      '~/.local/share/starhive-broker2/state',
      fx.symToState,
      fx.symToDefaultState,
    ]

    for (const [idx, badPath] of badPaths.entries()) {
      await expect(
        manager.dispatch('chat.create', { cwd: badPath, engine: 'claude' }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

      await expect(
        manager.dispatch('task.create', {
          opId: `op-copy-${idx}`,
          projectPath: badPath,
          engine: 'claude',
          workspaceMode: 'copy',
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

      await expect(
        manager.dispatch('task.create', {
          opId: `op-inplace-${idx}`,
          projectPath: badPath,
          engine: 'claude',
          workspaceMode: 'inplace',
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

      await expect(
        manager.dispatch('project.inspect', { projectPath: badPath }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

      await expect(
        manager.dispatch('project.gitInit', { projectPath: badPath }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    // 受控 device-workspace 也不允许通过 copy 模式复制到非禁区 worktrees 目录
    const deviceWorkspace = join(fx.stateDir, 'device-workspace')
    await mkdir(deviceWorkspace, { recursive: true })
    await writeFile(join(deviceWorkspace, 'notes.md'), '# dw\n', 'utf8')
    await expect(
      manager.dispatch('task.create', {
        opId: 'op-copy-dw',
        projectPath: deviceWorkspace,
        engine: 'claude',
        workspaceMode: 'copy',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 确认 worktrees 目录中未产生任何副本泄露
    const worktreesDir = join(fx.brokerRoot, 'worktrees')
    const entries = await readdir(worktreesDir).catch(() => [])
    expect(entries).toEqual([])
  })

  it('createCopyWorkspace rejects sensitive source dirs and internal symlinks pointing to sensitive roots', async () => {
    const fx = await setupFixture()
    const worktreesDir = join(fx.brokerRoot, 'worktrees')

    // 1. 直接传入敏感目录或指向敏感目录的 symlink
    for (const badSrc of [fx.stateDir, fx.stateSub, fx.symToState]) {
      await expect(
        createCopyWorkspace(worktreesDir, badSrc, {
          root: fx.brokerRoot,
          home: fx.homeDir,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    // 2. 合法目录内部包含指向敏感目录/文件的 symlink
    const dirWithBadFileLink = join(fx.base, 'proj-bad-file-link')
    await mkdir(dirWithBadFileLink, { recursive: true })
    await writeFile(join(dirWithBadFileLink, 'ok.txt'), 'ok\n', 'utf8')
    await symlink(join(fx.stateDir, 'credentials.json'), join(dirWithBadFileLink, 'leak.json'))

    await expect(
      createCopyWorkspace(worktreesDir, dirWithBadFileLink, {
        root: fx.brokerRoot,
        home: fx.homeDir,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    const dirWithBadDirLink = join(fx.base, 'proj-bad-dir-link')
    await mkdir(join(dirWithBadDirLink, 'sub'), { recursive: true })
    await symlink(fx.stateDir, join(dirWithBadDirLink, 'sub', 'state-link'))

    await expect(
      createCopyWorkspace(worktreesDir, dirWithBadDirLink, {
        root: fx.brokerRoot,
        home: fx.homeDir,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 3. 顶层 node_modules 为指向敏感目录的 symlink 时（开启 symlinkIgnoredDeps）也应拒绝
    const dirWithBadDepLink = join(fx.base, 'proj-bad-dep-link')
    await mkdir(dirWithBadDepLink, { recursive: true })
    await writeFile(join(dirWithBadDepLink, 'index.js'), 'export {}\n', 'utf8')
    await symlink(fx.stateDir, join(dirWithBadDepLink, 'node_modules'))

    await expect(
      createCopyWorkspace(worktreesDir, dirWithBadDepLink, {
        root: fx.brokerRoot,
        home: fx.homeDir,
        symlinkIgnoredDeps: true,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 4. 合法项目目录（含指向项目内部的合法 symlink）正常创建副本
    await symlink(join(fx.safeProject, 'README.md'), join(fx.safeProject, 'README-link.md'))
    const created = await createCopyWorkspace(worktreesDir, fx.safeProject, {
      root: fx.brokerRoot,
      home: fx.homeDir,
    })
    expect(created.manifest.files['README.md']).toBeDefined()
  })
})
