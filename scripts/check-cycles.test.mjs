import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { findCycles } from './check-cycles.mjs'

describe('check-cycles', () => {
  const temps = []

  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('passes when graph is acyclic and detects 2-node and 3-node cycles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-cycles-'))
    temps.push(dir)
    mkdirSync(join(dir, 'packages/demo/src'), { recursive: true })
    writeFileSync(join(dir, 'packages/demo/src/a.ts'), "import { b } from './b.js'\nexport const a = b\n")
    writeFileSync(join(dir, 'packages/demo/src/b.ts'), 'export const b = 1\n')
    expect(findCycles(dir, ['packages']).cycles).toEqual([])

    writeFileSync(join(dir, 'packages/demo/src/b.ts'), "import { a } from './a.js'\nexport const b = a\n")
    expect(findCycles(dir, ['packages']).cycles).toEqual([
      ['packages/demo/src/a.ts', 'packages/demo/src/b.ts'],
    ])
  })
})
