import type { AppContext } from '../app-context.ts'
import { SERVER_VERSION } from '../app-helpers.ts'
import { type Context, HttpError, redirect, type Router, sendJson } from '../http.ts'
import { lstat, readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'

export function registerConsoleStaticRoutes(router: Router, app: AppContext): void {
  const { config, db } = app

  const consoleDir = resolve(config.consoleDir ?? join(import.meta.dirname, '..', '..', '..', 'console', 'dist'))

  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }

  async function serveConsole(ctx: Context): Promise<void> {
    const relative = ctx.url.pathname.replace(/^\/console\/?/, '') || 'index.html'
    const file = normalize(join(consoleDir, relative))
    if (!file.startsWith(consoleDir + sep)) throw new HttpError(404, 'not_found')
    let body: Buffer
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.isSymbolicLink()) throw new HttpError(404, 'not_found')
      body = await readFile(file)
    } catch {
      throw new HttpError(404, 'not_found')
    }
    ctx.res.writeHead(200, {
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      // Files are re-read from disk per request; without this header browsers
      // heuristically cache them and deployments appear not to take effect.
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    ctx.res.end(body)
  }

  router.get('/console', ({ res }) => { redirect(res, '/console/') })
  router.get('/console/', serveConsole)
  router.get('/console/:file', serveConsole)
  router.get('/', ({ res }) => { redirect(res, '/console/') })
  router.get('/healthz', async ({ res }) => {
    await db.get('SELECT 1 AS ok')
    sendJson(res, 200, { ok: true, version: SERVER_VERSION })
  })
}
