import { useRef, useState, type ChangeEvent, type ReactNode } from 'react'

import { APPEARANCE_UI } from '../copy'
import {
  useActiveTheme,
  useIconTheme,
  useSchemePref,
  useThemeList,
  useThemeSelection,
} from '../hooks/useScheme'
import { Icon } from '../icons'
import {
  exportCurrentThemeJson,
  importThemeJson,
  removeCustomTheme,
  setIconTheme,
  setSchemePref,
  setThemeForScheme,
} from '../state/appearance'
import type { IconThemeId, SchemePref } from '../state/persistence'
import type { StarhiveTheme, ThemeAppearance } from '../theme'
import { Button, Chip, IconButton, SegmentedControl } from '../ui'
import {
  CometTaskGlyph,
  PlanetProjectGlyph,
  StarDeviceGlyph,
  StarhiveBrandMark,
} from './CelestialIcons'
import styles from './SettingsThemeSection.module.css'

const ICON_THEME_OPTIONS: ReadonlyArray<{
  id: IconThemeId
  name: string
  desc: string
}> = [
  {
    id: 'orbital',
    name: APPEARANCE_UI.iconThemeOrbital,
    desc: APPEARANCE_UI.iconThemeOrbitalDesc,
  },
  {
    id: 'luminous',
    name: APPEARANCE_UI.iconThemeLuminous,
    desc: APPEARANCE_UI.iconThemeLuminousDesc,
  },
]

const SCHEME_OPTIONS: Array<{ value: SchemePref; label: string }> = [
  { value: 'light', label: APPEARANCE_UI.light },
  { value: 'dark', label: APPEARANCE_UI.dark },
  { value: 'system', label: APPEARANCE_UI.system },
]

function ThemeGroupSelector({
  appearance,
  selectedId,
  themes,
  onSelect,
  onDelete,
}: {
  appearance: ThemeAppearance
  selectedId: string
  themes: readonly StarhiveTheme[]
  onSelect: (id: string) => void
  onDelete: (id: string) => void
}): ReactNode {
  const groupLabel =
    appearance === 'dark' ? APPEARANCE_UI.darkTheme : APPEARANCE_UI.lightTheme
  const list = themes.filter(theme => theme.meta.appearance === appearance)

  return (
    <div className="chips" role="group" aria-label={groupLabel}>
      {list.map(theme => {
        const active = selectedId === theme.meta.id
        const isCustom = theme.meta.builtin !== true
        return (
          <span key={theme.meta.id} className={styles.themeItemWrap}>
            <Chip
              selected={active}
              title={theme.meta.description ?? theme.meta.name}
              onClick={() => onSelect(theme.meta.id)}
            >
              <span className={styles.themeSwatch} aria-hidden="true">
                <span
                  className={styles.swatchDot}
                  style={{ background: theme.palette.surface.bg }}
                />
                <span
                  className={styles.swatchDot}
                  style={{ background: theme.palette.surface.card }}
                />
                <span
                  className={styles.swatchDot}
                  style={{ background: theme.palette.interaction.pri }}
                />
              </span>
              <span>{theme.meta.name}</span>
              {isCustom ? <span className={styles.themeTag}>{APPEARANCE_UI.customBadge}</span> : null}
            </Chip>
            {isCustom ? (
              <IconButton
                size="sm"
                label={APPEARANCE_UI.deleteTheme(theme.meta.name)}
                className={styles.themeDel}
                onClick={() => onDelete(theme.meta.id)}
              >
                <Icon name="x" />
              </IconButton>
            ) : null}
          </span>
        )
      })}
    </div>
  )
}

function downloadJsonFile(filename: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 设置「通用 → 外观与主题插件」分区：明暗档位、浅/深主题选择、图标主题与 JSON 导入导出。 */
export function SettingsThemeSection(): ReactNode {
  const schemePref = useSchemePref()
  const iconTheme = useIconTheme()
  const activeTheme = useActiveTheme()
  const selection = useThemeSelection()
  const themes = useThemeList()

  const [importOpen, setImportOpen] = useState(false)
  const [jsonText, setJsonText] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [statusMessage, setStatusMessage] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleExport = (): void => {
    const content = exportCurrentThemeJson()
    downloadJsonFile(`${activeTheme.meta.id}.starhive-theme.json`, content)
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(content).catch(() => undefined)
    }
    setErrors([])
    setStatusMessage(APPEARANCE_UI.exportedHint(activeTheme.meta.name))
  }

  const handleImportSubmit = (): void => {
    const result = importThemeJson(jsonText)
    if (!result.ok) {
      setErrors(result.errors)
      setStatusMessage('')
      return
    }
    setErrors([])
    setJsonText('')
    setImportOpen(false)
    setStatusMessage(APPEARANCE_UI.importedHint(result.theme.meta.name))
  }

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    const text =
      typeof file.text === 'function' ? await file.text() : await new Response(file).text()
    setJsonText(text)
    setErrors([])
    setStatusMessage('')
  }

  return (
    <div className="grp">
      <div className="gi">
        <div className="l">
          {APPEARANCE_UI.label}
          <small>{APPEARANCE_UI.hint}</small>
        </div>
        <SegmentedControl
          variant="chips"
          label={APPEARANCE_UI.optionsLabel}
          options={SCHEME_OPTIONS}
          value={schemePref}
          onChange={setSchemePref}
        />
      </div>

      <div className={`gi ${styles.themeRow}`}>
        <div className="l">
          {APPEARANCE_UI.lightTheme}
          <small>{APPEARANCE_UI.lightThemeHint}</small>
        </div>
        <ThemeGroupSelector
          appearance="light"
          selectedId={selection.lightThemeId}
          themes={themes}
          onSelect={id => {
            setStatusMessage('')
            setThemeForScheme('light', id)
          }}
          onDelete={id => removeCustomTheme(id)}
        />
      </div>

      <div className={`gi ${styles.themeRow}`}>
        <div className="l">
          {APPEARANCE_UI.darkTheme}
          <small>{APPEARANCE_UI.darkThemeHint}</small>
        </div>
        <ThemeGroupSelector
          appearance="dark"
          selectedId={selection.darkThemeId}
          themes={themes}
          onSelect={id => {
            setStatusMessage('')
            setThemeForScheme('dark', id)
          }}
          onDelete={id => removeCustomTheme(id)}
        />
      </div>

      <div className={`gi ${styles.iconThemeRow}`}>
        <div className="l">
          {APPEARANCE_UI.iconTheme}
          <small>{APPEARANCE_UI.iconThemeHint}</small>
        </div>
        <div
          className={styles.iconThemeGrid}
          role="group"
          aria-label={APPEARANCE_UI.iconThemesLabel}
        >
          {ICON_THEME_OPTIONS.map(option => {
            const active = iconTheme === option.id
            return (
              <button
                key={option.id}
                type="button"
                className={`${styles.iconThemeCard}${active ? ` ${styles.iconThemeCardOn}` : ''}`}
                aria-pressed={active}
                onClick={() => setIconTheme(option.id)}
              >
                <span className={styles.iconThemePreview} aria-hidden="true">
                  <StarhiveBrandMark size="sm" theme={option.id} />
                  <StarDeviceGlyph theme={option.id} />
                  <PlanetProjectGlyph theme={option.id} />
                  <CometTaskGlyph
                    theme={option.id}
                    className={option.id === 'orbital' ? styles.orbitalCometPreview : undefined}
                  />
                </span>
                <span className={styles.iconThemeMeta}>
                  <span className={styles.iconThemeName}>{option.name}</span>
                  <span className={styles.iconThemeDesc}>{option.desc}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      <div className={`gi ${styles.pluginRow}`}>
        <div className="l">
          {APPEARANCE_UI.pluginTitle}
          <small>{APPEARANCE_UI.pluginHint}</small>
        </div>
        <div className={styles.pluginActions}>
          <Button size="sm" onClick={handleExport}>
            <Icon name="copy" />
            {APPEARANCE_UI.exportJson}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setImportOpen(open => !open)
              setErrors([])
            }}
          >
            <Icon name="upload" />
            {importOpen ? APPEARANCE_UI.importCancel : APPEARANCE_UI.importJson}
          </Button>
          {statusMessage === '' ? null : (
            <span className={styles.statusMsg} role="status">
              {statusMessage}
            </span>
          )}
        </div>

        {importOpen ? (
          <div className={styles.importBox}>
            <textarea
              className={styles.importArea}
              value={jsonText}
              aria-label={APPEARANCE_UI.importLabel}
              placeholder={APPEARANCE_UI.importPlaceholder}
              onChange={event => setJsonText(event.target.value)}
            />
            {errors.length > 0 ? (
              <ul className={styles.errorList} role="alert">
                {errors.map(error => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            ) : null}
            <div className={styles.importBar}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className={styles.fileInput}
                aria-label={APPEARANCE_UI.importFile}
                onChange={event => void handleFileChange(event)}
              />
              <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                {APPEARANCE_UI.importFile}
              </Button>
              <span className="grow" />
              <Button
                size="sm"
                onClick={() => {
                  setImportOpen(false)
                  setErrors([])
                }}
              >
                {APPEARANCE_UI.importCancel}
              </Button>
              <Button size="sm" variant="primary" onClick={handleImportSubmit}>
                {APPEARANCE_UI.importApply}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
