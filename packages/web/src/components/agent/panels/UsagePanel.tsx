import {
  ENGINE_NAMES,
  type EngineName,
  type UsageAuthMode,
  type UsagePricingSource,
  type UsageQueryResponse,
  type UsageRange,
} from '@starhive/protocol'
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL } from '../../../state/agent'
import type { AgentPanelContext } from './shared'

const RANGES: readonly UsageRange[] = ['today', '7d', '30d', 'all']
const ENGINE_FILTERS: readonly EngineName[] = ENGINE_NAMES

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`
}

function pricingBadgeLabel(source: UsagePricingSource): string {
  if (source === 'custom') return AGENT_UI.usage.pricingCustom
  if (source === 'reference') return AGENT_UI.usage.pricingReference
  return AGENT_UI.usage.pricingUnknown
}

export function UsagePanel(ctx: AgentPanelContext): ReactNode {
  const [range, setRange] = useState<UsageRange>('7d')
  const [deviceId, setDeviceId] = useState<string>('')
  const [engine, setEngine] = useState<EngineName | ''>('')
  const [authMode, setAuthMode] = useState<UsageAuthMode | ''>('')
  const [data, setData] = useState<UsageQueryResponse | undefined>(undefined)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<boolean>(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(false)
    try {
      const res = await ctx.api.getUsage({
        range,
        ...(deviceId !== '' ? { deviceId } : {}),
        ...(engine !== '' ? { engine } : {}),
        ...(authMode !== '' ? { authMode } : {}),
      })
      setData(res)
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }, [ctx.api, range, deviceId, engine, authMode])

  useEffect(() => {
    void load()
  }, [load])

  const totals = data?.totals

  return (
    <div className="usage-wrap">
        <div className="usage-hd">
          <div>
            <h2>
              <Icon name="layers" />
              {AGENT_UI.usage.title}
            </h2>
            <p className="lead">{AGENT_UI.usage.lead}</p>
          </div>
          <button
            type="button"
            className="btn sm"
            disabled={loading}
            onClick={() => void load()}
          >
            <Icon name="refresh" />
            {AGENT_UI.usage.refresh}
          </button>
        </div>

        <div className="usage-filters">
          <div className="seg" role="group" aria-label={AGENT_UI.usage.title}>
            {RANGES.map(item => (
              <button
                key={item}
                type="button"
                className={range === item ? 'on' : ''}
                aria-pressed={range === item}
                onClick={() => setRange(item)}
              >
                {AGENT_UI.usage.ranges[item]}
              </button>
            ))}
          </div>

          <select
            className="sel"
            aria-label={AGENT_UI.usage.allDevices}
            value={deviceId}
            onChange={event => setDeviceId(event.target.value)}
          >
            <option value="">{AGENT_UI.usage.allDevices}</option>
            {ctx.devices.map(d => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.hostname}
              </option>
            ))}
          </select>

          <select
            className="sel"
            aria-label={AGENT_UI.usage.allEngines}
            value={engine}
            onChange={event => setEngine(event.target.value as EngineName | '')}
          >
            <option value="">{AGENT_UI.usage.allEngines}</option>
            {ENGINE_FILTERS.map(item => (
              <option key={item} value={item}>
                {ENGINE_LABEL[item]}
              </option>
            ))}
          </select>

          <select
            className="sel"
            aria-label={AGENT_UI.usage.allModes}
            value={authMode}
            onChange={event => setAuthMode(event.target.value as UsageAuthMode | '')}
          >
            <option value="">{AGENT_UI.usage.allModes}</option>
            <option value="provider">{AGENT_UI.usage.modeProvider}</option>
            <option value="subscription">{AGENT_UI.usage.modeSubscription}</option>
          </select>
        </div>

        {loading && data === undefined ? (
          <div className="usage-state muted">{AGENT_UI.usage.loading}</div>
        ) : null}

        {error && data === undefined ? (
          <div className="cc err">
            <div className="h">
              <Icon name="warn" />
              {AGENT_UI.usage.loadError}
            </div>
            <div className="ops">
              <button type="button" className="btn sm" onClick={() => void load()}>
                {AGENT_UI.usage.retry}
              </button>
            </div>
          </div>
        ) : null}

        {data !== undefined && totals !== undefined ? (
          <>
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">{AGENT_UI.usage.kpiTotalTokens}</div>
                <div className="kpi-val">{formatTokens(totals.totalTokens)}</div>
                <div className="kpi-sub">
                  {AGENT_UI.usage.kpiInputOutput(
                    formatTokens(totals.inputTokens),
                    formatTokens(totals.outputTokens),
                  )}
                  {totals.cacheReadTokens > 0
                    ? ` · ${AGENT_UI.usage.kpiCacheNote(formatTokens(totals.cacheReadTokens))}`
                    : ''}
                </div>
              </div>
              <div className="kpi-card provider">
                <div className="kpi-label">{AGENT_UI.usage.kpiProviderCost}</div>
                <div className="kpi-val">{formatUsd(totals.providerCostUsd)}</div>
                <div className="kpi-sub">{AGENT_UI.usage.kpiProviderHint}</div>
              </div>
              <div className="kpi-card sub">
                <div className="kpi-label">{AGENT_UI.usage.kpiSubscriptionValue}</div>
                <div className="kpi-val">{formatUsd(totals.subscriptionValueUsd)}</div>
                <div className="kpi-sub">{AGENT_UI.usage.kpiSubscriptionHint}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">{AGENT_UI.usage.kpiChatsTurns}</div>
                <div className="kpi-val">
                  {totals.chats} / {totals.turns}
                </div>
                <div className="kpi-sub">{AGENT_UI.usage.kpiChatsHint}</div>
              </div>
            </div>

            <div className="sect">
              {AGENT_UI.usage.byDeviceTitle}
              <span className="grow" />
            </div>

            {data.devices.length === 0 ? (
              <p className="lead muted">{AGENT_UI.usage.empty}</p>
            ) : (
              <div className="usage-table-wrap">
                <table className="etbl usage-tbl">
                  <thead>
                    <tr>
                      <th>{AGENT_UI.usage.colScope}</th>
                      <th className="num-col">{AGENT_UI.usage.colProviderCost}</th>
                      <th className="num-col">{AGENT_UI.usage.colSubValue}</th>
                      <th className="num-col">{AGENT_UI.usage.colTokens}</th>
                      <th className="num-col">{AGENT_UI.usage.colChats}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.devices.map(dev => {
                      const isOpen = expanded[dev.deviceId] !== false
                      return (
                        <Fragment key={dev.deviceId}>
                          <tr className="dev-row">
                            <td>
                              <button
                                type="button"
                                className="tree-toggle"
                                aria-expanded={isOpen}
                                onClick={() =>
                                  setExpanded(prev => ({
                                    ...prev,
                                    [dev.deviceId]: !isOpen,
                                  }))
                                }
                              >
                                <span className="caret">{isOpen ? '▾' : '▸'}</span>
                                <b>{dev.hostname}</b>
                                <span className="muted small">({dev.projects.length})</span>
                              </button>
                            </td>
                            <td className="num-col mono cost-provider">
                              {formatUsd(dev.providerCostUsd)}
                            </td>
                            <td className="num-col mono cost-sub">
                              {formatUsd(dev.subscriptionValueUsd)}
                            </td>
                            <td className="num-col mono">{formatTokens(dev.totalTokens)}</td>
                            <td className="num-col mono">{dev.chats}</td>
                          </tr>
                          {isOpen
                            ? dev.projects.map(proj => (
                                <tr
                                  key={`${dev.deviceId}:${proj.projectPath}`}
                                  className="proj-row"
                                >
                                  <td>
                                    <div className="proj-cell">
                                      <span>
                                        {proj.matched
                                          ? proj.projectName
                                          : AGENT_UI.usage.unmatchedProject}
                                      </span>
                                      {proj.matched ? (
                                        <span className="sub">{proj.projectPath}</span>
                                      ) : null}
                                    </div>
                                  </td>
                                  <td className="num-col mono cost-provider">
                                    {formatUsd(proj.providerCostUsd)}
                                  </td>
                                  <td className="num-col mono cost-sub">
                                    {formatUsd(proj.subscriptionValueUsd)}
                                  </td>
                                  <td className="num-col mono">{formatTokens(proj.totalTokens)}</td>
                                  <td className="num-col mono">{proj.chats}</td>
                                </tr>
                              ))
                            : null}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="usage-dist">
              <div className="dist-card">
                <div className="dist-title">{AGENT_UI.usage.byEngineTitle}</div>
                {data.byEngine.length === 0 ? (
                  <p className="muted small">—</p>
                ) : (
                  <div className="dist-rows">
                    {data.byEngine.map(row => {
                      const pct =
                        totals.totalTokens > 0
                          ? Math.round((row.totalTokens / totals.totalTokens) * 100)
                          : 0
                      return (
                        <div className="dist-row" key={`${row.engine}:${row.authMode}`}>
                          <div className="dist-head">
                            <span className="dist-name">
                              <Icon name={row.engine} />
                              {ENGINE_LABEL[row.engine]}
                              <span className="ovtag">
                                {row.authMode === 'subscription'
                                  ? AGENT_UI.usage.modeSubscription
                                  : AGENT_UI.usage.modeProvider}
                              </span>
                            </span>
                            <span className="mono small">
                              {formatTokens(row.totalTokens)} ({pct}%)
                            </span>
                          </div>
                          <div className="dist-bar">
                            <span style={{ width: `${Math.max(pct, 2)}%` }} />
                          </div>
                          <div className="dist-meta small muted">
                            {row.providerCostUsd > 0 ? `API ${formatUsd(row.providerCostUsd)}` : ''}
                            {row.providerCostUsd > 0 && row.subscriptionValueUsd > 0 ? ' · ' : ''}
                            {row.subscriptionValueUsd > 0
                              ? `订阅折算 ${formatUsd(row.subscriptionValueUsd)}`
                              : ''}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="dist-card">
                <div className="dist-title">{AGENT_UI.usage.byModelTitle}</div>
                {data.byModel.length === 0 ? (
                  <p className="muted small">—</p>
                ) : (
                  <div className="dist-rows">
                    {data.byModel.map(row => (
                      <div
                        className="dist-row model-row"
                        key={`${row.engine}:${row.authMode}:${row.model}:${row.providerId ?? ''}`}
                      >
                        <div className="dist-head">
                          <span className="dist-name mono">
                            <Icon name={row.engine} />
                            {row.model}
                          </span>
                          <span className={`ovtag ${row.pricingSource === 'custom' ? 'c' : ''}`}>
                            {pricingBadgeLabel(row.pricingSource)}
                          </span>
                        </div>
                        <div className="dist-meta small muted">
                          <span className="mono">{formatTokens(row.totalTokens)}</span>
                          <span> · </span>
                          <span className="mono">
                            {formatUsd(row.providerCostUsd + row.subscriptionValueUsd)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : null}
    </div>
  )
}
