import type { ComponentType, ReactNode } from 'react'
import {
  IconSearchOutlineRegular,
  IconGoalOutlineRegular,
  IconPlanOutlineRegular,
  IconChevronDownOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'

export interface IconProps {
  id: string
  size?: number
  title?: string
  className?: string
}

// A closed, trusted SVG registry: no markup strings or business dependencies.
const registry: Readonly<Record<string, ReactNode>> = {
  chat: <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2Zm2 5h10M7 13h6" />,
  scenario: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  flow: <><rect x="3" y="3" width="6" height="6" rx="1.5" /><rect x="15" y="15" width="6" height="6" rx="1.5" /><path d="M9 6h6a3 3 0 0 1 3 3v6M6 9v9h5m-3-3 3 3-3 3" /></>,
  architecture: <><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="2" y="16" width="6" height="5" rx="1" /><rect x="16" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M5 16v-4h14v4" /></>,
  manage: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="8" cy="6" r="2" fill="var(--sh-panel, currentColor)" /><circle cx="16" cy="12" r="2" fill="var(--sh-panel, currentColor)" /><circle cx="10" cy="18" r="2" fill="var(--sh-panel, currentColor)" /></>,
  todo: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="m8 9 2 2 5-5M8 16h8" /></>,
  status: <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>,
  device: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
  shield: <path d="m12 2 8 3v6c0 5-8 11-8 11S4 16 4 11V5l8-3Zm-4 9 3 3 5-6" />,
  terminal: <><path d="m5 6 5 6-5 6m8 0h6" /></>,
  agent: <><rect x="4" y="6" width="16" height="14" rx="4" /><path d="M12 2v4M8 11v2m8-2v2m-8 4h8M1 11v4m22-4v4" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  // 创造模式：a wand with sparks.
  creator: <><path d="m4 20 11-11" /><path d="m13 7 4 4" /><path d="M18 3v4M16 5h4M20 13v3M18.5 14.5h3M8 3v3M6.5 4.5h3" /></>,
  pencil: <><path d="M4 20h4L19 9l-4-4L4 16v4Z" /><path d="m14 6 4 4" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.89a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.88.34H9a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.88V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z" /></>,
  'arrow-up': <path d="M12 19V5m-6 6 6-6 6 6" />,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  'chevron-right': <path d="m9 6 6 6-6 6" />,
  star: <path d="m12 2 2.8 7.2L22 12l-7.2 2.8L12 22l-2.8-7.2L2 12l7.2-2.8L12 2Z" />,
  copy: <><rect x="8" y="8" width="12" height="13" rx="1.5" /><path d="M16 8V3H3v13h5" /></>,
  more: <><circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.3" fill="currentColor" stroke="none" /></>,
  archive: <><rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v11h14V9M9 13h6" /></>,
  project: <path d="M3 6h7l2 3h9v11H3Z" />,
  restore: <><path d="M4 12a8 8 0 1 0 2-5.7" /><path d="M4 4v6h6" /></>,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  // 插件中心：商店袋
  market: <><path d="M5 8h14l-1 12H6L5 8Z" /><path d="M9 8V6a3 3 0 0 1 6 0v2" /></>,
  // 插件管理：拼图块
  plugin: <path d="M9 4a2 2 0 0 1 4 0v2h4v4h-1a2 2 0 0 0 0 4h1v5H13v-1a2 2 0 0 0-4 0v1H4v-5h1a2 2 0 0 0 0-4H4V6h5V4Z" />,
  back: <path d="M15 5 8 12l7 7" />,
}

const nativeIcons: Readonly<Record<string, ComponentType<{ size?: number; className?: string }>>> = {
  search: IconSearchOutlineRegular,
  goal: IconGoalOutlineRegular,
  plan: IconPlanOutlineRegular,
  'chevron-down': IconChevronDownOutlineRegular,
}

/** The single icon entry point. Own SVGs → native DSH sprite → visible fallback. */
export function Icon({ id, size = 18, title, className }: IconProps) {
  if (Object.prototype.hasOwnProperty.call(registry, id)) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} data-starhive-icon={id} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} focusable="false">
        {title && <title>{title}</title>}
        {registry[id]}
      </svg>
    )
  }
  const NativeIcon = Object.prototype.hasOwnProperty.call(nativeIcons, id) ? nativeIcons[id] : undefined
  if (NativeIcon) {
    return (
      <span className={className} data-native-icon={id} role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} style={{ display: 'inline-flex', width: size, height: size, flexShrink: 0 }}>
        <NativeIcon size={size} />
      </span>
    )
  }
  const fallbackTitle = title ?? `缺失图标：${id}`
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className={className} data-icon-missing={id} role="img" aria-label={fallbackTitle} focusable="false">
      <title>{fallbackTitle}</title>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M9 9h6v3l-3 2m0 2v1" />
    </svg>
  )
}
