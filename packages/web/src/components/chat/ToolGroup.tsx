import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatDiffItem, ChatToolItem } from '../../state/chatStore'
import { DiffPreviewCard } from './DiffPreviewCard'
import { FilePathText } from './FilePathText'
import { ToolBlobOutput, ToolBlobSection, type BlobLoader } from './ToolBlobOutput'
import { TOOL_STATUS_ICON, TOOL_STATUS_TEXT, toolStatusTone } from './ToolCard'
import {
  inferToolKind,
  parseExitCode,
  protocolToolKind,
  resolveToolFilePath,
  toolCommand,
  toolDetailLines,
  toolFilePath,
  toolTarget,
  type ToolCardKind,
} from './toolKind'

function groupStatus(items: readonly ChatToolItem[]): ChatToolItem['status'] {
  if (items.some(item => item.status === 'running' || item.status === 'started')) return 'running'
  if (items.some(item => item.status === 'failed')) return 'failed'
  if (items.length > 0 && items.every(item => item.status === 'cancelled')) return 'cancelled'
  return 'succeeded'
}

function kindOf(item: ChatToolItem, v3: boolean): ToolCardKind {
  return (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
}

function isWriteCreation(item: ChatToolItem): boolean {
  if (item.toolKind === 'write') return true
  if (item.toolKind === 'edit') return false
  const lower = item.name.toLowerCase()
  if (lower === 'write' || lower === 'write_file' || lower === 'write_to_file' || lower === 'create') {
    return true
  }
  return item.summary.startsWith('写入')
}

function labelOf(item: ChatToolItem, kind: ToolCardKind): string {
  if (kind === 'shell') return CHAT_UI.toolShell
  if (kind === 'read') return CHAT_UI.toolRead
  if (kind === 'write') return isWriteCreation(item) ? CHAT_UI.toolWrite : CHAT_UI.toolEdit
  if (kind === 'search') return CHAT_UI.toolSearch
  if (kind === 'web') return CHAT_UI.toolWeb
  return CHAT_UI.toolOther
}

function targetOf(item: ChatToolItem, kind: ToolCardKind, v3: boolean): string {
  if (kind === 'shell') {
    const detail = v3 ? toolDetailLines(item.toolKind, item.detail) : undefined
    return detail?.[0]?.text ?? toolCommand(item) ?? item.summary
  }
  const detail = v3 ? toolDetailLines(item.toolKind, item.detail) : undefined
  if (kind === 'other') return detail?.[0]?.text ?? item.summary
  return detail?.[0]?.text ?? toolTarget(item)
}

/** 连续或同一工作段内的命令 / 读写改 / 搜索 / 网页 / 工具调用分组卡；单条调用仍走普通工具卡。 */
export function ToolGroup({
  items,
  diffsByToolId,
  cwd,
  deviceHome,
  v3 = false,
  showToolOutput = false,
  focusTarget,
  loadBlob,
  onOpenDiff,
  onOpenFile,
  defaultOpen = false,
  initialExpandedIds,
  onOpenChange,
  onToggleItem,
}: {
  items: readonly ChatToolItem[]
  /** 紧跟在写入/修改工具后的配对文件改动卡（按 toolId 索引）。 */
  diffsByToolId?: ReadonlyMap<string, readonly ChatDiffItem[]>
  /** 当前会话/项目工作目录（用于缩短绝对路径）。 */
  cwd?: string
  /** 当前设备 home 目录（项目外路径缩短为 `~/`）。 */
  deviceHome?: string
  v3?: boolean
  showToolOutput?: boolean
  /** 后台任务「定位」目标；命中组内工具时自动展开。 */
  focusTarget?: { toolId: string; seq: number }
  loadBlob?: BlobLoader
  onOpenDiff?: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  /** 初始是否展开（用于单条工具升组或工作块重挂时保活展开态）。 */
  defaultOpen?: boolean
  /** 初始已展开的单条明细 id 映射（用于单条工具升组时继承展开态）。 */
  initialExpandedIds?: Readonly<Record<string, boolean>>
  /** 组头展开/收起时通知父级。 */
  onOpenChange?: (open: boolean) => void
  /** 组内单条明细展开/收起时通知父级。 */
  onToggleItem?: (id: string, open: boolean) => void
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() =>
    initialExpandedIds === undefined ? {} : { ...initialExpandedIds },
  )
  const handledFocusSeqRef = useRef<number | null>(null)

  useEffect(() => {
    if (focusTarget === undefined) return
    if (handledFocusSeqRef.current === focusTarget.seq) return
    if (items.some(item => item.toolId === focusTarget.toolId)) {
      handledFocusSeqRef.current = focusTarget.seq
      setOpen(true)
      onOpenChange?.(true)
    }
  }, [focusTarget, items, onOpenChange])

  let readCount = 0
  let searchCount = 0
  let shellCount = 0
  let writeCount = 0
  let editCount = 0
  let webCount = 0
  let otherCount = 0
  let failedCount = 0
  for (const item of items) {
    if (item.status === 'failed') failedCount += 1
    const kind = kindOf(item, v3)
    if (kind === 'read') readCount += 1
    else if (kind === 'shell') shellCount += 1
    else if (kind === 'write') {
      if (isWriteCreation(item)) writeCount += 1
      else editCount += 1
    } else if (kind === 'search') searchCount += 1
    else if (kind === 'web') webCount += 1
    else otherCount += 1
  }
  const status = groupStatus(items)
  const tone = toolStatusTone(status)
  const durationMs = items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
  const baseStatus =
    status === 'failed' && failedCount > 0
      ? CHAT_UI.toolGroupFailed(failedCount)
      : TOOL_STATUS_TEXT[status]
  const statusLabel =
    durationMs > 0
      ? `${baseStatus} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
      : baseStatus
  const onlyShell =
    shellCount > 0 &&
    readCount === 0 &&
    searchCount === 0 &&
    writeCount === 0 &&
    editCount === 0 &&
    webCount === 0 &&
    otherCount === 0
  const onlyWriteEdit =
    (writeCount > 0 || editCount > 0) &&
    readCount === 0 &&
    searchCount === 0 &&
    shellCount === 0 &&
    webCount === 0 &&
    otherCount === 0
  const groupIcon = onlyShell ? 'shell' : onlyWriteEdit ? 'diff' : 'search'

  const toggleItem = (id: string): void => {
    setExpandedIds(current => {
      const next = !current[id]
      onToggleItem?.(id, next)
      return { ...current, [id]: next }
    })
  }

  return (
    <div className={`ctool ctool-group${open ? ' open' : ''}${status === 'failed' ? ' has-err' : ''}`}>
      <button
        type="button"
        className="ctool-head"
        aria-expanded={open}
        onClick={() =>
          setOpen(value => {
            const next = !value
            onOpenChange?.(next)
            return next
          })
        }
      >
        <span className={`ctool-st spin-${tone}`} aria-hidden="true">
          <Icon name={TOOL_STATUS_ICON[status]} />
        </span>
        <Icon name={groupIcon} className="ctool-kind" />
        <span className="ctool-title">
          {CHAT_UI.toolGroupSummary(
            readCount,
            searchCount,
            shellCount,
            writeCount,
            editCount,
            webCount,
            otherCount,
          )}
        </span>
        <span className={`ctool-status${status === 'failed' ? ' err' : ''}`}>{statusLabel}</span>
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        <div className="ctool-body">
          <div className="ctool-list">
            {items.map(item => {
              const kind = kindOf(item, v3)
              const filePath = toolFilePath(item, kind, v3)
              const target = filePath ?? targetOf(item, kind, v3)
              const pairedDiffs = diffsByToolId?.get(item.toolId) ?? []
              const output =
                showToolOutput && item.streamOutput !== undefined
                  ? `${item.output ?? ''}${item.streamOutput}`
                  : item.output
              const hasInputRef = v3 && item.inputRef !== undefined
              const hasDetail =
                pairedDiffs.length > 0 ||
                output !== undefined ||
                (v3 && item.outputRef !== undefined) ||
                (kind === 'shell' && (target !== '' || hasInputRef)) ||
                ((kind === 'other' || kind === 'web' || kind === 'write') &&
                  (item.input !== undefined || hasInputRef))
              const openablePath =
                !hasDetail && filePath !== undefined && onOpenFile !== undefined
                  ? resolveToolFilePath(filePath, cwd, deviceHome)
                  : undefined
              const itemOpen = expandedIds[item.id] === true
              const itemTone = toolStatusTone(item.status)
              const exitCode = kind === 'shell' ? parseExitCode(output, item.summary) : undefined
              const detailStat =
                v3 &&
                item.detail !== undefined &&
                'added' in item.detail &&
                'removed' in item.detail &&
                item.detail.added !== undefined &&
                item.detail.removed !== undefined
                  ? { added: item.detail.added, removed: item.detail.removed }
                  : undefined
              const diffStat =
                pairedDiffs.length > 0
                  ? {
                      added: pairedDiffs.reduce((sum, diff) => sum + diff.added, 0),
                      removed: pairedDiffs.reduce((sum, diff) => sum + diff.removed, 0),
                    }
                  : detailStat
              return (
                <div className="ctool-li-wrap" key={item.id} data-tool-id={item.toolId}>
                  <button
                    type="button"
                    className={`ctool-li ctool-li-btn${itemOpen ? ' open' : ''}`}
                    disabled={!hasDetail && openablePath === undefined}
                    aria-expanded={hasDetail ? itemOpen : undefined}
                    onClick={() => {
                      if (hasDetail) {
                        toggleItem(item.id)
                      } else if (openablePath !== undefined) {
                        onOpenFile?.(openablePath)
                      }
                    }}
                  >
                    <span className={`ctool-st spin-${itemTone}`} aria-hidden="true">
                      <Icon name={TOOL_STATUS_ICON[item.status]} />
                    </span>
                    <span className="ckind">{labelOf(item, kind)}</span>
                    {filePath !== undefined ? (
                      <FilePathText
                        path={filePath}
                        {...(cwd === undefined ? {} : { cwd })}
                        {...(deviceHome === undefined ? {} : { deviceHome })}
                      />
                    ) : (
                      <span className="p" title={target}>
                        {target}
                      </span>
                    )}
                    {diffStat !== undefined ? (
                      <span className="cdiff-stat">
                        <span className="add">+{diffStat.added}</span>
                        <span className="del">-{diffStat.removed}</span>
                      </span>
                    ) : null}
                    {exitCode !== undefined && (item.status === 'succeeded' || item.status === 'failed') ? (
                      <span className="ctool-status">{CHAT_UI.toolExitCode(exitCode)}</span>
                    ) : null}
                    {hasDetail ? (
                      <Icon name="chev" className={itemOpen ? 'chev open' : 'chev'} />
                    ) : openablePath !== undefined ? (
                      <Icon name="out" className="ctool-open-ico" />
                    ) : null}
                  </button>
                  {itemOpen && hasDetail ? (
                    <div className="ctool-li-detail">
                      {pairedDiffs.map(diff => (
                        <DiffPreviewCard
                          key={diff.id}
                          item={diff}
                          onOpen={onOpenDiff}
                          autoLoad
                          {...(loadBlob === undefined ? {} : { loadBlob })}
                        />
                      ))}
                      {kind === 'shell' ? (
                        <>
                          {target === '' && output === undefined ? null : (
                            <pre className="cterm">
                              <span className="cmd">$</span> <span className="cterm-cmd">{target}</span>
                              {output === undefined || output === '' ? '' : `\n${output}`}
                            </pre>
                          )}
                          {target === '' && item.input === undefined && hasInputRef && item.inputRef !== undefined ? (
                            <ToolBlobSection
                              label={CHAT_UI.toolParams}
                              blobRef={item.inputRef}
                              {...(loadBlob === undefined ? {} : { load: loadBlob })}
                              loadLabel={CHAT_UI.toolInputLoad}
                              failedLabel={CHAT_UI.toolInputFailed}
                            />
                          ) : null}
                        </>
                      ) : (
                        <>
                          {(kind === 'other' || kind === 'web' || kind === 'write') &&
                          item.input !== undefined ? (
                            <div className="ctool-sec">
                              <div className="ctool-label">{CHAT_UI.toolParams}</div>
                              <pre>{item.input}</pre>
                            </div>
                          ) : (kind === 'other' || kind === 'web' || kind === 'write') &&
                            hasInputRef &&
                            item.inputRef !== undefined ? (
                            <ToolBlobSection
                              label={CHAT_UI.toolParams}
                              blobRef={item.inputRef}
                              {...(loadBlob === undefined ? {} : { load: loadBlob })}
                              loadLabel={CHAT_UI.toolInputLoad}
                              failedLabel={CHAT_UI.toolInputFailed}
                            />
                          ) : null}
                          {output !== undefined ? (
                            <div className="ctool-sec">
                              {kind === 'other' || kind === 'web' ? (
                                <div className="ctool-label">{CHAT_UI.toolOutput}</div>
                              ) : null}
                              <pre>{output}</pre>
                            </div>
                          ) : null}
                        </>
                      )}
                      {v3 && item.outputRef !== undefined ? (
                        <ToolBlobOutput
                          blobRef={item.outputRef}
                          autoLoad
                          {...(loadBlob === undefined ? {} : { load: loadBlob })}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
