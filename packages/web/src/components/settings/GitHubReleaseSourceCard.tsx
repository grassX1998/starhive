import {
  DEFAULT_GITHUB_API_BASE_URL,
  type GitHubReleasesResponse,
  type ReleaseSourceUpdateRequest,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { relativeTime } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'

export interface GitHubReleaseSourceCardProps {
  githubState: GitHubReleasesResponse
  canWrite: boolean
  now: number
  syncing: boolean
  savingSource: boolean
  onSync: () => void
  onSaveSource: (patch: ReleaseSourceUpdateRequest) => Promise<boolean>
}

/**
 * GitHub 发布源卡片与配置表单：
 * - 展示同步状态与中文诊断信息；
 * - 支持配置出口代理（http(s):// / socks5://，留空自动跟随系统代理，桌面端更新同步共享）；
 * - 可折叠高级选项中支持自定义 GitHub API 镜像地址（apiBaseUrl）。
 */
export function GitHubReleaseSourceCard(props: GitHubReleaseSourceCardProps): ReactNode {
  const { githubState } = props
  const [configOpen, setConfigOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(
    () => githubState.source.apiBaseUrl !== DEFAULT_GITHUB_API_BASE_URL,
  )

  const [repoInput, setRepoInput] = useState(githubState.source.repo)
  const [pollMinutesInput, setPollMinutesInput] = useState(
    String(Math.max(1, Math.round(githubState.source.pollIntervalMs / 60_000))),
  )
  const [proxyInput, setProxyInput] = useState(githubState.source.proxyUrl ?? '')
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState(githubState.source.apiBaseUrl)
  const [tokenInput, setTokenInput] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [enabledInput, setEnabledInput] = useState(githubState.source.enabled)
  const [prereleaseInput, setPrereleaseInput] = useState(githubState.source.includePrerelease)

  useEffect(() => {
    setRepoInput(githubState.source.repo)
    setPollMinutesInput(
      String(Math.max(1, Math.round(githubState.source.pollIntervalMs / 60_000))),
    )
    setProxyInput(githubState.source.proxyUrl ?? '')
    setApiBaseUrlInput(githubState.source.apiBaseUrl)
    setTokenInput('')
    setClearToken(false)
    setEnabledInput(githubState.source.enabled)
    setPrereleaseInput(githubState.source.includePrerelease)
    if (githubState.source.apiBaseUrl !== DEFAULT_GITHUB_API_BASE_URL) {
      setAdvancedOpen(true)
    }
  }, [githubState.source])

  const handleSave = async (): Promise<void> => {
    const minutes = Number(pollMinutesInput)
    const normalizedApiBase = apiBaseUrlInput.trim() || DEFAULT_GITHUB_API_BASE_URL
    const patch: ReleaseSourceUpdateRequest = {
      enabled: enabledInput,
      repo: repoInput.trim(),
      apiBaseUrl: normalizedApiBase,
      includePrerelease: prereleaseInput,
      proxyUrl: proxyInput.trim(),
      ...(Number.isFinite(minutes) && minutes >= 1
        ? { pollIntervalMs: Math.round(minutes) * 60_000 }
        : {}),
      ...(clearToken
        ? { token: '' }
        : tokenInput.trim() !== ''
          ? { token: tokenInput.trim() }
          : {}),
    }
    const ok = await props.onSaveSource(patch)
    if (ok) {
      setTokenInput('')
      setClearToken(false)
      setConfigOpen(false)
    }
  }

  return (
    <div className="grp">
      <div className="gi">
        <Icon name="refresh" />
        <div className="l">
          GitHub 发布源 · {githubState.source.repo}
          <small>
            {githubState.lastError !== undefined
              ? `上次同步异常：${githubState.lastError}`
              : githubState.lastSyncedAt !== undefined
                ? `${relativeTime(githubState.lastSyncedAt, props.now)}检查${
                    githubState.source.enabled
                      ? ` · 每 ${Math.round(githubState.source.pollIntervalMs / 60_000)} 分钟自动检查`
                      : ' · 已暂停自动检查'
                  }`
                : githubState.source.enabled
                  ? `每 ${Math.round(githubState.source.pollIntervalMs / 60_000)} 分钟自动检查 · 尚未同步`
                  : '已暂停自动检查'}
          </small>
        </div>
        <Button
          size="sm"
          disabled={!props.canWrite}
          onClick={() => setConfigOpen(open => !open)}
        >
          {configOpen ? '收起' : '配置'}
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
      {configOpen ? (
        <div className="rel-form" role="region" aria-label="GitHub 发布源配置">
          <label className="rel-form-row">
            <span>GitHub 仓库</span>
            <input
              type="text"
              value={repoInput}
              placeholder="owner/repo"
              aria-label="GitHub 仓库"
              onChange={e => setRepoInput(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>检查间隔（分钟）</span>
            <input
              type="number"
              min="1"
              max="1440"
              value={pollMinutesInput}
              aria-label="检查间隔（分钟）"
              onChange={e => setPollMinutesInput(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>出口代理</span>
            <input
              type="text"
              value={proxyInput}
              placeholder="留空自动跟随系统代理；支持 http(s):// 或 socks5://（桌面端共享）"
              aria-label="出口代理"
              onChange={e => setProxyInput(e.target.value)}
            />
          </label>
          <label className="rel-form-row">
            <span>访问令牌（可选）</span>
            <input
              type="password"
              value={tokenInput}
              placeholder={
                githubState.source.hasToken
                  ? '已配置令牌，留空保持不变'
                  : '私有仓库或防限流时填写 GitHub Token'
              }
              aria-label="GitHub 访问令牌"
              onChange={e => {
                setTokenInput(e.target.value)
                if (e.target.value !== '') setClearToken(false)
              }}
            />
          </label>
          <div>
            <button
              type="button"
              className="rel-form-adv-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(open => !open)}
            >
              {advancedOpen ? '收起高级选项' : '高级选项（API 镜像地址）'}
            </button>
          </div>
          {advancedOpen ? (
            <label className="rel-form-row">
              <span>API 镜像地址</span>
              <input
                type="text"
                value={apiBaseUrlInput}
                placeholder={DEFAULT_GITHUB_API_BASE_URL}
                aria-label="GitHub API 镜像地址"
                onChange={e => setApiBaseUrlInput(e.target.value)}
              />
            </label>
          ) : null}
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <label className="auto-toggle">
              <input
                type="checkbox"
                checked={enabledInput}
                onChange={e => setEnabledInput(e.target.checked)}
              />
              启用定时检查
            </label>
            <label className="auto-toggle">
              <input
                type="checkbox"
                checked={prereleaseInput}
                onChange={e => setPrereleaseInput(e.target.checked)}
              />
              包含预发布版
            </label>
            {githubState.source.hasToken ? (
              <label className="auto-toggle">
                <input
                  type="checkbox"
                  checked={clearToken}
                  onChange={e => {
                    setClearToken(e.target.checked)
                    if (e.target.checked) setTokenInput('')
                  }}
                />
                清除已保存令牌
              </label>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              loading={props.savingSource}
              disabled={!props.canWrite || repoInput.trim() === ''}
              style={{ marginLeft: 'auto' }}
              onClick={() => void handleSave()}
            >
              保存配置
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
