import type { ChatCatalogResponse, ChatEngine, ChatMode, ChatSendDelivery } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import {
  type ComposerModeOption,
  type ComposerPop,
  type GroupedModelOption,
} from './composerUtils'
import type { ComposerAccountOption } from './ComposerBar'

type CatalogCommand = NonNullable<ChatCatalogResponse['commands']>[number]

export interface EffortOption {
  value: string
  label: string
}

const COMMAND_SOURCE_LABEL: Record<string, string> = {
  builtin: '内置',
  project: '项目',
  skill: '技能',
  server: '服务端',
  client: '客户端',
}

export interface ComposerPopMenuProps {
  pop: ComposerPop
  popIndex: number
  engine: ChatEngine
  commandMatches: readonly CatalogCommand[]
  mentionMatches: readonly string[]
  modeOptions: readonly ComposerModeOption[]
  activeMode: ChatMode | undefined
  modeHint: string
  modelGroups: readonly GroupedModelOption[]
  activeGroupKey: string | undefined
  effortOptions: readonly EffortOption[]
  activeEffortValue: string | undefined
  accountOptions?: readonly ComposerAccountOption[]
  selectedAccountId?: string
  onPickAccount?: (accountId: string | undefined) => void
  modelRunningHint: string
  canQueue: boolean
  canSteer: boolean
  canInterrupt: boolean
  onApplyPop: (index: number) => void
  onClosePop: () => void
  onPickMode: (mode: ChatMode) => void
  onPickModelGroup: (group: GroupedModelOption) => void
  onPickEffortOption: (value: string) => void
  onDeliver: (delivery?: ChatSendDelivery) => void
}

export function ComposerPopMenu({
  pop,
  popIndex,
  engine,
  commandMatches,
  mentionMatches,
  modeOptions,
  activeMode,
  modeHint,
  modelGroups,
  activeGroupKey,
  effortOptions,
  activeEffortValue,
  accountOptions,
  selectedAccountId,
  onPickAccount,
  modelRunningHint,
  canQueue,
  canSteer,
  canInterrupt,
  onApplyPop,
  onClosePop,
  onPickMode,
  onPickModelGroup,
  onPickEffortOption,
  onDeliver,
}: ComposerPopMenuProps): ReactNode {
  if (pop === null) return null

  const items: ReactNode[] = []

  if (pop === 'slash') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.slashTitle}
      </div>,
    )
    if (commandMatches.length === 0) {
      items.push(
        <div className="mg muted" key="empty">
          {CHAT_UI.slashNoMatch}
        </div>,
      )
    }
    commandMatches.forEach((command, index) => {
      items.push(
        <button
          key={command.name}
          type="button"
          className={`mi${index === popIndex ? ' on' : ''}`}
          onClick={() => onApplyPop(index)}
        >
          <span className="nm">/{command.name}</span>
          {command.args === undefined ? null : <span className="faint mono small">{command.args}</span>}
          <span className="ds">{command.description ?? ''}</span>
          {command.source === undefined ? null : (
            <span className="src">{COMMAND_SOURCE_LABEL[command.source] ?? command.source}</span>
          )}
        </button>,
      )
    })
    items.push(
      <div className="foot" key="foot">
        {CHAT_UI.slashHint}
      </div>,
    )
  } else if (pop === 'mention') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.mentionTitle}
      </div>,
    )
    if (mentionMatches.length === 0) {
      items.push(
        <div className="mg muted" key="empty">
          {CHAT_UI.mentionNoMatch}
        </div>,
      )
    }
    mentionMatches.forEach((path, index) => {
      const name = path.split('/').pop() ?? path
      items.push(
        <button
          key={path}
          type="button"
          className={`mi${index === popIndex ? ' on' : ''}`}
          onClick={() => onApplyPop(index)}
        >
          <Icon name="file" />
          <span className="nm">{name}</span>
          <span className="ds">{path}</span>
        </button>,
      )
    })
    items.push(
      <div className="foot" key="foot">
        {CHAT_UI.mentionHint}
      </div>,
    )
  } else if (pop === 'mode') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.modeLabel}
      </div>,
    )
    modeOptions.forEach(option => {
      const selected = option.value === activeMode
      items.push(
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          aria-checked={selected}
          className={`mi${selected ? ' on' : ''}`}
          onClick={() => {
            onPickMode(option.value)
            onClosePop()
          }}
        >
          <span className="mchk" aria-hidden="true">
            {selected ? <Icon name="check" /> : null}
          </span>
          <span className="nm">{option.label}</span>
          {option.description === undefined ? null : (
            <span className="ds">{option.description}</span>
          )}
        </button>,
      )
    })
    items.push(
      <div className="foot" key="foot">
        <span>{modeHint === CHAT_UI.modeLabel ? CHAT_UI.composerHintModeCycle : modeHint}</span>
      </div>,
    )
  } else if (pop === 'model') {
    const standardGroups = modelGroups.filter(group => group.category !== 'orchestrator')
    const orchestratorGroups = modelGroups.filter(group => group.category === 'orchestrator')
    const activeGroup = modelGroups.find(group => group.key === activeGroupKey)
    const renderModelItem = (group: GroupedModelOption): ReactNode => {
      const selected = group.key === activeGroupKey
      const isOrchestrator = group.category === 'orchestrator'
      const caps: string[] = []
      if (group.thinking === true) caps.push(CHAT_UI.modelCapThinking)
      if (group.contextWindow !== undefined) {
        caps.push(
          group.contextWindow >= 1_000_000
            ? `${Math.round(group.contextWindow / 100_000) / 10}M`
            : `${Math.round(group.contextWindow / 1000)}k`,
        )
      }
      if (isOrchestrator) {
        return (
          <button
            key={group.key}
            type="button"
            className={`mi orchestrator-mi${selected ? ' on' : ''}`}
            data-testid={`model-option-${group.key}`}
            onClick={() => {
              onPickModelGroup(group)
              onClosePop()
            }}
          >
            <span className="mchk" aria-hidden="true">
              {selected ? <Icon name="check" /> : null}
            </span>
            <span className="mi-body">
              <span className="mi-head">
                <span className="nm" title={group.label}>
                  {group.label}
                </span>
                <span className="ccap orchestrator-badge">{CHAT_UI.modelOrchestratorBadge}</span>
                {caps.map(cap => (
                  <span className="ccap" key={cap}>
                    {cap}
                  </span>
                ))}
              </span>
              {group.note === undefined || group.note === '' ? null : (
                <span className="mi-note">{group.note}</span>
              )}
            </span>
          </button>
        )
      }
      return (
        <button
          key={group.key}
          type="button"
          className={`mi${selected ? ' on' : ''}`}
          onClick={() => {
            onPickModelGroup(group)
            onClosePop()
          }}
        >
          <span className="mchk" aria-hidden="true">
            {selected ? <Icon name="check" /> : null}
          </span>
          <span className="nm" title={group.label}>
            {group.label}
          </span>
          {group.note === undefined || group.note === '' ? null : (
            <span className="ds">{group.note}</span>
          )}
          {caps.map(cap => (
            <span className="ccap" key={cap}>
              {cap}
            </span>
          ))}
        </button>
      )
    }

    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.modelMenuTitle}
      </div>,
    )
    if (modelGroups.length === 0) {
      items.push(
        <div className="mg muted" key="empty">
          {CHAT_UI.modelUnavailable}
        </div>,
      )
    }
    standardGroups.forEach(group => {
      items.push(renderModelItem(group))
    })
    if (orchestratorGroups.length > 0) {
      if (standardGroups.length > 0) {
        items.push(<div className="msep" key="orchestrator-sep" />)
      }
      items.push(
        <div className="mg orchestrator-mg" key="orchestrator-mg" data-testid="model-group-orchestrator">
          {CHAT_UI.modelOrchestratorGroupTitle}
        </div>,
      )
      orchestratorGroups.forEach(group => {
        items.push(renderModelItem(group))
      })
    }
    if (effortOptions.length === 0 && activeGroup?.category !== 'orchestrator') {
      items.push(<div className="msep" key="sep" />)
      items.push(
        <div className="opt muted small" key="none">
          {CHAT_UI.modelNoVariant}
        </div>,
      )
    }
    items.push(
      <div className="foot" key="foot">
        {modelRunningHint}
      </div>,
    )
  } else if (pop === 'effort') {
    items.push(
      <div className="mg" key="mg">
        思考力度（Effort）
      </div>,
    )
    effortOptions.forEach(option => {
      const selected = option.value === activeEffortValue
      items.push(
        <button
          key={option.value}
          type="button"
          className={`mi${selected ? ' on' : ''}`}
          onClick={() => {
            onPickEffortOption(option.value)
            onClosePop()
          }}
        >
          <span className="mchk" aria-hidden="true">
            {selected ? <Icon name="check" /> : null}
          </span>
          <span className="nm">{option.label}</span>
        </button>,
      )
    })
    items.push(
      <div className="foot" key="foot">
        {modelRunningHint}
      </div>,
    )
  } else if (pop === 'account' && accountOptions !== undefined && onPickAccount !== undefined) {
    items.push(
      <div className="mg" key="mg">
        订阅账号
      </div>,
    )
    const isAuto = selectedAccountId === undefined
    items.push(
      <button
        key="auto"
        type="button"
        role="menuitemradio"
        aria-checked={isAuto}
        data-testid="composer-account-opt-auto"
        className={`mi${isAuto ? ' on' : ''}`}
        onClick={() => {
          onPickAccount(undefined)
          onClosePop()
        }}
      >
        <span className="mchk" aria-hidden="true">
          {isAuto ? <Icon name="check" /> : null}
        </span>
        <span className="nm">自动调度</span>
        <span className="ds">按 Quota 优先并自动故障转移</span>
      </button>,
    )
    accountOptions.forEach(opt => {
      const selected = selectedAccountId === opt.id
      items.push(
        <button
          key={opt.id}
          type="button"
          role="menuitemradio"
          aria-checked={selected}
          data-testid={`composer-account-opt-${opt.id}`}
          className={`mi${selected ? ' on' : ''}`}
          onClick={() => {
            onPickAccount(opt.id)
            onClosePop()
          }}
        >
          <span className="mchk" aria-hidden="true">
            {selected ? <Icon name="check" /> : null}
          </span>
          <span className="nm">{opt.label}</span>
          {opt.subtitle !== undefined ? <span className="ds">{opt.subtitle}</span> : null}
        </button>,
      )
    })
    items.push(
      <div className="foot" key="foot">
        指定账号将锁定该账号运行，不自动切换
      </div>,
    )
  } else if (pop === 'send') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.sendMenuTitle}
      </div>,
    )
    if (canSteer) {
      items.push(
        <button
          key="steer"
          type="button"
          role="menuitem"
          className="mi"
          onClick={() => {
            onClosePop()
            onDeliver('steer')
          }}
        >
          <Icon name="send" />
          <span className="grow">
            {CHAT_UI.sendSteer}
            <small>{CHAT_UI.sendSteerDesc}</small>
          </span>
        </button>,
      )
    }
    if (canQueue) {
      items.push(
        <button
          key="queue"
          type="button"
          role="menuitem"
          className="mi"
          onClick={() => {
            onClosePop()
            onDeliver('queue')
          }}
        >
          <Icon name="clock" />
          <span className="grow">
            {CHAT_UI.sendQueue}
            <small>{CHAT_UI.sendQueueDesc}</small>
          </span>
        </button>,
      )
    }
    if (canInterrupt) {
      items.push(
        <button
          key="now"
          type="button"
          role="menuitem"
          className="mi danger"
          onClick={() => {
            onClosePop()
            onDeliver('interrupt')
          }}
        >
          <Icon name="stop" />
          <span className="grow">
            {CHAT_UI.sendNow}
            <small>{CHAT_UI.sendNowDesc}</small>
          </span>
        </button>,
      )
    }
  }

  if (items.length === 0) return null

  const popClass =
    pop === 'mode'
      ? ' narrow mode-pop'
      : pop === 'model'
        ? ' narrow model-pop'
        : pop === 'effort' || pop === 'account'
          ? ' narrow effort-pop'
          : pop === 'send'
            ? ' narrow'
            : ''

  return (
    <div className={`menu cpop${popClass}`} role="menu">
      {items}
    </div>
  )
}
