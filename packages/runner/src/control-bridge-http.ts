/**
 * Pure HTTP parsing, response, and validation utilities for `UserControlBridge`.
 * Pure Node module: must never import `electron`.
 */

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const MAX_BODY_BYTES = 2 * 1024 * 1024
export const MAX_HOST_ARTIFACT_BYTES = 20 * 1024 * 1024
export const MAX_HOST_ARTIFACT_CONCURRENCY = 4
export const MAX_HOST_ARTIFACTS_PER_RUN = 100
export const MAX_HOST_ARTIFACT_TOTAL_BYTES = 100 * 1024 * 1024
export const MAX_ARTIFACT_REL_PATH_LENGTH = 240
export const MAX_SSE_CLIENTS = 32
export const WEB_MANAGED_FORBIDDEN_ACTIONS = new Set([
  'use-personal',
  'sign-out',
  'sign-out-confirmed',
  'leave-organisation',
])

export function normalizeAndValidateArtifactRelPath(raw: string): string | undefined {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  const normalized = raw.trim().replaceAll('\\', '/')
  if (normalized === '' || normalized.length > MAX_ARTIFACT_REL_PATH_LENGTH) return undefined
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return undefined
  const segments = normalized.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return undefined
  }
  return segments.join('/')
}

export function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('invalid_path_param'), { status: 400 })
  }
}

export function constantTimeBearer(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7), 'utf8')
  const want = Buffer.from(expected, 'utf8')
  if (provided.byteLength !== want.byteLength) return false
  return timingSafeEqual(provided, want)
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

export function readRawBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        finishReject(Object.assign(new Error('payload_too_large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolveBody(Buffer.concat(chunks))
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
  })
}

export function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        finishReject(Object.assign(new Error('payload_too_large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolveBody({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
      }
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
  })
}
