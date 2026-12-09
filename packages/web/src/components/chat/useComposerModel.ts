import type { ChatCatalogFeature, ChatCatalogResponse, ChatModelState } from '@starhive/protocol'
import { useEffect, useMemo, useState } from 'react'

import { CHAT_UI } from '../../copy'
import type { EffortOption } from './ComposerPopMenu'
import {
  EFFORT_LABEL,
  GROUPED_EFFORT_LABEL,
  groupModelCatalog,
  resolveGroupedModelId,
  type GroupedModelOption,
} from './composerUtils'

export interface UseComposerModelParams {
  features: ReadonlySet<ChatCatalogFeature>
  catalog: ChatCatalogResponse | null | undefined
  model: ChatModelState | undefined
  modelLabel: string | undefined
  busy: boolean
  onSetModel:
    | ((patch: {
        model: string
        variant?: string
        effort?: string
        thinking?: boolean
      }) => Promise<boolean>)
    | undefined
}

export interface UseComposerModelResult {
  modelGroups: GroupedModelOption[]
  activeGroupKey: string | undefined
  modelTitle: string | undefined
  modelSupportsThinking: boolean
  activeThinking: boolean | undefined
  effortOptions: EffortOption[]
  activeEffortValue: string | undefined
  activeEffortLabel: string | undefined
  effortIsVariant: boolean
  modelRunningHint: string
  pickModelGroup: (group: GroupedModelOption) => void
  toggleThinking: () => void
  pickEffortOption: (value: string) => void
}

/** 抽离输入区模型、variant/effort 与 thinking 选择逻辑，含失败回滚与外部模型变更同步。 */
export function useComposerModel({
  features,
  catalog,
  model,
  modelLabel,
  busy,
  onSetModel,
}: UseComposerModelParams): UseComposerModelResult {
  const [modelChoice, setModelChoice] = useState<string | null>(null)
  const [variant, setVariant] = useState<string | undefined>(undefined)
  const [effort, setEffort] = useState<string | undefined>(undefined)
  const [thinking, setThinking] = useState<boolean | undefined>(undefined)

  const modelCatalog = features.has('setModel') ? (catalog?.models ?? []) : []
  const currentModelId = modelChoice ?? model?.model ?? catalog?.current.model
  const currentModel = modelCatalog.find(item => item.id === currentModelId) ?? modelCatalog[0]
  const activeModelId = currentModel?.id

  const { groups: modelGroups, byModelId } = useMemo(
    () => groupModelCatalog(modelCatalog),
    [modelCatalog],
  )
  const activeModelEntry = activeModelId === undefined ? undefined : byModelId.get(activeModelId)
  const activeGroup = activeModelEntry?.group
  const modelTitle = activeGroup?.label ?? currentModel?.label ?? currentModel?.id ?? modelLabel

  const allowedVariants = currentModel?.variants ?? []
  const allowedEfforts = currentModel?.efforts ?? []
  const modelSupportsThinking = currentModel?.thinking === true
  const activeVariant =
    variant ?? (allowedVariants.includes(model?.variant ?? '') ? model?.variant : undefined)
  const activeEffort =
    effort ?? (allowedEfforts.includes(model?.effort ?? '') ? model?.effort : undefined)
  const activeThinking = thinking ?? model?.thinking

  const groupedEfforts = activeGroup?.groupedEfforts ?? []
  const groupedEffort = activeModelEntry?.effort
  const hasGroupedEfforts = groupedEfforts.length > 0
  const effortIsVariant =
    !hasGroupedEfforts && allowedEfforts.length === 0 && allowedVariants.length > 0

  const effortOptions = useMemo<EffortOption[]>(() => {
    if (hasGroupedEfforts) {
      return groupedEfforts.map(value => ({ value, label: GROUPED_EFFORT_LABEL[value] ?? value }))
    }
    if (allowedEfforts.length > 0) {
      return allowedEfforts.map(value => ({ value, label: EFFORT_LABEL[value] ?? value }))
    }
    if (allowedVariants.length > 0) {
      return allowedVariants.map(value => ({ value, label: value }))
    }
    return []
  }, [hasGroupedEfforts, groupedEfforts, allowedEfforts, allowedVariants])

  const activeEffortValue = hasGroupedEfforts
    ? groupedEffort
    : allowedEfforts.length > 0
      ? activeEffort
      : activeVariant
  const activeEffortLabel =
    effortOptions.find(option => option.value === activeEffortValue)?.label ??
    effortOptions[0]?.label
  const modelRunningHint = busy ? CHAT_UI.modelRunningHint : CHAT_UI.modelIdleHint

  // 外部模型态变化（如切换会话或服务端确认新模型）时清理本地预选值。
  useEffect(() => {
    setModelChoice(null)
    setVariant(undefined)
    setEffort(undefined)
    setThinking(undefined)
  }, [catalog?.current.model, model?.model])

  const switchModel = (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }): void => {
    if (onSetModel === undefined) return
    const previous = {
      model: activeModelId,
      variant: activeVariant,
      effort: activeEffort,
      thinking: activeThinking,
    }
    setModelChoice(patch.model)
    setVariant(patch.variant)
    setEffort(patch.effort)
    setThinking(patch.thinking)
    void onSetModel(patch).then(ok => {
      if (ok) return
      setModelChoice(null)
      setVariant(previous.variant)
      setEffort(previous.effort)
      setThinking(previous.thinking)
    })
  }

  const pickModel = (id: string): void => {
    const next = modelCatalog.find(item => item.id === id)
    if (next === undefined) return
    const nextVariant =
      next.variants !== undefined && next.variants.length > 0
        ? next.variants.includes(activeVariant ?? '')
          ? activeVariant
          : next.variants[0]
        : undefined
    const nextEffort =
      next.efforts !== undefined && next.efforts.length > 0
        ? next.efforts.includes(activeEffort ?? '')
          ? activeEffort
          : next.efforts.includes('medium')
            ? 'medium'
            : next.efforts[next.efforts.length - 2] ?? next.efforts[0]
        : undefined
    switchModel({
      model: id,
      ...(nextVariant === undefined ? {} : { variant: nextVariant }),
      ...(nextEffort === undefined ? {} : { effort: nextEffort }),
      ...(next.thinking === true ? { thinking: activeThinking ?? false } : {}),
    })
  }

  const toggleThinking = (): void => {
    if (activeModelId === undefined) return
    switchModel({
      model: activeModelId,
      ...(activeVariant === undefined ? {} : { variant: activeVariant }),
      ...(activeEffort === undefined ? {} : { effort: activeEffort }),
      thinking: activeThinking !== true,
    })
  }

  const pickModelGroup = (group: GroupedModelOption): void => {
    pickModel(resolveGroupedModelId(group, groupedEffort))
  }

  const pickEffortOption = (value: string): void => {
    if (hasGroupedEfforts) {
      const targetId = activeGroup?.effortModelIds?.[value]
      if (targetId !== undefined) pickModel(targetId)
      return
    }
    if (allowedEfforts.length > 0 && activeModelId !== undefined) {
      switchModel({
        model: activeModelId,
        ...(activeVariant === undefined ? {} : { variant: activeVariant }),
        ...(activeThinking === undefined ? {} : { thinking: activeThinking }),
        effort: value,
      })
      return
    }
    if (allowedVariants.length > 0 && activeModelId !== undefined) {
      switchModel({
        model: activeModelId,
        ...(activeEffort === undefined ? {} : { effort: activeEffort }),
        ...(activeThinking === undefined ? {} : { thinking: activeThinking }),
        variant: value,
      })
    }
  }

  return {
    modelGroups,
    activeGroupKey: activeGroup?.key,
    modelTitle,
    modelSupportsThinking,
    activeThinking,
    effortOptions,
    activeEffortValue,
    activeEffortLabel,
    effortIsVariant,
    modelRunningHint,
    pickModelGroup,
    toggleThinking,
    pickEffortOption,
  }
}
