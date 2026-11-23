import { createHash } from 'node:crypto'

import {
  MANAGED_ENGINES,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  isStandardBase64,
  type AgentTextBlob,
  type EffectiveAgentConfig,
} from '@starhive/protocol'

/**
 * Agent 配置 blob 拉取（Phase C W2）。
 *
 * broker 按 `agentConfig.blobGet`（≤512 KiB/块）把引用到的正文/附件拉齐，
 * 校验 sha256 与声明大小后才允许原子切换配置 rev。
 */

export interface BlobChunk {
  data: string
  eof: boolean
  totalSize: number
}

export type BlobGetter = (
  sha256: string,
  offset: number,
  length: number,
) => Promise<BlobChunk>

export class BlobError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BlobError'
  }
}

export interface BlobRef {
  sha256: string
  size: number
}

function addTextRef(refs: Map<string, BlobRef>, value: unknown): void {
  if (value === null || typeof value !== 'object') return
  const blob = value as AgentTextBlob
  if (typeof blob.blob !== 'string' || typeof blob.size !== 'number') return
  const existing = refs.get(blob.blob)
  if (existing === undefined || existing.size < blob.size) {
    refs.set(blob.blob, { sha256: blob.blob, size: blob.size })
  }
}

/** 有效配置引用的全部 blob（正文、附件、子代理 prompt、全局指令）。 */
export function collectBlobRefs(config: EffectiveAgentConfig): BlobRef[] {
  const refs = new Map<string, BlobRef>()
  addTextRef(refs, config.instructions.text)
  addTextRef(refs, config.instructions.deviceAppend)
  for (const engine of MANAGED_ENGINES) {
    addTextRef(refs, config.instructions.byEngine?.[engine]?.append)
  }
  for (const skill of config.skills) {
    addTextRef(refs, skill.body)
    for (const file of skill.files) {
      const existing = refs.get(file.sha256)
      if (existing === undefined || existing.size < file.size) {
        refs.set(file.sha256, { sha256: file.sha256, size: file.size })
      }
    }
  }
  for (const agent of config.agents) addTextRef(refs, agent.prompt)
  addTextRef(refs, config.opencode?.omoSlim?.orchestratorAppend)
  return [...refs.values()].sort((left, right) => left.sha256.localeCompare(right.sha256))
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 拉取并校验单个 blob。 */
export async function fetchBlob(ref: BlobRef, getter: BlobGetter): Promise<Buffer> {
  const chunks: Buffer[] = []
  let offset = 0
  let total = ref.size
  for (;;) {
    const length = Math.max(1, Math.min(MAX_AGENT_BLOB_CHUNK_BYTES, Math.max(ref.size - offset, 1)))
    const response = await getter(ref.sha256, offset, length)
    if (!isStandardBase64(response.data)) {
      throw new BlobError(`blob ${ref.sha256} returned invalid base64`)
    }
    const chunk = Buffer.from(response.data, 'base64')
    total = response.totalSize
    if (total !== ref.size) {
      throw new BlobError(`blob ${ref.sha256} size mismatch: expected ${ref.size}, got ${total}`)
    }
    if (offset + chunk.byteLength > ref.size) {
      throw new BlobError(`blob ${ref.sha256} returned more bytes than declared`)
    }
    chunks.push(chunk)
    offset += chunk.byteLength
    if (response.eof) break
    if (chunk.byteLength === 0) {
      throw new BlobError(`blob ${ref.sha256} returned an empty non-final chunk`)
    }
    if (offset >= ref.size) break
  }
  const content = Buffer.concat(chunks)
  if (content.byteLength !== ref.size) {
    throw new BlobError(
      `blob ${ref.sha256} truncated: got ${content.byteLength} of ${ref.size} bytes`,
    )
  }
  if (sha256Hex(content) !== ref.sha256) {
    throw new BlobError(`blob ${ref.sha256} sha256 mismatch`)
  }
  return content
}

/** 拉取全部 blob，返回 sha256 → 内容。 */
export async function fetchBlobs(
  refs: readonly BlobRef[],
  getter: BlobGetter,
): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>()
  for (const ref of refs) {
    result.set(ref.sha256, await fetchBlob(ref, getter))
  }
  return result
}

export { sha256Hex }
