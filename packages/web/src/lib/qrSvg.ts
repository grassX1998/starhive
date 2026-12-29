/**
 * 零外部依赖轻量 ISO/IEC 18004 QR Code 编码器（Byte 模式，ECC-L，Version 1–22）：
 * - 最大支持 1003 字节载荷，完整覆盖 `starhive-pair-v2:<base64url>`（含紧凑 `tn` + `lanEndpoints`）与 `v1` 配对令牌；
 * - 输出纯 SVG 路径字符串与布尔矩阵，供管理端设置页与添加设备弹窗渲染给桌面/Android 扫码入域。
 */

interface QrVersionSpec {
  version: number
  totalDataBytes: number
  ecPerBlock: number
  blocks: readonly [number, number][] // [blockCount, dataBytesPerBlock]
  alignment: readonly number[]
}

// ISO/IEC 18004 Table 9 (ECC Level L, Versions 1..22)
const QR_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalDataBytes: 19, ecPerBlock: 7, blocks: [[1, 19]], alignment: [] },
  { version: 2, totalDataBytes: 34, ecPerBlock: 10, blocks: [[1, 34]], alignment: [6, 18] },
  { version: 3, totalDataBytes: 55, ecPerBlock: 15, blocks: [[1, 55]], alignment: [6, 22] },
  { version: 4, totalDataBytes: 80, ecPerBlock: 20, blocks: [[1, 80]], alignment: [6, 26] },
  { version: 5, totalDataBytes: 108, ecPerBlock: 26, blocks: [[1, 108]], alignment: [6, 30] },
  { version: 6, totalDataBytes: 136, ecPerBlock: 18, blocks: [[2, 68]], alignment: [6, 34] },
  { version: 7, totalDataBytes: 156, ecPerBlock: 20, blocks: [[2, 78]], alignment: [6, 22, 38] },
  { version: 8, totalDataBytes: 194, ecPerBlock: 24, blocks: [[2, 97]], alignment: [6, 24, 42] },
  { version: 9, totalDataBytes: 232, ecPerBlock: 30, blocks: [[2, 116]], alignment: [6, 26, 46] },
  { version: 10, totalDataBytes: 274, ecPerBlock: 18, blocks: [[2, 68], [2, 69]], alignment: [6, 28, 50] },
  { version: 11, totalDataBytes: 324, ecPerBlock: 20, blocks: [[4, 81]], alignment: [6, 30, 54] },
  { version: 12, totalDataBytes: 370, ecPerBlock: 24, blocks: [[2, 92], [2, 93]], alignment: [6, 32, 58] },
  { version: 13, totalDataBytes: 428, ecPerBlock: 26, blocks: [[4, 107]], alignment: [6, 34, 62] },
  { version: 14, totalDataBytes: 461, ecPerBlock: 30, blocks: [[3, 115], [1, 116]], alignment: [6, 26, 46, 66] },
  { version: 15, totalDataBytes: 523, ecPerBlock: 22, blocks: [[5, 87], [1, 88]], alignment: [6, 26, 48, 70] },
  { version: 16, totalDataBytes: 589, ecPerBlock: 24, blocks: [[5, 98], [1, 99]], alignment: [6, 26, 50, 74] },
  { version: 17, totalDataBytes: 647, ecPerBlock: 28, blocks: [[1, 107], [5, 108]], alignment: [6, 30, 54, 78] },
  { version: 18, totalDataBytes: 721, ecPerBlock: 30, blocks: [[5, 120], [1, 121]], alignment: [6, 30, 56, 82] },
  { version: 19, totalDataBytes: 795, ecPerBlock: 28, blocks: [[3, 113], [4, 114]], alignment: [6, 30, 58, 86] },
  { version: 20, totalDataBytes: 861, ecPerBlock: 28, blocks: [[3, 107], [5, 108]], alignment: [6, 34, 62, 90] },
  { version: 21, totalDataBytes: 932, ecPerBlock: 28, blocks: [[4, 116], [4, 117]], alignment: [6, 28, 50, 72, 94] },
  { version: 22, totalDataBytes: 1006, ecPerBlock: 28, blocks: [[2, 111], [7, 112]], alignment: [6, 26, 50, 74, 98] },
]

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return rem
}

function encodeDataCodewords(payload: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1)
  }
  // Byte mode indicator (0100) + character count (8 bits for v1..9, 16 bits for v10..26)
  pushBits(0b0100, 4)
  pushBits(payload.length, spec.version <= 9 ? 8 : 16)
  for (const b of payload) pushBits(b, 8)

  const maxBits = spec.totalDataBytes * 8
  const term = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < term; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(spec.totalDataBytes)
  for (let i = 0; i < bits.length / 8; i += 1) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i * 8 + j]!
    out[i] = byte
  }
  const padBytes = [0xec, 0x11]
  for (let i = bits.length / 8, p = 0; i < spec.totalDataBytes; i += 1, p += 1) {
    out[i] = padBytes[p & 1]!
  }
  return out
}

function interleaveBlocks(rawData: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (const [count, size] of spec.blocks) {
    for (let i = 0; i < count; i += 1) {
      const slice = rawData.subarray(offset, offset + size)
      offset += size
      dataBlocks.push(slice)
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock))
    }
  }
  const maxData = Math.max(...dataBlocks.map(b => b.length))
  const totalBytes = rawData.length + ecBlocks.length * spec.ecPerBlock
  const out = new Uint8Array(totalBytes)
  let pos = 0
  for (let col = 0; col < maxData; col += 1) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out[pos++] = blk[col]!
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (const blk of ecBlocks) out[pos++] = blk[col]!
  }
  return out
}

function bchFormatBits(mask: number): number {
  // ECC-L = 01 (2 bits) + mask (3 bits)
  const data = (0b01 << 3) | (mask & 7)
  let rem = data << 10
  for (let i = 4; i >= 0; i -= 1) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i
  }
  return ((data << 10) | rem) ^ 0x5412
}

function bchVersionBits(version: number): number {
  let rem = version << 12
  for (let i = 5; i >= 0; i -= 1) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i
  }
  return (version << 12) | rem
}

/** 将 UTF-8 字符串编码为标准 QR Code 布尔矩阵（`size × size`）。 */
export function encodeQrMatrix(text: string): { size: number; modules: boolean[][] } {
  const payload = new TextEncoder().encode(text)
  const spec = QR_SPECS.find(s => {
    const headerBytes = s.version <= 9 ? 2 : 3
    return payload.length + headerBytes <= s.totalDataBytes
  })
  if (spec === undefined) {
    throw new Error(`QR payload too large (${payload.length} bytes)`)
  }

  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunc = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r]![c] = dark
    isFunc[r]![c] = true
  }

  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFunc(top + dr, left + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  const lastAlign = spec.alignment.length - 1
  for (let ri = 0; ri < spec.alignment.length; ri += 1) {
    for (let ci = 0; ci < spec.alignment.length; ci += 1) {
      // 仅跳过与三个角点 Finder Pattern 重叠的位置；绝不可按 isFunc 跳过第 6 行/列的对齐图案。
      if (
        (ri === 0 && ci === 0) ||
        (ri === 0 && ci === lastAlign) ||
        (ri === lastAlign && ci === 0)
      ) {
        continue
      }
      const r = spec.alignment[ri]!
      const c = spec.alignment[ci]!
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format & dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(8, i, false)
    setFunc(i, 8, false)
  }
  setFunc(size - 8, 8, true)

  if (spec.version >= 7) {
    const vBits = bchVersionBits(spec.version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      setFunc(r, c, bit)
      setFunc(c, r, bit)
    }
  }

  const codewords = interleaveBlocks(encodeDataCodewords(payload, spec), spec)
  // Place data bits in zig-zag order + apply mask 0 ((r + c) % 2 === 0)
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (isFunc[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1
          bitIndex += 1
        }
        if ((r + c) % 2 === 0) dark = !dark
        modules[r]![c] = dark
      }
    }
  }

  // ISO/IEC 18004 Figure 25：第一份 Format Information（左上角）与第二份（右上/左下）严格按 [row][col] 放置。
  const fmt = bchFormatBits(0)
  for (let i = 0; i <= 5; i += 1) modules[i]![8] = ((fmt >>> i) & 1) === 1
  modules[7]![8] = ((fmt >>> 6) & 1) === 1
  modules[8]![8] = ((fmt >>> 7) & 1) === 1
  modules[8]![7] = ((fmt >>> 8) & 1) === 1
  for (let i = 9; i < 15; i += 1) modules[8]![14 - i] = ((fmt >>> i) & 1) === 1
  for (let i = 0; i < 8; i += 1) modules[8]![size - 1 - i] = ((fmt >>> i) & 1) === 1
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i]![8] = ((fmt >>> i) & 1) === 1

  return { size, modules }
}

/** 将 QR 矩阵转为紧凑可缩放 SVG 路径数据（含标准 4 模块静默白边）。 */
export function buildQrSvgData(text: string, quietZone = 4): { viewBoxSize: number; path: string } {
  const { size, modules } = encodeQrMatrix(text)
  const parts: string[] = []
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return {
    viewBoxSize: size + quietZone * 2,
    path: parts.join(''),
  }
}
