import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { extractStandaloneImageCaption, parseCarouselSlides } from './CarouselBlock'
import { MarkdownView } from './MarkdownView'

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('Carousel 幻灯片解析与说明提取', () => {
  it('按 <!-- slide --> 拆分幻灯片，且不误切嵌套代码块内部的注释', () => {
    const raw = [
      '![状态 1](/tmp/s1.png)',
      '<!-- slide -->',
      '```markdown',
      '![示例](/tmp/demo.png)',
      '<!-- slide -->',
      '内部示例不拆分',
      '```',
      '<!--   SLIDE   -->',
      '第三页正文',
      '<!-- slide -->',
      '   ',
    ].join('\n')

    const slides = parseCarouselSlides(raw)
    expect(slides).toHaveLength(3)
    expect(slides[0]).toBe('![状态 1](/tmp/s1.png)')
    expect(slides[1]).toContain('<!-- slide -->')
    expect(slides[1]).toContain('内部示例不拆分')
    expect(slides[2]).toBe('第三页正文')
  })

  it('仅对独立图片幻灯片提取非空 alt 作为说明文字', () => {
    expect(
      extractStandaloneImageCaption(
        '![状态 1: 项目窄栏 (430px)· 多题交互提问第 2 步就绪态](/home/u/s1.png)',
      ),
    ).toBe('状态 1: 项目窄栏 (430px)· 多题交互提问第 2 步就绪态')

    expect(
      extractStandaloneImageCaption('![带标题](</path/with space/a.png> "标题")'),
    ).toBe('带标题')

    expect(extractStandaloneImageCaption('![](/tmp/no-alt.png)')).toBeNull()
    expect(
      extractStandaloneImageCaption('![图 1](/tmp/a.png)\n\n补充段落说明'),
    ).toBeNull()
  })
})

describe('MarkdownView carousel 预览渲染与交互', () => {
  it('支持四反引号 carousel 渲染本地图片与嵌套代码块，并支持翻页、圆点、键盘、源码切换与复制', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const loadImage = vi.fn(async (path: string) => `blob:preview:${path}`)
    const onOpenFile = vi.fn()

    const md = [
      '````carousel',
      '![状态 1: 项目窄栏 (430px)· 多题就绪态](/home/u/.gemini/state-1.png)',
      '<!-- slide -->',
      '![状态 2: 深色主题对比度验证](/home/u/.gemini/state-2.png)',
      '<!-- slide -->',
      '```python',
      'def example():',
      '    print("Code in carousel")',
      '```',
      '````',
    ].join('\n')

    const { container } = render(
      <MarkdownView text={md} loadImage={loadImage} onOpenFile={onOpenFile} />,
    )

    const region = screen.getByRole('region', { name: CHAT_UI.carouselRegion })
    expect(region.getAttribute('data-carousel-mode')).toBe('slides')
    expect(container.querySelector('.ccarousel-count')?.textContent).toBe('1 / 3')

    // 第一页：本地图片经 loadImage 加载，展示说明文字，点击图片打开原图
    const img1 = await waitFor(() =>
      screen.getByRole('img', { name: '状态 1: 项目窄栏 (430px)· 多题就绪态' }),
    )
    expect(loadImage).toHaveBeenCalledWith('/home/u/.gemini/state-1.png', 'image/png')
    expect(loadImage).toHaveBeenCalledWith('/home/u/.gemini/state-2.png', 'image/png')
    expect(img1).toHaveAttribute('src', 'blob:preview:/home/u/.gemini/state-1.png')
    expect(container.querySelector('.ccarousel-slide.active .ccarousel-caption')?.textContent).toBe(
      '状态 1: 项目窄栏 (430px)· 多题就绪态',
    )
    fireEvent.click(img1)
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.gemini/state-1.png')

    // 边界状态：第一页时上一页禁用
    const prevBtn = screen.getByRole('button', { name: CHAT_UI.carouselPrev })
    const nextBtn = screen.getByRole('button', { name: CHAT_UI.carouselNext })
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).not.toBeDisabled()

    // 点击下一页 -> 第 2 页
    fireEvent.click(nextBtn)
    expect(container.querySelector('.ccarousel-count')?.textContent).toBe('2 / 3')
    expect(screen.getByRole('img', { name: '状态 2: 深色主题对比度验证' })).toBeVisible()
    expect(prevBtn).not.toBeDisabled()

    // 键盘右键 -> 第 3 页（嵌套 python 代码块）
    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(container.querySelector('.ccarousel-count')?.textContent).toBe('3 / 3')
    expect(nextBtn).toBeDisabled()
    expect(container.querySelector('.ccarousel-slide.active .ccode-lang')?.textContent).toBe('python')
    expect(container.querySelector('.ccarousel-slide.active code')?.textContent).toContain(
      'def example():',
    )

    // 点击第 1 页圆点直达
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.carouselGoto(1, 3) }))
    expect(container.querySelector('.ccarousel-count')?.textContent).toBe('1 / 3')

    // 键盘左键在首页保持不越界
    fireEvent.keyDown(region, { key: 'ArrowLeft' })
    expect(container.querySelector('.ccarousel-count')?.textContent).toBe('1 / 3')

    // 切换到源码视图再切回预览
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.carouselSource }))
    expect(region.getAttribute('data-carousel-mode')).toBe('source')
    expect(container.querySelector('.ccarousel > pre code')?.textContent).toContain('<!-- slide -->')

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.carouselPreview }))
    expect(region.getAttribute('data-carousel-mode')).toBe('slides')

    // 一键复制轮播源码
    const copyButtons = screen.getAllByRole('button', { name: CHAT_UI.codeCopy })
    fireEvent.click(copyButtons[0]!)
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText.mock.calls[0]?.[0]).toContain('<!-- slide -->')
    expect(await screen.findByRole('button', { name: CHAT_UI.codeCopied })).toBeInTheDocument()
  })

  it('单页与空内容及嵌套 carousel 均安全渲染不崩溃', () => {
    const md = [
      '`````carousel',
      '````carousel',
      '内部嵌套不递归',
      '````',
      '`````',
      '',
      '```carousel',
      '   ',
      '```',
    ].join('\n')

    const { container } = render(<MarkdownView text={md} />)
    const regions = container.querySelectorAll('.ccarousel')
    expect(regions).toHaveLength(2)
    // 第一块只有 1 页，不渲染底部分页栏，且内部 carousel 退化为普通代码块
    expect(regions[0]?.querySelector('.ccarousel-foot')).toBeNull()
    expect(regions[0]?.querySelector('.ccarousel-slide .ccode-lang')?.textContent).toBe('carousel')
    // 第二块为空内容，降级展示源码态
    expect(regions[1]?.getAttribute('data-carousel-mode')).toBe('source')
  })
})
