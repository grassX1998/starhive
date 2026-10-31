/**
 * Device-side identity rotation/renewal executor (gateway-plan §7.5).
 *
 * A web_user `rotate-identity` command arrives over `/maintenance`. The
 * supervisor holds the still-valid old key and performs the whole two-phase
 * change locally:
 *
 *   generate next key → challenge → continuity + possession proofs →
 *   receive certificate → install a *candidate* generation → confirm with the
 *   successor certificate → atomically repoint `pki/current` → reconnect.
 *
 * Every step after key generation is journalled in `supervisor.db`. A crash
 * resumes the same generation/key: a second key is never generated for the
 * same operation, and a lost confirm response is retried idempotently with the
 * same certificate. Nothing here writes `launch-state` or the broker database.
 *
 * @module @starhive/node/supervisor/identity
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import {
  identityRotationChallengeSchema,
  identityRotationIssuedSchema,
  identityRotationProofInputSchema,
  identityRotationProofMessage,
  type IdentityRotationChallenge,
  type IdentityRotationIssued,
  type MaintenanceCommandPayload,
} from '@starhive/contracts'
import type { NodeCoreLogger } from '../core/config.js'
import type { NodeSecureTlsOptions } from '../core/secure-client.js'
import { buildPinnedTlsOptions } from '../core/secure-client.js'
import { atomicSymlink, atomicWriteFile } from '../bootstrap/state.js'
import type {
  OperationCommand,
  OperationExecutionContext,
  OperationExecutor,
} from './operations.js'
import type { SupervisorIntent, SupervisorStore } from './state-store.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const PKI_DIR = 'pki'
const GENERATIONS_DIR = 'generations'
const HTTP_TIMEOUT_MS = 15_000
const CONFIRM_ATTEMPTS = 3
const CONFIRM_RETRY_MS = 1_000

export interface IdentityConfig {
  readonly controlInstanceId: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly identityGeneration: number
}

/** Read the public local identity facts written by bootstrap. */
export function readIdentityConfig(dataDir: string): IdentityConfig | undefined {
  const path = join(dataDir, 'identity')
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (
      typeof raw.controlInstanceId !== 'string' ||
      typeof raw.deviceId !== 'string' ||
      typeof raw.enrollmentId !== 'string'
    ) {
      return undefined
    }
    return {
      controlInstanceId: raw.controlInstanceId,
      deviceId: raw.deviceId,
      enrollmentId: raw.enrollmentId,
      identityGeneration:
        typeof raw.identityGeneration === 'number' ? raw.identityGeneration : 1,
    }
  } catch {
    return undefined
  }
}

export interface IdentityRotationOptions {
  /** Broker root containing `pki/` and `identity`. */
  readonly dataDir: string
  /** `wss://host:port/node`; the identity routes share the same listener. */
  readonly serverUrl: string
  readonly tls: NodeSecureTlsOptions
  readonly now?: () => Date
  readonly logger?: NodeCoreLogger
  /** Restart broker/reload TLS after the new generation is current. */
  readonly onActivated?: (generation: number) => void | Promise<void>
  /** Test seam; production uses the pinned mTLS client below. */
  readonly http?: (
    method: 'GET' | 'POST',
    url: string,
    body: unknown,
    tls: NodeSecureTlsOptions,
  ) => Promise<IdentityHttpResult>
}

/** One HTTP call result; status is retained so errors stay stable. */
export interface IdentityHttpResult {
  readonly status: number
  readonly body: unknown
}

async function httpJson(
  options: NodeSecureTlsOptions & { readonly timeoutMs?: number },
  method: 'GET' | 'POST',
  url: string,
  body: unknown,
): Promise<IdentityHttpResult> {
  const tls = buildPinnedTlsOptions(options)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<IdentityHttpResult>((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        method,
        ...tls,
        ...(payload === undefined
          ? {}
          : {
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
            }),
        timeout: options.timeoutMs ?? HTTP_TIMEOUT_MS,
      } as unknown as import('node:https').RequestOptions,
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown
          try {
            parsed = text.length === 0 ? undefined : JSON.parse(text)
          } catch {
            parsed = undefined
          }
          resolve({ status: response.statusCode ?? 0, body: parsed })
        })
      },
    )
    request.on('timeout', () => {
      request.destroy(new Error('identity request timed out'))
    })
    request.on('error', reject)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

function identityBase(serverUrl: string): string {
  const url = new URL(serverUrl)
  if (url.protocol !== 'wss:' && url.protocol !== 'https:') {
    throw new Error('identity rotation requires wss/https')
  }
  return `https://${url.host}`
}

function signaturePayload(input: {
  readonly config: IdentityConfig
  readonly operationId: string
  readonly generation: number
  readonly policy: 'keep-key' | 'new-key'
  readonly nextSpkiSha256: string
  readonly challengeId: string
  readonly nonce: string
}): string {
  return identityRotationProofMessage(
    identityRotationProofInputSchema.parse({
      controlInstanceId: input.config.controlInstanceId,
      deviceId: input.config.deviceId,
      enrollmentId: input.config.enrollmentId,
      operationId: input.operationId,
      generation: input.generation,
      policy: input.policy,
      nextSpkiSha256: input.nextSpkiSha256,
      challengeId: input.challengeId,
      nonce: input.nonce,
    }),
  )
}

function signProof(privateKeyPem: string, message: string): {
  algorithm: 'ecdsa-p256-sha256'
  signatureBase64: string
} {
  const key = createPrivateKey(privateKeyPem)
  const signature = sign('sha256', Buffer.from(message, 'utf8'), {
    key,
    dsaEncoding: 'der',
  })
  return { algorithm: 'ecdsa-p256-sha256', signatureBase64: signature.toString('base64') }
}

function spkiOf(privateKeyPem: string): { readonly der: Buffer; readonly sha256: string } {
  const privateKey = createPrivateKey(privateKeyPem)
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer
  return { der, sha256: createHash('sha256').update(der).digest('hex') }
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

export class IdentityRotationExecutor implements OperationExecutor {
  readonly kind = 'rotate-identity' as const

  readonly #options: IdentityRotationOptions
  readonly #logger: NodeCoreLogger
  readonly #base: string

  constructor(options: IdentityRotationOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#base = identityBase(options.serverUrl)
  }

  execute(
    command: OperationCommand,
    context: OperationExecutionContext,
  ): Promise<void> {
    return this.#run(command, context, context.intent.journal)
  }

  resume(intent: SupervisorIntent, context: OperationExecutionContext): Promise<void> {
    const journal = intent.journal
    return this.#run(
      {
        operationId: intent.operationId,
        requestHash: intent.requestHash,
        kind: intent.kind,
        expectedCurrentDigest: intent.expectedCurrentDigest,
        targetDigest: intent.targetDigest,
        manifestDigest: intent.manifestDigest,
        expectedStateVersion: intent.expectedStateVersion,
        identityGeneration: intent.identityGeneration,
        ...(journal.rotationPolicy === 'keep-key' || journal.rotationPolicy === 'new-key'
          ? { rotationPolicy: journal.rotationPolicy }
          : {}),
      },
      context,
      intent.journal,
    )
  }

  async #run(
    command: OperationCommand,
    context: OperationExecutionContext,
    persistedJournal: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const config = readIdentityConfig(this.#options.dataDir)
    if (config === undefined) {
      context.emitResult({
        status: 'recovery_required',
        phase: 'recovery_required',
        detail: 'local identity facts are unavailable',
        errorCode: 'RECOVERY_REQUIRED',
      })
      return
    }
    const policy =
      command.rotationPolicy ??
      (context.intent.journal.rotationPolicy === 'keep-key' ? 'keep-key' : 'new-key')
    const generation = command.identityGeneration + 1

    let journal: Record<string, unknown> = { ...persistedJournal }
    let seq = context.intent.phaseSeq

    try {
      if (journal.switched === true) {
        this.#emitSucceeded(context, command, generation, seq, 'already switched')
        return
      }

      // 1. Candidate key. `keep-key` reuses the current private key; a crash
      // before the journal commit regenerates the same *fresh* key on resume,
      // never during a live operation.
      const generationDir = join(
        this.#options.dataDir,
        PKI_DIR,
        GENERATIONS_DIR,
        String(generation),
      )
      const keyPath = join(generationDir, 'device.key')
      let privateKeyPem: string
      let spki: { der: Buffer; sha256: string }
      if (policy === 'keep-key') {
        privateKeyPem = readFileSync(this.#options.tls.keyPath, 'utf8')
        spki = spkiOf(privateKeyPem)
      } else if (
        typeof journal.nextSpkiDerB64 === 'string' &&
        existsSync(keyPath)
      ) {
        privateKeyPem = readFileSync(keyPath, 'utf8')
        spki = spkiOf(privateKeyPem)
        if (spki.sha256 !== journal.nextSpkiSha256) {
          throw new Error('persisted candidate key does not match its journal')
        }
      } else {
        const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
        spki = spkiOf(privateKeyPem)
        mkdirSync(generationDir, { recursive: true, mode: 0o700 })
        atomicWriteFile(keyPath, privateKeyPem, 0o600)
        journal = {
          ...journal,
          rotationPolicy: policy,
          nextGeneration: generation,
          nextSpkiDerB64: spki.der.toString('base64'),
          nextSpkiSha256: spki.sha256,
        }
        seq += 1
        context.commit('probing', seq, journal, { durable: true })
        context.emitEvent({
          phase: 'probing',
          phaseSeq: seq,
          identityGeneration: generation,
          detail: 'identity candidate key generated',
        })
      }
      if (journal.nextSpkiSha256 !== spki.sha256 && policy === 'new-key') {
        journal = {
          ...journal,
          rotationPolicy: policy,
          nextGeneration: generation,
          nextSpkiDerB64: spki.der.toString('base64'),
          nextSpkiSha256: spki.sha256,
        }
      }

      // 2. Challenge (single use, 60 s) then continuity + possession proofs.
      if (journal.certificate === undefined) {
        const challenge = await this.#challenge(command)
        if (challenge.generation !== generation) {
          throw new Error('control returned a different rotation generation')
        }
        if (challenge.policy !== policy) {
          throw new Error('control returned a different rotation policy')
        }
        const message = signaturePayload({
          config,
          operationId: command.operationId,
          generation,
          policy,
          nextSpkiSha256: spki.sha256,
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
        })
        const issued = await this.#rotate(command, {
          policy,
          generation,
          spkiDerB64: spki.der.toString('base64'),
          spkiSha256: spki.sha256,
          challengeId: challenge.challengeId,
          proofCurrent: signProof(
            readFileSync(this.#options.tls.keyPath, 'utf8'),
            message,
          ),
          proofNext: signProof(privateKeyPem, message),
        })
        this.#verifyIssued(issued, spki.sha256, privateKeyPem)
        journal = {
          ...journal,
          rotationPolicy: policy,
          nextGeneration: generation,
          nextSpkiDerB64: spki.der.toString('base64'),
          nextSpkiSha256: spki.sha256,
          serial: issued.serial,
          certificate: issued.certificate,
          notAfter: issued.notAfter,
          overlapUntil: issued.overlapUntil,
        }
        seq += 1
        context.commit('installing', seq, journal, { durable: true })
        context.emitEvent({
          phase: 'installing',
          phaseSeq: seq,
          identityGeneration: generation,
          detail: 'successor certificate persisted',
        })
      }

      // 3. Install the candidate files but keep `current` on the old identity.
      this.#installCandidate(generation, privateKeyPem, String(journal.certificate))

      // 4. Confirm with the new certificate (proof of possession is the TLS
      // client certificate itself). Retrying after a lost response is safe.
      const confirmed = await this.#confirm(command, generation, spki.sha256, {
        keyPath,
        certPath: join(generationDir, 'device.crt'),
        caPath: join(generationDir, 'ca.crt'),
      })
      if (!confirmed) {
        throw new Error('identity confirmation was not accepted')
      }

      // 5. Atomic switch + reconnect.
      this.#activate(generation)
      context.store.setMeta('identityGeneration', String(generation))
      seq += 1
      context.commit('activating', seq, { ...journal, switched: true }, { durable: true })
      context.emitEvent({
        phase: 'activating',
        phaseSeq: seq,
        identityGeneration: generation,
        detail: 'new identity generation is current',
      })
      await this.#options.onActivated?.(generation)
      this.#emitSucceeded(context, command, generation, seq, 'identity rotated')
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'identity rotation failed'
      this.#logger.error('[starhive-supervisor] identity rotation failed', {
        operationId: command.operationId,
        error: detail,
      })
      seq += 1
      context.commit('failed', seq, {
        ...journal,
        rotationPolicy: policy,
        failure: detail.slice(0, 256),
      })
      context.emitEvent({
        phase: 'failed',
        phaseSeq: seq,
        identityGeneration: generation,
        errorCode: 'RECOVERY_REQUIRED',
        detail: detail.slice(0, 256),
      })
      context.emitResult({
        status: 'failed',
        phase: 'failed',
        errorCode: 'RECOVERY_REQUIRED',
        detail: detail.slice(0, 256),
      })
    }
  }

  #call(
    method: 'GET' | 'POST',
    url: string,
    body: unknown,
    tls: NodeSecureTlsOptions,
  ): Promise<IdentityHttpResult> {
    if (this.#options.http !== undefined) {
      return this.#options.http(method, url, body, tls)
    }
    return httpJson(tls, method, url, body)
  }

  async #challenge(command: OperationCommand): Promise<IdentityRotationChallenge> {
    const response = await this.#call(
      'GET',
      `${this.#base}/identity/challenge/${command.operationId}`,
      undefined,
      this.#options.tls,
    )
    if (response.status !== 200) {
      throw new Error(`identity challenge rejected (${response.status})`)
    }
    return identityRotationChallengeSchema.parse(response.body)
  }

  async #rotate(
    command: OperationCommand,
    body: {
      readonly policy: 'keep-key' | 'new-key'
      readonly generation: number
      readonly spkiDerB64: string
      readonly spkiSha256: string
      readonly challengeId: string
      readonly proofCurrent: { algorithm: string; signatureBase64: string }
      readonly proofNext: { algorithm: string; signatureBase64: string }
    },
  ): Promise<IdentityRotationIssued> {
    const response = await this.#call(
      'POST',
      `${this.#base}/identity/rotate/${command.operationId}`,
      {
        operationId: command.operationId,
        requestHash: command.requestHash,
        generation: body.generation,
        policy: body.policy,
        spkiDer: body.spkiDerB64,
        spkiSha256: body.spkiSha256,
        challengeId: body.challengeId,
        proofCurrent: body.proofCurrent,
        proofNext: body.proofNext,
      },
      this.#options.tls,
    )
    if (response.status !== 200) {
      throw new Error(`identity rotation rejected (${response.status})`)
    }
    return identityRotationIssuedSchema.parse(response.body)
  }

  #verifyIssued(
    issued: IdentityRotationIssued,
    expectedSpki: string,
    privateKeyPem: string,
  ): void {
    if (issued.spkiSha256 !== expectedSpki) {
      throw new Error('issued certificate does not match the candidate key')
    }
    const certificate = new X509Certificate(issued.certificate)
    const der = certificate.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const derived = spkiOf(privateKeyPem)
    if (!der.equals(derived.der)) {
      throw new Error('issued certificate carries another public key')
    }
  }

  #installCandidate(
    generation: number,
    privateKeyPem: string,
    certificate: string,
  ): void {
    const generations = join(this.#options.dataDir, PKI_DIR, GENERATIONS_DIR)
    mkdirSync(generations, { recursive: true, mode: 0o700 })
    const directory = join(generations, String(generation))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    atomicWriteFile(join(directory, 'device.key'), privateKeyPem, 0o600)
    atomicWriteFile(join(directory, 'device.crt'), certificate, 0o600)
    const ca = readOptional(this.#options.tls.caPath)
    if (ca === undefined) throw new Error('control CA bundle is missing')
    atomicWriteFile(join(directory, 'ca.crt'), ca, 0o600)
  }

  async #confirm(
    command: OperationCommand,
    generation: number,
    spkiSha256: string,
    paths: { keyPath: string; certPath: string; caPath: string },
  ): Promise<boolean> {
    const tls: NodeSecureTlsOptions = {
      ...this.#options.tls,
      keyPath: paths.keyPath,
      certPath: paths.certPath,
      caPath: paths.caPath,
    }
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      try {
        const response = await this.#call(
          'POST',
          `${this.#base}/identity/confirm`,
          { operationId: command.operationId, generation, spkiSha256 },
          tls,
        )
        if (response.status === 200) return true
        // A terminal rejection is not retried; only transport loss is.
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          return false
        }
      } catch (error) {
        this.#logger.warn('[starhive-supervisor] identity confirm failed; retrying', {
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
      if (attempt + 1 < CONFIRM_ATTEMPTS) {
        await new Promise<void>((resolve) => setTimeout(resolve, CONFIRM_RETRY_MS))
      }
    }
    return false
  }

  /** Repoint `pki/current` and the compatibility links atomically. */
  #activate(generation: number): void {
    const pki = join(this.#options.dataDir, PKI_DIR)
    atomicSymlink(join(GENERATIONS_DIR, String(generation)), join(pki, 'current'))
    for (const name of ['ca.crt', 'device.crt', 'device.key']) {
      atomicSymlink(join('current', name), join(pki, name))
    }
  }

  #emitSucceeded(
    context: OperationExecutionContext,
    command: OperationCommand,
    generation: number,
    seq: number,
    detail: string,
  ): void {
    context.emitEvent({
      phase: 'succeeded',
      phaseSeq: seq,
      identityGeneration: generation,
      detail,
    })
    context.emitResult({
      status: 'succeeded',
      phase: 'succeeded',
      detail,
    })
    void command
  }
}

/** Build a command-shaped object for tests/repair without a transport frame. */
export function identityCommandFromIntent(
  intent: SupervisorIntent,
): Pick<MaintenanceCommandPayload, 'operationId' | 'requestHash' | 'kind' | 'identityGeneration'> {
  return {
    operationId: intent.operationId,
    requestHash: intent.requestHash,
    kind: intent.kind,
    identityGeneration: intent.identityGeneration,
  }
}

/** Kept for callers that need the typed store without importing the class. */
export type IdentityRotationStore = SupervisorStore
