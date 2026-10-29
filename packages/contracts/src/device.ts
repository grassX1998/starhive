/**
 * Device DTO (docs/21 §3).
 *
 * `online` is a derived liveness view (from heartbeat/connection state), not a
 * stored fact; it is part of the read DTO so projections do not recompute it.
 *
 * @module @starhive/contracts/device
 */
import { z } from 'zod'
import { deviceIdSchema } from './ids.js'

export const deviceDtoSchema = z
  .object({
    id: deviceIdSchema,
    name: z.string().min(1),
    capabilities: z.record(z.string(), z.unknown()),
    lastSeenAt: z.string().datetime().optional(),
    /** Derived, never persisted (docs/21 §3). */
    online: z.boolean(),
  })
  .strict()
export type DeviceDto = z.infer<typeof deviceDtoSchema>
