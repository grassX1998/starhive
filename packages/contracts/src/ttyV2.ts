/**
 * tty v2 contract (oracle-plan §2.5, §3.2, §5.3 / WP04).
 *
 * v2 changes the stream identity and the accepted control surface:
 *
 * - `streamId = tty:<socketId>:<sessionId>:<paneId>`: tmux ids collide across
 *   sockets, so the socket is part of identity (agentSessionDto uses this too);
 * - `tty.attach` binds the attachment to the connection epoch and to an opaque
 *   agent-session target (`socketId` + `sessionId` + `paneId`, plus the
 *   discovery `agentSessionId` once WP07 projects it);
 * - `tty.input` and `tty.control` carry `connectionEpoch`; a stale epoch is
 *   rejected, never replayed across a reconnect;
 * - `tty.control.terminate` is gone. Termination is a durable `agent.command`
 *   (node-agentd owns the lifecycle); a short-lived tty control must not carry
 *   a reliable kill.
 *
 * Terminal bytes are still opaque base64. The v2 schemas additionally bound
 * one frame to 32 KiB and one `tty.stream` batch to 64 KiB; the in-memory queue
 * bound (1 MiB) lives on the bridge, not on the wire.
 *
 * v1 (`./tty.ts`) stays exported for offline reads and the M1/M3 harnesses.
 *
 * @module @starhive/contracts/tty-v2
 */
import { z } from 'zod'
import {
  ttyAttachModeSchema,
  ttyBase64Schema,
  ttyGenerationSchema,
  ttyInputGenerationSchema,
  ttyInputKeySchema,
  ttyPaneIdSchema,
  ttySeqSchema,
  ttySnapshotCursorSchema,
} from './tty.js'

/** One frame must fit in 32 KiB of serialized JSON. */
export const TTY_MAX_FRAME_BYTES = 32 * 1024
/** One `tty.stream` batch must fit in 64 KiB of serialized JSON. */
export const TTY_MAX_BATCH_BYTES = 64 * 1024
/** Per-stream in-memory queue bound; overflow becomes gap + reset + snapshot. */
export const TTY_MAX_QUEUE_BYTES = 1024 * 1024
/** Input envelopes older than this are rejected at the bridge (never replayed). */
export const TTY_INPUT_TTL_MS = 2_000
/** Literal input is a keystroke burst; keep it small enough to never be a file. */
export const TTY_INPUT_MAX_BYTES = 8 * 1024

const utf8Encoder = new TextEncoder()

function utf8ByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value) ?? '').length
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** `tty:<socketId>:<sessionId>:<paneId>`; no component may contain `:`. */
export const ttyStreamIdV2Schema = z
  .string()
  .regex(/^tty:[^:]+:[^:]+:[^:]+$/, 'expected tty:<socketId>:<sessionId>:<paneId>')
  .brand<'TtyStreamIdV2'>()
export type TtyStreamIdV2 = z.infer<typeof ttyStreamIdV2Schema>

/** Build the only legal stream id for a target. */
export function ttyStreamIdFor(target: {
  readonly socketId: string
  readonly sessionId: string
  readonly paneId: string
}): TtyStreamIdV2 {
  return ttyStreamIdV2Schema.parse(
    `tty:${target.socketId}:${target.sessionId}:${target.paneId}`,
  )
}

/** Split a v2 stream id into its identity components. */
export function parseTtyStreamIdV2(streamId: string): {
  socketId: string
  sessionId: string
  paneId: string
} {
  const [, socketId, sessionId, paneId] = streamId.split(':')
  if (socketId === undefined || sessionId === undefined || paneId === undefined) {
    throw new Error(`invalid v2 tty stream id: ${streamId}`)
  }
  return { socketId, sessionId, paneId }
}

/**
 * Target identity for attach. `agentSessionId` is the opaque discovery id
 * (WP07); it is optional here so the bridge can attach by tmux identity alone.
 */
export const ttyTargetIdentitySchema = z
  .object({
    socketId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    paneId: ttyPaneIdSchema,
    agentSessionId: z.string().min(1).max(128).optional(),
  })
  .strict()
export type TtyTargetIdentity = z.infer<typeof ttyTargetIdentitySchema>

/** Same shape as the admission epoch; kept local to avoid an import cycle. */
export const ttyConnectionEpochSchema = z.string().uuid()
export type TtyConnectionEpoch = z.infer<typeof ttyConnectionEpochSchema>

// ---------------------------------------------------------------------------
// Frames (node → control)
// ---------------------------------------------------------------------------

const frameBaseV2 = {
  streamId: ttyStreamIdV2Schema,
  generation: ttyGenerationSchema,
  paneId: ttyPaneIdSchema,
  seq: ttySeqSchema,
}

export const ttyOutputFrameV2Schema = z
    .object({
      ...frameBaseV2,
      kind: z.literal('output'),
      data: ttyBase64Schema,
    })
    .strict()
export type TtyOutputFrameV2 = z.infer<typeof ttyOutputFrameV2Schema>

export const ttySnapshotFrameV2Schema = z
    .object({
      ...frameBaseV2,
      kind: z.literal('snapshot'),
      seqAtRequest: ttySeqSchema,
      windowFrames: z.number().int().nonnegative(),
      lines: z.array(z.string()),
      truncated: z.boolean().optional(),
      cursor: ttySnapshotCursorSchema.optional(),
    })
    .strict()
export type TtySnapshotFrameV2 = z.infer<typeof ttySnapshotFrameV2Schema>

export const TTY_FRAME_CONTROL_EVENTS_V2 = [
  'attached',
  'detached',
  'control_transferred',
  'gap',
] as const
export type TtyFrameControlEventV2 = (typeof TTY_FRAME_CONTROL_EVENTS_V2)[number]
export const ttyFrameControlEventV2Schema = z.enum(TTY_FRAME_CONTROL_EVENTS_V2)

export const ttyControlFrameV2Schema = z
    .object({
      ...frameBaseV2,
      kind: z.literal('control'),
      event: ttyFrameControlEventV2Schema,
      inputGeneration: ttyInputGenerationSchema.optional(),
      fromSeq: ttySeqSchema.optional(),
      toSeq: ttySeqSchema.optional(),
      reason: z.string().min(1).max(256).optional(),
    })
    .strict()
export type TtyControlFrameV2 = z.infer<typeof ttyControlFrameV2Schema>

export const ttyExitFrameV2Schema = z
    .object({
      ...frameBaseV2,
      kind: z.literal('exit'),
      reason: z.string().min(1).max(256).optional(),
      code: z.number().int().optional(),
    })
    .strict()
export type TtyExitFrameV2 = z.infer<typeof ttyExitFrameV2Schema>

const ttyFrameV2Union = z.discriminatedUnion('kind', [
  ttyOutputFrameV2Schema,
  ttySnapshotFrameV2Schema,
  ttyControlFrameV2Schema,
  ttyExitFrameV2Schema,
])

/** One v2 frame; each frame is bounded so a single write stays small. */
export const ttyFrameV2Schema = ttyFrameV2Union.superRefine((frame, ctx) => {
  if (utf8ByteLength(frame) > TTY_MAX_FRAME_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: `tty frame exceeds ${TTY_MAX_FRAME_BYTES} bytes`,
    })
  }
})
export type TtyFrameV2 = z.infer<typeof ttyFrameV2Schema>

// ---------------------------------------------------------------------------
// tty.attach (control → node)
// ---------------------------------------------------------------------------

export const ttyAttachRequestV2Schema = z
  .object({
    streamId: ttyStreamIdV2Schema,
    connectionEpoch: ttyConnectionEpochSchema,
    target: ttyTargetIdentitySchema,
    sessionGeneration: ttyGenerationSchema,
    mode: ttyAttachModeSchema,
  })
  .strict()
  .superRefine((request, ctx) => {
    const expected = `tty:${request.target.socketId}:${request.target.sessionId}:${request.target.paneId}`
    if (request.streamId !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['streamId'],
        message: 'streamId must match the target socket/session/pane',
      })
    }
  })
export type TtyAttachRequestV2 = z.infer<typeof ttyAttachRequestV2Schema>

// ---------------------------------------------------------------------------
// tty.input (control → node) — structured whitelist only
// ---------------------------------------------------------------------------

const inputBaseV2 = {
  streamId: ttyStreamIdV2Schema,
  connectionEpoch: ttyConnectionEpochSchema,
  generation: ttyGenerationSchema,
  inputGeneration: ttyInputGenerationSchema,
}

export const ttyInputLiteralV2Schema = z
  .object({
    ...inputBaseV2,
    op: z.literal('input'),
    // base64 length is a safe upper bound on decoded bytes for the cap check.
    data: ttyBase64Schema.max(TTY_INPUT_MAX_BYTES * 2),
  })
  .strict()
export type TtyInputLiteralV2 = z.infer<typeof ttyInputLiteralV2Schema>

export const ttyInputKeyRequestV2Schema = z
  .object({ ...inputBaseV2, op: z.literal('key'), key: ttyInputKeySchema })
  .strict()
export type TtyInputKeyRequestV2 = z.infer<typeof ttyInputKeyRequestV2Schema>

export const ttyInputResizeV2Schema = z
  .object({
    ...inputBaseV2,
    op: z.literal('resize'),
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
  })
  .strict()
export type TtyInputResizeV2 = z.infer<typeof ttyInputResizeV2Schema>

export const ttyInputSnapshotV2Schema = z
  .object({ ...inputBaseV2, op: z.literal('snapshot') })
  .strict()
export type TtyInputSnapshotV2 = z.infer<typeof ttyInputSnapshotV2Schema>

export const ttyInputRequestV2Schema = z.discriminatedUnion('op', [
  ttyInputLiteralV2Schema,
  ttyInputKeyRequestV2Schema,
  ttyInputResizeV2Schema,
  ttyInputSnapshotV2Schema,
])
export type TtyInputRequestV2 = z.infer<typeof ttyInputRequestV2Schema>

// ---------------------------------------------------------------------------
// tty.control (control → node) — terminate deliberately absent
// ---------------------------------------------------------------------------

const controlBaseV2 = {
  streamId: ttyStreamIdV2Schema,
  connectionEpoch: ttyConnectionEpochSchema,
  generation: ttyGenerationSchema,
}

export const ttyControlAttachV2Schema = z
  .object({ ...controlBaseV2, action: z.literal('attach') })
  .strict()
export type TtyControlAttachV2 = z.infer<typeof ttyControlAttachV2Schema>

export const ttyControlDetachV2Schema = z
  .object({ ...controlBaseV2, action: z.literal('detach') })
  .strict()
export type TtyControlDetachV2 = z.infer<typeof ttyControlDetachV2Schema>

export const ttyControlTransferV2Schema = z
  .object({
    ...controlBaseV2,
    action: z.literal('controlTransfer'),
    inputGeneration: ttyInputGenerationSchema,
  })
  .strict()
export type TtyControlTransferV2 = z.infer<typeof ttyControlTransferV2Schema>

export const ttyControlRequestV2Schema = z.discriminatedUnion('action', [
  ttyControlAttachV2Schema,
  ttyControlDetachV2Schema,
  ttyControlTransferV2Schema,
])
export type TtyControlRequestV2 = z.infer<typeof ttyControlRequestV2Schema>

// ---------------------------------------------------------------------------
// tty.stream (node → control)
// ---------------------------------------------------------------------------

export const ttyStreamCursorV2Schema = z
  .object({
    streamId: ttyStreamIdV2Schema,
    generation: ttyGenerationSchema,
    seq: ttySeqSchema,
  })
  .strict()
export type TtyStreamCursorV2 = z.infer<typeof ttyStreamCursorV2Schema>

/**
 * One batch from exactly one stream generation.
 *
 * All frames share `(streamId, generation)`, the cursor points at the last
 * frame, and the serialized batch stays ≤64 KiB so a single output burst can
 * never monopolise a socket write or the control event loop.
 */
export const ttyStreamPayloadV2Schema = z
  .object({
    frames: z.array(ttyFrameV2Schema).min(1),
    cursor: ttyStreamCursorV2Schema,
  })
  .strict()
  .superRefine((payload, ctx) => {
    const first = payload.frames[0]
    const last = payload.frames[payload.frames.length - 1]
    if (first === undefined || last === undefined) return

    for (const frame of payload.frames) {
      if (frame.streamId !== first.streamId || frame.generation !== first.generation) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['frames'],
          message: 'all frames in one tty.stream must share streamId and generation',
        })
        break
      }
    }

    if (
      payload.cursor.streamId !== last.streamId ||
      payload.cursor.generation !== last.generation ||
      payload.cursor.seq !== last.seq
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cursor'],
        message: 'cursor must point at the last frame of the batch',
      })
    }

    if (utf8ByteLength(payload) > TTY_MAX_BATCH_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: `tty.stream batch exceeds ${TTY_MAX_BATCH_BYTES} bytes`,
      })
    }
  })
export type TtyStreamPayloadV2 = z.infer<typeof ttyStreamPayloadV2Schema>
