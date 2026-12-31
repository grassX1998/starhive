import type {
  AgentConfig,
  AgentConfigImportSelection,
  DeviceSummary,
  ImportScan,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import type { AgentConfigApi } from './agentApi'
import { textValue } from '../../state/agent'

export interface ImportWizardProps {
  api: AgentConfigApi
  devices: DeviceSummary[]
  config: AgentConfig
  expectedRev: number
  canWrite: boolean
  /** 从 EmptyState 一键导入检测到缺密钥时，直接预填扫描结果并停留在第 3 步补填密钥。 */
  initialStep?: number
  initialScan?: ImportScan
  initialSourceId?: string
  onClose: () => void
  onImported: (options: { focus: 'providers' }) => void
  onToast: (message: string) => void
}

interface ScanRow {
  key: string
  label: string
  sub?: string
  tag?: string
  existing: boolean
}

interface ScanGroup {
  title: string
  rows: ScanRow[]
}

function buildGroups(scan: ImportScan, config: AgentConfig): ScanGroup[] {
  const groups: ScanGroup[] = []
  if (scan.model !== undefined) {
    groups.push({
      title: AGENT_UI.sections.providers,
      rows: [
        {
          key: 'model',
          label:
            scan.model.name === undefined
              ? AGENT_UI.sections.providers
              : `${scan.model.name}${scan.model.baseUrl === undefined ? '' : ` · ${scan.model.baseUrl.replace(/^https?:\/\//, '')}`}`,
          tag: scan.model.needsSecret ? AGENT_UI.wizard.modelKeyNeeded : undefined,
          existing: (config.providers?.length ?? 0) > 0,
        },
      ],
    })
  }
  if (scan.instructions !== undefined) {
    groups.push({
      title: AGENT_UI.sections.instructions,
      rows: [
        {
          key: 'instructions',
          label: `全局指令 · ${AGENT_UI.common.charCount(textValue(scan.instructions.text).length)}`,
          existing: textValue(config.instructions.text) !== '',
        },
      ],
    })
  }
  if (scan.skills.length > 0) {
    groups.push({
      title: AGENT_UI.sections.skills,
      rows: scan.skills.map(skill => ({
        key: `skill:${skill.id}`,
        label: skill.name,
        sub:
          skill.description +
          (skill.files.length > 0
            ? ` · ${skill.files.length} 个附件`
            : ''),
        existing: config.skills.some(item => item.id === skill.id),
      })),
    })
  }
  if (scan.agents.length > 0) {
    groups.push({
      title: AGENT_UI.sections.agents,
      rows: scan.agents.map(agent => ({
        key: `agent:${agent.id}`,
        label: agent.name,
        sub: agent.description,
        tag: agent.tools !== 'all' ? AGENT_UI.wizard.codexConfirmTag : undefined,
        existing: false,
      })),
    })
  }
  if (scan.mcp.length > 0) {
    groups.push({
      title: AGENT_UI.sections.mcp,
      rows: scan.mcp.map(server => ({
        key: `mcp:${server.id}`,
        label: server.name,
        sub:
          server.transport.type === 'stdio'
            ? AGENT_UI.mcp.localTag
            : AGENT_UI.mcp.remoteTag,
        existing: config.mcp.some(item => item.id === server.id),
      })),
    })
  }
  return groups
}

interface SecretPrompt {
  id: string
  label: string
  hint: string
}

function secretPrompts(scan: ImportScan, config: AgentConfig): SecretPrompt[] {
  const prompts: SecretPrompt[] = []
  const modelSecretId = config.providers?.[0]?.keySecret.secretId ?? 'model.key'
  if (scan.model?.needsSecret === true) {
    prompts.push({
      id: modelSecretId,
      label: AGENT_UI.wizard.modelKey,
      hint: AGENT_UI.wizard.modelKeyHint,
    })
  }
  for (const server of scan.mcp) {
    if (server.transport.type === 'stdio') continue
    for (const header of server.transport.headers ?? []) {
      if (!('needsSecret' in header.value)) continue
      prompts.push({
        id: `mcp.${server.id}.${header.key}`,
        label: AGENT_UI.wizard.mcpToken(server.name),
        hint: `${header.key} · ${AGENT_UI.wizard.mcpTokenHint}`,
      })
    }
  }
  return prompts
}

function defaultPickForScan(scan: ImportScan, config: AgentConfig, selectAll: boolean): Record<string, boolean> {
  const next: Record<string, boolean> = {}
  for (const group of buildGroups(scan, config)) {
    for (const row of group.rows) next[row.key] = selectAll ? true : !row.existing
  }
  return next
}

export function ImportWizard(props: ImportWizardProps): ReactNode {
  const online = useMemo(
    () => props.devices.filter(device => device.status === 'online'),
    [props.devices],
  )
  const [step, setStep] = useState(() => (props.initialScan !== undefined ? (props.initialStep ?? 3) : 1))
  const [sourceId, setSourceId] = useState<string | undefined>(
    () => props.initialSourceId ?? online[0]?.deviceId,
  )
  const [scanning, setScanning] = useState(false)
  const [scan, setScan] = useState<ImportScan | undefined>(props.initialScan)
  const [empty, setEmpty] = useState(false)
  const [pick, setPick] = useState<Record<string, boolean>>(() =>
    props.initialScan !== undefined ? defaultPickForScan(props.initialScan, props.config, true) : {},
  )
  const [secretValues, setSecretValues] = useState<Record<string, string>>({})
  const [secretDraft, setSecretDraft] = useState<Record<string, string>>({})
  const [target, setTarget] = useState<'global' | string>('global')
  const [applying, setApplying] = useState(false)

  const groups = useMemo(
    () => (scan === undefined ? [] : buildGroups(scan, props.config)),
    [scan, props.config],
  )
  const prompts = useMemo(
    () => (scan === undefined ? [] : secretPrompts(scan, props.config)),
    [scan, props.config],
  )

  useEffect(() => {
    if (sourceId !== undefined && online.some(device => device.deviceId === sourceId)) return
    setSourceId(online[0]?.deviceId)
  }, [online, sourceId])

  const sourceHost =
    props.devices.find(device => device.deviceId === sourceId)?.hostname ?? ''

  const rowList = groups.flatMap(group => group.rows)
  const pickedCount = rowList.filter(row => pick[row.key] === true).length

  const startScan = async (): Promise<void> => {
    if (sourceId === undefined) return
    setScanning(true)
    try {
      const response = await props.api.scanAgentConfigImport({ deviceId: sourceId })
      setScan(response)
      setStep(2)
      const next: Record<string, boolean> = {}
      for (const group of buildGroups(response, props.config)) {
        for (const row of group.rows) next[row.key] = !row.existing
      }
      setPick(next)
      setEmpty(buildGroups(response, props.config).every(group => group.rows.length === 0))
    } catch {
      props.onToast(AGENT_UI.wizard.scanFailed)
    } finally {
      setScanning(false)
    }
  }

  const selection = (): AgentConfigImportSelection => {
    const result: AgentConfigImportSelection = {}
    if (pick.model === true) result.model = true
    if (pick.instructions === true) result.instructions = true
    if (scan !== undefined) {
      const skills = scan.skills.filter(skill => pick[`skill:${skill.id}`] === true)
      const mcp = scan.mcp.filter(server => pick[`mcp:${server.id}`] === true)
      const agents = scan.agents.filter(agent => pick[`agent:${agent.id}`] === true)
      if (skills.length > 0) result.skills = skills.map(skill => ({ id: skill.id, overwrite: true }))
      if (mcp.length > 0) result.mcp = mcp.map(server => ({ id: server.id, overwrite: true }))
      if (agents.length > 0) result.agents = agents.map(agent => ({ id: agent.id, overwrite: true }))
    }
    return result
  }

  const finish = async (): Promise<void> => {
    if (scan === undefined || !props.canWrite) return
    setApplying(true)
    try {
      await props.api.applyAgentConfigImport({
        scanId: scan.scanId,
        selection: selection(),
        scope: target === 'global' ? 'global' : { deviceId: target },
        expectedRev: props.expectedRev,
      })
      for (const [secretId, value] of Object.entries(secretValues)) {
        if (value === '') continue
        try {
          await props.api.putAgentConfigSecret(secretId, value)
        } catch {
          // 密钥提交失败不阻断导入；用户可在对应页面重新填写。
        }
      }
      props.onToast(
        AGENT_UI.wizard.imported(
          pickedCount,
          target === 'global'
            ? AGENT_UI.wizard.importedGlobalTarget
            : AGENT_UI.wizard.importedDeviceTarget(sourceHost),
        ),
      )
      props.onClose()
      props.onImported({ focus: 'providers' })
    } catch {
      props.onToast(AGENT_UI.wizard.applyFailed)
    } finally {
      setApplying(false)
    }
  }

  const steps = (
    <div className="steps">
      {AGENT_UI.wizard.steps.map((label, index) => (
        <div
          key={label}
          className={`step${index + 1 === step ? ' on' : index + 1 < step ? ' done' : ''}`}
        >
          {index + 1} {label}
        </div>
      ))}
    </div>
  )

  let body: ReactNode
  let footer: ReactNode
  if (step === 1) {
    body = (
      <>
        <p className="muted small" style={{ margin: 0 }}>
          {AGENT_UI.wizard.selectDeviceHint}
        </p>
        <div className="srcs">
          {props.devices.map(device => {
            const available = device.status === 'online'
            return (
              <button
                key={device.deviceId}
                type="button"
                className={`src${sourceId === device.deviceId ? ' on' : ''}`}
                disabled={!available}
                onClick={() => setSourceId(device.deviceId)}
              >
                <span className={`dot${available ? '' : ' off'}`} />
                <div className="l">
                  {device.hostname}
                  <small>
                    {available ? device.os : AGENT_UI.wizard.offlineCannotRead}
                  </small>
                </div>
              </button>
            )
          })}
        </div>
      </>
    )
    footer = (
      <>
        <span className="grow" />
        <button type="button" className="btn" onClick={props.onClose}>
          {AGENT_UI.wizard.cancel}
        </button>
        <button
          type="button"
          className="btn pri"
          disabled={sourceId === undefined || scanning}
          onClick={() => void startScan()}
        >
          {scanning ? <span className="spin" /> : null}
          {scanning ? AGENT_UI.wizard.reading : AGENT_UI.wizard.readConfig}
        </button>
      </>
    )
  } else if (step === 2 && empty) {
    body = (
      <div className="pempty">
        <Icon name="info" />
        <b>{AGENT_UI.wizard.emptyResult(sourceHost)}</b>
        <p className="small" style={{ margin: 0, maxWidth: 360 }}>
          {AGENT_UI.wizard.emptyResultHint}
        </p>
      </div>
    )
    footer = (
      <>
        <button type="button" className="btn" onClick={() => setStep(1)}>
          {AGENT_UI.wizard.back}
        </button>
        <span className="grow" />
        <button type="button" className="btn" onClick={props.onClose}>
          {AGENT_UI.wizard.close}
        </button>
      </>
    )
  } else if (step === 2) {
    body = (
      <>
        <p className="muted small" style={{ margin: 0 }}>
          {AGENT_UI.wizard.step2Hint(sourceHost)}
        </p>
        {groups.map(group => {
          const all = group.rows.every(row => pick[row.key] === true)
          return (
            <div className="pick" key={group.title}>
              <div className="ph">
                <input
                  type="checkbox"
                  className="cb"
                  aria-label={group.title}
                  checked={all}
                  onChange={() => {
                    const next = { ...pick }
                    for (const row of group.rows) next[row.key] = !all
                    setPick(next)
                  }}
                />
                {group.title}
                <span className="muted small" style={{ fontWeight: 400 }}>
                  {group.rows.length}
                </span>
              </div>
              {group.rows.map(row => (
                <label className="pr" key={row.key} style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    className="cb"
                    aria-label={row.label}
                    checked={pick[row.key] === true}
                    onChange={() => setPick(current => ({ ...current, [row.key]: !current[row.key] }))}
                  />
                  <span className="mono">{row.label}</span>
                  {row.sub === undefined ? null : <small>{row.sub}</small>}
                  <span className="grow" />
                  {row.tag === undefined ? null : <span className="ovtag w">{row.tag}</span>}
                  {row.existing ? (
                    <span className="ovtag w">{AGENT_UI.wizard.existingTag}</span>
                  ) : null}
                </label>
              ))}
            </div>
          )
        })}
        <div className="pick skip">
          <div className="ph">{AGENT_UI.wizard.skippedTitle}</div>
          {(scan?.plugins.length ?? 0) === 0 && (scan?.hooks.length ?? 0) === 0 ? (
            <>
              <div className="pr">
                插件<small>{AGENT_UI.wizard.skippedHint}</small>
              </div>
              <div className="pr">
                Hooks<small>{AGENT_UI.wizard.skippedHint}</small>
              </div>
            </>
          ) : (
            <>
              {scan?.plugins.map(item => (
                <div className="pr" key={`plugin-${item.name}`}>
                  {item.name}<small>{AGENT_UI.wizard.skippedHint}</small>
                </div>
              ))}
              {scan?.hooks.map(item => (
                <div className="pr" key={`hook-${item.name}`}>
                  {item.name}<small>{AGENT_UI.wizard.skippedHint}</small>
                </div>
              ))}
            </>
          )}
        </div>
      </>
    )
    footer = (
      <>
        <button type="button" className="btn" onClick={() => setStep(1)}>
          {AGENT_UI.wizard.back}
        </button>
        <span className="grow" />
        <span className="muted small">{AGENT_UI.wizard.selected(pickedCount)}</span>
        <button
          type="button"
          className="btn pri"
          disabled={pickedCount === 0}
          onClick={() => setStep(3)}
        >
          {AGENT_UI.wizard.next}
        </button>
      </>
    )
  } else if (step === 3) {
    body = (
      <>
        <p className="muted small" style={{ margin: 0 }}>
          {AGENT_UI.wizard.keyStepHint}
        </p>
        {prompts.length === 0 ? (
          <p className="small">{AGENT_UI.wizard.noSecretNeeded}</p>
        ) : (
          <div className="grp">
            {prompts.map(prompt => {
              const saved = (secretValues[prompt.id] ?? '') !== ''
              return (
                <div className="gi" key={prompt.id}>
                  <div className="l">
                    {prompt.label}
                    <small>{prompt.hint}</small>
                  </div>
                  {saved ? (
                    <>
                      <span className="state ok">
                        <Icon name="check" />
                        {AGENT_UI.wizard.filled}
                      </span>
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => {
                          setSecretValues(current => ({ ...current, [prompt.id]: '' }))
                          setSecretDraft(current => ({ ...current, [prompt.id]: '' }))
                        }}
                      >
                        {AGENT_UI.wizard.refill}
                      </button>
                    </>
                  ) : (
                    <>
                      <input
                        className="inp"
                        type="password"
                        autoComplete="off"
                        style={{ width: 220 }}
                        aria-label={prompt.label}
                        placeholder={AGENT_UI.wizard.pasteSecret}
                        value={secretDraft[prompt.id] ?? ''}
                        onChange={event =>
                          setSecretDraft(current => ({ ...current, [prompt.id]: event.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          const value = (secretDraft[prompt.id] ?? '').trim()
                          if (value === '') {
                            props.onToast(AGENT_UI.wizard.valueRequired)
                            return
                          }
                          setSecretValues(current => ({ ...current, [prompt.id]: value }))
                        }}
                      >
                        {AGENT_UI.wizard.saveSecret}
                      </button>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </>
    )
    footer = (
      <>
        <button type="button" className="btn" onClick={() => setStep(2)}>
          {AGENT_UI.wizard.back}
        </button>
        <span className="grow" />
        <button type="button" className="btn pri" onClick={() => setStep(4)}>
          {prompts.some(prompt => (secretValues[prompt.id] ?? '') === '')
            ? AGENT_UI.wizard.later
            : AGENT_UI.wizard.next}
        </button>
      </>
    )
  } else {
    const askNames =
      scan?.agents
        .filter(agent => agent.tools !== 'all' && pick[`agent:${agent.id}`] === true)
        .map(agent => agent.name) ?? []
    const countOf = (title: string): number =>
      groups.find(group => group.title === title)?.rows.filter(row => pick[row.key] === true).length ?? 0
    body = (
      <>
        <div className="sect" style={{ marginTop: 4 }}>
          {AGENT_UI.wizard.targetTitle}
          <span className="grow" />
        </div>
        <div className="srcs" style={{ marginTop: 0 }}>
          <button
            type="button"
            className={`src${target === 'global' ? ' on' : ''}`}
            onClick={() => setTarget('global')}
          >
            <Icon name="server" />
            <div className="l">
              {AGENT_UI.wizard.targetGlobal}
              <small>{AGENT_UI.wizard.targetGlobalHint}</small>
            </div>
          </button>
          <button
            type="button"
            className={`src${target !== 'global' ? ' on' : ''}`}
            disabled={sourceId === undefined}
            onClick={() => setTarget(sourceId ?? 'global')}
          >
            <span className="dot" />
            <div className="l">
              {AGENT_UI.wizard.targetDevice(sourceHost)}
              <small>{AGENT_UI.wizard.targetDeviceHint}</small>
            </div>
          </button>
        </div>
        <div className="sect">
          {AGENT_UI.wizard.willImport}
          <span className="grow" />
        </div>
        <div className="chips">
          {(
            [
              [AGENT_UI.sections.providers, countOf(AGENT_UI.sections.providers)],
              [AGENT_UI.sections.instructions, countOf(AGENT_UI.sections.instructions)],
              [AGENT_UI.sections.skills, countOf(AGENT_UI.sections.skills)],
              [AGENT_UI.sections.agents, countOf(AGENT_UI.sections.agents)],
              [AGENT_UI.sections.mcp, countOf(AGENT_UI.sections.mcp)],
            ] as Array<[string, number]>
          ).map(([label, count]) =>
            count === 0 ? null : (
              <span className="chip" key={label}>
                {label} {count}
              </span>
            ),
          )}
        </div>
        {askNames.length > 0 ? (
          <div className="cc">
            <div className="h">
              <Icon name="warn" />
              {AGENT_UI.wizard.needConfirm(askNames.length)}
            </div>
            {AGENT_UI.wizard.needConfirmBody(askNames.join('、'))}
          </div>
        ) : null}
        {pick.model === true &&
        prompts.some(
          prompt =>
            prompt.id === (props.config.providers?.[0]?.keySecret.secretId ?? 'model.key') &&
            (secretValues[prompt.id] ?? '') === '',
        ) ? (
          <div className="cc">
            <div className="h">
              <Icon name="key" />
              {AGENT_UI.wizard.keyMissingTitle}
            </div>
            {AGENT_UI.wizard.keyMissingBody}
          </div>
        ) : null}
      </>
    )
    footer = (
      <>
        <button type="button" className="btn" onClick={() => setStep(3)}>
          {AGENT_UI.wizard.back}
        </button>
        <span className="grow" />
        <button
          type="button"
          className="btn pri"
          disabled={applying || !props.canWrite}
          onClick={() => void finish()}
        >
          {applying ? <span className="spin" /> : <Icon name="upload" />}
          {AGENT_UI.wizard.import}
        </button>
      </>
    )
  }

  return (
    <Modal label={AGENT_UI.wizard.title} className="acw" onClose={props.onClose}>
      <div className="dh">
        <h2>{AGENT_UI.wizard.title}</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label={AGENT_UI.wizard.close}>
          <Icon name="x" />
        </button>
      </div>
      {steps}
      <div className="db">{body}</div>
      <div className="df">{footer}</div>
    </Modal>
  )
}
