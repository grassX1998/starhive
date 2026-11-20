import { describe, expect, it } from 'vitest'

import { visibleEntries } from './FileTree'

describe('FileTree 隐藏条目', () => {
  it('过滤 .git 等版本库元数据，保留其他点文件', () => {
    const names = visibleEntries([
      { name: '.git', type: 'dir', size: 0, mtimeMs: 1 },
      { name: '.DS_Store', type: 'file', size: 0, mtimeMs: 1 },
      { name: '.gitignore', type: 'file', size: 0, mtimeMs: 1 },
      { name: 'src', type: 'dir', size: 0, mtimeMs: 1 },
    ]).map(entry => entry.name)
    expect(names).toEqual(['.gitignore', 'src'])
  })
})
