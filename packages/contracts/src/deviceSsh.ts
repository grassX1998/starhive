/**
 * SSH registration boundary schemas (WP-P1, oracle-plan §0).
 *
 * The product surface registers a device with the SSH facts
 * (`host`, `port`, `username`, `password?`). A preconfigured `sshTargetRef` is
 * an internal seam and is deliberately **not** part of this schema: `.strict()`
 * rejects it at the contract boundary, so the two paths cannot be confused.
 *
 * Omitting `password` selects key authentication: control connects with the
 * SSH defaults of its own user (ssh-agent plus `~/.ssh/id_*`), so the target
 * must already be reachable without a password. An empty string is not a
 * password and is rejected; the field is either absent or 1..4096 characters.
 *
 * Validation is intentionally literal-only:
 *
 * - `host` must be an IPv4/IPv6 literal; domain names are not resolved here;
 * - `port` is an integer in 1..65535 (default 22);
 * - `username` matches `^[A-Za-z_][A-Za-z0-9._-]{0,31}$` — a leading `-`, `@`,
 *   `=`, whitespace or control character can never reach an SSH argv slot;
 * - `password` is 1..4096 characters, never trimmed (spaces/CJK are valid) and
 *   rejects NUL/CR/LF, which neither an environment variable nor the sshpass
 *   protocol can carry faithfully.
 *
 * @module @starhive/contracts/device-ssh
 */
import { z } from 'zod'

/** Display name bound shared with `displayNameSchema` (128); kept local to
 * avoid a module cycle between device-v2 and the SSH boundary. */
const displayNameSchema = z.string().min(1).max(128)

const IPV4_PART = /^(0|[1-9][0-9]{0,2})$/
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/

/** True for a dotted-quad IPv4 literal (no leading zeros, 0..255). */
export function isIpv4Literal(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => IPV4_PART.test(part) && Number(part) <= 255)
}

/**
 * True for an IPv6 literal, including `::` compression and an embedded IPv4
 * tail (`::ffff:192.0.2.1`). Zone ids (`%eth0`) are rejected: the value is used
 * in an argv host slot, not as a scoped socket address.
 */
export function isIpv6Literal(value: string): boolean {
  if (!value.includes(':') || value.includes('%')) return false
  let candidate = value
  const lastColon = candidate.lastIndexOf(':')
  const tail = candidate.slice(lastColon + 1)
  if (tail.includes('.')) {
    if (!isIpv4Literal(tail)) return false
    // An embedded IPv4 occupies the final two 16-bit groups.
    candidate = `${candidate.slice(0, lastColon + 1)}0:0`
  }
  const compression = candidate.indexOf('::')
  if (compression !== -1) {
    if (candidate.indexOf('::', compression + 1) !== -1) return false
    const left = candidate.slice(0, compression)
    const right = candidate.slice(compression + 2)
    const groups = [
      ...(left === '' ? [] : left.split(':')),
      ...(right === '' ? [] : right.split(':')),
    ]
    if (groups.length >= 8) return false
    return groups.every((group) => HEX_GROUP.test(group))
  }
  const groups = candidate.split(':')
  return groups.length === 8 && groups.every((group) => HEX_GROUP.test(group))
}

/** An IPv4 or IPv6 literal; domain names are not accepted. */
export function isIpLiteral(value: string): boolean {
  return isIpv4Literal(value) || isIpv6Literal(value)
}

/** Canonical comparison form: IPv6 is lowercased, IPv4 is already canonical. */
export function normalizeSshHost(host: string): string {
  return isIpv6Literal(host) ? host.toLowerCase() : host
}

/** SSH host: an IP literal only (the user-facing contract is IP-based). */
export const sshHostSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isIpLiteral, 'host must be an IPv4 or IPv6 literal')

export const sshPortSchema = z.number().int().min(1).max(65_535)

/** Username allowlist; no leading dash, whitespace, `@`, `=` or control chars. */
export const sshUsernameSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/,
    'username must match ^[A-Za-z_][A-Za-z0-9._-]{0,31}$',
  )

/**
 * Password: 1..4096 chars, never trimmed, no NUL/CR/LF.
 *
 * Enrollment accepts its absence as "use this host's passwordless SSH key
 * identity"; the credential endpoints still require it.
 */
export const sshPasswordSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n'),
    'password must not contain NUL, CR or LF',
  )

/** Authentication mode persisted with a device target. */
export const SSH_AUTH_MODES = ['password', 'key'] as const
export type SshAuthMode = (typeof SSH_AUTH_MODES)[number]
export const sshAuthModeSchema = z.enum(SSH_AUTH_MODES)

const requestKeySchema = z.string().min(1).max(256)

/**
 * Public enrollment request (product surface).
 *
 * `sshTargetRef` is rejected structurally by `.strict()`. A missing
 * `password` registers the target in key mode: control uses its own default
 * SSH identity (agent + `~/.ssh/id_*`) and requires passwordless access to be
 * configured beforehand.
 */
export const deviceEnrollRequestSchema = z
  .object({
    requestKey: requestKeySchema,
    host: sshHostSchema,
    port: sshPortSchema.default(22),
    username: sshUsernameSchema,
    password: sshPasswordSchema.optional(),
    name: displayNameSchema.optional(),
    toolchainManifestId: z.string().min(1).max(128).optional(),
  })
  .strict()
export type DeviceEnrollRequest = z.infer<typeof deviceEnrollRequestSchema>

/** Credential rotation idempotent on `requestKey`; revision increments. */
export const deviceCredentialSetSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: z.string().min(1).max(128),
    password: sshPasswordSchema,
  })
  .strict()
export type DeviceCredentialSet = z.infer<typeof deviceCredentialSetSchema>

/** Explicit credential removal; active deployments refuse with OPERATION_BUSY. */
export const deviceCredentialClearSchema = z
  .object({
    deviceId: z.string().min(1).max(128),
  })
  .strict()
export type DeviceCredentialClear = z.infer<typeof deviceCredentialClearSchema>

/**
 * Public SSH target facts for a registered device.
 *
 * `hostKeyFingerprint` is the TOFU-registered key (ed25519 preferred) and is a
 * different field from the mTLS `identity.spkiSha256`; `hostKeyVerified` only
 * turns true after a real SSH handshake succeeded against that key.
 */
export const deviceSshTargetViewSchema = z
  .object({
    host: sshHostSchema,
    port: sshPortSchema,
    username: sshUsernameSchema,
    authMode: sshAuthModeSchema,
    hostKeyFingerprint: z.string().min(1).max(256).optional(),
    hostKeyVerified: z.boolean(),
    credentialRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
export type DeviceSshTargetView = z.infer<typeof deviceSshTargetViewSchema>
