import type { BotUiBundleFile } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { rewriteJsModuleSpecifiers } from './moduleSpecifierRewriter'

function makeFiles(paths: readonly string[]): Map<string, BotUiBundleFile> {
  const map = new Map<string, BotUiBundleFile>()
  for (const path of paths) {
    map.set(path, {
      path,
      mimeType: path.endsWith('.json') ? 'application/json' : 'text/javascript',
      encoding: 'utf8',
      content: '',
      sizeBytes: 0,
    })
  }
  return map
}

describe('moduleSpecifierRewriter', () => {
  const files = makeFiles([
    'app.js',
    'init.js',
    'lazy.js',
    'cfg.json',
    'sub/widget.js',
    'sub/util.mjs',
    'shared/format.js',
  ])

  it.each([
    [
      '静态默认+具名导入',
      '',
      `import def, { a as b } from './sub/widget.js';`,
      `import def, { a as b } from '@bot-page/sub/widget.js';`,
    ],
    [
      '命名空间导入与多行注释',
      'sub',
      `import /* comment */ * as fmt\nfrom "../shared/format.js"`,
      `import /* comment */ * as fmt\nfrom "@bot-page/shared/format.js"`,
    ],
    [
      '副作用导入',
      '',
      `import './init.js';`,
      `import '@bot-page/init.js';`,
    ],
    [
      '静态重导出 export { ... } from 与 export * from',
      'sub',
      `export { x } from './util.mjs';\nexport * as fmt from '../shared/format.js';`,
      `export { x } from '@bot-page/sub/util.mjs';\nexport * as fmt from '@bot-page/shared/format.js';`,
    ],
    [
      '静态字面量动态 import() 含模板字面量与 with 断言',
      '',
      `const m = await import('./lazy.js'); const c = await import(\`./cfg.json\`, { with: { type: 'json' } });`,
      `const m = await import('@bot-page/lazy.js'); const c = await import(\`@bot-page/cfg.json\`, { with: { type: 'json' } });`,
    ],
    [
      '根相对路径 /shared/format.js',
      'sub',
      `import { f } from '/shared/format.js';`,
      `import { f } from '@bot-page/shared/format.js';`,
    ],
    [
      '模板字符串插值内的动态 import()',
      '',
      'const s = `val=${(await import("./lazy.js")).default}`;',
      'const s = `val=${(await import("@bot-page/lazy.js")).default}`;',
    ],
  ])('正确改写：%s', (_label, currentDir, input, expected) => {
    expect(rewriteJsModuleSpecifiers(input, currentDir, files)).toBe(expected)
  })

  it.each([
    ['单行与多行注释内', `// import x from './init.js'\n/* export * from './lazy.js' */`],
    ['字符串字面量内', `const doc = "import x from './init.js'"; const s = 'import("./lazy.js")';`],
    ['正则字面量内', `const re = /import\\s+from\\s+'\\.\\/init\\.js'/g;`],
    ['属性访问 obj.import(...)', `const r = loader.import('./lazy.js');`],
    ['动态变量 import(expr)', `const p = './lazy.js'; const m = import(p);`],
    ['不在 bundle 内的缺失模块保持原样', `import './missing.js';`],
    ['裸 specifier 保持原样', `import foo from 'some-pkg';`],
  ])('边界不误伤：%s', (_label, input) => {
    expect(rewriteJsModuleSpecifiers(input, '', files)).toBe(input)
  })
})
