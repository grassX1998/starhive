/**
 * devices domain configuration (docs/21 §1.1).
 *
 * The control host registers itself as a device so it appears in `nodes_list`
 * and the web device view. Heartbeat pacing lives on the node side; here the
 * same interval only supplies the default offline threshold.
 *
 * @module @starhive/control/devices/config
 */
import Schema from '@deepseek-ai/schemastery'
import { deviceIdSchema, type DeviceId } from '@starhive/contracts'

/** Node heartbeat cadence; kept in sync with `@starhive/node/core`'s default. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
/** Minimum spacing between aggregated `device.seen` audit rows. */
export const DEFAULT_AUDIT_INTERVAL_MS = 300_000

/**
 * One allowlisted SSH target (oracle-plan §2.4). Only public connection facts
 * are exposed; private key paths and contents never leave control config.
 */
export interface SshTargetConfig {
  readonly ref: string
  readonly name: string
  readonly host: string
  readonly user: string
  readonly port: number
  readonly hostKeyFingerprint?: string
}

/** Plugin config surface (`Config` in the Cordis plugin). */
export interface Config {
  /** This control host's own `dev_*` identity; omitted means no self-registration. */
  selfDeviceId?: string
  /** Display name for the self device; defaults to `control`. */
  selfName?: string
  /** Capabilities advertised by the self device. */
  capabilities?: Record<string, unknown>
  /** Node heartbeat cadence used to derive the offline threshold. */
  heartbeatIntervalMs?: number
  /** A device is offline once its live connection has not been seen this long. */
  offlineThresholdMs?: number
  /** Time window for aggregating repeated `device.seen` audits. */
  auditIntervalMs?: number
  /** Allowlisted deployment targets; unknown refs are rejected. */
  sshTargets?: SshTargetConfig[]
  /**
   * SSH adapter mode. `disabled` fails deployments closed; `local` is the
   * test loopback fixture; `ssh` uses the production system SSH adapter.
   */
  sshBootstrapMode?: 'disabled' | 'local' | 'ssh'
  /** Disposable root for the local loopback adapter. */
  sshBootstrapRoot?: string
  /** Packed release directory containing `manifest.json` (`ssh` mode). */
  sshReleaseDir?: string
  /** `wss://<control>:<port>/node` written into the broker config. */
  sshControlUrl?: string
  /** Lowercase SHA-256 of the control server certificate SPKI. */
  sshControlSpkiSha256?: string
  /** Control PKI directory (`<STARHIVE_HOME>/pki`); device certs are signed here. */
  sshPkiDir?: string
  /** known_hosts and client identity overrides (defaults: ssh config). */
  sshKnownHostsFile?: string
  sshIdentityFile?: string
  /** sshpass binary for password targets (system package, default `sshpass`). */
  sshPassBinary?: string
  /** ssh-keyscan binary used for TOFU registration (default `ssh-keyscan`). */
  sshKeyscanBinary?: string
  /** Self-managed known_hosts for password targets (`<pki>/device-hostkeys`). */
  sshDeviceKnownHostsFile?: string
  /** AES-256-GCM credential key (`<pki>/device-cred.key`). */
  sshCredentialKeyPath?: string
  /**
   * SSH command budget (ms). Defaults to the adapter's production values;
   * slow links (measured ZeroTier throughput) may raise the transfer budget.
   */
  sshTimeoutMs?: number
  sshScpTimeoutMs?: number
  sshActivateTimeoutMs?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  selfDeviceId: Schema.string().description('self device id (dev_* prefix)'),
  selfName: Schema.string().default('control'),
  capabilities: Schema.dict(Schema.any()).default({}),
  heartbeatIntervalMs: Schema.number().min(0).default(DEFAULT_HEARTBEAT_INTERVAL_MS),
  offlineThresholdMs: Schema.number().min(0).description('defaults to 3 × heartbeatIntervalMs'),
  auditIntervalMs: Schema.number().min(0).default(DEFAULT_AUDIT_INTERVAL_MS),
  sshTargets: Schema.array(
    Schema.object({
      ref: Schema.string().required(),
      name: Schema.string().required(),
      host: Schema.string().required(),
      user: Schema.string().required(),
      port: Schema.number().min(1).max(65_535).default(22),
      hostKeyFingerprint: Schema.string(),
    }),
  ).default([]),
  sshBootstrapMode: Schema.union(['disabled', 'local', 'ssh'] as const)
    .default('disabled')
    .description('SSH adapter mode'),
  sshBootstrapRoot: Schema.string().description('local loopback fixture root'),
  sshReleaseDir: Schema.string().description('packed release directory with manifest.json'),
  sshControlUrl: Schema.string().description('wss control URL written to the broker config'),
  sshControlSpkiSha256: Schema.string().description('pinned control server certificate SPKI'),
  sshPkiDir: Schema.string().description('control PKI directory'),
  sshKnownHostsFile: Schema.string().description('known_hosts override'),
  sshIdentityFile: Schema.string().description('SSH client identity override'),
  sshPassBinary: Schema.string().description('sshpass binary override'),
  sshKeyscanBinary: Schema.string().description('ssh-keyscan binary override'),
  sshDeviceKnownHostsFile: Schema.string().description('self-managed known_hosts for password targets'),
  sshCredentialKeyPath: Schema.string().description('device credential AES key path'),
  sshTimeoutMs: Schema.number().min(1).description('SSH command timeout (ms)'),
  sshScpTimeoutMs: Schema.number().min(1).description('release transfer timeout (ms)'),
  sshActivateTimeoutMs: Schema.number().min(1).description('broker activation timeout (ms)'),
})

/** Fully resolved runtime config. */
export interface ResolvedDevicesConfig {
  selfDeviceId?: DeviceId
  selfName: string
  capabilities: Record<string, unknown>
  heartbeatIntervalMs: number
  offlineThresholdMs: number
  auditIntervalMs: number
  sshTargets: SshTargetConfig[]
  sshBootstrapMode: 'disabled' | 'local' | 'ssh'
  sshBootstrapRoot?: string
  sshReleaseDir?: string
  sshControlUrl?: string
  sshControlSpkiSha256?: string
  sshPkiDir?: string
  sshKnownHostsFile?: string
  sshIdentityFile?: string
  sshPassBinary?: string
  sshKeyscanBinary?: string
  sshDeviceKnownHostsFile?: string
  sshCredentialKeyPath?: string
  sshTimeoutMs?: number
  sshScpTimeoutMs?: number
  sshActivateTimeoutMs?: number
}

function nonNegative(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new Error(`devices config: ${field} must be a non-negative finite number`)
  }
  return resolved
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`devices config: ${field} must be a positive integer`)
  }
  return value
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`devices config: ${field} must be a non-empty string`)
  }
  return value
}

function resolveSshTargets(targets: readonly SshTargetConfig[] | undefined): SshTargetConfig[] {
  const resolved: SshTargetConfig[] = []
  const refs = new Set<string>()
  for (const [index, target] of (targets ?? []).entries()) {
    const ref = requireText(target.ref, `sshTargets[${index}].ref`)
    if (refs.has(ref)) {
      throw new Error(`devices config: duplicate ssh target ref "${ref}"`)
    }
    refs.add(ref)
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
      throw new Error(`devices config: sshTargets[${index}].port must be 1..65535`)
    }
    resolved.push({
      ref,
      name: requireText(target.name, `sshTargets[${index}].name`),
      host: requireText(target.host, `sshTargets[${index}].host`),
      user: requireText(target.user, `sshTargets[${index}].user`),
      port: target.port,
      ...(target.hostKeyFingerprint === undefined
        ? {}
        : {
            hostKeyFingerprint: requireText(
              target.hostKeyFingerprint,
              `sshTargets[${index}].hostKeyFingerprint`,
            ),
          }),
    })
  }
  return resolved
}

/** Fill defaults and validate the self device id before it reaches storage. */
export function resolveDevicesConfig(options: Config = {}): ResolvedDevicesConfig {
  let selfDeviceId: DeviceId | undefined
  if (options.selfDeviceId !== undefined) {
    const parsed = deviceIdSchema.safeParse(options.selfDeviceId)
    if (!parsed.success) {
      throw new Error(`devices config: selfDeviceId must be a dev_* identifier: ${options.selfDeviceId}`)
    }
    selfDeviceId = parsed.data
  }

  const heartbeatIntervalMs = nonNegative(
    options.heartbeatIntervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    'heartbeatIntervalMs',
  )

  const sshBootstrapMode = options.sshBootstrapMode ?? 'disabled'
  if (
    sshBootstrapMode !== 'disabled' &&
    sshBootstrapMode !== 'local' &&
    sshBootstrapMode !== 'ssh'
  ) {
    throw new Error('devices config: sshBootstrapMode must be "disabled", "local" or "ssh"')
  }
  if (sshBootstrapMode === 'local' && options.sshBootstrapRoot === undefined) {
    throw new Error('devices config: sshBootstrapRoot is required in local mode')
  }
  if (sshBootstrapMode === 'ssh') {
    if (options.sshReleaseDir === undefined) {
      throw new Error('devices config: sshReleaseDir is required in ssh mode')
    }
    if (options.sshControlUrl === undefined) {
      throw new Error('devices config: sshControlUrl is required in ssh mode')
    }
    if (options.sshPkiDir === undefined) {
      throw new Error('devices config: sshPkiDir is required in ssh mode')
    }
    if (
      options.sshControlSpkiSha256 === undefined ||
      !/^[a-f0-9]{64}$/.test(options.sshControlSpkiSha256)
    ) {
      throw new Error(
        'devices config: sshControlSpkiSha256 (64 lowercase hex chars) is required in ssh mode',
      )
    }
  }
  const optionalSsh = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : requireText(value, 'ssh option')

  return {
    selfDeviceId,
    selfName: options.selfName ?? 'control',
    capabilities: options.capabilities ?? {},
    heartbeatIntervalMs,
    offlineThresholdMs: nonNegative(
      options.offlineThresholdMs,
      heartbeatIntervalMs * 3,
      'offlineThresholdMs',
    ),
    auditIntervalMs: nonNegative(
      options.auditIntervalMs,
      DEFAULT_AUDIT_INTERVAL_MS,
      'auditIntervalMs',
    ),
    sshTargets: resolveSshTargets(options.sshTargets),
    sshBootstrapMode,
    ...(options.sshBootstrapRoot === undefined
      ? {}
      : { sshBootstrapRoot: requireText(options.sshBootstrapRoot, 'sshBootstrapRoot') }),
    ...(optionalSsh(options.sshReleaseDir) === undefined
      ? {}
      : { sshReleaseDir: optionalSsh(options.sshReleaseDir) }),
    ...(optionalSsh(options.sshControlUrl) === undefined
      ? {}
      : { sshControlUrl: optionalSsh(options.sshControlUrl) }),
    ...(optionalSsh(options.sshControlSpkiSha256) === undefined
      ? {}
      : { sshControlSpkiSha256: optionalSsh(options.sshControlSpkiSha256) }),
    ...(optionalSsh(options.sshPkiDir) === undefined
      ? {}
      : { sshPkiDir: optionalSsh(options.sshPkiDir) }),
    ...(optionalSsh(options.sshKnownHostsFile) === undefined
      ? {}
      : { sshKnownHostsFile: optionalSsh(options.sshKnownHostsFile) }),
    ...(optionalSsh(options.sshIdentityFile) === undefined
      ? {}
      : { sshIdentityFile: optionalSsh(options.sshIdentityFile) }),
    ...(optionalSsh(options.sshPassBinary) === undefined
      ? {}
      : { sshPassBinary: optionalSsh(options.sshPassBinary) }),
    ...(optionalSsh(options.sshKeyscanBinary) === undefined
      ? {}
      : { sshKeyscanBinary: optionalSsh(options.sshKeyscanBinary) }),
    ...(optionalSsh(options.sshDeviceKnownHostsFile) === undefined
      ? {}
      : { sshDeviceKnownHostsFile: optionalSsh(options.sshDeviceKnownHostsFile) }),
    ...(optionalSsh(options.sshCredentialKeyPath) === undefined
      ? {}
      : { sshCredentialKeyPath: optionalSsh(options.sshCredentialKeyPath) }),
    ...(options.sshTimeoutMs === undefined
      ? {}
      : { sshTimeoutMs: positiveInteger(options.sshTimeoutMs, 'sshTimeoutMs') }),
    ...(options.sshScpTimeoutMs === undefined
      ? {}
      : { sshScpTimeoutMs: positiveInteger(options.sshScpTimeoutMs, 'sshScpTimeoutMs') }),
    ...(options.sshActivateTimeoutMs === undefined
      ? {}
      : {
          sshActivateTimeoutMs: positiveInteger(
            options.sshActivateTimeoutMs,
            'sshActivateTimeoutMs',
          ),
        }),
  }
}
