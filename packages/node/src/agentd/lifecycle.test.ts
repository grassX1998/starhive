/**
 * Managed agent launch command (WP11b regression).
 *
 * The isolated toolchain directory is prepended to the inherited `PATH`, so
 * the join must use the platform path **list** delimiter. Using the file
 * separator (`/` on POSIX) produces one bogus entry that swallows the whole
 * inherited PATH tail; on a host whose only portable `node` lives under the
 * release (`runtime/node`), the codex shebang then resolves to nothing and the
 * pane exits before the post-create observation.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newAgentId, newDeviceId } from '@starhive/contracts'
import { ManagedLifecycle } from './lifecycle.js'
import { AgentSessionIdRegistry } from './session-ids.js'
import { AgentdStore } from './store.js'
import type { CommandResult } from './tmux-discovery.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ManagedLifecycle launch command', () => {
  it('joins the toolchain directory to PATH with the list delimiter', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-lifecycle-'))
    dirs.push(home)
    const project = join(home, 'project')
    mkdirSync(project)
    const codex = join(home, 'codex.js')
    writeFileSync(codex, '#!/usr/bin/env node\n')
    chmodSync(codex, 0o755)
    const stats = statSync(project)

    const deviceId = newDeviceId()
    const store = new AgentdStore({ path: ':memory:' })
    const instanceId = 'ins_wp11b_path_probe'
    const sessionName = `starhive-${instanceId}`
    const launches: string[] = []
    let created = false
    const run = (_binary: string, args: readonly string[]): CommandResult => {
      if (args.includes('-V')) return { status: 0, stdout: 'tmux 3.4\n', stderr: '' }
      if (args.includes('new-session')) {
        launches.push(args[args.length - 1] ?? '')
        created = true
        return { status: 0, stdout: '', stderr: '' }
      }
      if (args.includes('list-panes')) {
        if (!created) {
          return { status: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/starhive' }
        }
        return {
          status: 0,
          stdout: [
            sessionName,
            '$0',
            project,
            '%0',
            project,
            '4242',
            'node',
            '999',
            '3.4',
          ].join('\t') + '\n',
          stderr: '',
        }
      }
      return { status: 1, stdout: '', stderr: 'unexpected command' }
    }

    const lifecycle = new ManagedLifecycle({
      deviceId,
      homeDir: home,
      agentd: { socket: 'starhive', sessionPrefix: 'starhive-', bindingStore: store },
      managedSocket: {
        socketId: 'managed',
        mode: 'managed',
        selector: { kind: 'name', value: 'starhive' },
        binary: 'tmux',
      },
      sessionIds: new AgentSessionIdRegistry(deviceId),
      toolchainDir: '/opt/starhive-release',
      codexPath: codex,
      run,
    })

    const result = await lifecycle.execute({
      action: 'create',
      operationId: 'op_wp11b_path_probe',
      requestKey: 'wp11b-path-probe',
      requestHash: 'a'.repeat(64),
      instanceId,
      agentDefinitionId: newAgentId(),
      definitionRevision: 'v1',
      workspaceId: 'ws_wp11b_path_probe',
      canonicalPath: project,
      fsIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
      agentKind: 'codex',
      templateVersion: 'v1',
      releaseDigest: 'b'.repeat(64),
    })

    expect(result.status).toBe('succeeded')
    const launch = launches[0] ?? ''
    const pathValue = /'PATH=([^']*)'/.exec(launch)?.[1]
    expect(pathValue).toBe(`/opt/starhive-release${delimiter}${process.env.PATH ?? ''}`)
    const entries = pathValue?.split(delimiter) ?? []
    expect(entries[0]).toBe('/opt/starhive-release')
    expect(entries).toContain((process.env.PATH ?? '').split(delimiter)[0])
  })
})
