import type {
  ChatCatalogFeature,
  ChatCatalogResponse,
  ChatEngine,
  ChatMode,
  ChatModelState,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { modeOptions } from '../components/chat/composerUtils'
import { useComposerModel } from '../components/chat/useComposerModel'
import { CHAT_UI } from '../copy'
import { Icon } from '../icons'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileComposerConfigProps {
  engine: ChatEngine
  mode: ChatMode | null
  modes: readonly ChatMode[]
  allowRuntimeMode?: boolean
  features: ReadonlySet<ChatCatalogFeature>
  catalog?: ChatCatalogResponse | null
  model?: ChatModelState
  modelLabel?: string
  onSetMode: (mode: ChatMode) => void
  onSetModel?: (patch: { model: string; effort?: string }) => Promise<boolean>
}

export interface MobileComposerConfigBarProps extends MobileComposerConfigProps {
  testIdPrefix: 'mobile-bot' | 'mobile-chat'
  busy: boolean
  disabled: boolean
}

type ActiveSheet = 'none' | 'mode' | 'model' | 'effort'

/** 移动端对话输入栏轻量配置条 + 底部 ActionSheet：模式 / 模型 / 思考强度切换。 */
export function MobileComposerConfigBar(props: MobileComposerConfigBarProps): ReactNode {
  const [sheet, setSheet] = useState<ActiveSheet>('none')
  const options = modeOptions(props.engine, props.modes)
  const activeMode = props.mode ?? options[0]?.value
  const activeModeLabel =
    options.find(item => item.value === activeMode)?.label ?? activeMode ?? CHAT_UI.modeLabel
  const modeDisabled = props.disabled || (props.busy && props.allowRuntimeMode !== true)

  const {
    modelGroups,
    activeGroupKey,
    modelTitle,
    effortOptions,
    activeEffortValue,
    activeEffortLabel,
    modelRunningHint,
    pickModelGroup,
    pickEffortOption,
  } = useComposerModel({
    features: props.features,
    catalog: props.catalog,
    model: props.model,
    modelLabel: props.modelLabel,
    busy: props.busy,
    onSetModel: props.onSetModel,
  })

  const canSetModel = props.features.has('setModel') && modelTitle !== undefined
  const showEffort = canSetModel && effortOptions.length > 0 && activeEffortLabel !== undefined
  const standardGroups = modelGroups.filter(group => group.category !== 'orchestrator')
  const orchestratorGroups = modelGroups.filter(group => group.category === 'orchestrator')

  return (
    <>
      <div className="m-composer-config-bar" data-testid={`${props.testIdPrefix}-config-bar`}>
        {options.length > 0 ? (
          <button
            type="button"
            className="m-composer-cfg-pill"
            data-testid={`${props.testIdPrefix}-mode-pill`}
            aria-label={CHAT_UI.modeLabel}
            disabled={modeDisabled}
            onClick={() => setSheet('mode')}
          >
            <span>{activeModeLabel}</span>
            <Icon name="chev" className="chev" />
          </button>
        ) : null}

        {canSetModel ? (
          <button
            type="button"
            className="m-composer-cfg-pill"
            data-testid={`${props.testIdPrefix}-model-pill`}
            aria-label={CHAT_UI.modelMenuTitle}
            disabled={props.disabled}
            onClick={() => setSheet('model')}
          >
            <span className="m-composer-cfg-pill-text">{modelTitle}</span>
            <Icon name="chev" className="chev" />
          </button>
        ) : props.modelLabel !== undefined && props.modelLabel !== '' ? (
          <span className="m-composer-cfg-static">{props.modelLabel}</span>
        ) : null}

        {showEffort ? (
          <button
            type="button"
            className="m-composer-cfg-pill"
            data-testid={`${props.testIdPrefix}-effort-pill`}
            aria-label="思考力度"
            disabled={props.disabled}
            onClick={() => setSheet('effort')}
          >
            <span>{activeEffortLabel}</span>
            <Icon name="chev" className="chev" />
          </button>
        ) : null}
      </div>

      <MobileBottomSheet open={sheet === 'mode'} title={CHAT_UI.modeLabel} onClose={() => setSheet('none')}>
        <div className="m-cfg-sheet-list" data-testid={`${props.testIdPrefix}-mode-sheet`}>
          {options.map(option => {
            const selected = option.value === activeMode
            return (
              <button
                key={option.value}
                type="button"
                className={`m-card${selected ? ' active-outline' : ''}`}
                data-testid={`${props.testIdPrefix}-mode-opt-${option.value}`}
                onClick={() => {
                  props.onSetMode(option.value)
                  setSheet('none')
                }}
              >
                <div className="m-card-row">
                  <span className="m-card-title">{option.label}</span>
                  {selected ? <span className="muted small">当前</span> : null}
                </div>
                {option.description !== undefined ? (
                  <div className="muted small" style={{ marginTop: 2 }}>
                    {option.description}
                  </div>
                ) : null}
              </button>
            )
          })}
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={sheet === 'model'}
        title={CHAT_UI.modelMenuTitle}
        onClose={() => setSheet('none')}
      >
        <div className="m-cfg-sheet-list" data-testid={`${props.testIdPrefix}-model-sheet`}>
          {standardGroups.map(group => {
            const selected = group.key === activeGroupKey
            return (
              <button
                key={group.key}
                type="button"
                className={`m-card${selected ? ' active-outline' : ''}`}
                data-testid={`${props.testIdPrefix}-model-opt-${group.key}`}
                onClick={() => {
                  pickModelGroup(group)
                  setSheet('none')
                }}
              >
                <div className="m-card-row">
                  <span className="m-card-title">{group.label}</span>
                  {selected ? <span className="muted small">当前</span> : null}
                </div>
                {group.note !== undefined && group.note !== '' ? (
                  <div className="muted small" style={{ marginTop: 2 }}>
                    {group.note}
                  </div>
                ) : null}
              </button>
            )
          })}
          {orchestratorGroups.length > 0 ? (
            <>
              <div className="muted small" style={{ padding: '6px 4px 2px' }}>
                {CHAT_UI.modelOrchestratorGroupTitle}
              </div>
              {orchestratorGroups.map(group => {
                const selected = group.key === activeGroupKey
                return (
                  <button
                    key={group.key}
                    type="button"
                    className={`m-card${selected ? ' active-outline' : ''}`}
                    data-testid={`${props.testIdPrefix}-model-opt-${group.key}`}
                    onClick={() => {
                      pickModelGroup(group)
                      setSheet('none')
                    }}
                  >
                    <div className="m-card-row">
                      <span className="m-card-title">{group.label}</span>
                      <span className="m-badge subtle">{CHAT_UI.modelOrchestratorBadge}</span>
                    </div>
                    {group.note !== undefined && group.note !== '' ? (
                      <div className="muted small" style={{ marginTop: 2 }}>
                        {group.note}
                      </div>
                    ) : null}
                  </button>
                )
              })}
            </>
          ) : null}
          <div className="muted small" style={{ padding: '4px 4px 0' }}>
            {modelRunningHint}
          </div>
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={sheet === 'effort'}
        title="思考力度（Effort）"
        onClose={() => setSheet('none')}
      >
        <div className="m-cfg-sheet-list" data-testid={`${props.testIdPrefix}-effort-sheet`}>
          {effortOptions.map(option => {
            const selected = option.value === activeEffortValue
            return (
              <button
                key={option.value}
                type="button"
                className={`m-card${selected ? ' active-outline' : ''}`}
                data-testid={`${props.testIdPrefix}-effort-opt-${option.value}`}
                onClick={() => {
                  pickEffortOption(option.value)
                  setSheet('none')
                }}
              >
                <div className="m-card-row">
                  <span className="m-card-title">{option.label}</span>
                  {selected ? <span className="muted small">当前</span> : null}
                </div>
              </button>
            )
          })}
          <div className="muted small" style={{ padding: '4px 4px 0' }}>
            {modelRunningHint}
          </div>
        </div>
      </MobileBottomSheet>
    </>
  )
}
