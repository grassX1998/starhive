import type { ChatCatalogResponse, ChatEngine, ChatSendDelivery } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { EFFORT_LABEL, type ComposerPop } from './composerUtils'

type CatalogCommand = NonNullable<ChatCatalogResponse['commands']>[number]
type CatalogModel = NonNullable<ChatCatalogResponse['models']>[number]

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
  modelCatalog: readonly CatalogModel[]
  activeModelId: string | undefined
  modelSupportsThinking: boolean
  activeThinking: boolean | undefined
  allowedEfforts: readonly string[]
  activeEffort: string | undefined
  allowedVariants: readonly string[]
  activeVariant: string | undefined
  modelRunningHint: string
  canQueue: boolean
  canSteer: boolean
  canInterrupt: boolean
  onApplyPop: (index: number) => void
  onClosePop: () => void
  onPickModel: (id: string) => void
  onToggleThinking: () => void
  onPickEffort: (value: string) => void
  onPickVariant: (value: string) => void
  onDeliver: (delivery?: ChatSendDelivery) => void
}

export function ComposerPopMenu({
  pop,
  popIndex,
  engine,
  commandMatches,
  mentionMatches,
  modelCatalog,
  activeModelId,
  modelSupportsThinking,
  activeThinking,
  allowedEfforts,
  activeEffort,
  allowedVariants,
  activeVariant,
  modelRunningHint,
  canQueue,
  canSteer,
  canInterrupt,
  onApplyPop,
  onClosePop,
  onPickModel,
  onToggleThinking,
  onPickEffort,
  onPickVariant,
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
  } else if (pop === 'model') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.modelMenuTitle}
      </div>,
    )
    if (modelCatalog.length === 0) {
      items.push(
        <div className="mg muted" key="empty">
          {CHAT_UI.modelUnavailable}
        </div>,
      )
    }
    modelCatalog.forEach(model => {
      const caps: string[] = []
      if (model.thinking === true) caps.push(CHAT_UI.modelCapThinking)
      if ((model.efforts?.length ?? 0) > 0) caps.push(CHAT_UI.modelCapEffort)
      if ((model.variants?.length ?? 0) > 0) caps.push(CHAT_UI.modelCapVariant)
      caps.push(
        model.contextWindow === undefined
          ? CHAT_UI.modelCapUnknownLimit
          : `${Math.round(model.contextWindow / 1000)}k`,
      )
      items.push(
        <button
          key={model.id}
          type="button"
          className={`mi${model.id === activeModelId ? ' on' : ''}`}
          onClick={() => {
            onPickModel(model.id)
            onClosePop()
          }}
        >
          {model.id === activeModelId ? <Icon name="check" /> : <span style={{ width: 16 }} />}
          <span className="nm">{model.label ?? model.id}</span>
          <span className="ds">{model.note ?? ''}</span>
          {caps.map(cap => (
            <span className="ccap" key={cap}>
              {cap}
            </span>
          ))}
        </button>,
      )
    })
    items.push(<div className="msep" key="sep" />)
    if (engine === 'claude') {
      if (modelSupportsThinking) {
        items.push(
          <div className="opt" key="thinking">
            <span className="grow">
              思考（Thinking）<small>{CHAT_UI.modelThinkingHint}</small>
            </span>
            <button
              type="button"
              className={`ctog${activeThinking === true ? ' on' : ''}`}
              aria-label={CHAT_UI.modelThinking}
              aria-pressed={activeThinking === true}
              onClick={onToggleThinking}
            />
          </div>,
        )
      }
      if (allowedEfforts.length > 0) {
        items.push(
          <div className="opt" key="effort">
            <span className="grow">
              力度（Effort）<small>{CHAT_UI.modelEffortHint}</small>
            </span>
            <span className="cseg">
              {allowedEfforts.map(value => (
                <button
                  key={value}
                  type="button"
                  className={activeEffort === value ? 'on' : ''}
                  onClick={() => onPickEffort(value)}
                >
                  {EFFORT_LABEL[value] ?? value}
                </button>
              ))}
            </span>
          </div>,
        )
      }
      if (!modelSupportsThinking && allowedEfforts.length === 0) {
        items.push(
          <div className="opt muted small" key="none">
            {CHAT_UI.modelNoOptions}
          </div>,
        )
      }
    } else if (allowedVariants.length > 0) {
      items.push(
        <div className="opt" key="variant">
          <span className="grow">
            Variant<small>{CHAT_UI.modelVariantHint}</small>
          </span>
          <span className="cseg">
            {allowedVariants.map(value => (
              <button
                key={value}
                type="button"
                className={activeVariant === value ? 'on' : ''}
                onClick={() => onPickVariant(value)}
              >
                {value}
              </button>
            ))}
          </span>
        </div>,
      )
    } else {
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
  } else if (pop === 'send') {
    items.push(
      <div className="mg" key="mg">
        {CHAT_UI.sendMenuTitle}
      </div>,
    )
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

  return (
    <div className={`menu cpop${pop === 'model' || pop === 'send' ? ' narrow' : ''}`} role="menu">
      {items}
    </div>
  )
}
