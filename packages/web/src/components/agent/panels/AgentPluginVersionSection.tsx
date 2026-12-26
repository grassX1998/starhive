import {
  ENGINE_LOCK,
  isDefaultAutoUpdateEngine,
  type AgentPluginDescriptor,
  type EngineName,
  type EngineNpmDistTag,
  type EngineVersionCheckItem,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  engineAutoUpdateSummary,
  withEngineAutoUpdatePluginChoice,
  withEngineAutoUpdatePluginDistTag,
  type PluginAutoUpdateChoice,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

export interface AgentPluginVersionSectionProps {
  ctx: AgentPanelContext
  descriptor: AgentPluginDescriptor
  targetVersion: string
  versionCheckItem?: EngineVersionCheckItem | undefined
  checkingUpdates: boolean
  applyingVersion: boolean
  updatingEngine: boolean
  runningAutoUpdate: boolean
  onCheckEngineUpdates: () => void
  onApplyEngineVersion: (engine: EngineName, version: string | null) => void
  onUpdateAllSystem: (engine: EngineName) => void
  onRunAutoUpdate: (engine: EngineName) => void
}

export function AgentPluginVersionSection(props: AgentPluginVersionSectionProps): ReactNode {
  const { ctx, descriptor } = props
  const engine = descriptor.id
  const [versionInput, setVersionInput] = useState(props.targetVersion)
  useEffect(() => {
    setVersionInput(props.targetVersion)
  }, [engine, props.targetVersion])

  const builtinLockedVersion = ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system'
  const hasCustomTarget = ctx.config.engineVersions?.[engine] !== undefined
  const latestVersion = props.versionCheckItem?.latestVersion
  const hasNewerVersion =
    latestVersion !== undefined &&
    latestVersion.replace(/^v/i, '') !== props.targetVersion.replace(/^v/i, '')

  const autoUpdate = engineAutoUpdateSummary(ctx.config)
  const autoChoice = autoUpdate.choiceFor(engine)
  const autoEffective = autoUpdate.effectiveFor(engine)
  const isDefaultAuto = isDefaultAutoUpdateEngine(engine)
  const inheritEffective = autoUpdate.globalEnabled && isDefaultAuto
  const npmPackageSpec = descriptor.lifecycle.npmPackage
  const currentDistTag = autoUpdate.distTagFor(engine)

  return (
    <>
      <div className="sect">
        版本与自动热更新
        <span className="grow" />
        {ctx.canWrite ? (
          <button
            type="button"
            className="btn sm"
            disabled={props.checkingUpdates}
            onClick={props.onCheckEngineUpdates}
          >
            <Icon name="refresh" />
            {props.checkingUpdates
              ? AGENT_UI.enginesV2.checkingUpdates
              : AGENT_UI.enginesV2.checkUpdates}
          </button>
        ) : null}
      </div>
      <div className="grp">
        <div className="gi">
          <div className="l">
            Broker 托管目标版本（
            <span className="mono">
              {props.targetVersion === 'system'
                ? '本机自管'
                : `v${props.targetVersion.replace(/^v/i, '')}`}
            </span>
            ）
            <small>
              {`${AGENT_UI.enginesV2.builtinLock(builtinLockedVersion)}${
                latestVersion !== undefined
                  ? ` · ${AGENT_UI.enginesV2.latestNpm(latestVersion)}${hasNewerVersion ? `（${AGENT_UI.enginesV2.updateAvailable}）` : `（${AGENT_UI.enginesV2.upToDate}）`}`
                  : props.versionCheckItem?.error !== undefined
                    ? ` · 检查失败：${props.versionCheckItem.error}`
                    : ''
              }`}
            </small>
          </div>
          {ctx.canWrite ? (
            <div className="chips">
              {hasNewerVersion && latestVersion !== undefined ? (
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={props.applyingVersion}
                  onClick={() => props.onApplyEngineVersion(engine, latestVersion)}
                >
                  <Icon name="up" />
                  {props.applyingVersion
                    ? AGENT_UI.enginesV2.applyingVersion
                    : AGENT_UI.enginesV2.upgradeToLatest(latestVersion)}
                </button>
              ) : null}
              {descriptor.lifecycle.supportsArbitraryVersion ? (
                <>
                  <input
                    type="text"
                    className="inp"
                    style={{ width: 120 }}
                    aria-label={`${descriptor.label} 目标版本号`}
                    value={versionInput}
                    disabled={props.applyingVersion}
                    onChange={event => setVersionInput(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={
                      props.applyingVersion ||
                      versionInput.trim() === '' ||
                      versionInput.trim().replace(/^v/i, '') ===
                        props.targetVersion.replace(/^v/i, '')
                    }
                    onClick={() => props.onApplyEngineVersion(engine, versionInput.trim())}
                  >
                    {props.applyingVersion
                      ? AGENT_UI.enginesV2.applyingVersion
                      : AGENT_UI.enginesV2.applyVersion}
                  </button>
                </>
              ) : null}
              {hasCustomTarget ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={props.applyingVersion}
                  onClick={() => props.onApplyEngineVersion(engine, null)}
                >
                  {AGENT_UI.enginesV2.resetToBuiltin}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="gi">
          <div className="l">
            自动热更新策略
            <small>
              当前生效：
              {autoEffective
                ? '已开启（定时检查官方最新版并自动热下发至在线设备，不中断进行中对话）'
                : '已关闭（仅手动切换目标版本或下发安装）'}
            </small>
          </div>
          <SegControl<PluginAutoUpdateChoice>
            value={autoChoice}
            options={[
              ['inherit', `跟随全局（${inheritEffective ? '开' : '关'}）`],
              ['on', '开启'],
              ['off', '关闭'],
            ]}
            disabled={!ctx.canWrite}
            label={`${descriptor.label} 自动热更新策略`}
            onChange={choice =>
              ctx.patch(draft => withEngineAutoUpdatePluginChoice(draft, engine, choice))
            }
          />
        </div>

        {npmPackageSpec !== undefined &&
        npmPackageSpec.distTags.length > 1 &&
        currentDistTag !== undefined ? (
          <div className="gi">
            <div className="l">
              发布通道（distTag）
              <small>
                控制 {npmPackageSpec.packageName} 检查更新时追踪的 npm 发布标签（默认 {npmPackageSpec.defaultDistTag}）
              </small>
            </div>
            <select
              className="sel"
              style={{ width: 130 }}
              aria-label={`${descriptor.label} 发布通道`}
              value={currentDistTag}
              disabled={!ctx.canWrite}
              onChange={event => {
                const nextTag = event.target.value as EngineNpmDistTag
                ctx.patch(draft => withEngineAutoUpdatePluginDistTag(draft, engine, nextTag))
              }}
            >
              {npmPackageSpec.distTags.map(tag => (
                <option key={tag} value={tag}>
                  {tag}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className="gi">
          <div className="l">
            批量下发与同步
            <small>{AGENT_UI.engines.systemHint(descriptor.label, props.targetVersion)}</small>
          </div>
          {ctx.canWrite ? (
            <div className="chips">
              <button
                type="button"
                className="btn sm pri"
                disabled={props.updatingEngine}
                onClick={() => props.onUpdateAllSystem(engine)}
              >
                <Icon name="up" />
                {props.updatingEngine
                  ? AGENT_UI.enginesV2.agyUpdatingAll
                  : AGENT_UI.enginesV2.agyUpdateAll}
              </button>
              {ctx.api.runEngineAutoUpdate !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={props.runningAutoUpdate}
                  onClick={() => props.onRunAutoUpdate(engine)}
                >
                  <Icon name="refresh" />
                  立即热更检查
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </>
  )
}
