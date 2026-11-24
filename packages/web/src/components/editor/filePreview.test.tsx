import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { EDITOR_UI } from '../../copy'
import { MarkdownView } from '../chat/MarkdownView'
import { UserMessage } from '../chat/UserMessage'
import { EditorArea } from './EditorArea'
import { editableDoc, imageDoc } from './projectFilesHelpers'
import {
  imageMimeForPath,
  isMarkdownPath,
  parseFileLinkHref,
  resolveLocalImagePath,
} from './filePreviewUtils'

describe('filePreviewUtils', () => {
  it('解析 file:// 链接、行号锚点与相对链接，放行 http 外链', () => {
    expect(parseFileLinkHref('file:///home/u/brain/design.md')).toEqual({
      path: '/home/u/brain/design.md',
    })
    expect(parseFileLinkHref('file:///home/u/src/App.tsx#L10-L25')).toEqual({
      path: '/home/u/src/App.tsx',
      line: 10,
    })
    expect(parseFileLinkHref('file:///home/u/a%20b/demo.png')).toEqual({
      path: '/home/u/a b/demo.png',
    })
    expect(parseFileLinkHref('./sibling.md#L3', '/home/u/docs')).toEqual({
      path: '/home/u/docs/sibling.md',
      line: 3,
    })
    expect(parseFileLinkHref('https://example.com/a.md', '/home/u/docs')).toBeNull()
    expect(parseFileLinkHref('#section', '/home/u/docs')).toBeNull()
  })

  it('识别 Markdown、图片扩展名与本地图片路径', () => {
    expect(isMarkdownPath('/tmp/notes.md')).toBe(true)
    expect(isMarkdownPath('/tmp/notes.MDX')).toBe(true)
    expect(isMarkdownPath('/tmp/app.ts')).toBe(false)
    expect(imageMimeForPath('/tmp/demo.png')).toBe('image/png')
    expect(imageMimeForPath('/tmp/photo.JPG')).toBe('image/jpeg')
    expect(imageMimeForPath('/tmp/app.ts')).toBeUndefined()
    expect(resolveLocalImagePath('/home/u/a.png')).toBe('/home/u/a.png')
    expect(resolveLocalImagePath('./a.png', '/home/u/brain')).toBe('/home/u/brain/a.png')
    expect(resolveLocalImagePath('https://cdn.example/a.png', '/home/u/brain')).toBeNull()
  })
})

describe('MarkdownView 本地文件链接拦截与远程图片渲染', () => {
  it('点击 file:// 链接交给 onOpenFile 而不是跳新标签页，普通 https 链接保持外链', () => {
    const onOpenFile = vi.fn()
    render(
      <MarkdownView
        text={'查看 [design.md](file:///home/u/.gemini/design.md) 和 [App.tsx](file:///repo/App.tsx#L42-L50) 及 [文档](https://example.com)'}
        onOpenFile={onOpenFile}
      />,
    )

    const mdLink = screen.getByRole('link', { name: 'design.md' })
    expect(mdLink).not.toHaveAttribute('target')
    fireEvent.click(mdLink)
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.gemini/design.md', undefined)

    const codeLink = screen.getByRole('link', { name: 'App.tsx' })
    fireEvent.click(codeLink)
    expect(onOpenFile).toHaveBeenCalledWith('/repo/App.tsx', 42)

    const extLink = screen.getByRole('link', { name: '文档' })
    expect(extLink).toHaveAttribute('target', '_blank')
  })

  it('仍拦截 javascript: 危险协议', () => {
    const { container } = render(
      <MarkdownView text={'[xss](javascript:alert(1))'} onOpenFile={vi.fn()} />,
    )
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('')
  })

  it('通过 loadImage 渲染 Markdown 内嵌的本地绝对路径图片，点击图片可打开原图', async () => {
    const loadImage = vi.fn(async () => 'blob:mock-preview')
    const onOpenFile = vi.fn()
    render(
      <MarkdownView
        text={'![设计图](/home/u/.gemini/demo.png)'}
        loadImage={loadImage}
        onOpenFile={onOpenFile}
      />,
    )

    const img = await waitFor(() => screen.getByRole('img', { name: '设计图' }))
    expect(loadImage).toHaveBeenCalledWith('/home/u/.gemini/demo.png', 'image/png')
    expect(img).toHaveAttribute('src', 'blob:mock-preview')
    fireEvent.click(img)
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.gemini/demo.png')
  })

  it('父组件重渲染传入新回调时，内嵌本地图片不会重新加载或闪烁', async () => {
    const loadImage1 = vi.fn(async () => 'blob:stable-img')
    const loadImage2 = vi.fn(async () => 'blob:stable-img')
    const { rerender } = render(
      <MarkdownView
        text={'![稳定图](/home/u/.gemini/stable.png)'}
        loadImage={loadImage1}
        onOpenFile={() => undefined}
      />,
    )
    const img1 = await waitFor(() => screen.getByRole('img', { name: '稳定图' }))
    expect(loadImage1).toHaveBeenCalledTimes(1)

    rerender(
      <MarkdownView
        text={'![稳定图](/home/u/.gemini/stable.png)'}
        loadImage={loadImage2}
        onOpenFile={() => undefined}
      />,
    )
    expect(screen.getByRole('img', { name: '稳定图' })).toBe(img1)
    expect(screen.queryByText(EDITOR_UI.imageLoading)).toBeNull()
    expect(loadImage2).not.toHaveBeenCalled()
  })
})

describe('EditorArea 工作区外 Markdown 与图片预览', () => {
  const baseProps = {
    rootPath: '/repo',
    connectionOpen: true,
    canWrite: true,
    onActivateDoc: vi.fn(),
    onCloseDoc: vi.fn(),
    onChangeDoc: vi.fn(),
    onSaveDoc: vi.fn(async () => true),
    onRevertDoc: vi.fn(),
    onToggleDiffMode: vi.fn(),
    onToggleViewMode: vi.fn(),
    onOpenFile: vi.fn(),
    onExternalViewDiff: vi.fn(),
    onExternalReload: vi.fn(),
    onExternalKeep: vi.fn(),
    onResolveConflictMine: vi.fn(async () => true),
    onResolveConflictTheirs: vi.fn(),
    onReferenceFile: vi.fn(),
  }

  it('工作区外 Markdown 文件默认预览渲染并显示「工作区外」与「预览/源码」切换', () => {
    const doc = editableDoc('/home/u/.gemini/plan.md', '# 标题\n\n正文内容', 'sha1', {
      viewMode: 'preview',
    })
    const onToggleViewMode = vi.fn()
    render(
      <EditorArea
        {...baseProps}
        docs={[doc]}
        activeDocId={doc.id}
        onToggleViewMode={onToggleViewMode}
      />,
    )
    expect(screen.getByText(EDITOR_UI.externalBadge)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '标题' })).toBeInTheDocument()
    expect(screen.getByText('正文内容')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: EDITOR_UI.source }))
    expect(onToggleViewMode).toHaveBeenCalledWith(doc.id)
  })

  it('图片文件直接渲染图片预览并支持切换原始尺寸', () => {
    const doc = imageDoc('/home/u/.gemini/demo.png', 'blob:demo-png', 204800)
    render(<EditorArea {...baseProps} docs={[doc]} activeDocId={doc.id} />)
    expect(screen.getByText(EDITOR_UI.externalBadge)).toBeInTheDocument()
    const img = screen.getByRole('img', { name: 'demo.png' })
    expect(img).toHaveAttribute('src', 'blob:demo-png')
    const zoomBtn = screen.getByRole('button', { name: EDITOR_UI.imageActual })
    fireEvent.click(zoomBtn)
    expect(screen.getByRole('button', { name: EDITOR_UI.imageFit })).toBeInTheDocument()
  })

  it('用户消息里的图片点击直接交给 onOpenFile 在右侧展示区打开，而不是新起标签页', async () => {
    const loadImage = vi.fn(async () => 'blob:user-shot')
    const onOpenFile = vi.fn()
    const { container } = render(
      <UserMessage
        item={{
          kind: 'user',
          id: 'u-1',
          text: '看这张图',
          attachments: [
            { kind: 'image', path: '/home/u/.cache/starhive/chat-images/c1/shot.png', mimeType: 'image/png' },
          ],
        }}
        v3
        loadImage={loadImage}
        onOpenFile={onOpenFile}
      />,
    )

    const img = await waitFor(() => screen.getByRole('img', { name: 'shot.png' }))
    expect(img).toHaveAttribute('src', 'blob:user-shot')
    expect(container.querySelector('a.cimage')).toBeNull()
    const btn = img.closest('button')
    expect(btn).not.toBeNull()
    fireEvent.click(btn!)
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.cache/starhive/chat-images/c1/shot.png')
  })
})
