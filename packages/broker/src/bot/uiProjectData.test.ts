import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  BOT_UI_MAX_PROJECT_DIR_ENTRIES,
  BOT_UI_MAX_PROJECT_FILE_BYTES,
  createGenesisStarhiveBot,
  type BotDefinition,
} from '@starhive/protocol'

import { LocalProjectsStore } from '../mesh/localProjects.js'
import { BotUiProjectDataService, isSecretProjectRelativePath } from './uiProjectData.js'

describe('BotUiProjectDataService (L2b)', () => {
  let root: string
  let homeDir: string
  let managedDir: string
  let unmanagedDir: string
  let localProjects: LocalProjectsStore
  let nowMs: number
  let service: BotUiProjectDataService

  const hostBot = createGenesisStarhiveBot('dev-1', 1000)
  const scenarioBot: BotDefinition = {
    id: 'bot:scn_demo',
    kind: 'scenario',
    name: 'Scenario Bot',
    description: '',
    personaPrompt: '',
    hostDeviceId: 'dev-1',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 1000,
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'starhive-l2b-'))
    homeDir = join(root, 'home')
    managedDir = join(root, 'projects', 'demo-app')
    unmanagedDir = join(root, 'projects', 'unmanaged-app')
    mkdirSync(join(root, 'state', 'device-workspace'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(join(managedDir, 'src'), { recursive: true })
    mkdirSync(join(managedDir, '.git'), { recursive: true })
    mkdirSync(unmanagedDir, { recursive: true })

    writeFileSync(join(managedDir, 'README.md'), '# Demo App\n', 'utf8')
    writeFileSync(join(managedDir, 'src', 'index.ts'), 'export const ok = true\n', 'utf8')
    writeFileSync(join(unmanagedDir, 'README.md'), '# Unmanaged\n', 'utf8')
    writeFileSync(join(root, 'state', 'device-workspace', 'README.md'), '# Hidden\n', 'utf8')

    localProjects = new LocalProjectsStore(root)
    localProjects.add(managedDir)

    nowMs = 1_700_000_000_000
    service = new BotUiProjectDataService({
      brokerRoot: root,
      selfDeviceId: 'dev-1',
      localProjects,
      homeDir,
      now: () => nowMs,
    })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('reads and lists files inside managed project for starhive and scenario bots while rejecting unmanaged dir and device-workspace', async () => {
    const listed = await service.listProjectFiles(hostBot, { projectPath: managedDir })
    expect(listed.entries.some(e => e.name === 'README.md')).toBe(true)

    const file = await service.readProjectFile(hostBot, {
      projectPath: managedDir,
      filePath: 'src/index.ts',
    })
    expect(file.content).toContain('export const ok = true')

    // 未纳管目录被拒
    await expect(
      service.readProjectFile(hostBot, { projectPath: unmanagedDir, filePath: 'README.md' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 隐藏 device-workspace 被拒
    await expect(
      service.readProjectFile(hostBot, {
        projectPath: join(root, 'state', 'device-workspace'),
        filePath: 'README.md',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 无领地 Scenario Bot 可直接读取已纳管项目文件
    const okRes = await service.readProjectFile(scenarioBot, {
      projectPath: managedDir,
      filePath: 'README.md',
    })
    expect(okRes.content).toBe('# Demo App\n')
  })

  it('blocks path traversal and symlink escapes out of project root', async () => {
    await expect(
      service.readProjectFile(hostBot, {
        projectPath: managedDir,
        filePath: '../unmanaged-app/README.md',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    symlinkSync(join(unmanagedDir, 'README.md'), join(managedDir, 'escape-link.md'))
    await expect(
      service.readProjectFile(hostBot, {
        projectPath: managedDir,
        filePath: 'escape-link.md',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('blocks in-project symlinks targeting secret files or denied roots on read and list', async () => {
    const docsDir = join(managedDir, 'docs')
    const deniedDir = join(managedDir, 'restricted')
    mkdirSync(docsDir, { recursive: true })
    mkdirSync(deniedDir, { recursive: true })
    writeFileSync(join(managedDir, '.env'), 'API_KEY=topsecret\n', 'utf8')
    writeFileSync(join(managedDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
    writeFileSync(join(docsDir, 'normal.txt'), 'hello\n', 'utf8')
    writeFileSync(join(deniedDir, 'note.txt'), 'denied\n', 'utf8')

    symlinkSync(join(managedDir, '.env'), join(docsDir, 'info.txt'))
    symlinkSync(join(managedDir, '.git', 'config'), join(docsDir, 'git-cfg.txt'))
    symlinkSync(join(managedDir, '.git'), join(docsDir, 'git-link'))

    const restrictedService = new BotUiProjectDataService({
      brokerRoot: root,
      selfDeviceId: 'dev-1',
      localProjects,
      homeDir,
      deniedRoots: [deniedDir],
      now: () => nowMs,
    })

    for (const filePath of ['docs/info.txt', 'docs/git-cfg.txt', 'docs/git-link/config']) {
      await expect(
        restrictedService.readProjectFile(hostBot, { projectPath: managedDir, filePath }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    const listedDocs = await restrictedService.listProjectFiles(hostBot, {
      projectPath: managedDir,
      dir: 'docs',
    })
    expect(listedDocs.entries.map(e => e.name)).toContain('normal.txt')
    expect(listedDocs.entries.map(e => e.name)).not.toContain('info.txt')
    expect(listedDocs.entries.map(e => e.name)).not.toContain('git-cfg.txt')

    const listedGitLink = await restrictedService.listProjectFiles(hostBot, {
      projectPath: managedDir,
      dir: 'docs/git-link',
    })
    expect(listedGitLink.entries.map(e => e.name)).not.toContain('config')

    const listedRoot = await restrictedService.listProjectFiles(hostBot, {
      projectPath: managedDir,
    })
    expect(listedRoot.entries.map(e => e.name)).not.toContain('restricted')
  })

  it.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'tls/server.pem',
    'tls/private.key',
    'certs/store.p12',
    'certs/cert.pfx',
    'keys/id_rsa',
    'keys/id_ed25519.pub',
    'my-secret-config.json',
    'aws_credentials.txt',
    '.npmrc',
    '.netrc',
    '.git/config',
  ])('blocks built-in secret file blacklist entry: %s', async relPath => {
    expect(isSecretProjectRelativePath(relPath)).toBe(true)
    const abs = join(managedDir, relPath)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, 'sensitive', 'utf8')

    await expect(
      service.readProjectFile(hostBot, { projectPath: managedDir, filePath: relPath }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('hides secret files from listProjectFiles and enforces 200 entry truncation, UTF-8 text only, and 512 KiB max file size', async () => {
    writeFileSync(join(managedDir, '.env'), 'SECRET=1', 'utf8')
    const listedRoot = await service.listProjectFiles(hostBot, { projectPath: managedDir })
    expect(listedRoot.entries.some(e => e.name === '.env')).toBe(false)

    // 二进制文件被拒
    writeFileSync(join(managedDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]))
    await expect(
      service.readProjectFile(hostBot, { projectPath: managedDir, filePath: 'bin.dat' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 超 512 KiB 被拒
    writeFileSync(
      join(managedDir, 'large.txt'),
      'x'.repeat(BOT_UI_MAX_PROJECT_FILE_BYTES + 1),
      'utf8',
    )
    await expect(
      service.readProjectFile(hostBot, { projectPath: managedDir, filePath: 'large.txt' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 目录超过 200 项截断
    const manyDir = join(managedDir, 'many')
    mkdirSync(manyDir, { recursive: true })
    for (let i = 0; i < BOT_UI_MAX_PROJECT_DIR_ENTRIES + 5; i += 1) {
      writeFileSync(join(manyDir, `file-${String(i).padStart(3, '0')}.txt`), 'ok', 'utf8')
    }
    const truncatedRes = await service.listProjectFiles(hostBot, {
      projectPath: managedDir,
      dir: 'many',
    })
    expect(truncatedRes.entries).toHaveLength(BOT_UI_MAX_PROJECT_DIR_ENTRIES)
    expect(truncatedRes.truncated).toBe(true)
  })

  it('enforces 60 req/min sliding window rate limit per bot', async () => {
    for (let i = 0; i < 60; i += 1) {
      await service.readProjectFile(hostBot, { projectPath: managedDir, filePath: 'README.md' })
    }
    await expect(
      service.readProjectFile(hostBot, { projectPath: managedDir, filePath: 'README.md' }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })

    // 其他 Bot 独立限流窗口不受影响
    const otherBot: BotDefinition = {
      ...scenarioBot,
      id: 'bot:scn_other',
    }
    const otherRes = await service.readProjectFile(otherBot, {
      projectPath: managedDir,
      filePath: 'README.md',
    })
    expect(otherRes.content).toBe('# Demo App\n')

    // 滑动窗口超过 60 秒后恢复
    nowMs += 60_001
    const recovered = await service.readProjectFile(hostBot, {
      projectPath: managedDir,
      filePath: 'README.md',
    })
    expect(recovered.content).toBe('# Demo App\n')
  })

  it('darwin: blocks macOS TCC dirs when home is managed, while allowing explicit ~/Documents subrepo', async () => {
    const explicitRepo = join(homeDir, 'Documents', 'my-repo')
    mkdirSync(join(homeDir, 'Library', 'Mail'), { recursive: true })
    mkdirSync(join(homeDir, 'Pictures'), { recursive: true })
    mkdirSync(join(explicitRepo, 'src', 'Library'), { recursive: true })
    writeFileSync(join(homeDir, 'notes.txt'), 'home-note\n', 'utf8')
    writeFileSync(join(homeDir, 'Library', 'Mail', 'inbox.txt'), 'private-mail\n', 'utf8')
    writeFileSync(join(explicitRepo, 'src', 'Library', 'index.ts'), 'export const ok = 1\n', 'utf8')
    symlinkSync(join(homeDir, 'Library', 'Mail', 'inbox.txt'), join(homeDir, 'mail-link.txt'))

    localProjects.add(homeDir)
    localProjects.add(explicitRepo)
    const darwinService = new BotUiProjectDataService({
      brokerRoot: root,
      selfDeviceId: 'dev-1',
      localProjects,
      homeDir,
      platform: 'darwin',
      now: () => nowMs,
    })

    // 1. 纳管主目录时：列举隐藏 Library/Documents/Pictures，且显式访问 Library 或软链至 Library 均拒绝
    const listedHome = await darwinService.listProjectFiles(hostBot, { projectPath: homeDir })
    expect(listedHome.entries.map(e => e.name)).toEqual(['notes.txt'])
    await expect(
      darwinService.listProjectFiles(hostBot, { projectPath: homeDir, dir: 'Library' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      darwinService.readProjectFile(hostBot, { projectPath: homeDir, filePath: 'Library/Mail/inbox.txt' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      darwinService.readProjectFile(hostBot, { projectPath: homeDir, filePath: 'mail-link.txt' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 2. 显式纳管 ~/Documents/my-repo 时：正常列举与读取，含同名 src/Library
    const listedRepo = await darwinService.listProjectFiles(hostBot, {
      projectPath: explicitRepo,
      dir: 'src/Library',
    })
    expect(listedRepo.entries.map(e => e.name)).toEqual(['index.ts'])
    const readRepo = await darwinService.readProjectFile(hostBot, {
      projectPath: explicitRepo,
      filePath: 'src/Library/index.ts',
    })
    expect(readRepo.content).toBe('export const ok = 1\n')
  })
})
