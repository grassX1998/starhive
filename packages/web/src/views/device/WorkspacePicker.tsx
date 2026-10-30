/**
 * Remote workspace directory picker (oracle-plan §9.2, DESIGN-v2 §目录).
 *
 * Direct-child listing only (no recursive search), `~`/home/parent shortcuts,
 * repo markers, recent ≤5 entries and an explicit confirm. Typing or browsing
 * never changes the current workspace; only `workspaces/select` does.
 *
 * @module @starhive/web/views/device/WorkspacePicker
 */
import { useCallback, useEffect, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type {
  DeviceV2View,
  FsListView,
  WorkspaceRootsView,
  WorkspaceSelectView,
  WorkspaceView,
} from '../../api/types'
import { describeError, errorCodeOf } from './common'
import { Modal } from './Modal'

export interface WorkspacePickerProps {
  readonly api: StarhiveApi
  readonly device: DeviceV2View
  readonly current: WorkspaceView | null
  readonly onClose: () => void
  readonly onSelect: (result: WorkspaceSelectView) => void
}

export function WorkspacePicker({ api, device, current, onClose, onSelect }: WorkspacePickerProps) {
  const [roots, setRoots] = useState<WorkspaceRootsView | null>(null)
  const [recent, setRecent] = useState<readonly WorkspaceView[]>([])
  const [path, setPath] = useState(current?.displayPath ?? '')
  const [listing, setListing] = useState<FsListView | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selecting, setSelecting] = useState(false)

  const load = useCallback(
    async (target: string, hidden = showHidden) => {
      setLoading(true)
      setError(null)
      try {
        const result = await api.fsList({
          deviceId: device.id,
          path: target,
          showHidden: hidden,
          limit: 100,
        })
        setListing(result)
        setPath(result.canonicalPath)
      } catch (caught) {
        setError(describeError(caught))
      } finally {
        setLoading(false)
      }
    },
    [api, device.id, showHidden],
  )

  useEffect(() => {
    let cancelled = false
    const bootstrap = async (): Promise<void> => {
      setLoading(true)
      try {
        const [rootView, workspaceView] = await Promise.all([
          api.workspacesRoots(device.id),
          api.workspacesList(device.id),
        ])
        if (cancelled) return
        setRoots(rootView)
        setRecent(workspaceView.workspaces)
        const initial =
          current?.canonicalPath ??
          rootView.home ??
          rootView.roots[0]?.path ??
          '~'
        await load(initial)
      } catch (caught) {
        if (!cancelled) setError(describeError(caught))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void bootstrap()
    return () => {
      cancelled = true
    }
    // Bootstrap runs once per dialog; later listing calls go through `load`.
  }, [api, device.id])

  const confirm = async (target = path): Promise<void> => {
    if (target.trim().length === 0) return
    setSelecting(true)
    setError(null)
    try {
      const result = await api.workspacesSelect(device.id, target.trim())
      onSelect(result)
    } catch (caught) {
      setError(describeError(caught))
      setSelecting(false)
    }
  }

  const parent = listing?.parentPath ?? null
  const home = roots?.home ?? null

  return (
    <Modal
      title={`选择远端工作目录 · ${device.name}`}
      onClose={onClose}
      testId="workspace"
      wide
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-workspace-confirm
            disabled={selecting || listing === null}
            onClick={() => void confirm()}
          >
            {selecting ? '确认中…' : '使用该目录'}
          </button>
        </>
      }
    >
      <form
        className="sh-device-path-form"
        onSubmit={(event) => {
          event.preventDefault()
          void load(path.trim())
        }}
      >
        <label className="sh-field">
          <span>远端路径（绝对路径或 ~/）</span>
          <input
            data-device-workspace-path
            value={path}
            spellCheck={false}
            placeholder="/home/user/project"
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        <button type="submit" className="sh-button" disabled={loading}>
          前往
        </button>
        <button
          type="button"
          className="sh-button"
          data-device-workspace-home
          disabled={home === null}
          onClick={() => {
            if (home !== null) void load(home)
          }}
        >
          home
        </button>
        <button
          type="button"
          className="sh-button"
          data-device-workspace-parent
          disabled={parent === null}
          onClick={() => {
            if (parent !== null) void load(parent)
          }}
        >
          上级
        </button>
      </form>

      {roots !== null && roots.roots.length > 0 ? (
        <div className="sh-device-roots">
          <span className="sh-device-caption">允许的根</span>
          {roots.roots.map((root) => (
            <button
              key={root.rootId}
              type="button"
              className="sh-link"
              onClick={() => void load(root.path)}
            >
              {root.path}
            </button>
          ))}
        </div>
      ) : null}

      <div className="sh-device-dir-grid">
        <div>
          <div className="sh-device-dir-head">
            <span className="sh-device-caption">目录 · {listing?.canonicalPath ?? '—'}</span>
            <label className="sh-device-hidden-toggle">
              <input
                type="checkbox"
                data-device-workspace-hidden
                checked={showHidden}
                onChange={(event) => {
                  const next = event.target.checked
                  setShowHidden(next)
                  void load(path, next)
                }}
              />
              隐藏目录
            </label>
          </div>
          <div className="sh-device-dir-list" role="list" aria-label="直接子目录">
            {loading ? <p className="sh-device-empty-line">加载中…</p> : null}
            {!loading && listing !== null && listing.entries.length === 0 ? (
              <p className="sh-device-empty-line">没有子目录</p>
            ) : null}
            {listing?.entries.map((entry) => (
              <button
                key={entry.canonicalPath}
                type="button"
                role="listitem"
                className="sh-device-dir-row"
                data-device-dir-entry={entry.name}
                onClick={() => void load(entry.canonicalPath)}
              >
                <span>
                  {entry.name}
                  {entry.isSymlink ? ' ↗' : ''}
                </span>
                {entry.isGitRepository ? <span className="sh-badge">git</span> : null}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className="sh-device-caption">最近使用（最多 5 项）</span>
          <div className="sh-device-recent">
            {recent.length === 0 ? <p className="sh-device-empty-line">暂无最近目录</p> : null}
            {recent.map((workspace) => (
              <button
                key={workspace.id}
                type="button"
                className="sh-device-recent-row"
                data-device-recent={workspace.canonicalPath}
                disabled={selecting}
                onClick={() => void confirm(workspace.canonicalPath)}
              >
                <span className="sh-device-mono">{workspace.canonicalPath}</span>
                {current?.id === workspace.id ? <span className="sh-badge">当前</span> : null}
              </button>
            ))}
          </div>
        </div>
      </div>

      {listing !== null ? (
        <p className="sh-device-chosen" data-device-workspace-chosen>
          将选择：<span className="sh-device-mono">{listing.canonicalPath}</span>
        </p>
      ) : null}
      {error !== null ? (
        <p className="sh-device-error" data-device-workspace-error data-device-error-code={errorCodeOf(error)}>
          {error}
        </p>
      ) : null}
      <p className="sh-device-note">
        浏览与输入不会改变当前工作区；确认后才切换。后端会做 realpath 与允许根校验。
      </p>
    </Modal>
  )
}
