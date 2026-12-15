import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type EngineName,
  type HostAgentPendingDecision,
  type HostProposal,
} from '@starhive/protocol'
import { useEffect, type RefObject } from 'react'

import { isEditableOrTerminalTarget } from '../chat/ApprovalBar'
import { decisionRiskOf } from './DecisionCardItem'
import { proposalActionMode } from './proposalActionMode'

export type DecisionDeckPendingEntry =
  | { kind: 'decision'; id: string; item: HostAgentPendingDecision }
  | { kind: 'proposal'; id: string; item: HostProposal }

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
  onApproveProposal: (prop: HostProposal, cardId: string, engine?: EngineName) => Promise<void>
  onTriggerReject: (cardId: string) => void
}

/** 键盘速审：J/K/[/]/←/→ 翻卡，中低风险 Y 允许/派发、A/S 本会话信任（高风险锁定防盲批），N 触发拒绝/驳回说明，Esc 收起。 */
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
      if (isEditableOrTerminalTarget(event.target) || isEditableOrTerminalTarget(document.activeElement)) return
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
        if (event.key === '[' || lower === 'k' || event.key === 'ArrowLeft') {
          event.preventDefault()
          onPrev()
          return
        }
        if (event.key === ']' || lower === 'j' || event.key === 'ArrowRight') {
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
        const isHighRisk = decisionRiskOf(activeEntry.item) === 'high'
        if (lower === 'y' || event.code === 'KeyY') {
          if (isHighRisk || !choices.includes('once')) return
          event.preventDefault()
          void onApprove(activeEntry.item, activeEntry.id, 'once')
        } else if (lower === 'a' || event.code === 'KeyA' || lower === 's') {
          if (isHighRisk || !choices.includes('session')) return
          event.preventDefault()
          void onApprove(activeEntry.item, activeEntry.id, 'session')
        } else if (lower === 'n' || event.code === 'KeyN') {
          if (!choices.includes('reject')) return
          event.preventDefault()
          onTriggerReject(activeEntry.id)
        }
      } else if (activeEntry.kind === 'proposal') {
        if (lower === 'y' || event.code === 'KeyY') {
          event.preventDefault()
          const mode = proposalActionMode(activeEntry.item)
          const engine =
            mode === 'append_memory' || activeEntry.item.applyAction === 'upsert_flow'
              ? undefined
              : (activeEntry.item.suggestedEngine ?? DEFAULT_ENGINE)
          void onApproveProposal(activeEntry.item, activeEntry.id, engine)
        } else if (lower === 'n' || event.code === 'KeyN') {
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
