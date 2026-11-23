export function storage(kind: 'local' | 'session'): Storage | undefined {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage
  } catch {
    return undefined
  }
}

/**
 * v2 现场持久化的存储异常（配额满、隐私模式禁用存储等）。
 * 旧键的读写保持静默降级；v2 现场要向上报告，避免用户以为已保存。
 */
export class PersistenceError extends Error {
  readonly operation: 'access' | 'read' | 'write' | 'remove'
  readonly key: string
  readonly reason: unknown

  constructor(operation: PersistenceError['operation'], key: string, reason: unknown) {
    super(`storage ${operation} failed${key === '' ? '' : `: ${key}`}`)
    this.name = 'PersistenceError'
    this.operation = operation
    this.key = key
    this.reason = reason
  }
}

export function requireStorage(kind: 'local' | 'session'): Storage {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage
  } catch (error) {
    throw new PersistenceError('access', '', error)
  }
}

export function readRaw(kind: 'local' | 'session', key: string): string | null {
  try {
    return requireStorage(kind).getItem(key)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('read', key, error)
  }
}

export function writeRaw(kind: 'local' | 'session', key: string, value: string): void {
  try {
    requireStorage(kind).setItem(key, value)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('write', key, error)
  }
}

export function removeRaw(kind: 'local' | 'session', key: string): void {
  try {
    requireStorage(kind).removeItem(key)
  } catch (error) {
    if (error instanceof PersistenceError) throw error
    throw new PersistenceError('remove', key, error)
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
