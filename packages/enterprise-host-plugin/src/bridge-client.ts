import http from 'node:http'
import https from 'node:https'

const MAX_BRIDGE_RESPONSE_BYTES = 8 * 1024 * 1024

export interface ControlBridgeCredentials {
  readonly endpoint: string
  readonly token: string
}

export function resolveControlBridgeCredentials(
  config?: { bridgeSocket?: string; bridgeToken?: string },
): ControlBridgeCredentials | undefined {
  const endpoint = config?.bridgeSocket?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim() || ''
  const token = config?.bridgeToken?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim() || ''
  if (endpoint === '' || token === '') return undefined
  return { endpoint, token }
}

export function callControlBridgeJson(
  creds: ControlBridgeCredentials,
  method: string,
  path: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 45_000,
): Promise<{ status: number; data: Record<string, unknown> }> {
  if (signal?.aborted === true) {
    return Promise.resolve({ status: 499, data: { error: 'aborted' } })
  }
  return new Promise((resolveReq, rejectReq) => {
    const isHttp = creds.endpoint.startsWith('http://') || creds.endpoint.startsWith('https://')
    const rawBody = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
    const headers: Record<string, string> = {
      authorization: `Bearer ${creds.token}`,
      ...(rawBody !== undefined
        ? { 'content-type': 'application/json', 'content-length': String(rawBody.byteLength) }
        : {}),
    }

    let req: http.ClientRequest
    if (isHttp) {
      const target = new URL(path, creds.endpoint)
      const transport = target.protocol === 'https:' ? https : http
      req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method,
          headers,
          timeout: timeoutMs,
        },
        handleRes,
      )
    } else {
      req = http.request(
        {
          socketPath: creds.endpoint,
          path,
          method,
          headers,
          timeout: timeoutMs,
        },
        handleRes,
      )
    }

    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      req.destroy()
      finish(() => resolveReq({ status: 499, data: { error: 'aborted' } }))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        req.destroy()
        resolveReq({ status: 499, data: { error: 'aborted' } })
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    function handleRes(res: http.IncomingMessage): void {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total > MAX_BRIDGE_RESPONSE_BYTES) {
          res.destroy()
          finish(() => rejectReq(new Error('bridge_response_too_large')))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        let parsed: Record<string, unknown> = {}
        if (text !== '') {
          let raw: unknown
          try {
            raw = JSON.parse(text)
          } catch (_nonJsonErr) {
            // Non-JSON bridge responses return empty parsed object alongside HTTP status.
          }
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
            parsed = raw as Record<string, unknown>
          }
        }
        finish(() => resolveReq({ status: res.statusCode ?? 500, data: parsed }))
      })
      res.on('error', (err) => finish(() => rejectReq(err)))
    }

    req.once('timeout', () => {
      req.destroy(new Error('bridge_timeout'))
    })
    req.once('error', (err) => finish(() => rejectReq(err)))
    if (rawBody !== undefined) req.write(rawBody)
    req.end()
  })
}
