/**
 * Shared wire validation helper. Every endpoint validates its payload with a
 * contracts (or adapter-local) zod schema before touching a domain service.
 */
import { z } from 'zod'
import { ApiError } from './errors.js'

export const emptySchema = z.object({}).strict()

export function parse<S extends z.ZodTypeAny>(
  schema: S,
  payload: unknown,
  endpoint: string,
): z.output<S> {
  const result = schema.safeParse(payload)
  if (!result.success) {
    throw new ApiError('invalid_request', `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}
