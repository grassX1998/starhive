import { useCallback, useRef } from 'react'

import type { ChatToolItem } from '../../state/chatStore'

export interface WorkBlockExpandState {
  /** 判断单条工具是否曾被用户手动展开。 */
  isToolExpanded: (itemId: string) => boolean
  /** 记录单条工具（或组内明细）的展开态，供单条升组或重挂时无缝继承。 */
  setToolExpanded: (itemId: string, open: boolean) => void
  /** 获取工作块下栏 ToolGroup 的默认展开态（显式操作优先，否则若含已展开工具则自动保活展开）。 */
  getToolGroupDefaultOpen: (blockId: string, tools: readonly ChatToolItem[]) => boolean
  /** 获取工作块内当前已展开的工具明细 id 映射快照。 */
  getInitialExpandedToolIds: (tools: readonly ChatToolItem[]) => Record<string, boolean>
  /** 记录某个工作块 ToolGroup 被用户手动展开/收起。 */
  setToolGroupOpen: (blockId: string, open: boolean) => void
  /** 获取工作块上栏或单条思考块的默认展开态。 */
  getReasoningDefaultOpen: (blockId: string) => boolean
  /** 记录思考块/思考组的展开态。 */
  setReasoningOpen: (blockId: string, open: boolean) => void
}

/**
 * 跨渲染记住工作块（按首项 id 标识）与单条工具的手动展开态：
 * - 单条 ToolCard 展开后，新工具流式到达升级为 ToolGroup 时自动保持组与该条目展开；
 * - 用户手动收起 ToolGroup 后，后续继续追加工具不会强制弹开；
 * - 单条思考/工具因后续流式追加而包裹为 `.cwork` 发生子树重挂时，保留原有展开态不闪烁。
 */
export function useWorkBlockExpandState(): WorkBlockExpandState {
  const expandedToolsRef = useRef<Record<string, boolean>>({})
  const toolGroupOpenRef = useRef<Record<string, boolean>>({})
  const reasoningOpenRef = useRef<Record<string, boolean>>({})

  const isToolExpanded = useCallback(
    (itemId: string): boolean => expandedToolsRef.current[itemId] === true,
    [],
  )

  const setToolExpanded = useCallback((itemId: string, open: boolean): void => {
    if (open) {
      expandedToolsRef.current[itemId] = true
    } else {
      delete expandedToolsRef.current[itemId]
    }
  }, [])

  const getToolGroupDefaultOpen = useCallback(
    (blockId: string, tools: readonly ChatToolItem[]): boolean => {
      const explicit = toolGroupOpenRef.current[blockId]
      if (explicit !== undefined) return explicit
      return tools.some(tool => expandedToolsRef.current[tool.id] === true)
    },
    [],
  )

  const getInitialExpandedToolIds = useCallback(
    (tools: readonly ChatToolItem[]): Record<string, boolean> => {
      const next: Record<string, boolean> = {}
      for (const tool of tools) {
        if (expandedToolsRef.current[tool.id] === true) {
          next[tool.id] = true
        }
      }
      return next
    },
    [],
  )

  const setToolGroupOpen = useCallback((blockId: string, open: boolean): void => {
    toolGroupOpenRef.current[blockId] = open
  }, [])

  const getReasoningDefaultOpen = useCallback(
    (blockId: string): boolean => reasoningOpenRef.current[blockId] === true,
    [],
  )

  const setReasoningOpen = useCallback((blockId: string, open: boolean): void => {
    reasoningOpenRef.current[blockId] = open
  }, [])

  return {
    isToolExpanded,
    setToolExpanded,
    getToolGroupDefaultOpen,
    getInitialExpandedToolIds,
    setToolGroupOpen,
    getReasoningDefaultOpen,
    setReasoningOpen,
  }
}
