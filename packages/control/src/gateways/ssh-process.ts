/**
 * Key-only SSH process adapter for `ssh-managed` gateways (gateway-plan §4/§9.1).
 *
 * The device SSH adapter is being retired; gateways must not inherit password
 * auth, sshpass, the interactive user's config or the device host-key store.
 * This module builds the argv explicitly and spawns `ssh`/`scp` without a
 * shell:
 *
 *   - `-F /dev/null` and `GlobalKnownHostsFile=/dev/null`;
 *   - `BatchMode=yes`, password and keyboard-interactive disabled;
 *   - no agent forwarding, no control master/socket;
 *   - `UserKnownHostsFile=<gatewayKnownHostsPath>` (TOFU, 0600);
 *   - an optional `-i <path>` only: private key material never enters argv.
 *
 * A timeout kills the whole process group. Output is bounded.
 *
 * @module @starhive/control/gateways/ssh-process
 */
import { spawn } from 'node:child_process'

const MAX_OUTPUT = 256 * 1024

/** One key-only SSH target (no secret material). */
export interface GatewaySshTarget {
  readonly host: string
  readonly user: string
  readonly port: number
  readonly knownHostsFile: string
  /** Path only; contents are read by OpenSSH, never by control. */
  readonly identityFile?: string
}

export interface GatewaySshProcessOptions {
  readonly sshBinary?: string
  readonly scpBinary?: string
  readonly timeoutMs?: number
  readonly transferTimeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface GatewayCommandOutcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Failure for a process-level problem (no raw secret is ever included). */
export class GatewaySshProcessError extends Error {
  readonly code: 'SSH_TIMEOUT' | 'SSH_UNAVAILABLE' | 'SSH_AUTH_FAILED'
  readonly retryable: boolean

  constructor(
    code: 'SSH_TIMEOUT' | 'SSH_UNAVAILABLE' | 'SSH_AUTH_FAILED',
    message: string,
    retryable: boolean,
  ) {
    super(message)
    this.name = 'GatewaySshProcessError'
    this.code = code
    this.retryable = retryable
  }
}

function addressHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/**
 * Common connection options. Deliberately no `-o` value can be supplied by a
 * caller: everything is fixed here except the gateway-owned known_hosts path
 * and an identity path.
 */
export function gatewaySshConnectionArgs(
  target: GatewaySshTarget,
  binary: 'ssh' | 'scp',
): string[] {
  const args = [
    '-F',
    '/dev/null',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'BatchMode=yes',
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'PubkeyAuthentication=yes',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    `UserKnownHostsFile=${target.knownHostsFile}`,
  ]
  if (target.identityFile !== undefined) args.push('-i', target.identityFile)
  if (binary === 'scp') {
    args.push('-q', '-r', '-p', '-P', String(target.port))
  } else {
    args.push('-p', String(target.port))
  }
  return args
}

/** `ssh` argv. The username is a separate `-l` slot, never `user@host`. */
export function buildGatewaySshArgs(
  target: GatewaySshTarget,
  commandWords: readonly string[],
): string[] {
  return [
    ...gatewaySshConnectionArgs(target, 'ssh'),
    '-l',
    target.user,
    addressHost(target.host),
    ...commandWords,
  ]
}

/** `scp` argv for one local→remote copy. */
export function buildGatewayScpArgs(
  target: GatewaySshTarget,
  source: string,
  destination: string,
): string[] {
  return [
    ...gatewaySshConnectionArgs(target, 'scp'),
    source,
    `${target.user}@${addressHost(target.host)}:${destination}`,
  ]
}

/** Spawns ssh/scp with a timeout and a bounded output buffer. */
export class GatewaySshProcess {
  readonly #options: GatewaySshProcessOptions

  constructor(options: GatewaySshProcessOptions = {}) {
    this.#options = options
  }

  /** Run one remote command (argv, never a local shell string). */
  run(
    target: GatewaySshTarget,
    commandWords: readonly string[],
    input = '',
  ): Promise<GatewayCommandOutcome> {
    return this.#spawn(
      this.#options.sshBinary ?? 'ssh',
      buildGatewaySshArgs(target, commandWords),
      input,
      this.#options.timeoutMs ?? 15_000,
    )
  }

  /** Copy one release/manifest path to a remote absolute destination. */
  copy(
    target: GatewaySshTarget,
    source: string,
    destination: string,
  ): Promise<GatewayCommandOutcome> {
    return this.#spawn(
      this.#options.scpBinary ?? 'scp',
      buildGatewayScpArgs(target, source, destination),
      '',
      this.#options.transferTimeoutMs ?? 180_000,
    )
  }

  #spawn(
    binary: string,
    args: readonly string[],
    input: string,
    timeoutMs: number,
  ): Promise<GatewayCommandOutcome> {
    return new Promise((resolvePromise, reject) => {
      const env = { ...(this.#options.env ?? process.env) }
      // Never inherit a caller-set SSHPASS; this adapter has no password path.
      delete env.SSHPASS
      const child = spawn(binary, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        detached: true,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const killTree = (): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        killTree()
        reject(new GatewaySshProcessError('SSH_TIMEOUT', 'the SSH command timed out', true))
      }, timeoutMs)
      timer.unref?.()
      const append = (current: string, chunk: Buffer): string =>
        current.length >= MAX_OUTPUT
          ? current
          : current + chunk.toString('utf8').slice(0, MAX_OUTPUT - current.length)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = append(stdout, chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = append(stderr, chunk)
      })
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(
          new GatewaySshProcessError(
            'SSH_UNAVAILABLE',
            `cannot start the SSH client: ${error.message}`,
            true,
          ),
        )
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0) {
          resolvePromise({ code: 0, stdout, stderr })
          return
        }
        const authFailure =
          stderr.includes('Permission denied') || stderr.includes('No more authentication methods')
        reject(
          new GatewaySshProcessError(
            authFailure ? 'SSH_AUTH_FAILED' : 'SSH_UNAVAILABLE',
            authFailure
              ? `SSH key authentication was refused (BatchMode, no password prompt): ${stderr.slice(-500).trim()}`
              : `the SSH command could not complete on the target (exit ${String(code)}): ${stderr.slice(-400).trim()}`, 
            !authFailure,
          ),
        )
      })
      if (input.length > 0) child.stdin.write(input)
      child.stdin.end()
    })
  }
}
