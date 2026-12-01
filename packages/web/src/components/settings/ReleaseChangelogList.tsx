import type { GitHubReleaseItem } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { relativeTime } from '../../copy'
import { Button } from '../../ui'
import { ReleaseChangelogBody } from './ReleaseChangelogBody'

function releaseAssetsSummary(release: GitHubReleaseItem): string {
  if (release.assets.length === 0) return '无签名制品'
  const downloaded = release.assets.filter(item => item.downloaded).length
  if (downloaded === release.assets.length) return `已就绪（${downloaded} 个制品）`
  if (downloaded > 0) return `已拉取 ${downloaded}/${release.assets.length} 个制品`
  return `${release.assets.length} 个可拉取制品`
}

export interface ReleaseChangelogListProps {
  releases: readonly GitHubReleaseItem[]
  now: number
  canWrite: boolean
  syncing: boolean
  downloadingVersion: string | null
  expandedTags: Record<string, boolean>
  onToggleTag: (tagName: string, nextExpanded: boolean) => void
  onSyncVersion: (version: string) => void
}

/** GitHub Releases 更新日志与按版本拉取制品列表。 */
export function ReleaseChangelogList({
  releases,
  now,
  canWrite,
  syncing,
  downloadingVersion,
  expandedTags,
  onToggleTag,
  onSyncVersion,
}: ReleaseChangelogListProps): ReactNode {
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', marginTop: 20 }}>
        <b style={{ flex: 1 }}>更新日志（GitHub Releases）</b>
      </div>
      <div className="grp">
        {releases.length === 0 ? (
          <div className="gi">
            <div className="l">
              暂无同步到的发布记录
              <small>点击上方「检查更新」拉取 GitHub Releases 与更新日志。</small>
            </div>
          </div>
        ) : (
          releases.map((release, index) => {
            const expanded = expandedTags[release.tagName] ?? index === 0
            const hasUndownloaded = release.assets.some(item => !item.downloaded)
            return (
              <div className="rel-changelog" key={release.tagName}>
                <div className="rel-changelog-head">
                  <b>{release.name || release.tagName}</b>
                  {release.prerelease ? <span className="rel-badge">预发布</span> : null}
                  <span className="muted small">
                    {relativeTime(release.publishedAt, now)}发布 · {releaseAssetsSummary(release)}
                  </span>
                  <a
                    href={release.htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="small"
                    style={{ marginLeft: 'auto' }}
                  >
                    GitHub ↗
                  </a>
                  {hasUndownloaded ? (
                    <Button
                      size="sm"
                      loading={downloadingVersion === release.version}
                      disabled={!canWrite || syncing}
                      onClick={() => onSyncVersion(release.version)}
                    >
                      拉取制品
                    </Button>
                  ) : null}
                  <Button size="sm" onClick={() => onToggleTag(release.tagName, !expanded)}>
                    {expanded ? '收起日志' : '查看日志'}
                  </Button>
                </div>
                {expanded ? <ReleaseChangelogBody body={release.body} /> : null}
              </div>
            )
          })
        )}
      </div>
    </>
  )
}
