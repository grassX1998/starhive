import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('vite build config', () => {
  it('targets es2022 so esbuild does not rewrite xterm requestMode (black screen on DECRQM)', () => {
    // es2020 会把 xterm 6.0.0 requestMode 里的 `let r;(…)(r||={})` 降级成 `(…)(void 0||(i={}))`，
    // 严格模式下抛 ReferenceError；macOS 上 tmux 3.8 一 attach 就发 DECRQM，网页终端整屏黑。
    const config = readFileSync(resolve(__dirname, '../vite.config.ts'), 'utf8')
    expect(config).toMatch(/build:\s*\{[\s\S]*?\btarget:\s*'es2022'/)
  })
})
