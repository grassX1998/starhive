import { describe, expect, it } from 'vitest'

import { extractFileUnifiedPatch, reconstructBaseFromUnifiedPatch } from './unifiedDiff'

describe('unifiedDiff parser & base reconstruction', () => {
  it('preserves sections whose hunk body contains "--- " lines and handles Git extended headers + CRLF', () => {
    const patch = [
      'diff --git a/doc.md b/doc.md',
      'index 1111111..2222222 100644',
      '--- a/doc.md',
      '+++ b/doc.md',
      '@@ -1,4 +1,4 @@',
      ' title',
      '--- old divider',
      '+--- new divider',
      ' body',
      ' tail',
      'diff --git a/other.ts b/other.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/other.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1',
      '+export const b = 2',
    ].join('\r\n')

    const docPatch = extractFileUnifiedPatch(patch, 'doc.md')
    expect(docPatch).toContain('--- old divider')
    expect(docPatch).toContain('+--- new divider')
    expect(docPatch).not.toContain('other.ts')

    const modifiedDoc = ['title', '--- new divider', 'body', 'tail'].join('\n')
    expect(reconstructBaseFromUnifiedPatch(modifiedDoc, docPatch, 'modified')).toBe(
      ['title', '-- old divider', 'body', 'tail'].join('\n'),
    )
  })

  it('decodes quoted Git paths with spaces/UTF-8 escapes and returns empty string on miss', () => {
    const patch = [
      'diff --git "a/dir/my file \\344\\270\\255.txt" "b/dir/my file \\344\\270\\255.txt"',
      '--- "a/dir/my file \\344\\270\\255.txt"',
      '+++ "b/dir/my file \\344\\270\\255.txt"',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
    ].join('\n')

    const hit = extractFileUnifiedPatch(patch, 'dir/my file 中.txt')
    expect(hit).toContain('-old')
    expect(reconstructBaseFromUnifiedPatch('new', hit, 'modified')).toBe('old')
    expect(extractFileUnifiedPatch(patch, 'non-existent.txt')).toBe('')
  })
})
