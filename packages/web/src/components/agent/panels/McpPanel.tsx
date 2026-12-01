import type { AgentConfigValue, McpServer, McpTransport } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ArgList, FieldRow, KeyValueTable, SegControl } from '../AgentConfigFields'
import {
  fieldValue,
  isFieldOverridden,
  listFor,
  nameError,
  recordToRows,
  rowsToRecord,
  withoutOverrideField,
} from '../../../state/agent'
import {
  deleteButton,
  engineSection,
  itemEditable,
  ListPanel,
  overrideOf,
  setItemField,
  type AgentPanelContext,
} from './shared'

export function McpPanel(ctx: AgentPanelContext): ReactNode {
  return (
    <ListPanel
      ctx={ctx}
      kind="mcp"
      title={AGENT_UI.mcp.title}
      newLabel={AGENT_UI.mcp.newMcp}
      baseId="new-server"
      icon="plug"
      emptyIcon="plug"
      emptyTitle={AGENT_UI.mcp.emptyTitle}
      emptyBody={AGENT_UI.mcp.emptyBody}
      description={item => {
        const mcp = item as McpServer
        return mcp.transport.type === 'stdio'
          ? `${AGENT_UI.mcp.localTag} · ${mcp.transport.command || '未填写'}`
          : AGENT_UI.mcp.remoteTag
      }}
      render={(raw, key) => {
        const item = raw as McpServer
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const name = fieldValue(item, override, 'name')
        const transport = fieldValue(item, override, 'transport')
        const startup = fieldValue(item, override, 'startupTimeoutSec') ?? 30
        const call = fieldValue(item, override, 'toolTimeoutSec') ?? 120
        const error = nameError('mcp', name, listFor(ctx.config, 'mcp'), item.id, {
          empty: AGENT_UI.skills.nameErrorEmpty,
          format: AGENT_UI.skills.nameErrorFormat,
          duplicate: AGENT_UI.skills.nameErrorDuplicate,
        })
        const setTransport = (next: McpTransport): void =>
          setItemField(ctx, key, 'transport', next)
        const secretRows = (
          field: 'env' | 'headers',
          values: Record<string, AgentConfigValue> | undefined,
          placeholder: string,
        ): ReactNode => (
          <KeyValueTable
            key={field}
            label={field === 'env' ? AGENT_UI.mcp.env : AGENT_UI.mcp.headers}
            rows={recordToRows(values, `${item.id}:${field}`) ?? []}
            secretIdFor={rowKey => `${item.id}:${field}:${rowKey}`}
            onChange={rows =>
              setTransport({
                ...transport,
                [field]: rowsToRecord(rows),
              } as McpTransport)
            }
            disabled={!editable}
            keyPlaceholder={placeholder}
            secretStatus={ctx.secrets}
            onSaveSecret={ctx.saveSecret}
            onDeleteSecret={ctx.deleteSecret}
          />
        )
        return (
          <>
            {engineSection(ctx, 'mcp', item)}
            <div className="sect">
              连接
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.mcp.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.mcp.name}
                value={name}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.mcp.type}
              small={
                transport.type === 'stdio' ? AGENT_UI.mcp.localHint : AGENT_UI.mcp.remoteHint
              }
              overridden={isFieldOverridden(override, 'transport')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'transport'))
              }
            >
              <SegControl
                value={transport.type === 'stdio' ? 'local' : 'remote'}
                options={[
                  ['local', AGENT_UI.mcp.local],
                  ['remote', AGENT_UI.mcp.remote],
                ]}
                disabled={!editable}
                label={AGENT_UI.mcp.type}
                onChange={value =>
                  setTransport(
                    value === 'local'
                      ? { type: 'stdio', command: '' }
                      : { type: 'http', url: '' },
                  )
                }
              />
            </FieldRow>
            {transport.type === 'stdio' ? (
              <>
                <FieldRow
                  label={AGENT_UI.mcp.command}
                  extra={
                    transport.command === '' ? (
                      <div className="ferr">{AGENT_UI.mcp.commandError}</div>
                    ) : null
                  }
                >
                  <input
                    className={`inp mono${transport.command === '' ? ' bad' : ''}`}
                    aria-label={AGENT_UI.mcp.command}
                    placeholder={AGENT_UI.mcp.commandPlaceholder}
                    value={transport.command}
                    disabled={!editable}
                    onChange={event => setTransport({ ...transport, command: event.target.value })}
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.args} hint={AGENT_UI.mcp.argsHint}>
                  <ArgList
                    args={transport.args ?? []}
                    disabled={!editable}
                    label={AGENT_UI.mcp.args}
                    onChange={args => setTransport({ ...transport, args })}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.mcp.cwd}
                  small={AGENT_UI.mcp.cwdSub}
                  extra={
                    <div className="fhint">
                      <Icon name="warn" />
                      <span>{AGENT_UI.mcp.cwdHint}</span>
                    </div>
                  }
                >
                  <input
                    className="inp mono"
                    aria-label={AGENT_UI.mcp.cwd}
                    placeholder={AGENT_UI.mcp.cwdPlaceholder}
                    value={transport.cwd ?? ''}
                    disabled={!editable}
                    onChange={event => {
                      const cwd = event.target.value
                      const next = { ...transport }
                      if (cwd === '') delete next.cwd
                      else next.cwd = cwd
                      setTransport(next)
                    }}
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.env} small={AGENT_UI.mcp.envSub}>
                  {secretRows('env', transport.env, AGENT_UI.mcp.envPlaceholder)}
                </FieldRow>
              </>
            ) : (
              <>
                <FieldRow label={AGENT_UI.model.address}>
                  <input
                    className="inp mono"
                    aria-label={AGENT_UI.model.address}
                    placeholder="https://…"
                    value={transport.url}
                    disabled={!editable}
                    onChange={event => setTransport({ ...transport, url: event.target.value })}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.mcp.transport}
                  hint={transport.type === 'http' ? AGENT_UI.mcp.transportHint : undefined}
                  extra={
                    transport.type === 'sse' ? (
                      <div className="fhint err">
                        <Icon name="warn" />
                        <span>{AGENT_UI.mcp.sseHint}</span>
                      </div>
                    ) : null
                  }
                >
                  <SegControl
                    value={transport.type}
                    options={[
                      ['http', AGENT_UI.mcp.http],
                      ['sse', AGENT_UI.mcp.sse],
                    ]}
                    disabled={!editable}
                    label={AGENT_UI.mcp.transport}
                    onChange={value =>
                      setTransport(
                        value === 'http'
                          ? { type: 'http', url: transport.url, headers: transport.headers }
                          : { type: 'sse', url: transport.url, headers: transport.headers },
                      )
                    }
                  />
                </FieldRow>
                <FieldRow label={AGENT_UI.mcp.headers} small={AGENT_UI.mcp.headersSub}>
                  {secretRows('headers', transport.headers, AGENT_UI.mcp.headersPlaceholder)}
                </FieldRow>
              </>
            )}
            <div className="sect">
              {AGENT_UI.mcp.timeout}
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.mcp.startup}
              small={AGENT_UI.mcp.startupHint}
              overridden={isFieldOverridden(override, 'startupTimeoutSec')}
              onReset={() =>
                ctx.patch(draft =>
                  withoutOverrideField(draft, ctx.scope, key, 'startupTimeoutSec'),
                )
              }
            >
              <input
                className="num"
                type="number"
                min="1"
                aria-label={AGENT_UI.mcp.startup}
                value={startup}
                disabled={!editable}
                onChange={event =>
                  setItemField(ctx, key, 'startupTimeoutSec', Number(event.target.value))
                }
              />{' '}
              {AGENT_UI.mcp.seconds}
            </FieldRow>
            <FieldRow
              label={AGENT_UI.mcp.call}
              small={AGENT_UI.mcp.callHint}
              overridden={isFieldOverridden(override, 'toolTimeoutSec')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'toolTimeoutSec'))
              }
            >
              <input
                className="num"
                type="number"
                min="1"
                aria-label={AGENT_UI.mcp.call}
                value={call}
                disabled={!editable}
                onChange={event =>
                  setItemField(ctx, key, 'toolTimeoutSec', Number(event.target.value))
                }
              />{' '}
              {AGENT_UI.mcp.seconds}
            </FieldRow>
            {deleteButton(ctx, 'mcp', item)}
          </>
        )
      }}
    />
  )
}
