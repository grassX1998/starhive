import { describe, expect, it } from 'vitest'

import {
  classifyChangedFiles,
  isDocOrConfigFilePath,
  isTestFilePath,
  isUiOrInteractionPath,
} from './verifyFileClassifier.js'

describe('verifyFileClassifier (language-agnostic)', () => {
  it.each([
    // 生产源码（多语言）
    { file: 'src/mission/verifyVerdict.ts', bucket: 'production', ui: false },
    { file: 'lib/worker.js', bucket: 'production', ui: false },
    { file: 'app/services/billing.py', bucket: 'production', ui: false },
    { file: 'cmd/server/main.go', bucket: 'production', ui: true },
    { file: 'internal/store/ledger.go', bucket: 'production', ui: false },
    { file: 'crates/core/src/engine.rs', bucket: 'production', ui: false },
    { file: 'src/main/java/com/acme/OrderService.java', bucket: 'production', ui: false },
    { file: 'src/main/kotlin/com/acme/Router.kt', bucket: 'production', ui: false },
    { file: 'Services/AuthHandler.cs', bucket: 'production', ui: false },
    { file: 'app/models/account.rb', bucket: 'production', ui: false },
    { file: 'src/Domain/Invoice.php', bucket: 'production', ui: false },
    { file: 'frontend/src/App.vue', bucket: 'production', ui: true },
    { file: 'src/widgets/Chart.svelte', bucket: 'production', ui: true },
    { file: 'src/styles/theme.scss', bucket: 'production', ui: true },
    { file: 'packages/broker/src/http/routes.ts', bucket: 'production', ui: true },
    { file: 'app/controllers/users_controller.rb', bucket: 'production', ui: true },
    { file: 'src/views/dashboard.py', bucket: 'production', ui: true },
    // 测试文件（多语言）
    { file: 'packages/broker/src/mission/verifyVerdict.test.ts', bucket: 'test', ui: false },
    { file: 'frontend/src/App.spec.tsx', bucket: 'test', ui: false },
    { file: 'packages/web/src/Button.stories.tsx', bucket: 'test', ui: false },
    { file: 'tests/test_billing.py', bucket: 'test', ui: false },
    { file: 'app/services/test_auth.py', bucket: 'test', ui: false },
    { file: 'app/services/conftest.py', bucket: 'test', ui: false },
    { file: 'internal/store/ledger_test.go', bucket: 'test', ui: false },
    { file: 'spec/models/account_spec.rb', bucket: 'test', ui: false },
    { file: 'src/test/java/com/acme/OrderServiceTest.java', bucket: 'test', ui: false },
    { file: 'Services/AuthHandlerTests.cs', bucket: 'test', ui: false },
    { file: 'e2e/login.spec.ts', bucket: 'test', ui: false },
    { file: '__fixtures__/sample.ts', bucket: 'test', ui: false },
    // 文档、配置、锁文件、静态资源
    { file: 'README.md', bucket: 'docOrConfig', ui: false },
    { file: 'docs/architecture.md', bucket: 'docOrConfig', ui: false },
    { file: 'package.json', bucket: 'docOrConfig', ui: false },
    { file: 'pnpm-lock.yaml', bucket: 'docOrConfig', ui: false },
    { file: 'Cargo.toml', bucket: 'docOrConfig', ui: false },
    { file: '.github/workflows/ci.yml', bucket: 'docOrConfig', ui: false },
    { file: 'Dockerfile', bucket: 'docOrConfig', ui: false },
    { file: 'assets/logo.svg', bucket: 'docOrConfig', ui: false },
    { file: 'packages/web/README.md', bucket: 'docOrConfig', ui: false },
  ])('classifies $file -> $bucket (ui=$ui)', ({ file, bucket, ui }) => {
    const classified = classifyChangedFiles([file])
    expect(classified.productionFiles).toEqual(bucket === 'production' ? [file] : [])
    expect(classified.testFiles).toEqual(bucket === 'test' ? [file] : [])
    expect(classified.docOrConfigFiles).toEqual(bucket === 'docOrConfig' ? [file] : [])
    expect(isTestFilePath(file)).toBe(bucket === 'test')
    expect(isDocOrConfigFilePath(file)).toBe(bucket === 'docOrConfig')
    expect(isUiOrInteractionPath(file)).toBe(ui)
  })

  it('normalizes backslashes, leading ./ and deduplicates paths', () => {
    const classified = classifyChangedFiles([
      './src\\api\\handler.ts',
      'src/api/handler.ts',
      '   ',
      './tests\\handler.test.ts',
    ])
    expect(classified.productionFiles).toEqual(['src/api/handler.ts'])
    expect(classified.testFiles).toEqual(['tests/handler.test.ts'])
    expect(classified.docOrConfigFiles).toEqual([])
  })
})
