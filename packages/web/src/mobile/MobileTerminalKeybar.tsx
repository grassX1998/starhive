import type { ReactNode } from 'react'

export interface MobileTerminalKeybarProps {
  ctrlLocked: boolean
  altLocked: boolean
  onToggleCtrl: () => void
  onToggleAlt: () => void
  onSendSequence: (seq: string) => void
  onPaste: () => void
  onHideKeyboard: () => void
}

/** 将普通字母在 Ctrl 锁定时映射为对应 ASCII 控制字符（如 c -> \x03 Ctrl+C）。 */
export function applyTerminalModifiers(
  data: string,
  modifiers: { ctrl: boolean; alt: boolean },
): string {
  let out = data
  if (modifiers.ctrl && out.length === 1) {
    const code = out.toUpperCase().charCodeAt(0)
    if (code >= 64 && code <= 95) {
      out = String.fromCharCode(code - 64)
    }
  }
  if (modifiers.alt) {
    out = `\x1b${out}`
  }
  return out
}

const QUICK_KEYS: readonly { label: string; seq: string; aria: string }[] = [
  { label: 'Esc', seq: '\x1b', aria: 'Escape' },
  { label: 'Tab', seq: '\t', aria: 'Tab' },
  { label: '↑', seq: '\x1b[A', aria: '上方向键' },
  { label: '↓', seq: '\x1b[B', aria: '下方向键' },
  { label: '←', seq: '\x1b[D', aria: '左方向键' },
  { label: '→', seq: '\x1b[C', aria: '右方向键' },
  { label: '/', seq: '/', aria: '斜杠' },
  { label: '-', seq: '-', aria: '减号' },
  { label: '|', seq: '|', aria: '管道符' },
  { label: '~', seq: '~', aria: '波浪号' },
]

/**
 * 移动端终端软键盘上方常驻触控辅助键条：
 * - 支持 `Ctrl` / `Alt` 锁定高亮态（下一次敲击字符自动合成控制码并释放）；
 * - 提供方向键、常用 Shell 符号、系统剪贴板粘贴与收起键盘。
 */
export function MobileTerminalKeybar(props: MobileTerminalKeybarProps): ReactNode {
  return (
    <div className="m-keybar" role="toolbar" aria-label="终端触控辅助键条">
      <button
        type="button"
        aria-label="Escape"
        onClick={() => props.onSendSequence('\x1b')}
      >
        Esc
      </button>
      <button
        type="button"
        aria-label="Tab"
        onClick={() => props.onSendSequence('\t')}
      >
        Tab
      </button>
      <button
        type="button"
        className={props.ctrlLocked ? 'locked' : undefined}
        aria-pressed={props.ctrlLocked}
        aria-label="Ctrl 锁定"
        onClick={props.onToggleCtrl}
      >
        Ctrl
      </button>
      <button
        type="button"
        className={props.altLocked ? 'locked' : undefined}
        aria-pressed={props.altLocked}
        aria-label="Alt 锁定"
        onClick={props.onToggleAlt}
      >
        Alt
      </button>
      {QUICK_KEYS.slice(2).map(item => (
        <button
          key={item.label}
          type="button"
          aria-label={item.aria}
          onClick={() => props.onSendSequence(item.seq)}
        >
          {item.label}
        </button>
      ))}
      <button type="button" aria-label="粘贴" onClick={props.onPaste}>
        粘贴
      </button>
      <button type="button" aria-label="收起键盘" onClick={props.onHideKeyboard}>
        ⌨↓
      </button>
    </div>
  )
}
