import '../../styles/agent.css'
import '../../styles/agent-wizard.css'

import { AGENT_PLUGINS, SYSTEM_SKILLS, type ChatEngine, type DeviceSummary } from '@starhive/protocol'
import { Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { AGENT_UI, type ConnectionPhase } from '../../copy'
import { Icon } from '../../icons'
import { lazyWithRecovery } from '../../lazy'
import {
  readAgentConfigSection,
  writeAgentConfigSection,
  type PersistedAgentSection,
} from '../../state/persistence'
import type { ToastTone } from '../../state/appState'
import type { AgentConfigApi } from './agentApi'
import type { AgentPanelContext } from './AgentPanels'
import { compatFor, PANEL_BY_SECTION } from './AgentPanels'
import {
  Banner,
  SaveBar,
  ScopePicker,
  SectionNav,
  type SectionNavCounts,
} from './AgentConfigFields'

const ImportWizard = lazyWithRecovery(() =>
  import('./ImportWizard').then(module => ({ default: module.ImportWizard })),
)
import {
  ENGINES,
  isEmptyConfig,
  itemKey,
  overrideFor,
  providersOf,
  requiredProviderSecretIds,
  visibleItems,
  type AgentSection,
  type Scope,
} from '../../state/agent'
import { useAgentConfig } from './useAgentConfig'

export interface AgentConfigViewProps {
  api: AgentConfigApi
  devices: DeviceSummary[]
  connection: UiConnection | null
  connectionPhase: ConnectionPhase
  canWrite: boolean
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  onToast: (message: string, actionLabel?: string, action?: () => void, tone?: ToastTone) => void
  onDirtyChange?: (dirty: boolean) => void
  onOpenLoginTerminal?: (deviceId: string, engine: ChatEngine, cmd: string) => Promise<void>
}

function deviceOverrideCount(
  config: { deviceOverrides: Record<string, Record<string, { mode: string }>> },
  deviceId: string,
): number {
  return Object.values(config.deviceOverrides[deviceId] ?? {}).filter(
    override => override.mode !== 'inherit',
  ).length
}

export function AgentConfigView(props: AgentConfigViewProps): ReactNode {
  const emitToast = (message: string, tone?: ToastTone): void => {
    if (tone === undefined) props.onToast(message)
    else props.onToast(message, undefined, undefined, tone)
  }

  const controller = useAgentConfig({
    api: props.api,
    connection: props.connection,
    onToast: emitToast,
  })
  const { config, saved } = controller
  const [scope, setScope] = useState<Scope>('global')
  const [section, setSectionState] = useState<AgentSection>(() => readAgentConfigSection())
  const [selection, setSelection] = useState<
    Partial<Record<'skill' | 'mcp' | 'agent', string>>
  >({})
  const [showWizard, setShowWizard] = useState(false)
  const [forceEditor, setForceEditor] = useState(false)

  const device = props.devices.find(item => item.deviceId === scope)
  const host = device?.hostname ?? '设备'

  useEffect(() => {
    props.onDirtyChange?.(controller.dirty)
  }, [controller.dirty, props.onDirtyChange])

  useEffect(() => {
    if (scope !== 'global' && !props.devices.some(item => item.deviceId === scope)) {
      setScope('global')
    }
  }, [props.devices, scope])

  const selectSection = (next: string): void => {
    const value = next as AgentSection
    setSectionState(value)
    writeAgentConfigSection(value as PersistedAgentSection)
  }

  const sectionOverrides = useMemo(() => {
    if (config === undefined || scope === 'global') {
      return { engines: 0, instructions: 0, skills: 0, mcp: 0, agents: 0 }
    }
    const overrides = config.deviceOverrides[scope] ?? {}
    const count = (predicate: (key: string) => boolean): number =>
      Object.entries(overrides).filter(
        ([key, value]) => value.mode !== 'inherit' && predicate(key),
      ).length
    const systemOverride = config.systemEngines?.agy?.devices?.[scope] !== undefined ? 1 : 0
    return {
      engines:
        count(key => key.startsWith('engineAuth:') || key.startsWith('agent:')) + systemOverride,
      instructions: count(key => key === 'instructions'),
      skills: count(key => key.startsWith('skill:') || key.startsWith('builtinSkill:')),
      mcp: count(key => key.startsWith('mcp:')),
      agents: count(key => key.startsWith('agent:')),
    }
  }, [config, scope])

  const counts: SectionNavCounts = useMemo(() => {
    if (config === undefined) {
      return {
        counts: { providers: 0, engines: 0, instructions: 0, skill: 0, mcp: 0, agent: 0, usage: 0 },
        warnings: { providers: false, mcp: false, agents: false, engines: false },
        overrides: { providers: 0, engines: 0, instructions: 0, skills: 0, mcp: 0, agents: 0, usage: 0 },
      }
    }
    const visible = (kind: 'skill' | 'mcp' | 'agent'): number =>
      visibleItems(config, kind, scope).length
    const missingModelSecret = requiredProviderSecretIds(config, scope).some(
      id => controller.secrets[id]?.set !== true,
    )
    const mcpWarn = visibleItems(config, 'mcp', scope).some(item => {
      const override = overrideFor(config, scope, itemKey('mcp', item.id))
      const compat = compatFor('mcp', item, override)
      return ENGINES.some(engine => compat[engine].level === 'off')
    })
    const agentWarn = visibleItems(config, 'agent', scope).some(item => {
      const override = overrideFor(config, scope, itemKey('agent', item.id))
      return compatFor('agent', item, override).codex.level === 'confirm'
    })
    const enginesWarn = props.devices.some(candidate =>
      ENGINES.some(
        engine =>
          (controller.liveEngines[candidate.deviceId] ?? candidate.engines)?.[engine]?.status ===
          'failed',
      ),
    )
    return {
      counts: {
        providers: providersOf(config).length,
        engines: AGENT_PLUGINS.length,
        instructions: 0,
        skill: SYSTEM_SKILLS.length + visible('skill'),
        mcp: visible('mcp'),
        agent: visible('agent'),
        usage: 0,
      },
      warnings: {
        providers: missingModelSecret,
        mcp: mcpWarn,
        agents: agentWarn,
        engines: enginesWarn,
      },
      overrides: {
        providers: 0,
        engines: sectionOverrides.engines,
        instructions: sectionOverrides.instructions,
        skills: sectionOverrides.skills,
        mcp: sectionOverrides.mcp,
        agents: sectionOverrides.agents,
        usage: 0,
      },
    }
  }, [config, scope, controller.secrets, controller.liveEngines, props.devices, sectionOverrides])

  const saveHint =
    scope === 'global'
      ? AGENT_UI.common.saveHintGlobal
      : AGENT_UI.common.saveHintDevice(host)

  const scopeOptions = props.devices.map(item => {
    const n = config === undefined ? 0 : deviceOverrideCount(config, item.deviceId)
    return {
      id: item.deviceId,
      label: item.hostname,
      online: item.status === 'online',
      detail:
        n === 0 ? AGENT_UI.scope.allInherit : AGENT_UI.scope.overrideCount(n),
    }
  })

  const syncNode = ((): ReactNode => {
    if (controller.dirty) {
      return (
        <>
          <span className="dot warn" />
          {AGENT_UI.sync.dirty}
        </>
      )
    }
    if (scope !== 'global') {
      return device?.status === 'online' ? (
        <>
          <span className="dot" />
          {AGENT_UI.sync.deviceSynced(host)}
        </>
      ) : (
        <>
          <span className="dot off" />
          {AGENT_UI.sync.deviceOffline(host)}
        </>
      )
    }
    const online = props.devices.filter(item => item.status === 'online')
    const offline = props.devices.filter(item => item.status !== 'online')
    return (
      <>
        <span className="dot" />
        {AGENT_UI.sync.global(
          online.length,
          props.devices.length,
          offline.map(item => item.hostname),
        )}
      </>
    )
  })()

  const panelCtx: AgentPanelContext | undefined =
    config === undefined
      ? undefined
      : {
          api: props.api,
          config,
          scope,
          host,
          devices: props.devices,
          canWrite: props.canWrite,
          readOnly: !props.canWrite,
          dirty: controller.dirty,
          secrets: controller.secrets,
          deviceStatus: controller.deviceStatus,
          deviceRoles: controller.deviceRoles,
          liveEngines: controller.liveEngines,
          selection,
          onSelect: (kind, id) => setSelection(current => ({ ...current, [kind]: id })),
          onChangeScope: next => setScope(next),
          patch: controller.patch,
          saveSecret: controller.saveSecret,
          deleteSecret: controller.deleteSecret,
          onToast: emitToast,
          onOpenWizard: () => setShowWizard(true),
          onRetryLoad: () => void controller.reload({ replaceDraft: true }),
          onReloadConfig: () => controller.reload({ replaceDraft: true }),
          onGoProviders: () => selectSection('providers'),
          ...(props.onOpenLoginTerminal === undefined
            ? {}
            : { onOpenLoginTerminal: props.onOpenLoginTerminal }),
        }

  const empty = config !== undefined && isEmptyConfig(config) && !forceEditor
  const splitSection =
    section === 'providers' ||
    section === 'engines' ||
    section === 'skills' ||
    section === 'mcp'
  const wideSection = section === 'usage'

  const body = ((): ReactNode => {
    if (controller.status === 'loading' && config === undefined) {
      return (
        <div className="pempty">
          <span className="spin" />
          <b>{AGENT_UI.common.loading}</b>
        </div>
      )
    }
    if (controller.status === 'error' && config === undefined) {
      return (
        <div className="loaderr" role="alert">
          <Icon name="warn" /> {AGENT_UI.errors.loadTitle}
          <div style={{ marginTop: 6 }}>{controller.loadError || AGENT_UI.errors.loadBody}</div>
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => void controller.reload({ replaceDraft: true })}
            >
              {AGENT_UI.common.retry}
            </button>
          </div>
        </div>
      )
    }
    if (empty) {
      return (
        <div className="welcome">
          <div className="card">
            <span className="mark" style={{ width: 36, height: 36, fontSize: 16 }}>
              <Icon name="agent" />
            </span>
            <b style={{ fontSize: 15 }}>{AGENT_UI.empty.welcomeTitle}</b>
            <p>{AGENT_UI.empty.welcomeBody}</p>
            <button
              type="button"
              className="btn pri"
              disabled={!props.canWrite}
              onClick={() => setShowWizard(true)}
            >
              <Icon name="upload" />
              {AGENT_UI.empty.importFrom(props.devices[0]?.hostname ?? '设备')}
            </button>
            <button
              type="button"
              className="lnk"
              disabled={!props.canWrite}
              onClick={() => setForceEditor(true)}
            >
              {AGENT_UI.empty.startBlank}
            </button>
            <p className="small">{AGENT_UI.empty.footnote}</p>
          </div>
        </div>
      )
    }
    if (panelCtx === undefined) return null
    const Panel = PANEL_BY_SECTION[section]
    return (
      <div className="acv-b">
        <SectionNav section={section} counts={counts} onSection={selectSection} />
        <div className="pane">
          {splitSection ? (
            <Panel {...panelCtx} />
          ) : (
            <div className="ed-body">
              <div className={`ed-in${wideSection ? ' wide' : ''}`}>
                <Panel {...panelCtx} />
              </div>
            </div>
          )}
        </div>
      </div>
    )
  })()

  const showChrome = config !== undefined && !empty

  return (
    <div className="acv">
      <div className="acv-h">
        {props.sidebarVisible === false && props.onShowSidebar !== undefined ? (
          <button
            type="button"
            className="ib"
            title="显示侧栏"
            aria-label="显示侧栏"
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
          </button>
        ) : null}
        <h1>{AGENT_UI.title}</h1>
        {showChrome && section !== 'providers' && section !== 'usage' ? (
          <ScopePicker
            scope={scope}
            options={scopeOptions}
            globalDetail=""
            onChange={next => setScope(next)}
          />
        ) : null}
        <span className="grow" />
        <span className="sync">{config === undefined ? null : syncNode}</span>
        {showChrome ? (
          <button
            type="button"
            className="btn sm"
            disabled={!props.canWrite}
            onClick={() => setShowWizard(true)}
          >
            <Icon name="upload" />
            {AGENT_UI.importFromDevice}
          </button>
        ) : null}
      </div>

      {!props.canWrite ? (
        <Banner tone="info">
          <Icon name="info" />
          {AGENT_UI.banner.readOnly}
        </Banner>
      ) : null}
      {!props.canWrite ? null : scope !== 'global' && device?.status !== 'online' ? (
        <Banner tone="info">
          <Icon name="info" />
          {AGENT_UI.banner.deviceOffline(host, '')}
        </Banner>
      ) : null}
      {scope !== 'global' && device !== undefined && device.engines === undefined ? (
        <Banner>
          <Icon name="up" />
          {AGENT_UI.banner.deviceOutdated(host)}
        </Banner>
      ) : null}
      {scope === 'global' &&
      config !== undefined &&
      requiredProviderSecretIds(config, scope).some(
        id => controller.secrets[id]?.set !== true,
      ) ? (
        <Banner
          action={
            <button
              type="button"
              className="btn sm"
              onClick={() => selectSection('providers')}
            >
              {AGENT_UI.banner.goFill}
            </button>
          }
        >
          <Icon name="key" />
          {AGENT_UI.banner.modelKeyMissing}
        </Banner>
      ) : null}

      {body}

      {showChrome && panelCtx !== undefined && (section !== 'usage' || controller.dirty) ? (
        <SaveBar
          dirty={controller.dirty}
          count={controller.changes.length}
          saving={controller.saving}
          canWrite={props.canWrite}
          hint={saveHint}
          onDiscard={controller.discard}
          onSave={() => {
            void controller.save().then(ok => {
              if (!ok) return
              const online = props.devices.filter(item => item.status === 'online').length
              props.onToast(
                scope === 'global'
                  ? AGENT_UI.common.saveSuccessGlobal(online)
                  : AGENT_UI.common.saveSuccessDevice(host),
              )
            })
          }}
        />
      ) : null}

      {showWizard && config !== undefined && saved !== undefined ? (
        <Suspense fallback={null}>
          <ImportWizard
            api={props.api}
            devices={props.devices}
            config={config}
            expectedRev={saved.rev}
            canWrite={props.canWrite}
            onClose={() => setShowWizard(false)}
            onImported={() => {
              selectSection('providers')
              void controller.reload({ replaceDraft: true })
            }}
            onToast={message => props.onToast(message)}
          />
        </Suspense>
      ) : null}
    </div>
  )
}
