/**
 * Keyring-free AES-256-GCM sealing for headless runner state (`runner-state.enc.json`).
 * Master key is supplied externally via `DSMATRIX_RUNNER_MASTER_KEY` (64-char hex or
 * 32-byte base64) or `DSMATRIX_RUNNER_MASTER_KEY_FILE`. Fails closed when missing or invalid.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface SealedEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  iv: string
  tag: string
  data: string
}

export interface RunnerPersistedState {
  runnerId: string
  tenantId: string
  departmentId: string | null
  name: string
  labels: string[]
  maxConcurrency: number
  serverUrl: string
  organization: { id: string; name: string }
  keys: Array<{ keyId: string; publicKey: string }>
  privateKeyPem: string
  publicKeyPem: string
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

function decodeStrictBase64(value: string, label: string): Buffer {
  const cleaned = value.replace(/\s+/gu, '')
  if (cleaned === '' || !BASE64_RE.test(cleaned)) {
    throw new Error(`${label} is not valid base64`)
  }
  return Buffer.from(cleaned, 'base64')
}

export function resolveMasterKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const inline = env['DSMATRIX_RUNNER_MASTER_KEY']?.trim()
  const filePath = env['DSMATRIX_RUNNER_MASTER_KEY_FILE']?.trim()
  let raw = inline
  if ((raw === undefined || raw === '') && filePath !== undefined && filePath !== '') {
    if (!existsSync(filePath)) {
      throw new Error(`runner master key file does not exist: ${filePath}`)
    }
    raw = readFileSync(filePath, 'utf8').trim()
  }
  if (raw === undefined || raw === '') {
    throw new Error('DSMATRIX_RUNNER_MASTER_KEY or DSMATRIX_RUNNER_MASTER_KEY_FILE is required')
  }
  if (/^[0-9a-f]{64}$/iu.test(raw)) {
    return Buffer.from(raw, 'hex')
  }
  if (BASE64_RE.test(raw)) {
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.byteLength === 32) {
      return decoded
    }
  }
  throw new Error('runner master key must decode to exactly 32 bytes (64 hex chars or 32-byte base64)')
}

export function sealJson<T>(value: T, masterKey: Buffer): SealedEnvelope {
  if (masterKey.byteLength !== 32) {
    throw new Error('master key must be 32 bytes')
  }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
  }
}

export function unsealJson<T>(envelope: SealedEnvelope, masterKey: Buffer): T {
  if (masterKey.byteLength !== 32) {
    throw new Error('master key must be 32 bytes')
  }
  if (envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error('unsupported sealed state envelope format')
  }
  const iv = decodeStrictBase64(envelope.iv, 'envelope.iv')
  const tag = decodeStrictBase64(envelope.tag, 'envelope.tag')
  const ciphertext = decodeStrictBase64(envelope.data, 'envelope.data')
  if (iv.byteLength !== 12 || tag.byteLength !== 16) {
    throw new Error('invalid sealed state envelope parameters')
  }
  const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return JSON.parse(plaintext.toString('utf8')) as T
}

export function writeSealedState(stateFile: string, state: RunnerPersistedState, masterKey: Buffer): void {
  const dir = dirname(stateFile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const envelope = sealJson(state, masterKey)
  const tmpFile = `${stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpFile, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmpFile, 0o600)
  renameSync(tmpFile, stateFile)
  chmodSync(stateFile, 0o600)
}

export function readSealedState(stateFile: string, masterKey: Buffer): RunnerPersistedState {
  if (!existsSync(stateFile)) {
    throw new Error(`runner state file not found: ${stateFile}`)
  }
  const envelope = JSON.parse(readFileSync(stateFile, 'utf8')) as SealedEnvelope
  return unsealJson<RunnerPersistedState>(envelope, masterKey)
}
