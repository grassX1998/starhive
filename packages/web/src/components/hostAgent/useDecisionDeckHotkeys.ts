import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type EngineName,
  type HostAgentPendingDecision,
  type HostProposal,
} from '@starhive/protocol'
import { useEffect, type RefObject } from 'react'

export type DecisionDeckPendingEntry =
  | { kind: 'decision'; id: string; item: HostAgentPendingDecision }
  | { kind: 'proposal'; id: string; item: HostProposal }

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export interface UseDecisionDeckHotkeysOptions {
  enabled: boolean
  pendingActive: boolean
  deckRef: RefObject<HTMLDivElement | null>
  canFlip: boolean
  activeEntry: DecisionDeckPendingEntry | undefined
  onPrev: () => void
  onNext: () => void
  onCollapse: () => void
  onApprove: (item: HostAgentPendingDecision, cardId: string, dec: ChatApprovalDecision) => Promise<void>
  onApproveProposal: (prop: HostProposal, cardId: string, engine: EngineName) => Promise<void>
  onTriggerReject: (cardId: string) => void
}

/** 键盘速审：J/K 与 [/] 翻卡，Y 允许/派发，S 本会话信任，N 触发拒绝/驳回说明，Esc 收起（输入焦点与弹窗激活时自动让位）。 */
export function useDecisionDeckHotkeys({
  enabled,
  pendingActive,
  deckRef,
  canFlip,
  activeEntry,
  onPrev,
  onNext,
  onCollapse,
  onApprove,
  onApproveProposal,
  onTriggerReject,
}: UseDecisionDeckHotkeysOptions): void {
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return
      const el = deckRef.current
      if (el === null || !el.isConnected) return
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return

      if (event.key === 'Escape') {
        event.preventDefault()
        onCollapse()
        return
      }
      if (!pendingActive) return

      const lower = event.key.toLowerCase()
      if (canFlip) {
        if (event.key === '[' || lower === 'k') {
          event.preventDefault()
          onPrev()
          return
        }
        if (event.key === ']' || lower === 'j') {
          event.preventDefault()
          onNext()
          return
        }
      }

      if (activeEntry === undefined) return
      if (activeEntry.kind === 'decision' && activeEntry.item.kind === 'approval') {
        const choices: readonly ChatApprovalDecision[] =
          activeEntry.item.choices !== undefined && activeEntry.item.choices.length > 0
            ? activeEntry.item.choices
            : (['once', 'session', 'reject'] as const)
        if (lower === 'y' && choices.includes('once')) {
          event.preventDefault()
          void onApprove(activeEntry.item, activeEntry.id, 'once')
        } else if (lower === 's' && choices.includes('session')) {
          event.preventDefault()
          void onApprove(activeEntry.item, activeEntry.id, 'session')
        } else if (lower === 'n' && choices.includes('reject')) {
          event.preventDefault()
          onTriggerReject(activeEntry.id)
        }
      } else if (activeEntry.kind === 'proposal') {
        if (lower === 'y') {
          event.preventDefault()
          void onApproveProposal(
            activeEntry.item,
            activeEntry.id,
            activeEntry.item.suggestedEngine ?? DEFAULT_ENGINE,
          )
        } else if (lower === 'n') {
          event.preventDefault()
          onTriggerReject(activeEntry.id)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeEntry,
    canFlip,
    deckRef,
    enabled,
    onApprove,
    onApproveProposal,
    onCollapse,
    onNext,
    onPrev,
    onTriggerReject,
    pendingActive,
  ])
}
