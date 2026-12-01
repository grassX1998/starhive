import { z } from 'zod'

import { nonEmptyStringSchema, sha256HexSchema } from './common.js'

/** 制品 sha256：64 位小写十六进制（与 common.sha256HexSchema 同一定义）。 */
export const sha256Schema = sha256HexSchema

/** 制品协议区间：broker 只接受 [min, max] 内的 PROTOCOL_VERSION。 */
export const protocolRangeSchema = z
  .object({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  })
  .strict()
  .refine(range => range.min <= range.max, {
    message: 'protocol.min must be <= protocol.max',
    path: ['protocol'],
  })

export type ProtocolRange = z.infer<typeof protocolRangeSchema>

/**
 * 外置制品 manifest（与 tgz 同目录，另有 .manifest.sig）。
 * 字段以 architecture.md §3 为准：name、version、protocol 区间、sha256、node、platform。
 */
export const artifactManifestSchema = z
  .object({
    name: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: protocolRangeSchema,
    sha256: sha256Schema,
    node: nonEmptyStringSchema,
    platform: nonEmptyStringSchema,
  })
  .strict()

export type ArtifactManifest = z.infer<typeof artifactManifestSchema>

/**
 * 制品种类：由 manifest.name 归一化得到。
 * runtime/launcher 是设备安装制品，与 broker 一样走制品仓库与签名校验。
 */
export const ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher'] as const

export const artifactKindSchema = z.enum(ARTIFACT_KINDS)

export type ArtifactKind = z.infer<typeof artifactKindSchema>

/** manifest.name 归一化为制品种类；runtime/launcher 也作为签名制品管理。 */
export function artifactKindOfName(name: string): ArtifactKind | undefined {
  const base = name.startsWith('@') ? (name.split('/')[1] ?? '') : name
  if (base === 'gateway' || base === 'starhive-gateway') return 'gateway'
  if (base === 'broker' || base === 'starhive-broker') return 'broker'
  if (base === 'runtime' || base === 'starhive-runtime') return 'runtime'
  if (base === 'launcher' || base === 'starhive-launcher') return 'launcher'
  return undefined
}
