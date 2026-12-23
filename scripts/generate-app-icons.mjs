#!/usr/bin/env node
/**
 * Starhive 全平台统一主 Icon（09 · 银翼星环 / Orbital Eclipse）生成脚本。
 *
 * 单一矢量源（Single Source of Truth）生成以下资产：
 * - macOS:   apps/desktop/build/icon.png (1024px HIG 超椭圆) & apps/desktop/build/icon.icns
 * - Windows: apps/desktop/build/icon.ico (16/24/32/48/64/128/256px 多帧 PNG 封装)
 * - Android: mipmap-anydpi-v26/ic_launcher{,_round}.xml
 *            drawable/ic_launcher_{background,foreground,monochrome}.xml
 *            drawable/ic_stat_starhive.xml (24dp 纯白单色通知小图标)
 *            mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}/ic_launcher{,_round}.png
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

/**
 * 09 · 银翼星环（Orbital Eclipse）精确几何常量（108x108 坐标系，中心 54,54）：
 * - 外圆: (0, 0), r = 27.5
 * - 内裁切圆: (5.2, -5.2), r = 21.5
 * - 交点: P1 = (26.638, -6.831), P2 = (6.831, -26.638)
 * - 主星: (15.5, -15.5), r = 7.8（最远距中心 29.72 < 33，完全落在 Android 66dp 安全圆内）
 */
export const ORBITAL_ECLIPSE_CRESCENT_PATH_CENTERED =
  'M 26.638 -6.831 A 27.5 27.5 0 1 1 6.831 -26.638 A 21.5 21.5 0 1 0 26.638 -6.831 Z'

export const ORBITAL_ECLIPSE_CRESCENT_PATH_108 =
  'M 80.638 47.169 A 27.5 27.5 0 1 1 60.831 27.362 A 21.5 21.5 0 1 0 80.638 47.169 Z'

/** 构造 09 · 银翼星环完整 SVG（用于 Playwright 渲染各尺寸 PNG）。 */
export function buildOrbitalEclipseSvg({
  canvasSize = 1024,
  inset = 0,
  cornerRadius = 0,
  shape = 'rect',
  symbolScale = 1.0,
  dropShadow = false,
  innerRim = false,
} = {}) {
  const boxSize = canvasSize - inset * 2
  const scaleToBox = boxSize / 108
  const clipId = 'icon-clip'
  const shadowId = 'icon-shadow'

  const clipShape =
    shape === 'circle'
      ? `<circle cx="${canvasSize / 2}" cy="${canvasSize / 2}" r="${boxSize / 2}"/>`
      : `<rect x="${inset}" y="${inset}" width="${boxSize}" height="${boxSize}" rx="${cornerRadius}" ry="${cornerRadius}"/>`

  const rimStroke = innerRim
    ? shape === 'circle'
      ? `<circle cx="${canvasSize / 2}" cy="${canvasSize / 2}" r="${boxSize / 2 - 1}" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2"/>`
      : `<rect x="${inset + 1}" y="${inset + 1}" width="${boxSize - 2}" height="${boxSize - 2}" rx="${Math.max(0, cornerRadius - 1)}" ry="${Math.max(0, cornerRadius - 1)}" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2"/>`
    : ''

  const shadowFilter = dropShadow
    ? `<filter id="${shadowId}" x="-15%" y="-15%" width="130%" height="135%">
        <feDropShadow dx="0" dy="${Math.round(canvasSize * 0.018)}" stdDeviation="${Math.round(canvasSize * 0.022)}" flood-color="#020617" flood-opacity="0.38"/>
      </filter>`
    : ''

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}">
  <defs>
    ${shadowFilter}
    <clipPath id="${clipId}">${clipShape}</clipPath>
    <linearGradient id="oe-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#141e3b"/>
      <stop offset="50%" stop-color="#0b1124"/>
      <stop offset="100%" stop-color="#050812"/>
    </linearGradient>
    <radialGradient id="oe-halo" cx="65%" cy="34%" r="52%">
      <stop offset="0%" stop-color="#60a5fa" stop-opacity="0.38"/>
      <stop offset="55%" stop-color="#3b82f6" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="oe-ring" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0%" stop-color="#64748b"/>
      <stop offset="45%" stop-color="#e2e8f0"/>
      <stop offset="100%" stop-color="#ffffff"/>
    </linearGradient>
    <radialGradient id="oe-dot" cx="35%" cy="35%" r="65%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="60%" stop-color="#bae6fd"/>
      <stop offset="100%" stop-color="#38bdf8"/>
    </radialGradient>
  </defs>
  <g${dropShadow ? ` filter="url(#${shadowId})"` : ''}>
    <g clip-path="url(#${clipId})">
      <g transform="translate(${inset},${inset}) scale(${scaleToBox.toFixed(6)})">
        <rect width="108" height="108" fill="url(#oe-bg)"/>
        <rect width="108" height="108" fill="url(#oe-halo)"/>
        <g transform="translate(54,54) scale(${symbolScale.toFixed(4)})">
          <path d="${ORBITAL_ECLIPSE_CRESCENT_PATH_CENTERED}" fill="url(#oe-ring)"/>
          <circle cx="0" cy="0" r="27.2" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="1"/>
          <circle cx="15.5" cy="-15.5" r="7.8" fill="url(#oe-dot)"/>
        </g>
      </g>
    </g>
    ${rimStroke}
  </g>
</svg>`
}

/** 封装标准 Apple ICNS 容器（支持 PNG 载荷块 icp4/icp5/icp6/ic07/ic08/ic09/ic10）。 */
export function encodeIcns(entries) {
  let totalLen = 8
  for (const { png } of entries) {
    totalLen += 8 + png.length
  }
  const out = Buffer.alloc(totalLen)
  out.write('icns', 0, 4, 'ascii')
  out.writeUInt32BE(totalLen, 4)
  let offset = 8
  for (const { type, png } of entries) {
    out.write(type, offset, 4, 'ascii')
    out.writeUInt32BE(8 + png.length, offset + 4)
    png.copy(out, offset + 8)
    offset += 8 + png.length
  }
  return out
}

/** 封装标准 Windows ICO 多帧 PNG 容器。 */
export function encodeIco(frames) {
  const count = frames.length
  const headerSize = 6 + count * 16
  let dataSize = 0
  for (const { png } of frames) dataSize += png.length
  const out = Buffer.alloc(headerSize + dataSize)

  out.writeUInt16LE(0, 0) // reserved
  out.writeUInt16LE(1, 2) // image type: 1 = icon
  out.writeUInt16LE(count, 4)

  let dataOffset = headerSize
  for (let i = 0; i < count; i += 1) {
    const { size, png } = frames[i]
    const dirOffset = 6 + i * 16
    out.writeUInt8(size >= 256 ? 0 : size, dirOffset)
    out.writeUInt8(size >= 256 ? 0 : size, dirOffset + 1)
    out.writeUInt8(0, dirOffset + 2) // color palette
    out.writeUInt8(0, dirOffset + 3) // reserved
    out.writeUInt16LE(1, dirOffset + 4) // color planes
    out.writeUInt16LE(32, dirOffset + 6) // bits per pixel
    out.writeUInt32LE(png.length, dirOffset + 8)
    out.writeUInt32LE(dataOffset, dirOffset + 12)
    png.copy(out, dataOffset)
    dataOffset += png.length
  }
  return out
}

/** 生成 Android Adaptive Icon XML 及 VectorDrawable 资源文本。 */
export function buildAndroidVectorAssets() {
  const adaptiveIconXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`

  const backgroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:pathData="M0,0h108v108h-108z">
        <aapt:attr name="android:fillColor">
            <gradient
                android:type="linear"
                android:startX="0"
                android:startY="0"
                android:endX="108"
                android:endY="108">
                <item android:color="#FF141E3B" android:offset="0.0" />
                <item android:color="#FF0B1124" android:offset="0.5" />
                <item android:color="#FF050812" android:offset="1.0" />
            </gradient>
        </aapt:attr>
    </path>
    <path android:pathData="M0,0h108v108h-108z">
        <aapt:attr name="android:fillColor">
            <gradient
                android:type="radial"
                android:centerX="70.2"
                android:centerY="36.72"
                android:gradientRadius="56.16">
                <item android:color="#6160A5FA" android:offset="0.0" />
                <item android:color="#143B82F6" android:offset="0.55" />
                <item android:color="#00000000" android:offset="1.0" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`

  const foregroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <!-- 偏心日食铂金光环（严格位于 66dp 安全圆内） -->
    <path android:pathData="${ORBITAL_ECLIPSE_CRESCENT_PATH_108}">
        <aapt:attr name="android:fillColor">
            <gradient
                android:type="linear"
                android:startX="26.5"
                android:startY="81.5"
                android:endX="81.5"
                android:endY="26.5">
                <item android:color="#FF64748B" android:offset="0.0" />
                <item android:color="#FFE2E8F0" android:offset="0.45" />
                <item android:color="#FFFFFFFF" android:offset="1.0" />
            </gradient>
        </aapt:attr>
    </path>
    <!-- 细微完整轨道暗线 -->
    <path
        android:pathData="M54,26.8A27.2,27.2 0 1,1 54,81.2A27.2,27.2 0 1,1 54,26.8Z"
        android:strokeWidth="1"
        android:strokeColor="#29FFFFFF" />
    <!-- 右上悬浮冷蓝高光主星 -->
    <path android:pathData="M69.5,30.7A7.8,7.8 0 1,1 69.5,46.3A7.8,7.8 0 1,1 69.5,30.7Z">
        <aapt:attr name="android:fillColor">
            <gradient
                android:type="radial"
                android:centerX="67.16"
                android:centerY="36.16"
                android:gradientRadius="10.14">
                <item android:color="#FFFFFFFF" android:offset="0.0" />
                <item android:color="#FFBAE6FD" android:offset="0.6" />
                <item android:color="#FF38BDF8" android:offset="1.0" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`

  const monochromeXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="${ORBITAL_ECLIPSE_CRESCENT_PATH_108}" />
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M69.5,30.7A7.8,7.8 0 1,1 69.5,46.3A7.8,7.8 0 1,1 69.5,30.7Z" />
</vector>
`

  // 24dp 通知栏纯白单色小图标：按比例从 66dp 安全区映射到 24dp 画布（中心 12,12，缩放 0.345）
  const statStarhiveXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <group
        android:translateX="12"
        android:translateY="12"
        android:scaleX="0.345"
        android:scaleY="0.345">
        <path
            android:fillColor="#FFFFFFFF"
            android:pathData="${ORBITAL_ECLIPSE_CRESCENT_PATH_CENTERED}" />
        <path
            android:fillColor="#FFFFFFFF"
            android:pathData="M15.5,-23.3A7.8,7.8 0 1,1 15.5,-7.7A7.8,7.8 0 1,1 15.5,-23.3Z" />
    </group>
</vector>
`

  return {
    adaptiveIconXml,
    backgroundXml,
    foregroundXml,
    monochromeXml,
    statStarhiveXml,
  }
}

async function renderSvgToPng(page, svgMarkup, size) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(
    `<!doctype html><html><body style="margin:0;padding:0;background:transparent;overflow:hidden;">${svgMarkup}</body></html>`,
  )
  return await page.screenshot({
    type: 'png',
    omitBackground: true,
    clip: { x: 0, y: 0, width: size, height: size },
  })
}

function writeAsset(relPath, content) {
  const fullPath = resolve(REPO_ROOT, relPath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
  return fullPath
}

export async function generateAllIcons() {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ deviceScaleFactor: 1 })
    const page = await context.newPage()

    // 1. macOS icon.png (1024px HIG 超椭圆) & icon.icns
    const macSizes = [
      { type: 'icp4', size: 16 },
      { type: 'icp5', size: 32 },
      { type: 'icp6', size: 64 },
      { type: 'ic07', size: 128 },
      { type: 'ic08', size: 256 },
      { type: 'ic09', size: 512 },
      { type: 'ic10', size: 1024 },
    ]
    const icnsEntries = []
    let mac1024Png = null
    for (const { type, size } of macSizes) {
      const inset = size >= 64 ? Math.round(size * 0.098) : Math.round(size * 0.06)
      const box = size - inset * 2
      const cornerRadius = Math.round(box * 0.225)
      const svg = buildOrbitalEclipseSvg({
        canvasSize: size,
        inset,
        cornerRadius,
        shape: 'rect',
        symbolScale: size <= 32 ? 1.24 : 1.16,
        dropShadow: size >= 128,
        innerRim: size >= 64,
      })
      const png = await renderSvgToPng(page, svg, size)
      icnsEntries.push({ type, png })
      if (size === 1024) mac1024Png = png
    }
    writeAsset('apps/desktop/build/icon.png', mac1024Png)
    writeAsset('apps/desktop/build/icon.icns', encodeIcns(icnsEntries))

    // 2. Windows icon.ico (16/24/32/48/64/128/256px)
    const winSizes = [16, 24, 32, 48, 64, 128, 256]
    const icoFrames = []
    for (const size of winSizes) {
      const inset = size >= 64 ? Math.round(size * 0.04) : 0
      const box = size - inset * 2
      const cornerRadius = Math.round(box * 0.22)
      const svg = buildOrbitalEclipseSvg({
        canvasSize: size,
        inset,
        cornerRadius,
        shape: 'rect',
        symbolScale: size <= 32 ? 1.24 : 1.16,
        dropShadow: false,
        innerRim: size >= 64,
      })
      const png = await renderSvgToPng(page, svg, size)
      icoFrames.push({ size, png })
    }
    writeAsset('apps/desktop/build/icon.ico', encodeIco(icoFrames))

    // 3. Android VectorDrawable & Adaptive Icon XMLs
    const androidResRoot = 'apps/android/android/app/src/main/res'
    const vectors = buildAndroidVectorAssets()
    writeAsset(`${androidResRoot}/mipmap-anydpi-v26/ic_launcher.xml`, vectors.adaptiveIconXml)
    writeAsset(`${androidResRoot}/mipmap-anydpi-v26/ic_launcher_round.xml`, vectors.adaptiveIconXml)
    writeAsset(`${androidResRoot}/drawable/ic_launcher_background.xml`, vectors.backgroundXml)
    writeAsset(`${androidResRoot}/drawable/ic_launcher_foreground.xml`, vectors.foregroundXml)
    writeAsset(`${androidResRoot}/drawable/ic_launcher_monochrome.xml`, vectors.monochromeXml)
    writeAsset(`${androidResRoot}/drawable/ic_stat_starhive.xml`, vectors.statStarhiveXml)

    // 4. Android legacy/fallback density PNGs (mdpi..xxxhdpi)
    const androidDensities = [
      { dir: 'mipmap-mdpi', size: 48 },
      { dir: 'mipmap-hdpi', size: 72 },
      { dir: 'mipmap-xhdpi', size: 96 },
      { dir: 'mipmap-xxhdpi', size: 144 },
      { dir: 'mipmap-xxxhdpi', size: 192 },
    ]
    for (const { dir, size } of androidDensities) {
      const squareSvg = buildOrbitalEclipseSvg({
        canvasSize: size,
        inset: Math.round(size * 0.04),
        cornerRadius: Math.round(size * 0.21),
        shape: 'rect',
        symbolScale: 1.14,
        dropShadow: false,
        innerRim: true,
      })
      const roundSvg = buildOrbitalEclipseSvg({
        canvasSize: size,
        inset: Math.round(size * 0.04),
        shape: 'circle',
        symbolScale: 1.12,
        dropShadow: false,
        innerRim: true,
      })
      writeAsset(
        `${androidResRoot}/${dir}/ic_launcher.png`,
        await renderSvgToPng(page, squareSvg, size),
      )
      writeAsset(
        `${androidResRoot}/${dir}/ic_launcher_round.png`,
        await renderSvgToPng(page, roundSvg, size),
      )
    }

    await context.close()
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateAllIcons()
    .then(() => {
      console.log('✓ Generated all Starhive Orbital Eclipse app icons (macOS, Windows, Android)')
    })
    .catch(err => {
      console.error('✗ Failed to generate app icons:', err)
      process.exitCode = 1
    })
}
