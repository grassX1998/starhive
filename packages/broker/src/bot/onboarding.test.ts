import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ScenarioFlowStore } from '../flow/store.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { WorkspaceBotRegistryService } from './registry.js'
import { EphemeralSshCredentialStore, redactSshSecrets } from './sshAskpass.js'
import { StarhiveOnboardingService } from './starhiveTools.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function collectAllFileContents(dir: string): string {
  let out = ''
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out += collectAllFileContents(full)
    } else if (st.size < 256 * 1024) {
      out += readFileSync(full, 'utf8')
    }
  }
  return out
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('EphemeralSshCredentialStore & redaction', () => {
  it('stores credentials strictly in memory with TTL expiry and full wipe on revoke', () => {
    let nowMs = 1_000_000
    const store = new EphemeralSshCredentialStore({ now: () => nowMs })
    const { ticketId, expiresAt } = store.issue({
      authMode: 'password',
      password: 'SuperSecretSshPassword!99',
      ttlMs: 30_000,
    })

    expect(expiresAt).toBe(1_030_000)
    expect(store.get(ticketId)?.password).toBe('SuperSecretSshPassword!99')
    expect(store.size()).toBe(1)

    expect(
      redactSshSecrets(
        'err: SuperSecretSshPassword!99 rejected',
        store.get(ticketId),
      ),
    ).toBe('err: [REDACTED] rejected')

    nowMs = 1_031_000
    expect(store.get(ticketId)).toBeUndefined()
    expect(store.size()).toBe(0)
  })
})

describe('StarhiveOnboardingService end-to-end flow', () => {
  it('probes, onboards via Member Bundle (zero secret leakage), discovers projects and incubates Scenario Bots', async () => {
    const rootDir = makeTempDir('starhive-onboard-root-')
    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: rootDir,
      deviceId: 'root-node',
      label: 'Root Server',
      webPassphrase: 'test-passphrase-1234',
    })
    const registry = new WorkspaceBotRegistryService(workspace)
    await registry.ensureGenesisStarhiveBot()

    const flowStore = new ScenarioFlowStore({
      brokerRoot: rootDir,
      getBotStateDir: botId => join(rootDir, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      workspace,
    })

    const secretPassword = 'NeverPersistThisPassword#2026'
    const sshRunner = vi.fn().mockImplementation(async ({ remoteCommand, stdinData, credential }) => {
      if (remoteCommand.includes('HOSTNAME=')) {
        if (credential === undefined) {
          return { exitCode: 255, stdout: '', stderr: 'Permission denied (publickey,password).', authFailed: true }
        }
        expect(credential.password).toBe(secretPassword)
        return {
          exitCode: 0,
          stdout: [
            'HOSTNAME=home-nas',
            'OS=Linux',
            'ARCH=x86_64',
            'TAILSCALE=1',
            'TSIP=100.64.0.15',
            'DISK_FREE_GB=820',
            'DOCKER=1',
            'SYSTEMD=1',
            'DIR=/srv/docker-compose/compose.yml',
            'DIR=/srv/backup-scripts/.git',
          ].join('\n'),
          stderr: '',
          authFailed: false,
        }
      }
      // deploy command: verify member bundle passed via stdin & uniformly passes --enable-web
      expect(typeof stdinData).toBe('string')
      expect(stdinData).toContain('"deviceId": "home-nas"')
      expect(remoteCommand).toContain('--enable-web')
      expect(remoteCommand).toContain("trap 'rm -f /tmp/starhive-bundle-")
      return { exitCode: 0, stdout: 'applied', stderr: '', authFailed: false }
    })

    const service = new StarhiveOnboardingService({
      brokerRoot: rootDir,
      workspace,
      registry,
      flowStore,
      sshRunner,
    })

    // 1. 首次无凭据探测 → 返回 needsCredential: true
    const probeAuthFail = await service.probeRemoteNode({
      host: '192.168.1.50',
      port: 22,
      username: 'root',
    })
    expect(probeAuthFail.reachable).toBe(false)
    expect(probeAuthFail.needsCredential).toBe(true)

    // 2. 提交内存态凭据票据，重新探测成功
    const ticket = service.credentialStore.issue({
      authMode: 'password',
      password: secretPassword,
    })
    const probeOk = await service.probeRemoteNode({
      host: '192.168.1.50',
      port: 22,
      username: 'root',
      credentialTicketId: ticket.ticketId,
    })
    expect(probeOk.reachable).toBe(true)
    expect(probeOk.hostname).toBe('home-nas')
    expect(probeOk.os).toBe('linux')
    expect(probeOk.hasTailscale).toBe(true)
    expect(probeOk.dockerDetected).toBe(true)
    expect(probeOk.discoveredDirs).toEqual(['/srv/docker-compose', '/srv/backup-scripts'])

    // 3. 签发一次性 Member Bundle 并远端部署 → 完成后凭据票据自动吊销
    const deployed = await service.onboardRemoteNode({
      target: {
        host: '192.168.1.50',
        port: 22,
        username: 'root',
        credentialTicketId: ticket.ticketId,
      },
      deviceId: 'home-nas',
      label: '家庭 NAS',
      role: 'untrusted',
    })
    expect(deployed.ok).toBe(true)
    expect(deployed.bundleCleaned).toBe(true)
    expect(service.credentialStore.get(ticket.ticketId)).toBeUndefined()

    // 4. 盘点节点项目并一键孵化 Scenario Bot + 初始 Flow
    const discovered = await service.discoverNodeProjects({
      deviceId: 'home-nas',
      sshTarget: {
        host: '192.168.1.50',
        port: 22,
        username: 'root',
        credentialTicketId: service.credentialStore.issue({
          authMode: 'password',
          password: secretPassword,
        }).ticketId,
      },
    })
    expect(discovered.projects).toHaveLength(2)
    expect(discovered.recommendedBots).toHaveLength(1)
    expect(discovered.recommendedBots[0]!.bot.hostDeviceId).toBe('home-nas')

    const incubated = await service.incubateScenarioBots({
      items: discovered.recommendedBots.map(r => ({
        bot: r.bot,
        initialFlows: r.initialFlows,
      })),
    })
    expect(incubated.createdBots).toHaveLength(1)
    expect(incubated.createdFlows).toHaveLength(1)
    expect(registry.getBot(incubated.createdBots[0]!.id)).toBeDefined()
    expect(flowStore.listFlows(incubated.createdBots[0]!.id)).toHaveLength(1)

    // 5. 安全审计：整个 brokerRoot 下所有文件零 SSH 密码残留
    const allDiskContent = collectAllFileContents(rootDir)
    expect(allDiskContent).not.toContain(secretPassword)
  })

  it('keeps NS1 untouched on dryRun and revokes approved member on SSH failure or exception', async () => {
    const rootDir = makeTempDir('starhive-onboard-rollback-')
    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: rootDir,
      deviceId: 'root-node',
      label: 'Root Server',
      webPassphrase: 'test-passphrase-1234',
    })
    const registry = new WorkspaceBotRegistryService(workspace)
    const flowStore = new ScenarioFlowStore({
      brokerRoot: rootDir,
      getBotStateDir: botId => join(rootDir, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      workspace,
    })

    const sshRunner = vi.fn()
    const service = new StarhiveOnboardingService({
      brokerRoot: rootDir,
      workspace,
      registry,
      flowStore,
      sshRunner,
    })

    // 1. dryRun：零 NS1 副作用、不调用 sshRunner、清理凭据
    const dryTicket = service.credentialStore.issue({ authMode: 'password', password: 'pw-1' })
    const dryRes = await service.onboardRemoteNode({
      target: { host: '192.168.1.60', port: 22, username: 'root', credentialTicketId: dryTicket.ticketId },
      deviceId: 'dry-node',
      label: 'Dry Node',
      role: 'member',
      dryRun: true,
    })
    expect(dryRes.ok).toBe(true)
    expect(dryRes.serviceStarted).toBe(false)
    expect(dryRes.bundleCleaned).toBe(true)
    expect(sshRunner).not.toHaveBeenCalled()
    expect(workspace.store.getNs1().members['dry-node']).toBeUndefined()
    expect(service.credentialStore.get(dryTicket.ticketId)).toBeUndefined()

    // 2. SSH 非零退出码（鉴权失败）：自动 revokeDevice 回滚已注册成员
    sshRunner.mockResolvedValueOnce({
      exitCode: 255,
      stdout: '',
      stderr: 'Permission denied (publickey,password).',
      authFailed: true,
    })
    const failTicket = service.credentialStore.issue({ authMode: 'password', password: 'pw-2' })
    const failRes = await service.onboardRemoteNode({
      target: { host: '192.168.1.61', port: 22, username: 'root', credentialTicketId: failTicket.ticketId },
      deviceId: 'fail-node',
      label: 'Fail Node',
      role: 'member',
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.needsCredential).toBe(true)
    expect(failRes.bundleCleaned).toBe(true)
    expect(workspace.getActiveMemberInfo('fail-node')).toBeUndefined()
    expect(workspace.store.getNs1().revoked['fail-node']?.data.reason).toBe('onboarding_failed:exit_255')
    expect(service.credentialStore.get(failTicket.ticketId)).toBeUndefined()

    // 3. SSH 抛出异常：自动 revokeDevice 回滚并清理凭据
    sshRunner.mockRejectedValueOnce(new Error('ssh transport crashed'))
    const errTicket = service.credentialStore.issue({ authMode: 'password', password: 'pw-3' })
    await expect(
      service.onboardRemoteNode({
        target: { host: '192.168.1.62', port: 22, username: 'root', credentialTicketId: errTicket.ticketId },
        deviceId: 'err-node',
        label: 'Err Node',
        role: 'member',
      }),
    ).rejects.toThrow('ssh transport crashed')
    expect(workspace.getActiveMemberInfo('err-node')).toBeUndefined()
    expect(workspace.store.getNs1().revoked['err-node']?.data.reason).toBe('onboarding_exception')
    expect(service.credentialStore.get(errTicket.ticketId)).toBeUndefined()
  })
})
