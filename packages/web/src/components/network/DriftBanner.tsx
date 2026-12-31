import type { TailnetPolicyStateResponse } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import type { DraftDriftCoverage, DriftImportSummary } from './driftImport'

export interface DriftBannerProps {
  state: TailnetPolicyStateResponse
  coverage: DraftDriftCoverage
  readOnly: boolean
  importSummary: DriftImportSummary | null
  onViewLivePolicy: () => void
  onImportUnmanaged: () => void
  onOpenPublish: () => void
  onDismissImportSummary: () => void
}

export function DriftBanner(props: DriftBannerProps): ReactNode {
  const { state, coverage, readOnly, importSummary } = props
  const [detailsOpen, setDetailsOpen] = useState(false)

  if (!state.driftDetected || coverage.driftKind === 'none') {
    return null
  }

  const unmanagedCount = state.unmanagedAcls?.length ?? 0
  const canImport =
    !readOnly &&
    unmanagedCount > 0 &&
    (coverage.driftKind === 'unmanaged_live_policy' ||
      coverage.driftKind === 'external_modification')

  const renderBanner = (): ReactNode => {
    if (coverage.driftKind === 'unmanaged_live_policy' && coverage.losslessReady) {
      return (
        <div className="npv-banner ok" role="status">
          <Icon name="info" />
          <div>
            <b>草稿已完整覆盖现网规则，可直接无损纳管为 v1</b>：已对齐全部 Headscale
            现网未纳管规则与标签，发布时无需勾选强制覆盖。
          </div>
          <span className="spacer" />
          <button type="button" className="btn sm" onClick={props.onViewLivePolicy}>
            查看实际策略
          </button>
          {!readOnly ? (
            <button type="button" className="btn pri sm" onClick={props.onOpenPublish}>
              无损发布为 v1
            </button>
          ) : null}
        </div>
      )
    }

    if (coverage.driftKind === 'unmanaged_live_policy') {
      const remainingCount = coverage.remainingUnmanagedAcls.length
      return (
        <div className="npv-banner" role="status">
          <Icon name="warn" />
          <div>
            <b>待首次纳管现网策略</b>：
            {state.driftSummary ?? '检测到 Headscale 现网存在未纳管策略，首次发布前已禁止静默覆盖。'}
            {remainingCount > 0 ? `（当前草稿尚有 ${remainingCount} 条未覆盖）` : ''}
          </div>
          <span className="spacer" />
          <button type="button" className="btn sm" onClick={props.onViewLivePolicy}>
            查看实际策略
          </button>
          {canImport ? (
            <button type="button" className="btn pri sm" onClick={props.onImportUnmanaged}>
              一键导入现网规则草稿
            </button>
          ) : null}
          {!readOnly ? (
            <button type="button" className="btn sm" onClick={props.onOpenPublish}>
              审阅并发布
            </button>
          ) : null}
        </div>
      )
    }

    if (coverage.driftKind === 'unparseable_live_policy') {
      return (
        <div className="npv-banner err" role="alert">
          <Icon name="warn" />
          <div>
            <b>现网策略无法解析（Fail-Closed 保护）</b>：
            {state.driftSummary ??
              'Headscale 现网策略无法解析为标准 JSON（可能含 HuJSON 注释或非标准结构），已禁止静默覆盖。'}
          </div>
          <span className="spacer" />
          <button type="button" className="btn sm" onClick={props.onViewLivePolicy}>
            查看实际策略
          </button>
          {!readOnly ? (
            <button type="button" className="btn pri sm" onClick={props.onOpenPublish}>
              审阅并强制覆盖
            </button>
          ) : null}
        </div>
      )
    }

    // external_modification
    return (
      <div className="npv-banner err" role="alert">
        <Icon name="warn" />
        <div>
          <b>检测到外部策略漂移</b>：
          {state.driftSummary ??
            `Headscale 线上策略与 Starhive 上次发布版本 (v${state.revision}) 不一致。请前往「编译预览」审阅差异，或一键导入后重新发布。`}
        </div>
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={props.onViewLivePolicy}>
          查看实际策略
        </button>
        {canImport ? (
          <button type="button" className="btn sm" onClick={props.onImportUnmanaged}>
            一键导入现网规则草稿
          </button>
        ) : null}
        {!readOnly ? (
          <button type="button" className="btn pri sm" onClick={props.onOpenPublish}>
            审阅并覆盖发布
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <>
      {renderBanner()}
      {importSummary !== null ? (
        <div className="npv-import-summary" role="status">
          <div className="npv-import-summary-head">
            <Icon name="info" />
            <div>
              <b>现网规则导入摘要</b>：共处理 {importSummary.totalInput} 条，结构化导入{' '}
              <b>{importSummary.structuredCount}</b> 条
              {importSummary.fallbackCount > 0 ? (
                <>
                  ，<b>{importSummary.fallbackCount}</b> 条原样保留至高级附加规则（Raw Append）
                </>
              ) : null}
              {importSummary.skippedDuplicates > 0
                ? `，跳过重复 ${importSummary.skippedDuplicates} 条`
                : ''}
              {importSummary.customTagsAdded.length > 0
                ? `，自动补齐标签 ${importSummary.customTagsAdded.join(', ')}`
                : ''}
              。
            </div>
            <span className="spacer" />
            {importSummary.fallbackItems.length > 0 ? (
              <button
                type="button"
                className="btn sm"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(prev => !prev)}
              >
                {detailsOpen ? '收起降级明细' : `查看降级明细 (${importSummary.fallbackItems.length})`}
              </button>
            ) : null}
            <button type="button" className="btn sm" onClick={props.onViewLivePolicy}>
              前往编译预览审阅
            </button>
            <button
              type="button"
              className="ib"
              aria-label="关闭导入摘要"
              onClick={props.onDismissImportSummary}
            >
              <Icon name="x" />
            </button>
          </div>
          {detailsOpen && importSummary.fallbackItems.length > 0 ? (
            <ul className="npv-import-details">
              {importSummary.fallbackItems.map((item, idx) => (
                <li key={idx}>
                  <code className="mono">
                    {item.rule.proto !== undefined ? `[${item.rule.proto}] ` : ''}
                    {item.rule.src.join(', ')} → {item.rule.dst.join(', ')}
                  </code>
                  <span className="muted"> — {item.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
