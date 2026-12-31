import { randomBytes, randomInt, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'

export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 128
export const MAX_FAILED_LOGIN_ATTEMPTS = 5
export const LOCKOUT_DURATION_MS = 15 * 60_000

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const MAX_CONCURRENT_SCRYPT = 8
const MAX_SCRYPT_QUEUE = 64
const DUMMY_SALT = Buffer.from('dsmatrix-dummy-salt-0000', 'utf8')
const DUMMY_DERIVED = Buffer.alloc(SCRYPT_KEYLEN)

export class PasswordQueueFullError extends Error {
  readonly code = 'password_auth_overloaded'
  constructor() {
    super('password authentication queue capacity reached')
    this.name = 'PasswordQueueFullError'
  }
}

let activeScrypt = 0
const scryptWaiters: Array<{ run: () => void; cancel: () => void }> = []

function acquireScryptSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(new Error('password verification aborted'))
  }
  if (activeScrypt < MAX_CONCURRENT_SCRYPT) {
    activeScrypt += 1
    return Promise.resolve()
  }
  if (scryptWaiters.length >= MAX_SCRYPT_QUEUE) {
    return Promise.reject(new PasswordQueueFullError())
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      const idx = scryptWaiters.indexOf(entry)
      if (idx >= 0) scryptWaiters.splice(idx, 1)
      reject(new Error('password verification aborted'))
    }
    const entry = {
      run: () => {
        signal?.removeEventListener('abort', onAbort)
        activeScrypt += 1
        resolve()
      },
      cancel: onAbort,
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    scryptWaiters.push(entry)
  })
}

function releaseScryptSlot(): void {
  activeScrypt = Math.max(0, activeScrypt - 1)
  const next = scryptWaiters.shift()
  if (next !== undefined) next.run()
}

async function deriveScrypt(password: string, salt: Buffer, n = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P, signal?: AbortSignal): Promise<Buffer> {
  await acquireScryptSlot(signal)
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(password, salt, SCRYPT_KEYLEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) => {
        if (error !== null) reject(error)
        else resolve(key)
      })
    })
  } finally {
    releaseScryptSlot()
  }
}

export function validatePasswordStrength(password: unknown): { ok: true; value: string } | { ok: false; code: 'password_too_weak' } {
  if (typeof password !== 'string') return { ok: false, code: 'password_too_weak' }
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, code: 'password_too_weak' }
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return { ok: false, code: 'password_too_weak' }
  }
  return { ok: true, value: password }
}

export function generateInitialPassword(length = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnopqrstuvwxyz'
  const digits = '23456789'
  const all = upper + lower + digits
  const target = Math.max(PASSWORD_MIN_LENGTH, Math.min(PASSWORD_MAX_LENGTH, length))
  const pick = (pool: string): string => {
    const limit = Math.floor(256 / pool.length) * pool.length
    while (true) {
      const byte = randomBytes(1)[0] ?? 0
      if (byte < limit) return pool[byte % pool.length] ?? pool[0] ?? 'A'
    }
  }
  const chars = [pick(upper), pick(lower), pick(digits)]
  while (chars.length < target) chars.push(pick(all))
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1)
    const tmp = chars[i]
    chars[i] = chars[j] ?? ''
    chars[j] = tmp ?? ''
  }
  return chars.join('')
}

export async function hashPassword(password: string, signal?: AbortSignal): Promise<string> {
  const salt = randomBytes(16)
  const derived = await deriveScrypt(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, signal)
  return `scrypt$${String(SCRYPT_N)}$${String(SCRYPT_R)}$${String(SCRYPT_P)}$${salt.toString('base64')}$${derived.toString('base64')}`
}

export async function verifyPassword(password: string, storedHash: string | null, signal?: AbortSignal): Promise<boolean> {
  if (password.length > PASSWORD_MAX_LENGTH) {
    await deriveScrypt('dsmatrix-dummy-overlong-password', DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P, signal)
    timingSafeEqual(DUMMY_DERIVED, DUMMY_DERIVED)
    return false
  }
  if (typeof storedHash !== 'string' || storedHash === '') {
    await deriveScrypt(password, DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P, signal)
    timingSafeEqual(DUMMY_DERIVED, DUMMY_DERIVED)
    return false
  }
  const parts = storedHash.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    await deriveScrypt(password, DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P, signal)
    return false
  }
  const n = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  const salt = Buffer.from(parts[4] ?? '', 'base64')
  const expected = Buffer.from(parts[5] ?? '', 'base64')
  if (
    !Number.isSafeInteger(n) || n < 1024 || n > (1 << 18) || (n & (n - 1)) !== 0
    || !Number.isSafeInteger(r) || r < 1 || r > 32
    || !Number.isSafeInteger(p) || p < 1 || p > 16
    || 128 * n * r > 64 * 1024 * 1024
    || salt.length < 8 || expected.length !== SCRYPT_KEYLEN
  ) {
    await deriveScrypt(password, DUMMY_SALT, SCRYPT_N, SCRYPT_R, SCRYPT_P, signal)
    timingSafeEqual(DUMMY_DERIVED, DUMMY_DERIVED)
    return false
  }
  const derived = await deriveScrypt(password, salt, n, r, p, signal)
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}
