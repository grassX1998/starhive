/**
 * TTY routes. The adapter only validates the wire shape; all attachment and
 * input-control state stays inside `TtyApiService`.
 */
import { z } from 'zod'
import {
  agentSessionIdSchema,
  deviceIdSchema,
  ttyAttachModeSchema,
  ttyBase64Schema,
  ttyInputKeySchema,
  ttyStreamIdSchema,
  ttyStreamIdV2Schema,
  workspaceIdSchema,
} from '@starhive/contracts'
import { parse } from './validation.js'
import { requireTty } from './requires.js'
import type { HandlerScope, RouteTable } from './types.js'

const ttySessionsSchema = z
  .object({
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

/** v2 attach: discovery identity; stream id is minted by the node. */
const ttyAttachV2Schema = z
  .object({
    deviceId: deviceIdSchema,
    workspaceId: workspaceIdSchema,
    agentSessionId: agentSessionIdSchema,
    expectedGeneration: z.number().int().nonnegative(),
    mode: ttyAttachModeSchema.optional(),
  })
  .strict()

/**
 * v1 attach kept for the M3 harness and offline/v1 transports.
 *
 * On the secure (v2) transport the node-minted identity is
 * `tty:<socketId>:<sessionId>:<paneId>`; the service's v1 branch lifts it into a
 * v2 envelope, so both wire shapes are accepted here. Policy and the node's
 * target check still decide, so this does not widen authorization.
 */
const ttyAttachV1Schema = z
  .object({
    deviceId: deviceIdSchema,
    streamId: z.union([ttyStreamIdV2Schema, ttyStreamIdSchema]),
    mode: ttyAttachModeSchema.optional(),
    sessionGeneration: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyAttachSchema = z.union([ttyAttachV2Schema, ttyAttachV1Schema])

const ttyControlSchema = z
  .object({
    attachId: z.string().min(1),
    action: z.enum(['acquire', 'release']),
    inputGeneration: z.number().int().nonnegative().optional(),
    generation: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyDetachSchema = z
  .object({
    attachId: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict()

const ttyInputSchema = z
  .object({
    attachId: z.string().min(1),
    op: z.enum(['input', 'key', 'resize', 'snapshot']),
    data: ttyBase64Schema.optional(),
    key: ttyInputKeySchema.optional(),
    cols: z.number().int().min(1).max(1000).optional(),
    rows: z.number().int().min(1).max(1000).optional(),
    generation: z.number().int().nonnegative().optional(),
    inputGeneration: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyTerminateSchema = z
  .object({
    deviceId: deviceIdSchema,
    streamId: z.union([ttyStreamIdV2Schema, ttyStreamIdSchema]),
    generation: z.number().int().nonnegative().optional(),
    reason: z.string().min(1).optional(),
  })
  .strict()

const ttyStreamSchema = z
  .object({
    attachId: z.string().min(1),
    cursor: z.string().min(1).optional(),
  })
  .strict()

export function createTtyRoutes(scope: HandlerScope): RouteTable {
  const { deps, principal } = scope

  return {
    'tty/sessions': (payload) => {
      const input = parse(ttySessionsSchema, payload ?? {}, 'tty/sessions')
      return requireTty(deps).sessions(input, principal)
    },

    'tty/attach': (payload) => {
      const input = parse(ttyAttachSchema, payload, 'tty/attach')
      if ('agentSessionId' in input) {
        return requireTty(deps).attachV2(input, principal)
      }
      return requireTty(deps).attach(input, principal)
    },

    'tty/control': (payload) => {
      const input = parse(ttyControlSchema, payload, 'tty/control')
      return requireTty(deps).control(input, principal)
    },

    'tty/detach': (payload) => {
      const input = parse(ttyDetachSchema, payload, 'tty/detach')
      return requireTty(deps).detach(input, principal)
    },

    'tty/input': (payload) => {
      const input = parse(ttyInputSchema, payload, 'tty/input')
      return requireTty(deps).input(input, principal)
    },

    'tty/terminate': (payload) => {
      const input = parse(ttyTerminateSchema, payload, 'tty/terminate')
      return requireTty(deps).terminate(input, principal)
    },

    'tty/stream': (payload) => {
      const input = parse(ttyStreamSchema, payload, 'tty/stream')
      return requireTty(deps).stream(input, principal)
    },
  }
}
