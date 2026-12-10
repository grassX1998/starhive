import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PROJECT_UI } from '../copy'
import { ProjectStatusDot, projectMarks, projectMarksTitle } from './ProjectStatusDot'

describe('项目状态点', () => {
  it('多个状态同时命中时按 pending > disconnected > dirty > running 排序', () => {
    const marks = projectMarks({
      running: true,
      dirty: true,
      disconnected: true,
      pending: true,
    })
    expect(marks.map(mark => mark.tone)).toEqual([
      'pending',
      'disconnected',
      'dirty',
      'running',
    ])
    expect(projectMarksTitle(marks)).toBe(
      [
        PROJECT_UI.statusPending,
        PROJECT_UI.statusDisconnected,
        PROJECT_UI.statusDirty,
        PROJECT_UI.statusRunning,
      ].join('、'),
    )
  })

  it('只渲染优先级最高的一个状态，但 title 合并全部命中项', () => {
    const marks = projectMarks({ dirty: true, running: true })
    const { container } = render(<ProjectStatusDot marks={marks} />)
    expect(container.querySelector('.dot.dirty')).not.toBeNull()
    expect(container.querySelector('.spin')).toBeNull()
    expect(screen.getByTitle(`${PROJECT_UI.statusDirty}、${PROJECT_UI.statusRunning}`)).toBeInTheDocument()
  })

  it('没有状态时不渲染任何内容', () => {
    const { container } = render(<ProjectStatusDot marks={projectMarks({})} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('存在托管自动合并并等待 CI 的 Task 时展示专属 autoMergeCi 图标', () => {
    const { container } = render(<ProjectStatusDot marks={projectMarks({ automerge: true })} />)
    expect(container.querySelector('.prj-amc .amc-arc')).not.toBeNull()
    expect(screen.getByLabelText('有 Task 托管自动合并并等待 CI')).toBeInTheDocument()
  })

  it('补齐 unread 未读状态且优先级低于 running/automerge', () => {
    const marks = projectMarks({ unread: true })
    expect(marks.map(m => m.tone)).toEqual(['unread'])
    const { container } = render(<ProjectStatusDot marks={marks} />)
    expect(container.querySelector('.dot.unread')).not.toBeNull()

    const combined = projectMarks({ running: true, unread: true })
    expect(combined.map(m => m.tone)).toEqual(['running', 'unread'])
  })
})
