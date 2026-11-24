import type {
  AgentConfig,
  AgentConfigSecretStatus,
  DeviceOverride,
  DeviceSummary,
  ChatEngine,
  EngineStatusMap,
  EngineUseMap,
  ManagedEngine,
  McpServer,
} from '@starhive/protocol'
import { engineCompat } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import type { AgentConfigApi } from '../agentApi'
import {
  CompatCard,
  EngineRow,
  ItemList,
  OverrideBar,
  type CompatView,
  type ItemListRow,
} from '../AgentConfigFields'
import {
  ENGINES,
  isGlobalScope,
  listFor,
  mergedItem,
  nextItemId,
  overrideFor,
  systemEngineEnabledIn,
  withEngineToggle,
  withItemField,
  withNewItem,
  withOnlyDevice,
  withOverrideField,
  withOverrideMode,
  withoutItem,
  type AgentItem,
  type EffectiveMode,
  type Scope,
} from '../agentModel'

export interface AgentPanelContext {
  api: AgentConfigApi
  config: AgentConfig
  scope: Scope
  host: string
  devices: DeviceSummary[]
  canWrite: boolean
  readOnly: boolean
  dirty: boolean
  secrets: Record<string, AgentConfigSecretStatus>
  deviceStatus: Record<string, { appliedRev?: number; pendingRev?: number; error?: unknown }>
  liveEngines: Record<string, EngineStatusMap>
  selection: Partial<Record<'skill' | 'mcp' | 'agent', string>>
  onSelect: (kind: 'skill' | 'mcp' | 'agent', id: string) => void
  patch: (mutate: (draft: AgentConfig) => AgentConfig | void) => void
  saveSecret: (secretId: string, value: string) => Promise<boolean>
  deleteSecret: (secretId: string) => Promise<boolean>
  onToast: (message: string) => void
  onOpenWizard: () => void
  onReloadConfig: () => Promise<void>
  onOpenLoginTerminal?: (deviceId: string, engine: ChatEngine, cmd: string) => Promise<void>
  onGoProviders?: () => void
  onRetryLoad: () => void
}

export function overrideOf(ctx: AgentPanelContext, key: string): DeviceOverride | undefined {
  return overrideFor(ctx.config, ctx.scope, key)
}

export function itemEditable(ctx: AgentPanelContext, item: AgentItem, key: string): boolean {
  if (!ctx.canWrite) return false
  if (isGlobalScope(ctx.scope)) return true
  if (item.onlyDevice !== undefined) return item.onlyDevice === ctx.scope
  return overrideOf(ctx, key)?.mode === 'custom'
}

export function itemMode(
  ctx: AgentPanelContext,
  item: AgentItem,
  key: string,
): EffectiveMode {
  if (item.onlyDevice !== undefined) return 'only'
  return overrideOf(ctx, key)?.mode ?? 'global'
}

export function compatFor(
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
  override: DeviceOverride | undefined,
): Record<ManagedEngine, CompatView> {
  const merged = mergedItem(item, override)
  const result = {} as Record<ManagedEngine, CompatView>
  for (const engine of ENGINES) {
    result[engine] = engineCompat(kind, merged, engine)
  }
  return result
}

export function setItemField(
  ctx: AgentPanelContext,
  key: string,
  field: string,
  value: unknown,
): void {
  if (isGlobalScope(ctx.scope)) {
    ctx.patch(draft => withItemField(draft, key, field, value))
    return
  }
  ctx.patch(draft => withOverrideField(draft, ctx.scope, key, field, value))
}

export function deviceHost(ctx: AgentPanelContext, deviceId: string): string {
  return ctx.devices.find(device => device.deviceId === deviceId)?.hostname ?? deviceId
}

function itemTags(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): ReactNode {
  const key = `${kind}:${item.id}`
  const mode = itemMode(ctx, item, key)
  const compat = mode === 'off' ? undefined : compatFor(kind, item, overrideOf(ctx, key))
  const tags: ReactNode[] = []
  if (item.onlyDevice !== undefined) {
    tags.push(
      <span className="ovtag only" key="only">
        {AGENT_UI.override.onlyTag(deviceHost(ctx, item.onlyDevice))}
      </span>,
    )
  } else if (mode === 'custom') {
    tags.push(
      <span className="ovtag c" key="custom">
        {AGENT_UI.override.customTag}
      </span>,
    )
  } else if (mode === 'off') {
    tags.push(
      <span className="ovtag x" key="off">
        {AGENT_UI.override.offTag}
      </span>,
    )
  }
  if (compat !== undefined) {
    for (const engine of ENGINES) {
      const level = compat[engine].level
      if (level === 'full') continue
      tags.push(
        <span
          className={`em ${level === 'confirm' ? 'ask' : level === 'partial' ? 'part' : 'off'}`}
          key={engine}
        >
          <Icon name={engine} />
          {level === 'confirm'
            ? AGENT_UI.compat.confirm
            : level === 'partial'
              ? AGENT_UI.compat.partial
              : AGENT_UI.compat.off}
        </span>,
      )
    }
  }
  return tags.length === 0 ? undefined : <>{tags}</>
}

function missingSecret(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): boolean {
  if (kind !== 'mcp') return false
  const mcp = item as McpServer
  const values = mcp.transport.type === 'stdio' ? mcp.transport.env : mcp.transport.headers
  if (values === undefined) return false
  return Object.values(values).some(
    value => 'secret' in value && ctx.secrets[value.secret.secretId]?.set !== true,
  )
}

function titleWithOnly(
  ctx: AgentPanelContext,
  item: AgentItem,
  key: string,
  title: string,
): ReactNode {
  return (
    <>
      {title}
      {item.onlyDevice !== undefined && isGlobalScope(ctx.scope) ? (
        <div className="ovbar">
          <div className="l">
            {AGENT_UI.override.onlyLead(deviceHost(ctx, item.onlyDevice))}
            <small>{AGENT_UI.override.onlySub}</small>
          </div>
          <button
            type="button"
            className="btn sm"
            disabled={!ctx.canWrite}
            onClick={() => ctx.patch(draft => withOnlyDevice(draft, key, undefined))}
          >
            {AGENT_UI.override.promote}
          </button>
        </div>
      ) : null}
    </>
  )
}

/**
 * 系统引擎 agy 不在按引擎开关里（A3）：它的 MCP 集合由托管引擎的开关派生，Skills / Subagents
 * 本期不下发。这里只给只读提示，且只在本范围启用了 Antigravity 时出现。
 */
function systemEngineCompatNote(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
  override: DeviceOverride | undefined,
): ReactNode {
  if (!systemEngineEnabledIn(ctx.config, 'agy', ctx.scope)) return null
  const compat = engineCompat(kind, mergedItem(item, override), 'agy')
  if (compat.level === 'full') return null
  const reasons = compat.reasons.map(code => AGENT_UI.compat.reasons[code] ?? code).join('；')
  return (
    <p className="muted small sysnote" role="note">
      <Icon name="agy" /> {reasons}
    </p>
  )
}

export function engineSection(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): ReactNode {
  const key = `${kind}:${item.id}`
  const override = overrideOf(ctx, key)
  const compat = compatFor(kind, item, override)
  const editable = itemEditable(ctx, item, key)
  const engines = (
    override?.mode === 'custom' && override.fields?.engines !== undefined
      ? mergedItem(item, override).engines
      : item.engines
  ) as EngineUseMap
  return (
    <>
      <div className="sect">
        在这些引擎中使用
        <span className="grow" />
      </div>
      <EngineRow
        itemKey={key}
        engines={engines}
        compat={compat}
        disabled={!editable || itemMode(ctx, item, key) === 'off'}
        onToggle={engine =>
          ctx.patch(draft =>
            withEngineToggle(draft, ctx.scope, key, engine, engines[engine].enabled !== true),
          )
        }
      />
      <CompatCard
        kind={kind}
        compat={compat}
        engines={engines}
        editable={editable}
        onChoose={choice => {
          if (choice === 'instr') {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', true, true))
          } else if (choice === 'off') {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', false))
          } else {
            ctx.patch(draft => withEngineToggle(draft, ctx.scope, key, 'codex', true, false))
          }
        }}
      />
      {systemEngineCompatNote(ctx, kind, item, override)}
    </>
  )
}

function withPanelEditor(
  ctx: AgentPanelContext,
  key: string,
  item: AgentItem,
  title: ReactNode,
  name: string,
  body: ReactNode,
): ReactNode {
  const mode = itemMode(ctx, item, key)
  return (
    <>
      <h2>{title}</h2>
      {titleWithOnly(ctx, item, key, '')}
      {!isGlobalScope(ctx.scope) && item.onlyDevice === undefined ? (
        <OverrideBar
          title={name}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next => ctx.patch(draft => withOverrideMode(draft, ctx.scope, key, next))}
        />
      ) : null}
      {mode === 'off' ? (
        <div className="cc err">
          <div className="h">
            <Icon name="warn" />
            {AGENT_UI.override.offSub(name, ctx.host)}
          </div>
        </div>
      ) : (
        body
      )}
    </>
  )
}

export function deleteButton(
  ctx: AgentPanelContext,
  kind: 'skill' | 'mcp' | 'agent',
  item: AgentItem,
): ReactNode {
  const allowed =
    ctx.canWrite && (isGlobalScope(ctx.scope) || item.onlyDevice === ctx.scope)
  return (
    <div style={{ marginTop: 26, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
      <button
        type="button"
        className="btn sm dang"
        disabled={!allowed}
        title={AGENT_UI.common.deleteHint}
        onClick={() => {
          ctx.patch(draft => withoutItem(draft, kind, item.id))
          ctx.onToast(`已删除「${item.name}」，点「放弃更改」可以恢复`)
        }}
      >
        <Icon name="trash" />
        {AGENT_UI.common.delete}
        {isGlobalScope(ctx.scope) && item.onlyDevice === undefined
          ? AGENT_UI.common.deleteAll
          : ''}
      </button>
    </div>
  )
}

export function ListPanel(props: {
  ctx: AgentPanelContext
  kind: 'skill' | 'mcp' | 'agent'
  title: string
  newLabel: string
  baseId: string
  emptyIcon: 'flask' | 'plug' | 'agent'
  emptyTitle: string
  emptyBody: string
  render: (item: AgentItem, key: string) => ReactNode
  icon: 'flask' | 'plug' | 'agent'
  description: (item: AgentItem) => string
  prependRows?: readonly ItemListRow[]
  renderSpecial?: (selectedId: string) => ReactNode
}): ReactNode {
  const { ctx, kind } = props
  const items = listFor(ctx.config, kind)
  const visible = items.filter(
    item =>
      item.onlyDevice === undefined ||
      isGlobalScope(ctx.scope) ||
      item.onlyDevice === ctx.scope,
  )
  const prependRows = props.prependRows ?? []
  const rawSelection = ctx.selection[kind]
  const specialSelected =
    rawSelection !== undefined && prependRows.some(row => row.id === rawSelection)
      ? rawSelection
      : undefined
  const selectedId =
    specialSelected ??
    visible.find(item => item.id === rawSelection)?.id ??
    visible[0]?.id ??
    prependRows[0]?.id
  const selected =
    selectedId === undefined ? undefined : visible.find(item => item.id === selectedId)
  const rows: ItemListRow[] = [
    ...prependRows,
    ...visible.map(item => ({
      id: item.id,
      name: item.name,
      description: props.description(item),
      tags: (
        <>
          {itemTags(ctx, kind, item)}
          {missingSecret(ctx, kind, item) ? (
            <span className="em ask" key="missing">
              缺少密钥
            </span>
          ) : null}
        </>
      ),
      off: itemMode(ctx, item, `${kind}:${item.id}`) === 'off',
    })),
  ]
  const list = (
    <ItemList
      title={props.title}
      newLabel={props.newLabel}
      rows={rows}
      selectedId={selectedId}
      disabled={!ctx.canWrite}
      onSelect={id => ctx.onSelect(kind, id)}
      onNew={() => {
        const id = nextItemId(ctx.config, kind, props.baseId)
        ctx.patch(draft => withNewItem(draft, kind, ctx.scope, id))
        ctx.onSelect(kind, id)
        ctx.onToast(
          isGlobalScope(ctx.scope)
            ? '已新建，保存后同步到所有设备'
            : `已新建，只在 ${ctx.host} 上使用`,
        )
      }}
    />
  )
  if (selected === undefined) {
    if (selectedId !== undefined && props.renderSpecial !== undefined) {
      return (
        <>
          {list}
          <div className="ed-body">{props.renderSpecial(selectedId)}</div>
        </>
      )
    }
    return (
      <>
        {list}
        <div className="pempty">
          <Icon name={props.emptyIcon} />
          <b>{props.emptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 320 }}>
            {props.emptyBody}
          </p>
          <div className="chips">
            <button
              type="button"
              className="btn sm pri"
              disabled={!ctx.canWrite}
              onClick={() => {
                const id = nextItemId(ctx.config, kind, props.baseId)
                ctx.patch(draft => withNewItem(draft, kind, ctx.scope, id))
                ctx.onSelect(kind, id)
              }}
            >
              <Icon name="plus" />
              {props.newLabel}
            </button>
            <button type="button" className="btn sm" onClick={ctx.onOpenWizard}>
              {AGENT_UI.common.fromDevice}
            </button>
          </div>
        </div>
      </>
    )
  }
  const key = `${kind}:${selected.id}`
  const title = (
    <>
      <Icon name={props.icon} />
      {selected.name}
    </>
  )
  return (
    <>
      {list}
      <div className="ed-body">
        {withPanelEditor(ctx, key, selected, title, selected.name, props.render(selected, key))}
      </div>
    </>
  )
}
