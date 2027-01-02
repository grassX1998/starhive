import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

import { validateWorkflowContent, validateWorkflows } from './check-workflows.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('check-workflows', () => {
  it('passes for all workflow files in the repository and keeps release verify gates aligned with ci', () => {
    const result = validateWorkflows(REPO_ROOT)
    expect(result.scanned).toBeGreaterThanOrEqual(2)
    expect(result.files).toContain('.github/workflows/ci.yml')
    expect(result.files).toContain('.github/workflows/release.yml')
    expect(result.errors).toEqual([])

    const releaseYml = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toContain('pnpm check:skills-budget')
    expect(releaseYml).toContain('pnpm eval:skills')
  })

  it('rejects unindented heredoc inside a YAML block scalar', () => {
    const brokenYaml = [
      'name: Broken',
      'on: push',
      'jobs:',
      '  publish:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Append notes',
      '        run: |',
      "          cat <<'EOF' >> notes.md",
      '',
      '### Title',
      '```bash',
      'echo hi',
      '```',
      'EOF',
      '',
    ].join('\n')

    const errors = validateWorkflowContent('.github/workflows/broken.yml', brokenYaml)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0]).toContain('invalid YAML syntax')
  })

  it('rejects duplicate keys and invalid needs references', () => {
    const dupKeyYaml = [
      'name: Dup',
      'on: push',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    runs-on: macos-15',
      '    steps:',
      '      - run: echo ok',
      '',
    ].join('\n')
    expect(validateWorkflowContent('dup.yml', dupKeyYaml)[0]).toContain('invalid YAML syntax')

    const badNeedsYaml = [
      'name: BadNeeds',
      'on: push',
      'jobs:',
      '  deploy:',
      '    runs-on: ubuntu-latest',
      '    needs: [missing-job]',
      '    steps:',
      '      - run: echo ok',
      '',
    ].join('\n')
    const errors = validateWorkflowContent('bad-needs.yml', badNeedsYaml)
    expect(errors).toContain('bad-needs.yml: job "deploy" references unknown job "missing-job" in "needs"')
  })

  it('reports syntax errors when scanning a temporary repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-workflows-'))
    try {
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      writeFileSync(
        join(dir, '.github', 'workflows', 'ok.yml'),
        'name: OK\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
      )
      writeFileSync(
        join(dir, '.github', 'workflows', 'bad.yml'),
        'name: Bad\non: push\njobs:\n  broken:\n    runs-on: ubuntu-latest\n    steps:\n      - name: missing run or uses\n',
      )

      const result = validateWorkflows(dir)
      expect(result.scanned).toBe(2)
      expect(result.errors).toEqual([
        '.github/workflows/bad.yml: job "broken" step #1 must define "run" or "uses"',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects unpinned third-party actions and pnpm build mixed with signing secrets', () => {
    const unpinnedYaml = [
      'name: Unpinned',
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '',
    ].join('\n')
    const unpinnedErrors = validateWorkflowContent('.github/workflows/unpinned.yml', unpinnedYaml)
    expect(unpinnedErrors.some(e => e.includes('must be pinned to a full 40-char commit SHA'))).toBe(true)

    const mixedSecretYaml = [
      'name: MixedSecret',
      'on: push',
      'jobs:',
      '  release:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Build and sign together',
      '        env:',
      '          STARHIVE_RELEASE_SIGNING_KEY: ${{ secrets.STARHIVE_RELEASE_SIGNING_KEY }}',
      '        run: |',
      '          pnpm build',
      '          node scripts/build-release.mjs',
      '',
    ].join('\n')
    const mixedErrors = validateWorkflowContent('.github/workflows/mixed.yml', mixedSecretYaml)
    expect(mixedErrors.some(e => e.includes('mixes pnpm build with signing secret'))).toBe(true)
  })
})

function loadPublishReleaseStep() {
  const raw = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
  const doc = yaml.load(raw)
  const job = doc.jobs['publish-release']
  const step = job.steps.find(s => s.name === 'Publish GitHub Release')
  return { job, script: step?.run ?? '' }
}

function runPublishScriptWithFakeGh(script, scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-release-publish-'))
  try {
    const binDir = join(dir, 'bin')
    const bundleDir = join(dir, 'dist', 'release-bundle')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(bundleDir, { recursive: true })
    writeFileSync(join(bundleDir, 'release-index.json'), '{"version":"1.2.3"}\n')
    writeFileSync(join(bundleDir, 'app.tar.gz'), 'binary')
    writeFileSync(join(dir, 'dist', 'release-notes.md'), '## v1.2.3\n')

    const logFile = join(dir, 'calls.log')
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })

    const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logFile}"
sub="$1 $2"
inc() {
  local f="${stateDir}/$1"
  local n=0
  [ -f "$f" ] && n=$(cat "$f")
  n=$((n + 1))
  printf '%d' "$n" > "$f"
  printf '%d' "$n"
}
case "${scenario}:$sub" in
  transient-500-recovery:"release view")
    n=$(inc view)
    if [ "$n" -le 2 ]; then echo "HTTP 500: Internal Server Error" >&2; exit 1; fi
    echo "release not found" >&2; exit 1 ;;
  transient-500-recovery:"release create") echo "https://example.test/releases/draft" ;;
  transient-500-recovery:"release upload")
    n=$(inc upload)
    if [ "$n" -eq 1 ]; then echo "HTTP 500: Internal Server Error" >&2; exit 1; fi ;;
  transient-500-recovery:"release edit")
    n=$(inc edit)
    if [ "$n" -eq 1 ]; then echo "HTTP 429: API rate limit exceeded" >&2; exit 1; fi ;;
  split-brain-create-500:"release view")
    if [ -f "${stateDir}/created" ]; then echo '{"tagName":"v1.2.3"}'; exit 0; fi
    echo "release not found" >&2; exit 1 ;;
  split-brain-create-500:"release create")
    touch "${stateDir}/created"
    echo "HTTP 500: Internal Server Error" >&2; exit 1 ;;
  split-brain-create-500:"release upload"|split-brain-create-500:"release edit") ;;
  persistent-view-500:"release view")
    echo "HTTP 500: Internal Server Error" >&2; exit 1 ;;
  non-retryable-4xx:"release view") echo '{"tagName":"v1.2.3"}' ;;
  non-retryable-4xx:"release upload")
    echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;
  *) echo "unexpected fake gh call: ${scenario} $*" >&2; exit 99 ;;
esac
`
    const fakeGhPath = join(binDir, 'gh')
    writeFileSync(fakeGhPath, fakeGh)
    chmodSync(fakeGhPath, 0o755)

    const res = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        TAG: 'v1.2.3',
        IS_PRERELEASE: 'false',
        GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
        GH_RETRY_DELAYS: '0 0 0',
      },
    })
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
    return { status: res.status, stderr: res.stderr, calls }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('release.yml Publish GitHub Release atomic retry guard', () => {
  it('enforces retryable draft atomic publish contract and valid bash syntax', () => {
    const { job, script } = loadPublishReleaseStep()
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(20)
    for (const token of [
      'retry_gh',
      'release_exists',
      'ensure_release_draft',
      '--draft',
      '--clobber',
      '--draft=false',
      '--prerelease=false',
    ]) {
      expect(script).toContain(token)
    }
    expect(script).not.toContain('gh release create "$TAG" dist/release-bundle/*')

    if (process.platform !== 'win32') {
      const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' })
      expect(syntax.status, syntax.stderr).toBe(0)
    }
  })

  it.skipIf(process.platform === 'win32').each([
    {
      name: 'recovers from transient HTTP 500/429 across view, upload, and edit via draft atomic publish',
      scenario: 'transient-500-recovery',
      expectStatus: 0,
      counts: { view: 3, create: 1, upload: 2, edit: 2 },
      check: calls => {
        const createCall = calls.find(c => c.startsWith('release create '))
        expect(createCall).toContain('--draft')
        expect(createCall).not.toContain('dist/release-bundle/')
        expect(calls.filter(c => c.startsWith('release upload ')).every(c => c.includes('--clobber'))).toBe(true)
        const lastEdit = calls.filter(c => c.startsWith('release edit ')).at(-1)
        expect(lastEdit).toContain('--draft=false')
        expect(lastEdit).toContain('--prerelease=false')
      },
    },
    {
      name: 'avoids 422 duplicate create when split-brain create persists draft then returns HTTP 500',
      scenario: 'split-brain-create-500',
      expectStatus: 0,
      counts: { view: 2, create: 1, upload: 1, edit: 1 },
    },
    {
      name: 'aborts without falling through to release create on persistent view HTTP 500',
      scenario: 'persistent-view-500',
      expectStatus: 1,
      counts: { view: 4, create: 0, upload: 0, edit: 0 },
    },
    {
      name: 'fails fast on non-rate-limit HTTP 403 without burning retry attempts',
      scenario: 'non-retryable-4xx',
      expectStatus: 1,
      counts: { view: 1, create: 0, upload: 1, edit: 0 },
    },
  ])('$name', ({ scenario, expectStatus, counts, check }) => {
    const { script } = loadPublishReleaseStep()
    const result = runPublishScriptWithFakeGh(script, scenario)
    expect(result.status, result.stderr).toBe(expectStatus)
    for (const [sub, expected] of Object.entries(counts)) {
      expect(result.calls.filter(c => c.startsWith(`release ${sub} `))).toHaveLength(expected)
    }
    check?.(result.calls)
  })
})
