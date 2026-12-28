#!/usr/bin/env node
/**
 * 仓库隐私与敏感信息审查（本地 & CI 通用门禁）。
 *
 * 用法：
 *   node scripts/check-privacy.mjs [--staged] [--root <dir>]
 *
 * 规则覆盖：
 *   1. 禁止追踪敏感文件（.env / 私钥 / 证书 / 凭证文件）
 *   2. 禁止真实密钥、私钥与云平台/模型 API Token
 *   3. 禁止在 GitHub Actions 中使用 self-hosted runner（防公开仓库 PR RCE）
 *   4. 禁止非泛化本机绝对路径（/home/<personal>、/Users/<personal>）
 *   5. 禁止非标准/非文档保留段的 IPv4 字面量（防私网/公网真实 IP 入库）
 *   6. 禁止个人真实邮箱入库
 *   7. 支持本地 .privacy-denylist.local（已被 .gitignore 忽略）或环境变量
 *      STARHIVE_PRIVACY_DENYLIST（逗号/换行分隔）追加个人敏感词检测。
 *
 * 某一行确认为刻意构造的脱敏/测试桩时，可在该行末尾添加 `privacy-allow` 注释豁免。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ALLOW_MARKER = 'privacy-allow'

const SKIP_CONTENT_FILES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'])

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.tgz',
  '.gz',
  '.tar',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.node',
])

const FORBIDDEN_FILE_PATTERNS = [
  {
    id: 'sensitive-file-env',
    re: /(?:^|\/)\.env(?:\.(?!example$|sample$|template$).+)?$/i,
    message: '禁止提交 .env 环境配置文件（示例请命名为 .env.example）',
  },
  {
    id: 'sensitive-file-key',
    re: /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i,
    message: '禁止提交密钥、证书或密钥库文件',
  },
  {
    id: 'sensitive-file-ssh',
    re: /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/i,
    message: '禁止提交 SSH 密钥文件',
  },
  {
    id: 'sensitive-file-credentials',
    re: /(?:^|\/)(?:credentials\.json|admin-token|headscale-api-key|recovery-phrase\.txt|google-services\.json|fcm-service-account\.json)$/i,
    message: '禁止提交运行时凭证、Firebase 配置文件或恢复短语文件',
  },
]

const GENERIC_HOME_USERS = new Set([
  'a',
  'b',
  'u',
  'user',
  'users',
  'alpha',
  'beta',
  'alice',
  'bob',
  'carol',
  'dev',
  'demo',
  'example',
  'me',
  'ops',
  'app',
  'work',
  'test',
  'tester',
  'runner',
  'ubuntu',
  'admin',
  'root',
  'youruser',
  'username',
  'your-user',
])

const ALLOWED_EMAIL_DOMAINS = [
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'openai.example',
  'test.local',
  'test.invalid',
  'localhost',
  'users.noreply.github.com',
  'github.com',
  'openssh.com',
  '1000.service',
]

const ALLOWED_EMAIL_LOCAL_PREFIXES = ['git', 'noreply', 'root', 'user', 'dev', 'test', 'alice', 'bob', 'carol']

const SECRET_PATTERNS = [
  {
    id: 'secret-github-pat',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    message: '疑似 GitHub Token',
    isPlaceholder: match => /test|mock|fake|dummy|example|super_secret|placeholder/i.test(match),
  },
  {
    id: 'secret-github-fine-grained-pat',
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    message: '疑似 GitHub Fine-grained PAT',
    isPlaceholder: match => /test|mock|fake|dummy|example|placeholder/i.test(match),
  },
  {
    id: 'secret-openai-anthropic-key',
    re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g,
    message: '疑似模型 API Key (sk-...)',
    isPlaceholder: match => /test|mock|fake|dummy|example|placeholder|xxxx/i.test(match),
  },
  {
    id: 'secret-aws-access-key',
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    message: '疑似 AWS Access Key ID',
    isPlaceholder: match => match === 'AKIAIOSFODNN7EXAMPLE',
  },
  {
    id: 'secret-slack-token',
    re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
    message: '疑似 Slack Token',
    isPlaceholder: match => /test|mock|fake|example/i.test(match),
  },
  {
    id: 'secret-google-api-key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    message: '疑似 Google API Key',
    isPlaceholder: match => /test|mock|fake|example/i.test(match),
  },
]

function isAllowedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true // 不是合法 IPv4（例如版本号或无效数字）
  }
  const [a, b, c, d] = parts
  // 回环、未指定、掩码、文档保留段（RFC 5737）、Link-local
  if (a === 0 || a === 127 || a === 255) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  // Starhive Tailnet CGNAT (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 常见通用 RFC 1918 示例段（限制 10.0.x.x、172.16.x.x、192.168.x.x；拦截如 10.156.x.x 这类定制私网）
  if (a === 10 && b === 0) return true
  if (a === 172 && b === 16) return true
  if (a === 192 && b === 168) return true
  // 常见占位/公共 DNS
  if (
    (a === 1 && b === 1 && c === 1 && d === 1) ||
    (a === 2 && b === 2 && c === 2 && d === 2) ||
    (a === 8 && b === 8 && c === 8 && d === 8) ||
    (a === 1 && b === 2 && c === 3 && d === 4)
  ) {
    return true
  }
  return false
}

function isLikelyVersionOrOid(line, matchIndex, ip) {
  const before = line.slice(Math.max(0, matchIndex - 20), matchIndex)
  const after = line.slice(matchIndex + ip.length, matchIndex + ip.length + 12)
  // OID（如 1.3.6.1.5.5.7.3.1）、版本号（v1.2.3.4 / version: 1.2.3.4）或浮点坐标
  if (/[0-9]\.$/.test(before) || /^\.[0-9]/.test(after)) return true
  if (/(?:version|ver|oid|asn|rfc|glibc|node|chrome|safari|firefox|webkit|mozilla|v)\s*[:=/_-]?\s*$/i.test(before)) {
    return true
  }
  return false
}

function isAllowedEmail(email, line, matchIndex) {
  const lower = email.toLowerCase()
  const at = lower.indexOf('@')
  if (at <= 0) return true
  const local = lower.slice(0, at)
  const domain = lower.slice(at + 1)

  // 排除 git@host:org/repo、ssh user@host 或作用域包 / 常见非邮箱模式
  if (local === 'git' || line.slice(matchIndex + email.length, matchIndex + email.length + 1) === ':') {
    return true
  }
  if (ALLOWED_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`))) {
    return true
  }
  if (domain.endsWith('.example') || domain.endsWith('.invalid') || domain.endsWith('.local') || domain.endsWith('.test')) {
    return true
  }
  // 常见虚拟测试人名 + 公共邮箱域（如 carol@gmail.com）
  if (ALLOWED_EMAIL_LOCAL_PREFIXES.includes(local) && domain === 'gmail.com') {
    return true
  }
  return false
}

/**
 * 扫描单个文件内容，返回违规列表。
 *
 * @param {object} params
 * @param {string} params.filePath 仓库相对路径（POSIX 分隔符）
 * @param {string} params.content 文本内容
 * @param {string[]} [params.denylist] 可选额外敏感词列表（来自本地配置文件或环境变量）
 */
export function scanFileContent({ filePath, content, denylist = [] }) {
  const findings = []
  const normalizedPath = filePath.replace(/\\/g, '/')

  for (const rule of FORBIDDEN_FILE_PATTERNS) {
    if (rule.re.test(normalizedPath)) {
      findings.push({
        file: normalizedPath,
        line: 1,
        rule: rule.id,
        message: rule.message,
      })
    }
  }

  if (SKIP_CONTENT_FILES.has(normalizedPath)) {
    return findings
  }
  const extIndex = normalizedPath.lastIndexOf('.')
  if (extIndex !== -1 && BINARY_EXTENSIONS.has(normalizedPath.slice(extIndex).toLowerCase())) {
    return findings
  }

  const lines = content.split(/\r?\n/)
  const isWorkflow = /^\.github\/workflows\/.+\.ya?ml$/i.test(normalizedPath)
  const isSelf = normalizedPath === 'scripts/check-privacy.mjs' || normalizedPath === 'scripts/check-privacy.test.mjs'

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lineNo = i + 1
    if (line.includes(ALLOW_MARKER)) continue

    // 1. Workflow 禁止 self-hosted runner
    if (isWorkflow && /\bself-hosted\b/i.test(line)) {
      findings.push({
        file: normalizedPath,
        line: lineNo,
        rule: 'workflow-self-hosted-runner',
        message: '公开仓库禁止在 GitHub Actions 中使用 self-hosted runner',
      })
    }

    // 2. 真实 PEM 私钥内容（检测 BEGIN PRIVATE KEY 后紧跟 24+ 字符 base64 体）
    if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/.test(line)) {
      const nextLine = (lines[i + 1] ?? '').trim()
      const inlineBody = line.split('PRIVATE KEY-----')[1] ?? ''
      const hasRealBody =
        /[A-Za-z0-9+/=]{24,}/.test(nextLine) ||
        /\\n[A-Za-z0-9+/=]{24,}/.test(inlineBody)
      if (hasRealBody) {
        findings.push({
          file: normalizedPath,
          line: lineNo,
          rule: 'secret-private-key-pem',
          message: '检测到疑似真实 PEM 私钥内容',
        })
      }
    }

    // 3. 高危 Token / API Key
    for (const rule of SECRET_PATTERNS) {
      rule.re.lastIndex = 0
      let match
      while ((match = rule.re.exec(line)) !== null) {
        if (!rule.isPlaceholder(match[0])) {
          findings.push({
            file: normalizedPath,
            line: lineNo,
            rule: rule.id,
            message: `${rule.message}（如为测试桩请使用包含 test/mock 的占位值或标注 ${ALLOW_MARKER}）`,
          })
        }
      }
    }

    // 4. 非泛化本机绝对路径（/home/<user> 或 /Users/<user>）
    if (!isSelf) {
      const pathRe = /(?:^|[^A-Za-z0-9_.-])\/(?:home|Users)\/([A-Za-z0-9._-]+)(?:\/|['"`\s,;)\]}]|$)/g
      let match
      while ((match = pathRe.exec(line)) !== null) {
        const user = match[1]
        if (user === '.' || user === '..' || user.startsWith('$') || user.startsWith('<')) continue
        if (!GENERIC_HOME_USERS.has(user.toLowerCase())) {
          findings.push({
            file: normalizedPath,
            line: lineNo,
            rule: 'personal-home-path',
            message: `检测到非泛化用户目录路径 "/home|Users/${user}"，请改用 /home/user 或 /home/alice 等通用占位`,
          })
        }
      }
    }

    // 5. 非标准/非保留段 IPv4 地址
    if (!isSelf) {
      const ipv4Re = /\b((?:[0-9]{1,3}\.){3}[0-9]{1,3})\b/g
      let match
      while ((match = ipv4Re.exec(line)) !== null) {
        const ip = match[1]
        if (isAllowedIpv4(ip)) continue
        if (isLikelyVersionOrOid(line, match.index, ip)) continue
        findings.push({
          file: normalizedPath,
          line: lineNo,
          rule: 'non-standard-ipv4',
          message: `检测到非标准示例 IPv4 地址 "${ip}"，请改用 RFC 5737 示例段（如 192.0.2.x / 198.51.100.x / 203.0.113.x）`,
        })
      }
    }

    // 6. 真实个人邮箱地址
    if (!isSelf) {
      const emailRe = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
      let match
      while ((match = emailRe.exec(line)) !== null) {
        const email = match[1]
        if (isAllowedEmail(email, line, match.index)) continue
        findings.push({
          file: normalizedPath,
          line: lineNo,
          rule: 'personal-email',
          message: `检测到疑似个人邮箱 "${email}"，请改用 example.com 或 GitHub noreply 地址`,
        })
      }
    }

    // 7. 自定义黑名单敏感词（本地 .privacy-denylist.local 或环境变量注入）
    if (!isSelf && denylist.length > 0) {
      const lowerLine = line.toLowerCase()
      for (const term of denylist) {
        if (term.length > 0 && lowerLine.includes(term.toLowerCase())) {
          findings.push({
            file: normalizedPath,
            line: lineNo,
            rule: 'custom-denylist',
            message: `命中自定义隐私黑名单词项（长度 ${term.length}）`,
          })
        }
      }
    }
  }

  return findings
}

export function loadCustomDenylist(rootDir, env = process.env) {
  const terms = []
  const envRaw = env.STARHIVE_PRIVACY_DENYLIST ?? ''
  for (const part of envRaw.split(/[\r\n,]+/)) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && !trimmed.startsWith('#')) {
      terms.push(trimmed)
    }
  }
  const localFile = resolve(rootDir, '.privacy-denylist.local')
  if (existsSync(localFile)) {
    const raw = readFileSync(localFile, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length > 0 && !trimmed.startsWith('#')) {
        terms.push(trimmed)
      }
    }
  }
  return terms
}

function listTargetFiles(rootDir, stagedOnly) {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '--cached', '--others', '--exclude-standard', '-z']
  const out = execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\0').filter(Boolean)
}

export function scanRepository({ rootDir, stagedOnly = false, denylist } = {}) {
  const resolvedRoot = resolve(rootDir ?? process.cwd())
  const activeDenylist = denylist ?? loadCustomDenylist(resolvedRoot)
  const files = listTargetFiles(resolvedRoot, stagedOnly)
  const findings = []

  for (const relPath of files) {
    const absPath = resolve(resolvedRoot, relPath)
    if (!existsSync(absPath)) continue
    let st
    try {
      st = statSync(absPath)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    // 跳过大于 2 MiB 的文件正文（仍检查文件名规则）
    const content = st.size <= 2 * 1024 * 1024 ? readFileSync(absPath, 'utf8') : ''
    findings.push(...scanFileContent({ filePath: relPath, content, denylist: activeDenylist }))
  }

  return { filesScanned: files.length, findings }
}

function parseCliArgs(argv) {
  let stagedOnly = false
  let rootDir = process.cwd()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--staged') {
      stagedOnly = true
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = argv[i + 1]
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-privacy.mjs [--staged] [--root <dir>]')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return { stagedOnly, rootDir }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const { stagedOnly, rootDir } = parseCliArgs(process.argv.slice(2))
  const { filesScanned, findings } = scanRepository({ rootDir, stagedOnly })

  if (findings.length > 0) {
    console.error(`Privacy check failed with ${findings.length} issue(s) across ${filesScanned} file(s):`)
    for (const item of findings) {
      console.error(`  - ${item.file}:${item.line} [${item.rule}] ${item.message}`)
    }
    process.exit(1)
  }

  console.log(`Privacy check passed (${filesScanned} file(s) scanned, 0 issues).`)
}
