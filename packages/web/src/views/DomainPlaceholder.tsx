/**
 * Scenario / Flow / Device placeholder (docs/design/v3-shell DESIGN.md §7).
 *
 * v3 deliberately ships these three views as TODO empty states: the product
 * must not invent scenario/flow/device management semantics before the user has
 * discussed them. The views keep their English names and carry no controls.
 */
import type { RouteId } from '../shell/routes'

const NOTES: Readonly<Record<Exclude<RouteId, 'todo'>, string>> = {
  scenario: '场景如何成为持久实体、与项目/资源的关系，待与用户讨论后设计。',
  flow: 'Flow 的定义、运行与人工审批呈现方式，待与用户讨论后设计。',
  device: '设备、agent/tmux 与 Vault/Review/Memory 管理入口的归属，待与用户讨论后设计。',
}

export function DomainPlaceholder({ id, label }: { id: RouteId; label: string }) {
  return (
    <section className="sh-domain-empty" data-starhive-view={id} aria-labelledby={`sh-view-${id}`}>
      <p className="sh-eyebrow">WORKSPACE / TO DISCUSS</p>
      <h1 id={`sh-view-${id}`}>{label}</h1>
      <p className="sh-domain-empty-note">{id === 'todo' ? '' : NOTES[id]}</p>
      <span className="sh-badge">待与用户讨论后设计</span>
    </section>
  )
}
