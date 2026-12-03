import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..')

const ISO_NOW = '2026-11-24T12:00:00.000Z'
const DEVICE = {
  deviceId: 'dev-1',
  hostname: 'alpha-dev',
  os: 'Linux',
  arch: 'x86_64',
  version: '0.1.0',
  protocol: 1,
  status: 'online',
  lastSeenAt: ISO_NOW,
  configRev: 7,
  home: '/home/alpha',
  caps: ['fs', 'git', 'chat'],
  engines: {
    claude: { status: 'ready', activeVersion: '1.0.0' },
    codex: { status: 'ready', activeVersion: '1.0.0' },
    opencode: { status: 'ready', activeVersion: '1.0.0' },
    agy: { status: 'ready', activeVersion: '1.0.0' },
  },
  metrics: {
    cpuLoad: { load1: 0.25, load5: 0.2, load15: 0.15 },
    mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 4 * 1024 ** 3 },
    disk: { totalBytes: 256 * 1024 ** 3, usedBytes: 64 * 1024 ** 3 },
    uptimeSec: 3600,
  },
}

const PROJECT = {
  deviceId: 'dev-1',
  path: '/home/alpha/projects/starhive',
  addedAt: ISO_NOW,
}

const SESSION = {
  name: 'claude-pw01-abcdef',
  kind: 'claude',
  cwd: '/home/alpha/projects/starhive',
  createdAt: ISO_NOW,
  pid: 1234,
  attachedClients: 0,
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`UI 契约断言失败：${message}`)
  }
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        server.close()
        reject(new Error('无法获取可用端口'))
        return
      }
      const { port } = addr
      server.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // 等待预览服务就绪
    }
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw new Error(`等待预览服务超时：${url}`)
}

async function main() {
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const previewProc = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: WEB_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let previewStderr = ''
  previewProc.stderr?.on('data', chunk => {
    previewStderr += String(chunk)
  })

  let browser
  let page
  const consoleErrors = []
  const pageErrors = []
  try {
    await waitForHttp(baseUrl)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: 'light',
    })
    page = await context.newPage()
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', error => {
      pageErrors.push(error.message)
    })

    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url())
      const p = url.pathname
      let body = { ok: true }
      if (p === '/api/devices') body = { devices: [DEVICE] }
      else if (p === '/api/gateway') body = { version: '0.1.0', protocol: 1, startedAt: ISO_NOW }
      else if (p === '/api/updates') body = { updates: [] }
      else if (p === '/api/artifacts') body = { artifacts: [] }
      else if (p === '/api/config') {
        body = {
          rev: 7,
          params: {
            heartbeatIntervalMs: 5000,
            onlineTimeoutMs: 15000,
            maxWsBufferedBytes: 4 * 1024 * 1024,
          },
        }
      } else if (p === '/api/projects') body = { projects: [PROJECT] }
      else if (p === `/api/devices/${DEVICE.deviceId}/sessions`) body = { sessions: [SESSION] }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      })
    })

    await page.routeWebSocket('**/ws/ui*', ws => {
      ws.onMessage(raw => {
        if (typeof raw !== 'string') return
        let frame
        try {
          frame = JSON.parse(raw)
        } catch {
          return
        }
        if (frame.t !== 'req') return
        let body = {}
        switch (frame.op) {
          case 'devices.subscribe':
            body = { devices: [DEVICE] }
            break
          case 'resume':
            body = { devices: [DEVICE], updates: [], terminals: [] }
            break
          case 'chat.list':
            body = { chats: [] }
            break
          case 'fs.list':
            body = {
              entries: [
                { name: 'README.md', type: 'file', size: 16, mtimeMs: 1732400000000 },
              ],
            }
            break
          case 'git.status':
            body = { branch: 'main', ahead: 0, behind: 0, changes: [] }
            break
          case 'term.open':
            body = { channel: 1 }
            break
          default:
            body = {}
        }
        ws.send(JSON.stringify({ t: 'res', id: frame.id, ok: true, body }))
      })
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByRole('treeitem', { name: /starhive/ }).waitFor({ timeout: 10000 })

    // 1. 检查真实 Chromium CSSOM 中的首条 @layer 顺序声明与层级变量
    const layerCheck = await page.evaluate(() => {
      const sheets = [...document.styleSheets]
      const layerStatements = []
      for (const sheet of sheets) {
        let rules
        try {
          rules = sheet.cssRules
        } catch {
          continue
        }
        for (const rule of rules) {
          if (rule.constructor?.name === 'CSSLayerStatementRule') {
            layerStatements.push([...rule.nameList])
          }
        }
      }
      const style = getComputedStyle(document.documentElement)
      return {
        firstStatement: layerStatements[0] ?? null,
        zPopover: style.getPropertyValue('--z-popover').trim(),
        zModal: style.getPropertyValue('--z-modal').trim(),
        zToast: style.getPropertyValue('--z-toast').trim(),
      }
    })
    assert(
      JSON.stringify(layerCheck.firstStatement) ===
        JSON.stringify(['vendor', 'reset', 'tokens', 'primitives', 'layout', 'features', 'overrides']),
      `CSS @layer 首条顺序声明不符合预期: ${JSON.stringify(layerCheck.firstStatement)}`,
    )
    assert(layerCheck.zPopover === '40', `--z-popover 应为 40，实际 ${layerCheck.zPopover}`)
    assert(layerCheck.zModal === '50', `--z-modal 应为 50，实际 ${layerCheck.zModal}`)
    assert(layerCheck.zToast === '60', `--z-toast 应为 60，实际 ${layerCheck.zToast}`)

    // 2. 设置弹窗（Portal + z-index）+ 内置主题切换 + 自定义 JSON 主题导入
    await page.getByRole('button', { name: '设置' }).click()
    const settingsDialog = page.getByRole('dialog', { name: '设置' })
    await settingsDialog.waitFor()

    const modalPlacement = await page.evaluate(() => {
      const portalRoot = document.getElementById('starhive-overlay-root')
      const scrim = document.querySelector('#starhive-overlay-root .scrim')
      const dialog = scrim?.querySelector('[role="dialog"]')
      return {
        inPortal: Boolean(portalRoot && dialog && portalRoot.contains(dialog)),
        scrimZ: scrim ? getComputedStyle(scrim).zIndex : null,
      }
    })
    assert(modalPlacement.inPortal, '设置弹窗未渲染在 #starhive-overlay-root 内')
    assert(modalPlacement.scrimZ === '50', `设置遮罩 z-index 应为 50，实际 ${modalPlacement.scrimZ}`)

    await settingsDialog.getByRole('button', { name: 'GitHub Light' }).click()
    const githubThemeState = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.dataset.scheme,
      pri: getComputedStyle(document.documentElement).getPropertyValue('--pri').trim(),
    }))
    assert(githubThemeState.theme === 'github-light', '切换 GitHub Light 失败')
    assert(githubThemeState.pri === '#0969da', `GitHub Light --pri 异常: ${githubThemeState.pri}`)

    await settingsDialog.getByRole('button', { name: '深色', exact: true }).click()
    await settingsDialog.getByRole('button', { name: 'Catppuccin Mocha' }).click()
    const mochaState = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.dataset.scheme,
      bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      hlKeyword: getComputedStyle(document.documentElement).getPropertyValue('--hl-keyword').trim(),
    }))
    assert(mochaState.theme === 'catppuccin-mocha' && mochaState.scheme === 'dark', 'Catppuccin Mocha 未激活')
    assert(mochaState.bg === '#181825', `Catppuccin Mocha --bg 异常: ${mochaState.bg}`)
    assert(mochaState.hlKeyword === '#cba6f7', `Catppuccin Mocha --hl-keyword 异常: ${mochaState.hlKeyword}`)

    await settingsDialog.getByRole('button', { name: '导入主题 JSON…' }).click()
    await settingsDialog.getByLabel('主题 JSON 配置').fill(
      JSON.stringify({
        schemaVersion: 1,
        meta: { id: 'pw-night', name: 'Playwright 夜色', appearance: 'dark' },
        palette: {
          surface: { bg: '#10141e' },
          interaction: { pri: '#38bdf8' },
        },
      }),
    )
    await settingsDialog.getByRole('button', { name: '导入并应用' }).click()
    const customState = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      pri: getComputedStyle(document.documentElement).getPropertyValue('--pri').trim(),
    }))
    assert(customState.theme === 'pw-night', `导入自定义主题未激活: ${customState.theme}`)
    assert(customState.bg === '#10141e', `自定义主题 --bg 异常: ${customState.bg}`)
    assert(customState.pri === '#38bdf8', `自定义主题 --pri 异常: ${customState.pri}`)

    await page.keyboard.press('Escape')
    await settingsDialog.waitFor({ state: 'detached' })

    // 3. 侧栏项目 + 直达新建草稿页、项目右键菜单（Portal + z-index 40 + 视口内）与 F1 命令面板（z-index 51）
    const newChatBtn = page.getByRole('button', { name: /在 starhive 中新建对话/ })
    await newChatBtn.waitFor({ state: 'visible' })
    const newChatBtnHandle = await newChatBtn.elementHandle()
    await page.waitForFunction(
      el => Boolean(el && 'disabled' in el && !el.disabled),
      newChatBtnHandle,
      { timeout: 10000 },
    )
    await newChatBtn.click()
    assert(
      (await page.getByRole('menu').count()) === 0,
      '点击侧栏项目 + 不应再弹出中间下拉菜单',
    )
    const draftView = page.locator('.task-draft')
    await draftView.waitFor({ state: 'visible' })

    const projectRow = page.getByRole('treeitem', { name: /^starhive/ })
    await projectRow.click({ button: 'right' })
    const contextMenu = page.getByRole('menu', { name: '项目操作' })
    await contextMenu.waitFor()
    const menuBox = await contextMenu.boundingBox()
    assert(menuBox !== null, '项目右键菜单未获得布局盒')
    assert(
      menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1280 && menuBox.y + menuBox.height <= 800,
      `项目右键菜单超出视口: ${JSON.stringify(menuBox)}`,
    )
    const menuMeta = await page.evaluate(() => {
      const root = document.getElementById('starhive-overlay-root')
      const menu = root?.querySelector('.menu')
      return {
        inPortal: Boolean(menu),
        zIndex: menu ? getComputedStyle(menu).zIndex : null,
      }
    })
    assert(menuMeta.inPortal, '项目右键菜单未挂到 #starhive-overlay-root')
    assert(menuMeta.zIndex === '40', `ContextMenu z-index 应为 40，实际 ${menuMeta.zIndex}`)

    await page.keyboard.press('Escape')
    await contextMenu.waitFor({ state: 'detached' })

    await page.keyboard.press('F1')
    const paletteDialog = page.getByRole('dialog', { name: '命令面板' })
    await paletteDialog.waitFor()
    const palMeta = await page.evaluate(() => {
      const pal = document.querySelector('#starhive-overlay-root .pal')
      return {
        inPortal: Boolean(pal),
        zIndex: pal ? getComputedStyle(pal).zIndex : null,
      }
    })
    assert(palMeta.inPortal, '命令面板未挂到 #starhive-overlay-root')
    assert(palMeta.zIndex === '51', `命令面板 z-index 应为 51，实际 ${palMeta.zIndex}`)
    await page.keyboard.press('Escape')
    await paletteDialog.waitFor({ state: 'detached' })

    // 4. 收窄视口（1024x720）检查无横向溢出
    await page.setViewportSize({ width: 1024, height: 720 })
    await page.waitForTimeout(120)
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    assert(
      overflow.scrollWidth <= overflow.innerWidth,
      `1024px 视口出现横向溢出: scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth}`,
    )

    assert(consoleErrors.length === 0, `页面存在 console.error: ${consoleErrors.join(' | ')}`)
    assert(pageErrors.length === 0, `页面存在未捕获异常: ${pageErrors.join(' | ')}`)

    console.log(
      '✓ Playwright 真机 UI 契约验证通过：CSS @layer 顺序、Portal 挂载/z-index、主题插件实时切换与 JSON 导入、1024px 无横向溢出全部正常。',
    )
  } catch (err) {
    const bodyText = page
      ? await page
          .evaluate(() => document.body.innerText.slice(0, 400))
          .catch(() => '<unavailable>')
      : '<no-page>'
    console.error('verify-ui-layers 失败诊断:', {
      consoleErrors,
      pageErrors,
      bodyText,
    })
    throw err
  } finally {
    if (browser !== undefined) {
      await browser.close().catch(() => undefined)
    }
    if (!previewProc.killed) {
      previewProc.kill('SIGTERM')
    }
    if (previewStderr.trim() !== '') {
      // 仅在出错排查或异常关闭时保留输出
      process.exitCode = process.exitCode ?? 0
    }
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
