/**
 * `web-scn` — Scenario / Project / Resource surface (需求#3, docs/21 §3).
 *
 * Scenario and Flow are orthogonal (INV-1, no flow editing here). The view
 * shows the seeded scenarios, the thin Project entities bound to each scenario
 * (name + repo path) and the M2 thin Resource registry. Registering a resource
 * grants nothing (INV-5): it is attribution only.
 */
import { useCallback, useEffect, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../api/client'
import type { DeviceView, ProjectView, ResourceView, ScenarioView as ScenarioRecord } from '../api/types'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

export interface ScenarioViewProps {
  readonly api: StarhiveApi
}

export function ScenarioView({ api }: ScenarioViewProps) {
  const [scenarios, setScenarios] = useState<readonly ScenarioRecord[]>([])
  const [projects, setProjects] = useState<readonly ProjectView[]>([])
  const [resources, setResources] = useState<readonly ResourceView[]>([])
  const [devices, setDevices] = useState<readonly DeviceView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [projectName, setProjectName] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [projectScenarioId, setProjectScenarioId] = useState('')
  const [resourceDescription, setResourceDescription] = useState('')
  const [resourceDeviceId, setResourceDeviceId] = useState('')

  const refresh = useCallback(async () => {
    try {
      const [nextScenarios, nextProjects, nextResources, nextDevices] = await Promise.all([
        api.scenariosList(),
        api.projectsList(),
        api.resourcesList(),
        api.devicesList(),
      ])
      setScenarios(nextScenarios)
      setProjects(nextProjects)
      setResources(nextResources)
      setDevices(nextDevices)
      setProjectScenarioId((current) =>
        current.length > 0 && nextScenarios.some((scenario) => scenario.id === current)
          ? current
          : nextScenarios[0]?.id ?? '',
      )
      setError(null)
    } catch (refreshError) {
      setError(errorMessage(refreshError))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const createProject = useCallback(async () => {
    if (projectName.trim().length === 0 || projectScenarioId.length === 0) return
    try {
      const result = await api.projectsUpsert({
        name: projectName.trim(),
        ...(repoPath.trim().length === 0 ? {} : { repoPath: repoPath.trim() }),
        scenarioId: projectScenarioId,
      })
      setNotice(
        result.created
          ? `已创建项目 ${result.project.name}（${shortId(result.project.id)}）`
          : `项目已存在：${result.project.name}`,
      )
      setProjectName('')
      setRepoPath('')
      setError(null)
      await refresh()
    } catch (createError) {
      setError(errorMessage(createError))
      setNotice(null)
    }
  }, [api, projectName, projectScenarioId, refresh, repoPath])

  const deleteProject = useCallback(
    async (projectId: string) => {
      try {
        const result = await api.projectsDelete(projectId)
        setNotice(result.deleted ? `已删除项目 ${shortId(projectId)}` : '项目不存在')
        setError(null)
        await refresh()
      } catch (deleteError) {
        setError(errorMessage(deleteError))
        setNotice(null)
      }
    },
    [api, refresh],
  )

  const registerResource = useCallback(async () => {
    if (resourceDescription.trim().length === 0 && resourceDeviceId.length === 0) return
    try {
      const result = await api.resourcesRegister({
        ...(resourceDescription.trim().length === 0
          ? {}
          : { description: resourceDescription.trim() }),
        ...(resourceDeviceId.length === 0 ? {} : { deviceId: resourceDeviceId }),
      })
      setNotice(
        result.created
          ? `已登记资源 ${shortId(result.resource.id)}`
          : `资源已存在：${shortId(result.resource.id)}`,
      )
      setResourceDescription('')
      setError(null)
      await refresh()
    } catch (registerError) {
      setError(errorMessage(registerError))
      setNotice(null)
    }
  }, [api, refresh, resourceDescription, resourceDeviceId])

  return (
    <section className="sh-scn" data-starhive-view="scn" aria-labelledby="sh-scn-title">
      <div className="sh-admin-head">
        <div>
          <p className="sh-placeholder-eyebrow">场景 / 项目 / 资源 · M2</p>
          <h1 id="sh-scn-title">场景与项目</h1>
        </div>
        <button
          type="button"
          className="sh-button"
          data-starhive-action="refresh"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <Icon id="status" size={15} />{loading ? '加载中…' : '刷新'}
        </button>
      </div>

      <p className="sh-conv-note">
        场景 ⊥ Flow（INV-1）。Project 是薄实体（名称 + 仓库路径），Resource 只做登记归属，不授予任何权限（INV-5）。
      </p>

      {error !== null ? <p className="sh-notice sh-notice-error" data-starhive-notice="error">{error}</p> : null}
      {notice !== null ? <p className="sh-notice" data-starhive-notice="ok">{notice}</p> : null}

      <div className="sh-cards" data-starhive-scenario-cards>
        {scenarios.map((scenario) => {
          const bound = projects.filter((project) => project.scenarioId === scenario.id)
          return (
            <article
              className="sh-card"
              key={scenario.id}
              data-starhive-scenario={scenario.id}
              data-project-count={bound.length}
            >
              <header>
                <Icon id="scenario" size={17} />
                <h2>{scenario.name}</h2>
                <span className="sh-count">{bound.length} 项目</span>
              </header>
              <p className="sh-scn-meta">
                {shortId(scenario.id)}
                {scenario.description === undefined ? '' : ` · ${scenario.description}`}
              </p>
              <ul className="sh-rows">
                {bound.map((project) => (
                  <li key={project.id} className="sh-row" data-starhive-project={project.id}>
                    <span className="sh-row-main">
                      <strong>{project.name}</strong>
                      <small>
                        {shortId(project.id)}
                        {project.repoPath === undefined ? ' · 未绑定仓库' : ` · ${project.repoPath}`}
                      </small>
                    </span>
                    <span className="sh-row-actions">
                      <button
                        type="button"
                        className="sh-button"
                        data-starhive-action="delete-project"
                        onClick={() => void deleteProject(project.id)}
                      >
                        删除
                      </button>
                    </span>
                  </li>
                ))}
                {bound.length === 0 ? <li className="sh-empty">尚无项目</li> : null}
              </ul>
            </article>
          )
        })}
      </div>

      <article className="sh-card" data-starhive-card="project-create">
        <header><Icon id="plan" size={17} /><h2>新建项目</h2></header>
        <form
          className="sh-command"
          onSubmit={(event) => {
            event.preventDefault()
            void createProject()
          }}
        >
          <input
            className="sh-input"
            data-starhive-project-name
            value={projectName}
            onChange={(event) => setProjectName(event.target.value)}
            placeholder="项目名称"
            aria-label="项目名称"
          />
          <input
            className="sh-input"
            data-starhive-project-repo
            value={repoPath}
            onChange={(event) => setRepoPath(event.target.value)}
            placeholder="仓库路径（可选）"
            aria-label="仓库路径"
          />
          <select
            className="sh-input"
            data-starhive-project-scenario
            value={projectScenarioId}
            onChange={(event) => setProjectScenarioId(event.target.value)}
            aria-label="所属场景"
          >
            {scenarios.length === 0 ? <option value="">（无场景）</option> : null}
            {scenarios.map((scenario) => (
              <option key={scenario.id} value={scenario.id}>{scenario.name}</option>
            ))}
          </select>
          <button
            type="submit"
            className="sh-button sh-button-primary"
            data-starhive-action="create-project"
            disabled={projectName.trim().length === 0 || projectScenarioId.length === 0}
          >
            新建
          </button>
        </form>
      </article>

      <article className="sh-card" data-starhive-card="resource-registry">
        <header><Icon id="device" size={17} /><h2>Resource 登记薄</h2><span className="sh-count">{resources.length}</span></header>
        <form
          className="sh-command"
          onSubmit={(event) => {
            event.preventDefault()
            void registerResource()
          }}
        >
          <input
            className="sh-input"
            data-starhive-resource-description
            value={resourceDescription}
            onChange={(event) => setResourceDescription(event.target.value)}
            placeholder="资源描述"
            aria-label="资源描述"
          />
          <select
            className="sh-input"
            data-starhive-resource-device
            value={resourceDeviceId}
            onChange={(event) => setResourceDeviceId(event.target.value)}
            aria-label="归属设备（可选）"
          >
            <option value="">不绑定设备</option>
            {devices.map((device) => (
              <option key={device.id} value={device.id}>{device.name}</option>
            ))}
          </select>
          <button
            type="submit"
            className="sh-button sh-button-primary"
            data-starhive-action="register-resource"
            disabled={resourceDescription.trim().length === 0 && resourceDeviceId.length === 0}
          >
            登记
          </button>
        </form>
        <ul className="sh-rows">
          {resources.map((resource) => (
            <li key={resource.id} className="sh-row" data-starhive-resource={resource.id}>
              <span className="sh-row-main">
                <strong>{shortId(resource.id)}</strong>
                <small>
                  {resource.description ?? '无描述'}
                  {resource.deviceId === undefined ? '' : ` · ${resource.deviceId}`}
                  {' · '}{resource.createdAt}
                </small>
              </span>
            </li>
          ))}
          {resources.length === 0 ? <li className="sh-empty">尚无登记资源</li> : null}
        </ul>
      </article>
    </section>
  )
}
