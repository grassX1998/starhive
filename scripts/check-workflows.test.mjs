import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
