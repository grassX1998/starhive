import type { GitHubReleasesResponse } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { relativeTime } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'

export interface ReleaseSourceCardProps {
  githubState: GitHubReleasesResponse
  now: number
  canWrite: boolean
  syncing: boolean
  configOpen: boolean
  savingSource: boolean
  repoInput: string
  pollMinutesInput: string
  proxyInput: string
  tokenInput: string
  clearToken: boolean
  enabledInput: boolean
  prereleaseInput: boolean
  onToggleConfig: () => void
  onSync: () => void
  onSaveSource: () => void
  onRepoChange: (value: string) => void
  onPollMinutesChange: (value: string) => void
  onProxyChange: (value: string) => void
  onTokenChange: (value: string) => void
  onClearTokenChange: (checked: boolean) => void
  onEnabledChange: (checked: boolean) => void
  onPrereleaseChange: (checked: boolean) => void
}

export function ReleaseSourceCard(props: ReleaseSourceCardProps): ReactNode {
  const { githubState } = props
  const pollMinutes = Math.max(1, Math.round(githubState.source.pollIntervalMs / 60_000))
  const statusSubtitle =
    githubState.lastError !== undefined
      ? `上次同步异常：${githubState.lastError}`
      : githubState.lastSyncedAt !== undefined
        ? `${relativeTime(githubState.lastSyncedAt, props.now)}检查${
            githubState.source.enabled ? ` · 每 ${pollMinutes} 分钟自动检查` : ' · 已暂停自动检查'
          }`
        : githubState.source.enabled
          ? `每 ${pollMinutes} 分钟自动检查 · 尚未同步`
          : '已暂停自动检查'

  return (
    <div className="grp">
      <div className="gi">
        <Icon name="refresh" />
        <div className="l">
          GitHub 发布源 · {githubState.source.repo}
          <small>{statusSubtitle}</small>
        </div>
        <Button size="sm" disabled={!props.canWrite} onClick={props.onToggleConfig}>
          {props.configOpen ? '收起' : '配置'}
        </Button>
        <Button
          variant="primary"
          size="sm"
          loading={props.syncing || githubState.syncing}
          disabled={!props.canWrite}
          onClick={props.onSync}
        >
          检查更新
        </Button>
      </div>
      {props.configOpen ? (
        <div className="rel-form" role="region" aria-label="GitHub 发布源配置">
          <label className="rel-form-row">
            <span>GitHub 仓库</span>
            <input
              type="text"
              value={props.repoInput}
              placeholder="owner/repo"
              aria-label="GitHub 仓库"
              onChange={e => props.onRepoChange(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>检查间隔（分钟）</span>
            <input
              type="number"
              min="1"
              max="1440"
              value={props.pollMinutesInput}
              aria-label="检查间隔（分钟）"
              onChange={e => props.onPollMinutesChange(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>HTTP 代理</span>
            <input
              type="text"
              value={props.proxyInput}
              placeholder="留空则跟随系统代理，如 http://127.0.0.1:7890"
              aria-label="HTTP 代理"
              onChange={e => props.onProxyChange(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>访问令牌（可选）</span>
            <input
              type="password"
              value={props.tokenInput}
              placeholder={
                githubState.source.hasToken
                  ? '已配置令牌，留空保持不变'
                  : '私有仓库或防限流时填写 GitHub Token'
              }
              aria-label="GitHub 访问令牌"
              onChange={e => props.onTokenChange(e.target.value)}
            />
          </label>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <label className="auto-toggle">
              <input
                type="checkbox"
                checked={props.enabledInput}
                onChange={e => props.onEnabledChange(e.target.checked)}
              />
              启用定时检查
            </label>
            <label className="auto-toggle">
              <input
                type="checkbox"
                checked={props.prereleaseInput}
                onChange={e => props.onPrereleaseChange(e.target.checked)}
              />
              包含预发布版
            </label>
            {githubState.source.hasToken ? (
              <label className="auto-toggle">
                <input
                  type="checkbox"
                  checked={props.clearToken}
                  onChange={e => props.onClearTokenChange(e.target.checked)}
                />
                清除已保存令牌
              </label>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              loading={props.savingSource}
              disabled={!props.canWrite || props.repoInput.trim() === ''}
              style={{ marginLeft: 'auto' }}
              onClick={props.onSaveSource}
            >
              保存配置
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
