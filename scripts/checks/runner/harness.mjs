import { createServer } from 'node:http'
import { resolve } from 'node:path'

export const ROOT_DIR = resolve(import.meta.dirname, '../../..')

export const waitUntil = async (predicate, label, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timeout waiting for ${label}`)
}


export async function reqJson(base, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text, setCookie: res.headers.getSetCookie?.() ?? [] }
}

export async function startFakeLlmUpstream() {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ok', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const addr = server.address()
  return { url: `http://127.0.0.1:${String(addr.port)}/v1`, close: () => new Promise((ok) => server.close(ok)) }
}
