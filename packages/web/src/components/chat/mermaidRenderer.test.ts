import { beforeEach, describe, expect, it, vi } from 'vitest'

const initializeMock = vi.fn()
const renderMock = vi.fn()

vi.mock('mermaid', () => ({
  default: {
    initialize: initializeMock,
    render: renderMock,
  },
}))

import {
  LIGHT_PRINT_MERMAID_THEME,
  renderMermaidSvg,
  resetMermaidRendererForTests,
  sanitizeMermaidSvg,
  setMermaidRenderTimeoutForTests,
} from './mermaidRenderer'

beforeEach(() => {
  resetMermaidRendererForTests()
  initializeMock.mockReset()
  renderMock.mockReset()
})

describe('mermaidRenderer 安全加固、命名空间隔离与超时保护', () => {
  it('initialize 传入 secure 列表、maxTextSize 与 maxEdges，且临时 renderId 与实例 ID 命名空间严格隔离', async () => {
    const existingInst = document.createElement('div')
    existingInst.id = 'starhive-mmd-inst-r1'
    document.body.appendChild(existingInst)

    renderMock.mockImplementationOnce(async (id: string) => {
      // 模拟 mermaid 在 body 上残留临时错误节点
      const orphan = document.createElement('div')
      orphan.id = `d${id}`
      document.body.appendChild(orphan)
      return {
        svg: `<svg id="${id}"><style>#${id} .node rect { fill: #fff; }</style><g/></svg>`,
      }
    })

    try {
      const svg = await renderMermaidSvg('flowchart LR\nA-->B', LIGHT_PRINT_MERMAID_THEME, 'starhive-mmd-inst-r1')

      expect(initializeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          securityLevel: 'strict',
          maxTextSize: 50_000,
          maxEdges: 500,
          secure: expect.arrayContaining([
            'secure',
            'securityLevel',
            'startOnLoad',
            'maxTextSize',
            'maxEdges',
            'themeCSS',
            'themeVariables',
            'flowchart',
            'htmlLabels',
          ]),
        }),
      )

      const usedRenderId = renderMock.mock.calls[0]?.[0] as string
      expect(usedRenderId).toMatch(/^starhive-mmd-tmp-\d+$/)
      expect(document.getElementById(`d${usedRenderId}`)).toBeNull()
      // 真实组件实例节点绝不会被孤儿清理误删
      expect(document.getElementById('starhive-mmd-inst-r1')).toBe(existingInst)
      expect(svg).toContain('id="starhive-mmd-inst-r1"')
      expect(svg).toContain('#starhive-mmd-inst-r1 .node rect')
    } finally {
      existingInst.remove()
    }
  })

  it('sanitizeMermaidSvg 剥离 @import 与外部 url(http...) 并将无作用域选择器约束到 #renderId 下', () => {
    const raw = [
      '<svg id="starhive-mmd-tmp-9">',
      '<style>',
      '@im/*obf*/port url("https://evil.example/a.css");',
      'body { display: none; background: url(https://evil.example/bg.png); }',
      '.sidebar, a:hover { color: red; background-image: url(//evil.example/x.svg); }',
      '#starhive-mmd-tmp-9 .node rect { fill: #fff; marker-end: url(#arrowhead); }',
      '@media (prefers-color-scheme: dark) { .label { fill: #eee; } }',
      '@keyframes spin { from { opacity: 0; } to { opacity: 1; } }',
      '</style>',
      '</svg>',
    ].join('\n')

    const clean = sanitizeMermaidSvg(raw, 'starhive-mmd-tmp-9')

    expect(clean).not.toContain('@import')
    expect(clean).not.toContain('evil.example')
    expect(clean).toContain('#starhive-mmd-tmp-9{ display: none; background: none; }')
    expect(clean).toContain('#starhive-mmd-tmp-9 .sidebar, #starhive-mmd-tmp-9 a:hover{ color: red; background-image: none; }')
    expect(clean).toContain('#starhive-mmd-tmp-9 .node rect{ fill: #fff; marker-end: url(#arrowhead); }')
    expect(clean).toContain('@media (prefers-color-scheme: dark){ #starhive-mmd-tmp-9 .label{ fill: #eee; } }')
    expect(clean).toContain('@keyframes spin{ from { opacity: 0; } to { opacity: 1; } }')
  })

  it('病态图表渲染超时后及时释放串行队列，不阻塞后续正常图表渲染', async () => {
    setMermaidRenderTimeoutForTests(40)
    renderMock
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(async (id: string) => ({
        svg: `<svg id="${id}"><text>ok</text></svg>`,
      }))

    const hanging = renderMermaidSvg('flowchart TB\nA-->B', LIGHT_PRINT_MERMAID_THEME)
    const next = renderMermaidSvg('flowchart LR\nC-->D', LIGHT_PRINT_MERMAID_THEME, 'starhive-mmd-inst-ok')

    await expect(hanging).rejects.toThrow(/超时/)
    await expect(next).resolves.toContain('id="starhive-mmd-inst-ok"')
  })
})
