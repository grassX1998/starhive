import { describe, expect, it } from 'vitest'

import {
  BOT_RPC_ACTIONS,
  BOT_UI_MAX_BUNDLE_FILE_BYTES,
  BOT_UI_MAX_BUNDLE_TOTAL_BYTES,
  BOT_UI_MAX_DATA_FILE_BYTES,
  BOT_UI_MAX_PAGES,
  BOT_UI_RPC_ACTIONS,
  botRpcActionSchema,
  botUiHistoryEntrySchema,
  botUiPageBundleSchema,
  botUiPagesManifestSchema,
  botUiRpcPayloadSchemas,
  botUiRpcResponseSchemas,
  hostAgentStreamEventSchema,
  STARHIVE_BOT_UI_SKILL,
} from './index.js'

describe('botUi protocol schemas', () => {
  it('validates a compliant pages manifest and applies default entry', () => {
    const parsed = botUiPagesManifestSchema.parse({
      schemaVersion: 1,
      pages: [
        {
          id: 'ops-board',
          title: '运维总览',
          icon: '📊',
          order: 1,
          pinned: true,
          badgeDataKey: 'alerts.json',
          dataSubscriptions: ['alerts.json', 'metrics/cpu.csv'],
        },
      ],
    })
    expect(parsed.pages[0]?.entry).toBe('index.html')
  })

  it.each([
    {
      name: 'reserved overview page id',
      input: { schemaVersion: 1, pages: [{ id: 'overview', title: 'Overview', order: 0 }] },
    },
    {
      name: 'uppercase page id',
      input: { schemaVersion: 1, pages: [{ id: 'OpsBoard', title: 'Ops', order: 0 }] },
    },
    {
      name: 'leading hyphen page id',
      input: { schemaVersion: 1, pages: [{ id: '-ops', title: 'Ops', order: 0 }] },
    },
    {
      name: 'page id exceeding 48 chars',
      input: { schemaVersion: 1, pages: [{ id: 'a'.repeat(49), title: 'Ops', order: 0 }] },
    },
    {
      name: 'empty title',
      input: { schemaVersion: 1, pages: [{ id: 'ops', title: '   ', order: 0 }] },
    },
    {
      name: 'title exceeding 32 chars',
      input: { schemaVersion: 1, pages: [{ id: 'ops', title: 'x'.repeat(33), order: 0 }] },
    },
    {
      name: 'icon exceeding 8 chars',
      input: { schemaVersion: 1, pages: [{ id: 'ops', title: 'Ops', icon: '123456789', order: 0 }] },
    },
    {
      name: 'entry path traversal',
      input: { schemaVersion: 1, pages: [{ id: 'ops', title: 'Ops', entry: '../escape.html', order: 0 }] },
    },
    {
      name: 'duplicate page ids',
      input: {
        schemaVersion: 1,
        pages: [
          { id: 'ops', title: 'Ops 1', order: 0 },
          { id: 'ops', title: 'Ops 2', order: 1 },
        ],
      },
    },
    {
      name: 'more than 12 pages',
      input: {
        schemaVersion: 1,
        pages: Array.from({ length: BOT_UI_MAX_PAGES + 1 }, (_, i) => ({
          id: `page-${i}`,
          title: `Page ${i}`,
          order: i,
        })),
      },
    },
    {
      name: 'more than 16 dataSubscriptions',
      input: {
        schemaVersion: 1,
        pages: [
          {
            id: 'ops',
            title: 'Ops',
            order: 0,
            dataSubscriptions: Array.from({ length: 17 }, (_, i) => `k${i}.json`),
          },
        ],
      },
    },
    {
      name: 'unknown extra field rejected by strict()',
      input: {
        schemaVersion: 1,
        pages: [{ id: 'ops', title: 'Ops', order: 0 }],
        extra: true,
      },
    },
  ])('rejects invalid manifest: $name', ({ input }) => {
    expect(botUiPagesManifestSchema.safeParse(input).success).toBe(false)
  })

  it('validates bundle, history, and all 8 ui.* RPC payload/response schemas', () => {
    const bundle = botUiPageBundleSchema.parse({
      page: { id: 'metrics', title: '指标', entry: 'index.html', order: 0 },
      rev: 'abcdef123456',
      entry: 'index.html',
      files: [
        {
          path: 'index.html',
          mimeType: 'text/html; charset=utf-8',
          encoding: 'utf8',
          content: '<h1>OK</h1>',
          sizeBytes: 11,
        },
      ],
      totalBytes: 11,
    })
    expect(bundle.files).toHaveLength(1)

    expect(
      botUiPageBundleSchema.safeParse({
        ...bundle,
        totalBytes: BOT_UI_MAX_BUNDLE_TOTAL_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(
      botUiPageBundleSchema.safeParse({
        ...bundle,
        files: [{ ...bundle.files[0]!, sizeBytes: BOT_UI_MAX_BUNDLE_FILE_BYTES + 1 }],
      }).success,
    ).toBe(false)

    const hist = botUiHistoryEntrySchema.parse({
      commit: '1234567abcdef',
      message: 'feat(bot-ui): init',
      at: '2026-12-16T08:00:00.000Z',
      author: 'Starhive Bot UI',
      isLastKnownGood: true,
    })
    expect(hist.isLastKnownGood).toBe(true)

    expect(botUiRpcPayloadSchemas['ui.listPages'].parse({})).toEqual({})
    expect(botUiRpcPayloadSchemas['ui.readPageBundle'].parse({ pageId: 'metrics' })).toEqual({
      pageId: 'metrics',
    })
    expect(botUiRpcPayloadSchemas['ui.readData'].parse({ key: 'summary.json' })).toEqual({
      key: 'summary.json',
    })
    expect(
      botUiRpcPayloadSchemas['ui.listProjectFiles'].parse({ projectPath: '/srv/app', dir: 'src' }),
    ).toEqual({ projectPath: '/srv/app', dir: 'src' })
    expect(
      botUiRpcPayloadSchemas['ui.readProjectFile'].parse({
        projectPath: '/srv/app',
        filePath: 'README.md',
      }),
    ).toEqual({ projectPath: '/srv/app', filePath: 'README.md' })
    expect(botUiRpcPayloadSchemas['ui.history'].parse({ limit: 10 })).toEqual({ limit: 10 })
    expect(botUiRpcPayloadSchemas['ui.rollback'].parse({ toLastKnownGood: true })).toEqual({
      toLastKnownGood: true,
    })
    expect(botUiRpcPayloadSchemas['ui.rollback'].safeParse({}).success).toBe(false)
    expect(botUiRpcPayloadSchemas['ui.deletePage'].parse({ pageId: 'metrics' })).toEqual({
      pageId: 'metrics',
    })

    expect(
      botUiRpcResponseSchemas['ui.readData'].safeParse({
        key: 'a.json',
        ext: '.json',
        content: '{}',
        json: {},
        sizeBytes: BOT_UI_MAX_DATA_FILE_BYTES + 1,
        updatedAt: '2026-12-16T08:00:00.000Z',
      }).success,
    ).toBe(false)
  })

  it('registers all 8 ui.* actions in BOT_RPC_ACTIONS', () => {
    for (const action of BOT_UI_RPC_ACTIONS) {
      expect(BOT_RPC_ACTIONS).toContain(action)
      expect(botRpcActionSchema.parse(action)).toBe(action)
    }
  })

  it('parses ui_pages_changed and ui_data_changed stream events', () => {
    const pagesEvt = hostAgentStreamEventSchema.parse({
      type: 'ui_pages_changed',
      rev: '1700000000-1',
      changedPageIds: ['ops-board'],
    })
    expect(pagesEvt.type).toBe('ui_pages_changed')

    const dataEvt = hostAgentStreamEventSchema.parse({
      type: 'ui_data_changed',
      keys: ['metrics.json'],
      at: '2026-12-16T08:00:00.000Z',
    })
    expect(dataEvt.type).toBe('ui_data_changed')
  })

  it('documents hostState.meta.devices and folded tasks contract in STARHIVE_BOT_UI_SKILL', () => {
    const body = STARHIVE_BOT_UI_SKILL.body
    expect(body).toContain('hostState.meta.devices[]')
    expect(body).toContain('status: "online" | "offline"')
    expect(body).toContain('tailnet.dnsName')
    expect(body).toContain('无 `role` 字段')
    expect(body).toContain('cpuPercent?')
    expect(body).toContain('data/*.json')
    expect(body).toContain('topLevelTasks')
    expect(body).toContain('rawTasks')
    expect(body).toContain('taskCounts')
    expect(body).toContain('boundMission')
    expect(body).toContain('stageChildren')
    expect(body).toContain('defaultFace')
  })
})
