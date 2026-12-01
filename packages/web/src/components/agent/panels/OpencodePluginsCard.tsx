import type { OpencodePluginConfig, ProviderConfig } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { SegControl } from '../AgentConfigFields'
import { defaultModelOptionsFor, engineAuthInScope, isBlob } from '../../../state/agent'
import type { AgentPanelContext } from './shared'

export interface OpencodePluginsCardProps {
  ctx: AgentPanelContext
  providers: readonly ProviderConfig[]
}

function splitCommaList(raw: string): string[] {
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
}

export function OpencodePluginsCard({ ctx, providers }: OpencodePluginsCardProps): ReactNode {
  const oc = ctx.config.opencode ?? {}
  const omo = oc.omoSlim ?? { enabled: false }
  const dcp = oc.dcp ?? { enabled: false }
  const ocAuth = engineAuthInScope(ctx.config, 'global', 'opencode')
  const ocProvider = providers.find(item => item.id === ocAuth.providerId) ?? providers[0]
  const smallModelChoice = defaultModelOptionsFor({
    mode: ocAuth.mode,
    engine: 'opencode',
    provider: ocProvider,
    currentModel: oc.smallModel,
  })
  const appendIsBlob = omo.orchestratorAppend !== undefined && isBlob(omo.orchestratorAppend)
  const appendText = typeof omo.orchestratorAppend === 'string' ? omo.orchestratorAppend : ''

  const patchOpencode = (
    updater: (current: OpencodePluginConfig) => OpencodePluginConfig,
  ): void => {
    ctx.patch(draft => {
      const next = updater(draft.opencode ?? {})
      const cleaned: OpencodePluginConfig = {
        ...(next.smallModel !== undefined && next.smallModel.trim() !== ''
          ? { smallModel: next.smallModel.trim() }
          : {}),
        ...(next.permissionMode !== undefined ? { permissionMode: next.permissionMode } : {}),
        ...(next.omoSlim !== undefined ? { omoSlim: next.omoSlim } : {}),
        ...(next.dcp !== undefined ? { dcp: next.dcp } : {}),
      }
      const hasAny =
        cleaned.smallModel !== undefined ||
        cleaned.permissionMode !== undefined ||
        cleaned.omoSlim !== undefined ||
        cleaned.dcp !== undefined
      if (!hasAny) {
        const { opencode: _dropped, ...rest } = draft
        return rest
      }
      return { ...draft, opencode: cleaned }
    })
  }

  return (
    <>
      <div className="sect">
        {AGENT_UI.engines.opencodePluginsTitle}
        <span className="grow" />
      </div>
      <p className="lead">{AGENT_UI.engines.opencodePluginsLead}</p>
      <div className="grp">
        <div className="gi auth-fields-gi">
          <div className="auth-fields">
            <label className="auth-field">
              <span className="muted small">{AGENT_UI.engines.opencodeSmallModel}</span>
              <select
                className="sel mono"
                aria-label={AGENT_UI.engines.opencodeSmallModel}
                value={oc.smallModel ?? ''}
                disabled={!ctx.canWrite}
                onChange={event => {
                  const val = event.target.value
                  patchOpencode(cur => {
                    const { smallModel: _old, ...rest } = cur
                    return val === '' ? rest : { ...rest, smallModel: val }
                  })
                }}
              >
                <option value="">{AGENT_UI.engines.opencodeSmallModelNone}</option>
                {smallModelChoice.currentOutsideList && oc.smallModel !== undefined ? (
                  <option value={oc.smallModel}>{oc.smallModel}</option>
                ) : null}
                {smallModelChoice.options.map(opt => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        <div className="gi">
          <div className="l">
            {AGENT_UI.engines.opencodePermissionMode}
            <small>{AGENT_UI.engines.opencodePermissionModeHint}</small>
          </div>
          <SegControl
            value={oc.permissionMode ?? 'auto'}
            options={[
              ['auto', AGENT_UI.engines.opencodePermissionAuto],
              ['ask', AGENT_UI.engines.opencodePermissionAsk],
            ]}
            disabled={!ctx.canWrite}
            label={AGENT_UI.engines.opencodePermissionMode}
            onChange={choice =>
              patchOpencode(cur => ({
                ...cur,
                permissionMode: choice,
              }))
            }
          />
        </div>

        <div className="gi">
          <div className="l">
            {AGENT_UI.engines.opencodeOmoTitle}
            <small>{AGENT_UI.engines.opencodeOmoHint}</small>
          </div>
          <SegControl
            value={omo.enabled ? 'on' : 'off'}
            options={[
              ['on', AGENT_UI.engines.systemOn],
              ['off', AGENT_UI.engines.systemOff],
            ]}
            disabled={!ctx.canWrite}
            label={AGENT_UI.engines.opencodeOmoTitle}
            onChange={choice =>
              patchOpencode(cur => ({
                ...cur,
                omoSlim: {
                  ...(cur.omoSlim ?? { enabled: false }),
                  enabled: choice === 'on',
                  ...(choice === 'on' && cur.omoSlim?.version === undefined
                    ? { version: '3.0.7' }
                    : {}),
                },
              }))
            }
          />
        </div>
        {omo.enabled ? (
          <div className="gi auth-fields-gi">
            <div className="auth-fields">
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeOmoVersion}</span>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.engines.opencodeOmoTitle} ${AGENT_UI.engines.opencodeOmoVersion}`}
                  value={omo.version ?? '3.0.7'}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const val = event.target.value.trim()
                    patchOpencode(cur => ({
                      ...cur,
                      omoSlim: {
                        ...(cur.omoSlim ?? { enabled: true }),
                        enabled: true,
                        ...(val !== '' ? { version: val } : {}),
                      },
                    }))
                  }}
                />
              </label>
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeOmoDisabled}</span>
                <input
                  className="inp mono"
                  aria-label={AGENT_UI.engines.opencodeOmoDisabled}
                  placeholder={AGENT_UI.engines.opencodeOmoDisabledHint}
                  value={(omo.disabledAgents ?? []).join(', ')}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const list = splitCommaList(event.target.value)
                    patchOpencode(cur => {
                      const base = { ...(cur.omoSlim ?? { enabled: true }), enabled: true }
                      if (list.length === 0) delete base.disabledAgents
                      else base.disabledAgents = list
                      return { ...cur, omoSlim: base }
                    })
                  }}
                />
              </label>
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeOmoMcps}</span>
                <input
                  className="inp mono"
                  aria-label={AGENT_UI.engines.opencodeOmoMcps}
                  placeholder="*, !context7"
                  value={(omo.orchestratorMcps ?? ['*', '!context7']).join(', ')}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const list = splitCommaList(event.target.value)
                    patchOpencode(cur => {
                      const base = { ...(cur.omoSlim ?? { enabled: true }), enabled: true }
                      if (list.length === 0) delete base.orchestratorMcps
                      else base.orchestratorMcps = list
                      return { ...cur, omoSlim: base }
                    })
                  }}
                />
              </label>
            </div>
            <label className="auth-field" style={{ marginTop: 8 }}>
              <span className="muted small">{AGENT_UI.engines.opencodeOmoAppend}</span>
              {appendIsBlob ? (
                <div className="hint">当前内容以大文件（blob）保存，暂不支持在页面直接编辑。</div>
              ) : (
                <textarea
                  className="inp mono"
                  rows={4}
                  aria-label={AGENT_UI.engines.opencodeOmoAppend}
                  placeholder={AGENT_UI.engines.opencodeOmoAppendPlaceholder}
                  value={appendText}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const val = event.target.value
                    patchOpencode(cur => {
                      const base = { ...(cur.omoSlim ?? { enabled: true }), enabled: true }
                      if (val.trim() === '') delete base.orchestratorAppend
                      else base.orchestratorAppend = val
                      return { ...cur, omoSlim: base }
                    })
                  }}
                />
              )}
            </label>
          </div>
        ) : null}

        <div className="gi">
          <div className="l">
            {AGENT_UI.engines.opencodeDcpTitle}
            <small>{AGENT_UI.engines.opencodeDcpHint}</small>
          </div>
          <SegControl
            value={dcp.enabled ? 'on' : 'off'}
            options={[
              ['on', AGENT_UI.engines.systemOn],
              ['off', AGENT_UI.engines.systemOff],
            ]}
            disabled={!ctx.canWrite}
            label={AGENT_UI.engines.opencodeDcpTitle}
            onChange={choice =>
              patchOpencode(cur => ({
                ...cur,
                dcp: {
                  ...(cur.dcp ?? { enabled: false }),
                  enabled: choice === 'on',
                  ...(choice === 'on'
                    ? {
                        version: cur.dcp?.version ?? 'latest',
                        allowSubAgents: cur.dcp?.allowSubAgents ?? true,
                        minContextLimit: cur.dcp?.minContextLimit ?? 80_000,
                        maxContextLimit: cur.dcp?.maxContextLimit ?? 180_000,
                      }
                    : {}),
                },
              }))
            }
          />
        </div>
        {dcp.enabled ? (
          <div className="gi auth-fields-gi">
            <div className="auth-fields">
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeDcpVersion}</span>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.engines.opencodeDcpTitle} ${AGENT_UI.engines.opencodeDcpVersion}`}
                  value={dcp.version ?? 'latest'}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const val = event.target.value.trim()
                    patchOpencode(cur => ({
                      ...cur,
                      dcp: {
                        ...(cur.dcp ?? { enabled: true }),
                        enabled: true,
                        ...(val !== '' ? { version: val } : {}),
                      },
                    }))
                  }}
                />
              </label>
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeDcpMinLimit}</span>
                <input
                  type="number"
                  className="inp mono"
                  aria-label={AGENT_UI.engines.opencodeDcpMinLimit}
                  value={dcp.minContextLimit ?? 80_000}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const n = Number(event.target.value)
                    if (!Number.isFinite(n) || n <= 0) return
                    patchOpencode(cur => ({
                      ...cur,
                      dcp: {
                        ...(cur.dcp ?? { enabled: true }),
                        enabled: true,
                        minContextLimit: Math.trunc(n),
                      },
                    }))
                  }}
                />
              </label>
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeDcpMaxLimit}</span>
                <input
                  type="number"
                  className="inp mono"
                  aria-label={AGENT_UI.engines.opencodeDcpMaxLimit}
                  value={dcp.maxContextLimit ?? 180_000}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const n = Number(event.target.value)
                    if (!Number.isFinite(n) || n <= 0) return
                    patchOpencode(cur => ({
                      ...cur,
                      dcp: {
                        ...(cur.dcp ?? { enabled: true }),
                        enabled: true,
                        maxContextLimit: Math.trunc(n),
                      },
                    }))
                  }}
                />
              </label>
              <label className="auth-field">
                <span className="muted small">{AGENT_UI.engines.opencodeDcpSubAgents}</span>
                <SegControl
                  value={(dcp.allowSubAgents ?? true) ? 'on' : 'off'}
                  options={[
                    ['on', AGENT_UI.engines.autoOn],
                    ['off', AGENT_UI.engines.autoOff],
                  ]}
                  disabled={!ctx.canWrite}
                  label={AGENT_UI.engines.opencodeDcpSubAgents}
                  onChange={choice =>
                    patchOpencode(cur => ({
                      ...cur,
                      dcp: {
                        ...(cur.dcp ?? { enabled: true }),
                        enabled: true,
                        allowSubAgents: choice === 'on',
                      },
                    }))
                  }
                />
              </label>
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
