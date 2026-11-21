import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { normalizeProjectPath } from './projects.js'
import { Store } from './store.js'
import {
  api,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
  type TestGateway,
} from './test-utils.js'

async function fetchProjects(gateway: TestGateway['gateway'], cookie: string): Promise<any[]> {
  const response = await api(gateway, '/api/projects', { cookie })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { projects: any[] }
  return body.projects
}

describe('projects store', () => {
  it('migrates a v7 database by adding the projects table and keeps data across reopen', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-projects-'))
    try {
      const dbPath = join(root, 'gateway.db')
      // 模拟只迁移到 v7 的旧库：只建 schema_version 与 devices（迁移 9 会加列），
      // 迁移 8 补建 projects 表。
      const legacy = new DatabaseSync(dbPath)
      legacy.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
      legacy.exec('CREATE TABLE devices (id TEXT PRIMARY KEY)')
      legacy.prepare('INSERT INTO schema_version (version) VALUES (7)').run()
      legacy.close()

      const store = new Store(dbPath)
      store.migrate()
      expect(store.listProjects()).toEqual([])
      expect(store.addProject('dev-1', '/repo', 1000)).toEqual({
        deviceId: 'dev-1',
        path: '/repo',
        addedAt: 1000,
      })
      // 同一 (device_id, path) 幂等：保留首次 addedAt。
      expect(store.addProject('dev-1', '/repo', 2000).addedAt).toBe(1000)
      expect(store.addProject('dev-1', '/other', 3000).addedAt).toBe(3000)
      store.close()

      const reopened = new Store(dbPath)
      reopened.migrate()
      expect(reopened.listProjects()).toEqual([
        { deviceId: 'dev-1', path: '/repo', addedAt: 1000 },
        { deviceId: 'dev-1', path: '/other', addedAt: 3000 },
      ])
      expect(reopened.deleteProject('dev-1', '/repo')).toBe(true)
      expect(reopened.deleteProject('dev-1', '/repo')).toBe(false)
      reopened.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('projects API', () => {
  it('adds, lists, deletes idempotently and pushes projects events', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      try {
        expect((await api(test.gateway, '/api/projects')).status).toBe(401)
        expect(await fetchProjects(test.gateway, cookie)).toEqual([])

        // 尾部 `/` 被规范化；addedAt 为 ISO 时间戳。
        const created = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/home/dev/repo/' },
        })
        expect(created.status).toBe(200)
        const createdBody = (await created.json()) as { project: any }
        expect(createdBody.project.deviceId).toBe(credentials.deviceId)
        expect(createdBody.project.path).toBe('/home/dev/repo')
        expect(new Date(createdBody.project.addedAt).toISOString()).toBe(createdBody.project.addedAt)

        const firstEvent = await ui.nextEvent('projects')
        expect(firstEvent.body.projects).toEqual([createdBody.project])

        // 幂等：再次 POST 返回原记录，不新增行。
        const again = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/home/dev/repo' },
        })
        expect(again.status).toBe(200)
        expect(((await again.json()) as { project: any }).project).toEqual(createdBody.project)
        expect((await ui.nextEvent('projects')).body.projects).toEqual([createdBody.project])
        expect(await fetchProjects(test.gateway, cookie)).toEqual([createdBody.project])

        // 根路径保留 `/`。
        const rootProject = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/' },
        })
        expect(rootProject.status).toBe(200)
        expect(((await rootProject.json()) as { project: any }).project.path).toBe('/')
        await ui.nextEvent('projects')

        const relative = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId, path: 'repo' },
        })
        expect(relative.status).toBe(400)
        expect(((await relative.json()) as any).error.code).toBe('BAD_REQUEST')

        const unknownDevice = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: 'no-such-device', path: '/repo' },
        })
        expect(unknownDevice.status).toBe(404)
        expect(((await unknownDevice.json()) as any).error.code).toBe('NOT_FOUND')

        // DELETE 用规范化后的路径匹配；不存在也返回 ok。
        const deleted = await api(test.gateway, '/api/projects', {
          method: 'DELETE',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/home/dev/repo' },
        })
        expect(deleted.status).toBe(200)
        expect(await deleted.json()).toEqual({ ok: true })
        expect((await ui.nextEvent('projects')).body.projects).toEqual([
          expect.objectContaining({ path: '/' }),
        ])

        const deletedAgain = await api(test.gateway, '/api/projects', {
          method: 'DELETE',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/home/dev/repo' },
        })
        expect(deletedAgain.status).toBe(200)
        expect(await deletedAgain.json()).toEqual({ ok: true })
        await ui.nextEvent('projects')
      } finally {
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('cascades project removal when a device is removed', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      try {
        const added = await api(test.gateway, '/api/projects', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId, path: '/repo' },
        })
        expect(added.status).toBe(200)
        await ui.nextEvent('projects')

        const removed = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
          method: 'DELETE',
          cookie,
        })
        expect(removed.status).toBe(200)
        expect((await ui.nextEvent('projects')).body.projects).toEqual([])
        expect(await fetchProjects(test.gateway, cookie)).toEqual([])
      } finally {
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('normalizeProjectPath', () => {
  it('合并重复斜杠、去尾斜杠、根保留', () => {
    expect(normalizeProjectPath('/home//u///repo/')).toBe('/home/u/repo')
    expect(normalizeProjectPath('//')).toBe('/')
    expect(normalizeProjectPath('/')).toBe('/')
  })
})
