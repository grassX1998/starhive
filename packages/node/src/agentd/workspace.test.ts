/**
 * WP07 workspace boundary tests: prefix collisions, symlink escape, credential
 * exclusions, cursor paging and opaque-id invalidation.
 *
 * Real tmux/provisioning is covered by `scripts/m5-workspace-assert.mjs`; these
 * tests keep the security-critical path rules in the fast unit loop.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newDeviceId } from '@starhive/contracts'
import { WorkspaceService } from './workspace.js'
import { AgentSessionIdRegistry } from './session-ids.js'
import {
  WorkspaceError,
  expandWorkspacePath,
  isPathWithin,
} from './workspace-paths.js'

const dirs: string[] = []

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-wp07-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function service(home: string) {
  return new WorkspaceService({
    deviceId: newDeviceId(),
    homeDir: home,
    allowedRoots: [{ id: 'home', path: home }],
  })
}

describe('workspace path rules', () => {
  it('expands ~ and ~/ but rejects ~other, non-absolute and control characters', () => {
    const home = '/srv/homedir'
    expect(expandWorkspacePath('~', home)).toBe(home)
    expect(expandWorkspacePath('~/project', home)).toBe('/srv/homedir/project')
    expect(() => expandWorkspacePath('~root', home)).toThrow(WorkspaceError)
    expect(() => expandWorkspacePath('relative', home)).toThrow(WorkspaceError)
    expect(() => expandWorkspacePath('/tmp/a\nb', home)).toThrow(WorkspaceError)
    expect(() => expandWorkspacePath(`/${'a'.repeat(4096)}`, home)).toThrow(WorkspaceError)
  })

  it('compares whole components, so /srv/ws does not contain /srv/ws-extra', () => {
    expect(isPathWithin('/srv/ws', '/srv/ws/b')).toBe(true)
    expect(isPathWithin('/srv/ws', '/srv/ws')).toBe(true)
    expect(isPathWithin('/srv/ws', '/srv/ws-extra')).toBe(false)
    expect(isPathWithin('/srv/ws', '/srv/ws-extra/b')).toBe(false)
  })
})

describe('fs.list / workspace.resolve', () => {
  it('lists only direct directories, hides dotfiles by default and excludes credentials', async () => {
    const home = fixture()
    mkdirSync(join(home, 'alpha'))
    mkdirSync(join(home, 'beta'))
    mkdirSync(join(home, '.hidden'))
    mkdirSync(join(home, '.ssh'))
    mkdirSync(join(home, '.starhive-node'))
    mkdirSync(join(home, '.git'))
    writeFileSync(join(home, 'file.txt'), 'x')
    writeFileSync(join(home, 'alpha', '.git'), 'gitdir: /nowhere')

    const list = await service(home).handleQuery({
      requestId: 'r1',
      op: 'fs.list',
      path: '~',
      showHidden: false,
      limit: 200,
    })
    expect(list.ok).toBe(true)
    if (!list.ok || list.op !== 'fs.list') throw new Error('unexpected')
    expect(list.entries.map((entry) => entry.name)).toEqual(['alpha', 'beta'])
    expect(list.entries[0]?.isGitRepository).toBe(true)
    expect(list.parentPath).toBeNull()

    const hidden = await service(home).handleQuery({
      requestId: 'r2',
      op: 'fs.list',
      path: '~',
      showHidden: true,
      limit: 200,
    })
    if (!hidden.ok || hidden.op !== 'fs.list') throw new Error('unexpected')
    const names = hidden.entries.map((entry) => entry.name)
    expect(names).toContain('.hidden')
    expect(names).toContain('.git')
    // Credential and broker-private directories never become browsable.
    expect(names).not.toContain('.ssh')
    expect(names).not.toContain('.starhive-node')

    const denied = await service(home).handleQuery({
      requestId: 'r3',
      op: 'fs.list',
      path: join(home, '.ssh'),
      showHidden: false,
      limit: 200,
    })
    expect(denied).toMatchObject({ ok: false, error: { code: 'PATH_DENIED' } })
  })

  it('omits escaping symlinks, includes internal ones and blocks prefix collisions', async () => {
    const base = fixture()
    const root = join(base, 'home', 'aaa')
    const sibling = join(base, 'home', 'aaab')
    const outside = join(base, 'outside')
    mkdirSync(root, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(join(root, 'inside'))
    mkdirSync(join(root, 'space dir'))
    symlinkSync(join(root, 'inside'), join(root, 'link-in'))
    symlinkSync(outside, join(root, 'link-out'))
    symlinkSync('/nonexistent/starhive', join(root, 'link-broken'))

    const svc = service(root)
    const list = await svc.handleQuery({
      requestId: 'r1',
      op: 'fs.list',
      path: root,
      showHidden: false,
      limit: 200,
    })
    if (!list.ok || list.op !== 'fs.list') throw new Error('unexpected')
    expect(list.entries.map((entry) => entry.name)).toEqual([
      'inside',
      'link-in',
      'space dir',
    ])
    const link = list.entries.find((entry) => entry.name === 'link-in')
    expect(link?.isSymlink).toBe(true)
    expect(link?.canonicalPath).toBe(join(root, 'inside'))

    const collision = await svc.handleQuery({
      requestId: 'r2',
      op: 'workspace.resolve',
      path: sibling,
    })
    expect(collision).toMatchObject({ ok: false, error: { code: 'PATH_DENIED' } })

    const resolved = await svc.handleQuery({
      requestId: 'r3',
      op: 'workspace.resolve',
      path: join(root, 'space dir'),
    })
    if (!resolved.ok || resolved.op !== 'workspace.resolve') throw new Error('unexpected')
    expect(resolved.canonicalPath).toBe(join(root, 'space dir'))
    expect(resolved.rootId).toBe('home')
    expect(resolved.fsIdentity.dev).toMatch(/^[0-9]+$/)
  })

  it('pages with an opaque cursor and never returns the same entry twice', async () => {
    const home = fixture()
    for (let index = 0; index < 7; index += 1) {
      mkdirSync(join(home, `dir-${String(index).padStart(2, '0')}`))
    }
    const svc = service(home)
    const first = await svc.handleQuery({
      requestId: 'r1',
      op: 'fs.list',
      path: home,
      showHidden: false,
      limit: 3,
    })
    if (!first.ok || first.op !== 'fs.list' || first.nextCursor === undefined) {
      throw new Error('expected a first page with a cursor')
    }
    expect(first.entries).toHaveLength(3)
    const second = await svc.handleQuery({
      requestId: 'r2',
      op: 'fs.list',
      path: home,
      showHidden: false,
      limit: 3,
      cursor: first.nextCursor,
    })
    if (!second.ok || second.op !== 'fs.list') throw new Error('unexpected')
    expect(second.entries).toHaveLength(3)
    const overlap = second.entries.filter((entry) =>
      first.entries.some((prior) => prior.name === entry.name),
    )
    expect(overlap).toHaveLength(0)

    const wrongPath = await svc.handleQuery({
      requestId: 'r3',
      op: 'fs.list',
      path: join(home, 'dir-00'),
      showHidden: false,
      limit: 3,
      cursor: first.nextCursor,
    })
    expect(wrongPath).toMatchObject({ ok: false, error: { code: 'CURSOR_PATH_MISMATCH' } })
  })
})

describe('opaque agent session ids', () => {
  it('changes the id when the tmux server incarnation changes', () => {
    const registry = new AgentSessionIdRegistry('dev_test')
    registry.observeServer('managed', '100')
    const target = {
      socketId: 'managed',
      sessionId: '$0',
      paneId: '%0',
      generation: registry.generationFor('managed'),
      incarnation: '100',
    }
    const first = registry.idFor(target)
    expect(registry.resolve(first)?.sessionId).toBe('$0')

    registry.observeServer('managed', '200')
    expect(registry.resolve(first)).toBeUndefined()
    const second = registry.idFor({ ...target, incarnation: '200' })
    expect(second).not.toBe(first)
  })
})
