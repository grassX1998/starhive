import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { prepareMarkdownBold } from './markdownBold'
import { MarkdownView } from './MarkdownView'

describe('MarkdownView 加粗规范化与边界保护', () => {
  it.each([
    {
      name: '闭合 ** 前多余空格 + 中文括号边界',
      input: '处于**离线 (offline) **状态',
      expectedText: '处于离线 (offline)状态',
      expectedStrongs: ['离线 (offline)'],
    },
    {
      name: '无尾空格但右括号紧贴中文',
      input: '处于**离线 (offline)**状态',
      expectedText: '处于离线 (offline)状态',
      expectedStrongs: ['离线 (offline)'],
    },
    {
      name: '开启 ** 后多余空格与两端空格',
      input: '处于** 离线 **状态与** 警告 (warn) **提示',
      expectedText: '处于离线状态与警告 (warn)提示',
      expectedStrongs: ['离线', '警告 (warn)'],
    },
    {
      name: '外侧有空格且闭合前有空格',
      input: '处于 **离线 (offline) ** 状态',
      expectedText: '处于 离线 (offline) 状态',
      expectedStrongs: ['离线 (offline)'],
    },
    {
      name: '多段相邻加粗不发生反向吞并',
      input: '处于**离线 (offline) **和**在线**状态',
      expectedText: '处于离线 (offline)和在线状态',
      expectedStrongs: ['离线 (offline)', '在线'],
    },
    {
      name: '中文书名号/引号边界多段加粗',
      input: '点击**「确认」**和**「取消」**按钮',
      expectedText: '点击「确认」和「取消」按钮',
      expectedStrongs: ['「确认」', '「取消」'],
    },
    {
      name: '句末标点与路径斜杠开头边界',
      input: '使用**v1.0.**版本修改**/etc/hosts**文件',
      expectedText: '使用v1.0.版本修改/etc/hosts文件',
      expectedStrongs: ['v1.0.', '/etc/hosts'],
    },
    {
      name: '加粗内部包含行内代码与多余空格',
      input: '处于**离线 `offline` **状态与** `ready` **状态',
      expectedText: '处于离线 offline状态与ready状态',
      expectedStrongs: ['离线 offline', 'ready'],
    },
    {
      name: '加粗内部包含链接与多余空格',
      input: '查看**[详情](https://example.com) **说明',
      expectedText: '查看详情说明',
      expectedStrongs: ['详情'],
    },
    {
      name: '列表项与表格单元格内的加粗瑕疵',
      input: '* 节点处于**离线 (offline) **状态\n\n| 状态 | 说明 |\n| --- | --- |\n| **离线 (offline) ** | 待恢复 |',
      expectedText: '节点处于离线 (offline)状态状态说明离线 (offline)待恢复',
      expectedStrongs: ['离线 (offline)', '离线 (offline)'],
    },
    {
      name: '标准 Markdown 加粗不受影响',
      input: '普通 **bold** 文本与 ***粗斜体*** 文本',
      expectedText: '普通 bold 文本与 粗斜体 文本',
      expectedStrongs: ['bold', '粗斜体'],
    },
  ])('正确渲染：$name', ({ input, expectedText, expectedStrongs }) => {
    const { container } = render(<MarkdownView text={input} />)
    const strongs = [...container.querySelectorAll('strong')].map(el => el.textContent)
    expect(strongs).toEqual(expectedStrongs)
    expect(container.textContent?.replace(/\n+/g, '')).toBe(expectedText)
    // 确保没有任何原始 `**` 或哨兵字符残留
    expect(container.textContent).not.toContain('**')
    expect(container.textContent).not.toMatch(/[\uE000-\uE003]/)
  })

  it('不误伤 fenced code blocks（``` 与 ~~~）及嵌套围栏', () => {
    const md = [
      '```ts',
      'const msg = "处于**离线 (offline) **状态"',
      '```',
      '',
      '~~~~markdown',
      '```',
      '处于**离线 (offline) **状态',
      '```',
      '~~~~',
    ].join('\n')
    expect(prepareMarkdownBold(md).text).toBe(md)
    const { container } = render(<MarkdownView text={md} />)
    expect(container.querySelectorAll('strong')).toHaveLength(0)
    const codes = [...container.querySelectorAll('pre code')].map(el => el.textContent)
    expect(codes[0]).toContain('处于**离线 (offline) **状态')
    expect(codes[1]).toContain('处于**离线 (offline) **状态')
  })

  it.each([
    {
      name: 'inline code',
      input: '行内代码 `处于**离线 (offline) **状态` 与 ``**a **`` 不应加粗',
      expectContains: ['处于**离线 (offline) **状态', '**a **'],
    },
    {
      name: '裸 URL 与 Markdown 链接目标',
      input: '访问 https://example.com/a/**b**/c 或 [文档](https://example.com/**foo**)',
      expectContains: ['https://example.com/a/**b**/c'],
    },
    {
      name: '转义星号',
      input: '\\*\\*离线 (offline) \\*\\*不应加粗',
      expectContains: ['**离线 (offline) **不应加粗'],
    },
    {
      name: '列表标记与分隔线',
      input: '* 第一项\n* 第二项\n\n***\n\n正文',
      expectContains: ['第一项', '第二项', '正文'],
    },
    {
      name: '乘方运算符与全空白加粗与未闭合星号',
      input: '算式 2 ** 3 ** 4，空 **   ** 与未闭合 **文本',
      expectContains: ['2 ** 3 ** 4', '**   **', '**文本'],
    },
  ])('严格保护边界场景：$name', ({ input, expectContains }) => {
    const { container } = render(<MarkdownView text={input} />)
    expect(container.querySelectorAll('strong')).toHaveLength(0)
    for (const piece of expectContains) {
      expect(container.textContent).toContain(piece)
    }
    if (input.includes('https://example.com/**foo**')) {
      const hrefs = [...container.querySelectorAll('a')].map(el => el.getAttribute('href'))
      expect(hrefs).toEqual(['https://example.com/a/**b**/c', 'https://example.com/**foo**'])
    }
    if (input.includes('***')) {
      expect(container.querySelector('hr')).not.toBeNull()
    }
  })

  it('原始文本已含私有区字符 \\uE000 时不冲突也不误删', () => {
    const input = '保留\uE000前缀，处于**离线 (offline) **状态'
    const { container } = render(<MarkdownView text={input} />)
    expect(container.querySelector('strong')?.textContent).toBe('离线 (offline)')
    expect(container.textContent).toBe('保留\uE000前缀，处于离线 (offline)状态')
  })
})
