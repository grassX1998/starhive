/** 语言无关变更文件分类结果。 */
export interface ClassifiedChangedFiles {
  productionFiles: string[]
  testFiles: string[]
  docOrConfigFiles: string[]
}

const TEST_DIR_RE =
  /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|specs?|e2e|playwright|cypress)\//i
const TEST_FILE_PATTERNS = [
  /(\.test|\.spec|\.e2e|\.stories)\.[^/]+$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(go|py|rb)$/i,
  /(^|\/)conftest\.py$/i,
  /(Test|Tests|Spec)\.(java|kt|cs|php|swift)$/,
]

const DOC_OR_CONFIG_EXT_RE =
  /\.(md|mdx|txt|rst|json|ya?ml|toml|ini|lock|env(\.[^/]+)?|svg|png|jpe?g|webp|ico|woff2?|ttf|map)$/i
const DOC_OR_CONFIG_DIR_RE = /(^|\/)(\.github|\.vscode|docs)\//i
const DOC_OR_CONFIG_SPECIAL_RE =
  /(^|\/)(LICENSE|CHANGELOG|Dockerfile|Makefile|Procfile|\.gitignore|\.npmrc|\.editorconfig)(\.[^/]+)?$/i

const UI_FILE_EXT_RE = /\.(tsx|jsx|vue|svelte|css|scss|less|html)$/i
const UI_INTERACTION_DIR_RE =
  /(^|\/)(web|frontend|client|ui|apps|pages|views|components|web-server|http|ws|server|routes|controllers)\//i

/** 统一规范化文件路径分隔符与相对前缀。 */
export function normalizeChangedFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim()
}

/** 判断文件路径是否为跨语言测试/桩/夹具文件。 */
export function isTestFilePath(filePath: string): boolean {
  const normalized = normalizeChangedFilePath(filePath)
  if (normalized.length === 0) return false
  if (TEST_DIR_RE.test(normalized)) return true
  return TEST_FILE_PATTERNS.some(pattern => pattern.test(normalized))
}

/** 判断文件路径是否为文档、锁文件、构建/CI 配置或静态资源。 */
export function isDocOrConfigFilePath(filePath: string): boolean {
  const normalized = normalizeChangedFilePath(filePath)
  if (normalized.length === 0) return false
  return (
    DOC_OR_CONFIG_EXT_RE.test(normalized) ||
    DOC_OR_CONFIG_DIR_RE.test(normalized) ||
    DOC_OR_CONFIG_SPECIAL_RE.test(normalized)
  )
}

/**
 * 语言无关变更文件三分类：
 * - `testFiles`：跨语言测试目录与命名模式；
 * - `docOrConfigFiles`：文档、配置、锁文件与静态资源；
 * - `productionFiles`：其余全部生产源码（覆盖 TS/JS/Py/Go/Rust/Java/Kotlin/C#/Ruby/PHP/Vue/Svelte 等）。
 */
export function classifyChangedFiles(files: readonly string[]): ClassifiedChangedFiles {
  const productionFiles: string[] = []
  const testFiles: string[] = []
  const docOrConfigFiles: string[] = []
  const seen = new Set<string>()

  for (const raw of files) {
    const normalized = normalizeChangedFilePath(raw)
    if (normalized.length === 0 || seen.has(normalized)) continue
    seen.add(normalized)
    if (isTestFilePath(normalized)) {
      testFiles.push(normalized)
    } else if (isDocOrConfigFilePath(normalized)) {
      docOrConfigFiles.push(normalized)
    } else {
      productionFiles.push(normalized)
    }
  }

  return { productionFiles, testFiles, docOrConfigFiles }
}

/**
 * 通用 UI / 页面交互影响面判定（消除单仓硬编码）：
 * - 排除测试文件与文档/配置文件；
 * - 命中前端 UI 扩展名或通用前端/应用/Web 服务端目录模式即返回 `true`。
 */
export function isUiOrInteractionPath(filePath: string): boolean {
  const normalized = normalizeChangedFilePath(filePath)
  if (normalized.length === 0) return false
  if (isTestFilePath(normalized) || isDocOrConfigFilePath(normalized)) return false
  return UI_FILE_EXT_RE.test(normalized) || UI_INTERACTION_DIR_RE.test(normalized)
}
