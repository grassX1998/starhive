import { z } from 'zod'

import { nonEmptyStringSchema, sha256HexSchema } from './common.js'
import {
  hlcSchema,
  ns2BucketNameSchema,
  workspaceDeltaSchema,
  workspaceIdSchema,
  workspaceSnapshotSchema,
} from './workspace.js'

/**
 * Zero-Hub Workspace 双轨同步与反熵对账消息 Schema（复用 :8445 mTLS 连接）。
 */

export const syncNamespaceSchema = z.enum(['ns1', 'ns2', 'ns3', 'ns4'])
export type SyncNamespace = z.infer<typeof syncNamespaceSchema>

export const syncDigestsSchema = z
  .object({
    ns1: sha256HexSchema,
    ns2: sha256HexSchema,
    ns3: sha256HexSchema,
    ns4: sha256HexSchema,
  })
  .strict()

export type SyncDigests = z.infer<typeof syncDigestsSchema>

export const syncHelloMessageSchema = z
  .object({
    type: z.literal('sync.hello'),
    workspaceId: workspaceIdSchema,
    configEpoch: z.number().int().positive(),
    gcFloorHlc: hlcSchema,
    lastSyncedHlc: hlcSchema,
    digests: syncDigestsSchema,
  })
  .strict()

export type SyncHelloMessage = z.infer<typeof syncHelloMessageSchema>

export const syncDeltaMessageSchema = z
  .object({
    type: z.literal('sync.delta'),
    workspaceId: workspaceIdSchema,
    delta: workspaceDeltaSchema,
  })
  .strict()

export type SyncDeltaMessage = z.infer<typeof syncDeltaMessageSchema>

export const syncBucketDiffReqSchema = z
  .object({
    type: z.literal('sync.bucketDiffReq'),
    workspaceId: workspaceIdSchema,
    buckets: z.record(ns2BucketNameSchema, sha256HexSchema),
  })
  .strict()

export type SyncBucketDiffReq = z.infer<typeof syncBucketDiffReqSchema>

export const syncBucketDiffResSchema = z
  .object({
    type: z.literal('sync.bucketDiffRes'),
    workspaceId: workspaceIdSchema,
    differingBuckets: z.array(ns2BucketNameSchema),
    buckets: z.record(ns2BucketNameSchema, sha256HexSchema),
  })
  .strict()

export type SyncBucketDiffRes = z.infer<typeof syncBucketDiffResSchema>

export const syncKeyIndexReqSchema = z
  .object({
    type: z.literal('sync.keyIndexReq'),
    workspaceId: workspaceIdSchema,
    namespace: syncNamespaceSchema,
    buckets: z.array(ns2BucketNameSchema).optional(),
  })
  .strict()

export type SyncKeyIndexReq = z.infer<typeof syncKeyIndexReqSchema>

export const syncKeyIndexResSchema = z
  .object({
    type: z.literal('sync.keyIndexRes'),
    workspaceId: workspaceIdSchema,
    namespace: syncNamespaceSchema,
    buckets: z.array(ns2BucketNameSchema).optional(),
    /** key -> hlc（NS1/NS3 含合成键，如 member:<id>、revoke:<id>、req:<id>）。 */
    index: z.record(nonEmptyStringSchema, hlcSchema),
    /**
     * 可选：key -> epoch（用于 NS1 checkpoint/webAuth 与 NS2 条目的 (epoch, hlc) 确定性对齐，
     * 避免时钟偏差下低 epoch 高 HLC 与高 epoch 低 HLC 永久脑裂）。旧节点不发该字段。
     */
    epochs: z.record(nonEmptyStringSchema, z.number().int().nonnegative()).optional(),
  })
  .strict()

export type SyncKeyIndexRes = z.infer<typeof syncKeyIndexResSchema>

export const syncGetEntriesReqSchema = z
  .object({
    type: z.literal('sync.getEntriesReq'),
    workspaceId: workspaceIdSchema,
    namespace: syncNamespaceSchema,
    keys: z.array(nonEmptyStringSchema),
  })
  .strict()

export type SyncGetEntriesReq = z.infer<typeof syncGetEntriesReqSchema>

export const syncGetEntriesResSchema = z
  .object({
    type: z.literal('sync.getEntriesRes'),
    workspaceId: workspaceIdSchema,
    namespace: syncNamespaceSchema,
    delta: workspaceDeltaSchema,
  })
  .strict()

export type SyncGetEntriesRes = z.infer<typeof syncGetEntriesResSchema>

export const syncGetBlobsReqSchema = z
  .object({
    type: z.literal('sync.getBlobsReq'),
    workspaceId: workspaceIdSchema,
    sha256s: z.array(sha256HexSchema),
  })
  .strict()

export type SyncGetBlobsReq = z.infer<typeof syncGetBlobsReqSchema>

export const syncGetBlobsResSchema = z
  .object({
    type: z.literal('sync.getBlobsRes'),
    workspaceId: workspaceIdSchema,
    /** sha256 -> base64 bytes */
    blobs: z.record(sha256HexSchema, z.string()),
    missing: z.array(sha256HexSchema),
  })
  .strict()

export type SyncGetBlobsRes = z.infer<typeof syncGetBlobsResSchema>

export const syncSnapshotReqSchema = z
  .object({
    type: z.literal('sync.snapshotReq'),
    workspaceId: workspaceIdSchema,
  })
  .strict()

export type SyncSnapshotReq = z.infer<typeof syncSnapshotReqSchema>

export const syncSnapshotResSchema = z
  .object({
    type: z.literal('sync.snapshotRes'),
    workspaceId: workspaceIdSchema,
    snapshot: workspaceSnapshotSchema,
  })
  .strict()

export type SyncSnapshotRes = z.infer<typeof syncSnapshotResSchema>

export const workspaceSyncMessageSchema = z.discriminatedUnion('type', [
  syncHelloMessageSchema,
  syncDeltaMessageSchema,
  syncBucketDiffReqSchema,
  syncBucketDiffResSchema,
  syncKeyIndexReqSchema,
  syncKeyIndexResSchema,
  syncGetEntriesReqSchema,
  syncGetEntriesResSchema,
  syncGetBlobsReqSchema,
  syncGetBlobsResSchema,
  syncSnapshotReqSchema,
  syncSnapshotResSchema,
])

export type WorkspaceSyncMessage = z.infer<typeof workspaceSyncMessageSchema>
