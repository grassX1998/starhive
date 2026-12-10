import type { ReactNode } from 'react'

import { PROJECT_UI } from '../copy'
import { Icon } from '../icons'

export type ProjectMarkTone =
  | 'pending'
  | 'disconnected'
  | 'dirty'
  | 'running'
  | 'subrunning'
  | 'automerge'
  | 'unread'

export interface ProjectMarksInput {
  /** 有对话等待确认（Phase C 接通后使用）。 */
  pending?: boolean
  /** 归属本项目的某个终端已断开。 */
  disconnected?: boolean
  /** 编辑器有未保存内容。 */
  dirty?: boolean
  /** 主 Agent 对话进行中。 */
  running?: boolean
  /** 子 Agent 或后台任务运行中。 */
  subrunning?: boolean
  /** 有 Task 正在托管自动合并并等待 CI。 */
  automerge?: boolean
  /** 有会话收到新回复且尚未查看。 */
  unread?: boolean
}

export interface ProjectMark {
  tone: ProjectMarkTone
  title: string
}

const TONE_ORDER: readonly ProjectMarkTone[] = [
  'pending',
  'disconnected',
  'dirty',
  'running',
  'subrunning',
  'automerge',
  'unread',
]

const TONE_TITLE: Record<ProjectMarkTone, string> = {
  pending: PROJECT_UI.statusPending,
  disconnected: PROJECT_UI.statusDisconnected,
  dirty: PROJECT_UI.statusDirty,
  running: PROJECT_UI.statusRunning,
  subrunning: '有子 Agent 或后台任务运行中',
  automerge: '有 Task 托管自动合并并等待 CI',
  unread: '有新回复，待查看',
}

/** 按 §8.3 的优先级返回全部命中的状态；显示只用第一个，title 合并其余。 */
export function projectMarks(input: ProjectMarksInput): ProjectMark[] {
  return TONE_ORDER.filter(tone => input[tone] === true).map(tone => ({
    tone,
    title: TONE_TITLE[tone],
  }))
}

function markDot(mark: ProjectMark): ReactNode {
  switch (mark.tone) {
    case 'pending':
      return <span className="dot warn pulse" title={mark.title} aria-label={mark.title} />
    case 'disconnected':
      return <span className="dot err" title={mark.title} aria-label={mark.title} />
    case 'dirty':
      return <span className="dot dirty" title={mark.title} aria-label={mark.title} />
    case 'running':
      return <span className="spin muted" title={mark.title} aria-label={mark.title} />
    case 'subrunning':
      return <span className="spin subrun" title={mark.title} aria-label={mark.title} />
    case 'automerge':
      return (
        <span className="prj-amc" title={mark.title} aria-label={mark.title}>
          <Icon name="autoMergeCi" />
        </span>
      )
    case 'unread':
      return <span className="dot unread" title={mark.title} aria-label={mark.title} />
  }
}

export interface ProjectStatusDotProps {
  marks: readonly ProjectMark[]
}

/** 项目行右侧的单一状态标记：同时命中多个时只显示优先级最高的一个。 */
export function ProjectStatusDot({ marks }: ProjectStatusDotProps): ReactNode {
  const first = marks[0]
  if (first === undefined) return null
  return (
    <span className="meta" title={projectMarksTitle(marks)}>
      {markDot(first)}
    </span>
  )
}

/** 合并后的悬停说明。 */
export function projectMarksTitle(marks: readonly ProjectMark[]): string {
  return marks.map(mark => mark.title).join('、')
}
