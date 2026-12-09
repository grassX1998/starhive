#!/usr/bin/env node
/**
 * GitHub Actions workflow YAML 语法与基础结构门禁。
 *
 * 扫描 `.github/workflows/*.{yml,yaml}`：
 * 1. 使用 js-yaml 严格解析 YAML 语法（含块缩进错误、重复键等）；
 * 2. 校验顶层 `on` 与 `jobs`、`runs-on`/`uses`、`steps` 以及 `needs` 引用有效性。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const WORKFLOW_EXT_RE = /\.ya?ml$/i
const PINNED_ACTION_RE = /^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/
const SIGNING_ENV_KEY_RE =
  /^(?:STARHIVE_RELEASE_SIGNING_KEY|CSC_LINK|CSC_KEY_PASSWORD|WIN_CSC_LINK|WIN_CSC_KEY_PASSWORD|APPLE_APP_SPECIFIC_PASSWORD|ANDROID_KEYSTORE_BASE64|ANDROID_KEYSTORE_PASSWORD|ANDROID_KEY_PASSWORD)$/
const PNPM_BUILD_CMD_RE = /(?:^|\s)pnpm\s+(?:--filter\s+\S+\s+)?build(?::\S+)?(?:\s|$)/m

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidOnField(onField) {
  if (typeof onField === 'string') return onField.trim().length > 0
  if (Array.isArray(onField)) {
    return onField.length > 0 && onField.every(item => typeof item === 'string' && item.trim().length > 0)
  }
  if (isPlainObject(onField)) return Object.keys(onField).length > 0
  return false
}

function normalizeNeeds(needsField) {
  if (needsField === undefined) return { valid: true, list: [] }
  if (typeof needsField === 'string') {
    return needsField.trim().length > 0 ? { valid: true, list: [needsField] } : { valid: false, list: [] }
  }
  if (Array.isArray(needsField)) {
    const ok = needsField.every(item => typeof item === 'string' && item.trim().length > 0)
    return { valid: ok, list: ok ? needsField : [] }
  }
  return { valid: false, list: [] }
}

/**
 * 校验单个 workflow YAML 内容。
 * @param {string} relPath
 * @param {string} text
 * @returns {string[]} 错误信息列表（为空表示通过）
 */
export function validateWorkflowContent(relPath, text) {
  const errors = []
  let doc
  try {
    doc = yaml.load(text, { filename: relPath })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    errors.push(`${relPath}: invalid YAML syntax: ${message}`)
    return errors
  }

  if (!isPlainObject(doc)) {
    errors.push(`${relPath}: workflow root must be a YAML mapping`)
    return errors
  }

  if (!isValidOnField(doc.on)) {
    errors.push(`${relPath}: missing or invalid top-level "on" trigger`)
  }

  if (!isPlainObject(doc.jobs) || Object.keys(doc.jobs).length === 0) {
    errors.push(`${relPath}: missing or empty top-level "jobs" mapping`)
    return errors
  }

  const jobIds = new Set(Object.keys(doc.jobs))
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (!isPlainObject(job)) {
      errors.push(`${relPath}: job "${jobId}" must be a YAML mapping`)
      continue
    }

    const hasRunsOn =
      (typeof job['runs-on'] === 'string' && job['runs-on'].trim().length > 0) ||
      (Array.isArray(job['runs-on']) && job['runs-on'].length > 0) ||
      isPlainObject(job['runs-on'])
    const hasUses = typeof job.uses === 'string' && job.uses.trim().length > 0
    if (!hasRunsOn && !hasUses) {
      errors.push(`${relPath}: job "${jobId}" must define "runs-on" or "uses"`)
    }

    if (job.steps !== undefined) {
      if (!Array.isArray(job.steps)) {
        errors.push(`${relPath}: job "${jobId}" "steps" must be a sequence`)
      } else {
        job.steps.forEach((step, idx) => {
          if (!isPlainObject(step)) {
            errors.push(`${relPath}: job "${jobId}" step #${idx + 1} must be a YAML mapping`)
            return
          }
          const hasStepRun = typeof step.run === 'string' && step.run.trim().length > 0
          const hasStepUses = typeof step.uses === 'string' && step.uses.trim().length > 0
          if (!hasStepRun && !hasStepUses) {
            errors.push(`${relPath}: job "${jobId}" step #${idx + 1} must define "run" or "uses"`)
          }
          if (hasStepUses) {
            const usesRef = step.uses.trim()
            if (
              !usesRef.startsWith('./') &&
              !usesRef.startsWith('docker://') &&
              !PINNED_ACTION_RE.test(usesRef)
            ) {
              errors.push(
                `${relPath}: job "${jobId}" step #${idx + 1} action "${usesRef}" must be pinned to a full 40-char commit SHA`,
              )
            }
          }
          if (hasStepRun && isPlainObject(step.env)) {
            const signingKeys = Object.keys(step.env).filter(k => SIGNING_ENV_KEY_RE.test(k))
            if (signingKeys.length > 0 && PNPM_BUILD_CMD_RE.test(step.run)) {
              errors.push(
                `${relPath}: job "${jobId}" step #${idx + 1} mixes pnpm build with signing secret(s) (${signingKeys.join(', ')}); isolate build into an earlier secret-free step`,
              )
            }
          }
        })
      }
    }

    const needs = normalizeNeeds(job.needs)
    if (!needs.valid) {
      errors.push(`${relPath}: job "${jobId}" has invalid "needs" field`)
    } else {
      for (const dep of needs.list) {
        if (dep === jobId) {
          errors.push(`${relPath}: job "${jobId}" cannot depend on itself in "needs"`)
        } else if (!jobIds.has(dep)) {
          errors.push(`${relPath}: job "${jobId}" references unknown job "${dep}" in "needs"`)
        }
      }
    }
  }

  return errors
}

/**
 * 扫描并校验指定仓库根目录下的 `.github/workflows/*.{yml,yaml}`。
 * @param {string} rootDir
 * @returns {{ scanned: number, files: string[], errors: string[] }}
 */
export function validateWorkflows(rootDir) {
  const workflowsDir = join(rootDir, '.github', 'workflows')
  if (!existsSync(workflowsDir)) {
    return {
      scanned: 0,
      files: [],
      errors: ['.github/workflows: directory does not exist'],
    }
  }

  const files = readdirSync(workflowsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && WORKFLOW_EXT_RE.test(entry.name))
    .map(entry => relative(rootDir, join(workflowsDir, entry.name)).replace(/\\/g, '/'))
    .sort()

  if (files.length === 0) {
    return {
      scanned: 0,
      files: [],
      errors: ['.github/workflows: no workflow YAML files found'],
    }
  }

  const errors = []
  for (const relPath of files) {
    const text = readFileSync(join(rootDir, relPath), 'utf8')
    errors.push(...validateWorkflowContent(relPath, text))
  }

  return { scanned: files.length, files, errors }
}

function main() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const { scanned, errors } = validateWorkflows(repoRoot)
  if (errors.length === 0) {
    process.stdout.write(`Workflow YAML check passed (${scanned} file(s) scanned, 0 errors).\n`)
    return
  }
  process.stderr.write(`Workflow YAML check failed (${errors.length} error(s)):\n`)
  for (const err of errors) {
    process.stderr.write(`  - ${err}\n`)
  }
  process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
