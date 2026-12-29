import {
  BOT_IDEA_MAX_ATTACHMENTS,
  type BotDefinition,
  type BotIdeaItem,
  type BotIdeaPriority,
  type DeviceSummary,
  type Project,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { formatIdeaErrorMessage } from '../components/bot/display/useBotIdeas'
import {
  createIdeaImageBridge,
  defaultTitleForIdeaImages,
  useIdeaImageDraft,
} from '../components/bot/display/useIdeaImages'
import { FileAttachmentCard } from '../components/chat/FileAttachmentCard'
import type { UiConnection } from '../conn/UiConnection'
import { basename } from '../copy'
import { getClientBridge } from '../lib/clientBridge'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileQuickIdeaSheetProps {
  open: boolean
  defaultBotId?: string
  bots: readonly BotDefinition[]
  offlineBotIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  connection: UiConnection | null
  canWrite: boolean
  onClose: () => void
  onSaved?: (botId: string, idea: BotIdeaItem) => void
  onPromoted?: (botId: string, idea: BotIdeaItem) => void
  onToast: (message: string) => void
}

/**
 * 全局「随手记 Idea」底部抽屉（接入 `MobileBackStackProvider`）：
 * - 支持标题/备注、优先级（P0/P1/P2）、目标 Bot 与关联项目选择；
 * - 支持拍照/相册图片附件（对接 Stage 1 `onShowFileChooser` + `createIdeaImageBridge`）；
 * - 支持「保存 Idea」或「保存并一键转调研」。
 */
export function MobileQuickIdeaSheet(props: MobileQuickIdeaSheetProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const availableBots = useMemo(
    () => props.bots.filter(b => b.archived !== true),
    [props.bots],
  )
  const [selectedBotId, setSelectedBotId] = useState('')
  const [selectedProjectKey, setSelectedProjectKey] = useState('')
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [priority, setPriority] = useState<BotIdeaPriority>('p1')
  const [submitting, setSubmitting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const activeBotId = availableBots.some(b => b.id === selectedBotId)
    ? selectedBotId
    : (props.defaultBotId && availableBots.some(b => b.id === props.defaultBotId)
        ? props.defaultBotId
        : (availableBots[0]?.id ?? ''))

  const activeBot = availableBots.find(b => b.id === activeBotId)
  const hostDevice = props.devices.find(d => d.deviceId === activeBot?.hostDeviceId)
  const botOffline = activeBot === undefined || props.offlineBotIds.has(activeBot.id)

  useEffect(() => {
    if (props.open) {
      if (props.defaultBotId && availableBots.some(b => b.id === props.defaultBotId)) {
        setSelectedBotId(props.defaultBotId)
      } else if (availableBots.length > 0 && !availableBots.some(b => b.id === selectedBotId)) {
        setSelectedBotId(availableBots[0]!.id)
      }
    }
  }, [availableBots, props.defaultBotId, props.open, selectedBotId])

  const projectOptions = props.projects

  const imageBridge = useMemo(
    () =>
      activeBot !== undefined
        ? createIdeaImageBridge({
            connection: props.connection,
            hostDeviceId: activeBot.hostDeviceId,
            botId: activeBot.id,
            ...(hostDevice?.home !== undefined ? { hostHome: hostDevice.home } : {}),
            onNotice: props.onToast,
          })
        : undefined,
    [activeBot, hostDevice?.home, props.connection, props.onToast],
  )

  const draftImages = useIdeaImageDraft(imageBridge !== undefined ? { imageBridge } : {})

  const resetForm = (): void => {
    setTitle('')
    setNotes('')
    setPriority('p1')
    setSelectedProjectKey('')
    draftImages.reset()
  }

  const handleSubmit = async (andPromote: boolean): Promise<void> => {
    if (submitting || !activeBotId || !props.canWrite || botOffline) return
    if (props.connection?.bot?.ideas?.upsert === undefined) {
      props.onToast('当前连接暂不支持 Idea 写入')
      return
    }
    if (draftImages.uploading) {
      props.onToast('附件正在上传，请稍候…')
      return
    }
    const readyImages = draftImages.readyImages
    const readyAttachments = draftImages.readyAttachments
    const cleanTitle =
      title.trim() ||
      (readyImages.length > 0 || readyAttachments.length > 0
        ? defaultTitleForIdeaImages(readyImages, readyAttachments)
        : '')
    if (!cleanTitle) {
      props.onToast('请输入 Idea 标题或添加附件')
      return
    }
    const cleanNotes = notes.trim()
    const matchedProject = projectOptions.find(p => `${p.deviceId}::${p.path}` === selectedProjectKey)

    setSubmitting(true)
    try {
      const res = await props.connection.bot.ideas.upsert(activeBotId, {
        title: cleanTitle,
        priority,
        ...(cleanNotes !== '' ? { notes: cleanNotes } : {}),
        ...(matchedProject !== undefined
          ? { deviceId: matchedProject.deviceId, projectPath: matchedProject.path }
          : {}),
        ...(readyImages.length > 0 ? { images: readyImages } : {}),
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      })
      bridge.haptic('success')
      props.onSaved?.(activeBotId, res.idea)

      if (andPromote && typeof props.connection.bot.ideas.promoteToTask === 'function') {
        const promoted = await props.connection.bot.ideas.promoteToTask(activeBotId, res.idea.id)
        props.onToast(
          promoted.accepted ? '已保存并派发只读调研 Task…' : '已保存 Idea',
        )
        props.onPromoted?.(activeBotId, promoted.idea)
      } else {
        props.onToast('已保存到随手记 Idea')
      }

      resetForm()
      props.onClose()
    } catch (err) {
      props.onToast(`保存 Idea 失败：${formatIdeaErrorMessage(err)}`)
    } finally {
      setSubmitting(false)
    }
  }

  const canSubmit =
    props.canWrite &&
    !botOffline &&
    !submitting &&
    !draftImages.uploading &&
    (title.trim() !== '' ||
      draftImages.readyImages.length > 0 ||
      draftImages.readyAttachments.length > 0)

  return (
    <MobileBottomSheet open={props.open} title="💡 随手记 Idea" onClose={props.onClose}>
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        data-testid="mobile-quick-idea-sheet"
      >
        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            目标场景助手
          </span>
          <select
            aria-label="选择目标 Bot"
            data-testid="mobile-idea-bot-select"
            value={activeBotId}
            onChange={e => {
              setSelectedBotId(e.target.value)
              setSelectedProjectKey('')
            }}
            style={{ width: '100%', minHeight: 40 }}
          >
            {availableBots.map(b => (
              <option key={b.id} value={b.id}>
                {b.name}
                {props.offlineBotIds.has(b.id) ? '（离线）' : ''}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            关联项目（可选）
          </span>
          <select
            aria-label="选择关联项目"
            data-testid="mobile-idea-project-select"
            value={selectedProjectKey}
            onChange={e => setSelectedProjectKey(e.target.value)}
            style={{ width: '100%', minHeight: 40 }}
          >
            <option value="">不限定项目</option>
            {projectOptions.map(p => (
              <option key={`${p.deviceId}::${p.path}`} value={`${p.deviceId}::${p.path}`}>
                {basename(p.path)} ({p.path})
              </option>
            ))}
          </select>
        </label>

        <div>
          <span className="small muted" style={{ display: 'block', marginBottom: 6 }}>
            优先级
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            {(['p0', 'p1', 'p2'] as const).map(level => (
              <button
                key={level}
                type="button"
                className={`m-chip${priority === level ? ' active' : ''}`}
                data-testid={`mobile-idea-priority-${level}`}
                onClick={() => setPriority(level)}
              >
                {level.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            想法标题
          </span>
          <input
            type="text"
            aria-label="Idea 标题"
            data-testid="mobile-idea-title-input"
            placeholder="记下灵感、待调研问题或需求要点…"
            value={title}
            onChange={e => setTitle(e.target.value)}
            style={{ width: '100%', minHeight: 40 }}
          />
        </label>

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            补充备注（可选）
          </span>
          <textarea
            rows={3}
            aria-label="Idea 备注"
            data-testid="mobile-idea-notes-input"
            placeholder="背景信息、复现步骤或期望方向…"
            value={notes}
            onChange={e => setNotes(e.target.value)}
            style={{ width: '100%' }}
          />
        </label>

        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <span className="small muted">
              文件 / 图片附件 ({draftImages.items.length}/{BOT_IDEA_MAX_ATTACHMENTS})
            </span>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              data-testid="mobile-idea-image-input"
              onChange={e => {
                const files = Array.from(e.target.files ?? [])
                if (files.length > 0) draftImages.addFiles(files)
                e.target.value = ''
              }}
            />
            <Button
              size="sm"
              data-testid="mobile-idea-add-image-btn"
              disabled={!props.canWrite || botOffline || imageBridge === undefined}
              onClick={() => fileInputRef.current?.click()}
            >
              📎 添加文件 / 图片
            </Button>
          </div>
          {draftImages.notice ? (
            <div className="small muted" style={{ marginBottom: 6 }}>
              {draftImages.notice}
            </div>
          ) : null}
          {draftImages.items.length > 0 ? (
            <div className="m-attach-strip" data-testid="mobile-idea-attach-strip">
              {draftImages.items.map(img =>
                img.kind === 'attachment' ? (
                  <FileAttachmentCard
                    key={img.id}
                    name={img.name}
                    {...(img.attachment?.path !== undefined ? { path: img.attachment.path } : {})}
                    {...(img.sizeBytes !== undefined ? { sizeBytes: img.sizeBytes } : {})}
                    {...(img.mimeType !== undefined ? { mimeType: img.mimeType } : {})}
                    status={img.status}
                    {...(img.progress !== undefined ? { progress: img.progress } : {})}
                    {...(img.error !== undefined ? { error: img.error } : {})}
                    compact
                    onRemove={() => draftImages.remove(img.id)}
                  />
                ) : (
                  <div key={img.id} className="m-attach-chip">
                    <span>{img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}</span>
                    <span className="m-attach-name">{img.name}</span>
                    <button
                      type="button"
                      aria-label="移除图片"
                      onClick={() => draftImages.remove(img.id)}
                    >
                      ×
                    </button>
                  </div>
                ),
              )}
            </div>
          ) : null}
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          <Button
            style={{ flex: 1, minHeight: 44 }}
            data-testid="mobile-idea-save-btn"
            loading={submitting}
            disabled={!canSubmit}
            onClick={() => void handleSubmit(false)}
          >
            保存 Idea
          </Button>
          <Button
            variant="primary"
            style={{ flex: 1, minHeight: 44 }}
            data-testid="mobile-idea-save-promote-btn"
            loading={submitting}
            disabled={!canSubmit}
            onClick={() => void handleSubmit(true)}
          >
            🚀 保存并转调研
          </Button>
        </div>
      </div>
    </MobileBottomSheet>
  )
}
