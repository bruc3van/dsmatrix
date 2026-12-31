import assert from 'node:assert/strict'
import { join } from 'node:path'
import { API, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { work, pgUrl, dbUrl, kbDir, tenantId, secret, createUpstreamStub, enrollDevice } from './harness.mjs'

export async function runGatewayAndSetupPhase(ctx) {
  const upstream = await createUpstreamStub()
  ctx.upstream = upstream
  for (const kind of ['none', 'litellm', 'direct']) {
    const modeTenant = `${tenantId}-${kind}`
    const modeDir = join(work, `blobs-${kind}`)
    const modeDbUrl = pgUrl || ('sqlite:' + join(work, `${kind}.sqlite`))
    const cfg = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: secret,
      DATABASE_URL: modeDbUrl,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: modeTenant,
      DSMATRIX_TENANT_NAME: 'KB Mode ' + kind,
      DSMATRIX_GATEWAY: kind,
      ...(kind === 'litellm' ? { LITELLM_URL: upstream.url, LITELLM_MASTER_KEY: 'sk-master' } : {}),
      ...(kind === 'direct' ? { DSMATRIX_UPSTREAM_URL: upstream.url + '/v1', DSMATRIX_UPSTREAM_KEY: 'sk-up' } : {}),
      DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-' + kind,
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
      DSMATRIX_KNOWLEDGE_DIR: modeDir,
    })
    const modeDb = await openDb(modeDbUrl)
    const app = await createApp({ config: cfg, db: modeDb })
    try {
      const base = await app.listen()
      cfg.publicUrl = base
      const login = await fetch(base + '/admin/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'boot-kb-' + kind }) })
      const cookie = login.headers.get('set-cookie').split(';')[0]
      const adminCall = async (method, path, body) => {
        const res = await fetch(base + path, {
          method,
          headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) }
      }
      const user = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: `alice-${kind}@acme.test`, role: 'member' })).body
      const space = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Spec', slug: 'spec-' + kind, syncPolicy: 'auto' })).body
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${space.id}/permissions`, {
        permissions: [{ targetType: 'user', targetId: user.id, permission: 'read' }],
      })).status, 200)

      if (kind === 'direct') {
        const gwProfile = (await adminCall('POST', '/admin/api/profiles', {
          name: 'Direct Gateway',
          spec: {
            models: {
              providers: {
                company: {
                  api: 'openai-completions',
                  baseURL: base + '/llm/v1',
                  credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                  models: [{ id: 'deepseek-chat' }],
                },
              },
              default: { provider: 'company', model: 'deepseek-chat' },
            },
          },
        })).body
        assert.equal((await adminCall('POST', '/admin/api/bindings', { profileId: gwProfile.id, targetType: 'tenant' })).status, 200)
      }

      const dev = await enrollDevice(base, `alice-${kind}@acme.test`, 9)
      const dsRes = await dev.signedFetch('GET', API.desiredState)
      assert.equal(dsRes.status, 200)
      const ds = await dsRes.json()
      const keys = (await adminCall('GET', '/admin/api/enrollment')).body.keys
      const verified = verifyDocument(ds, keys)
      assert.equal(verified.ok, true)
      const kbToken = verified.value.credentials?.DSMATRIX_KB_TOKEN
      assert.ok(typeof kbToken === 'string' && kbToken.startsWith('kb-dsmatrix-'), `${kind}: expected independent kb-dsmatrix-* token`)
      const realGatewayToken = verified.value.credentials?.DSMATRIX_ORG_GATEWAY_KEY

      const listSpaces = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + kbToken } })
      assert.equal(listSpaces.status, 200)

      const badKb = await fetch(base + API.knowledgeSpaces, {
        headers: { authorization: 'Bearer ' + (realGatewayToken ?? 'sk-dsmatrix-fake') },
      })
      assert.equal(badKb.status, 401, `${kind}: real gateway token rejected by /v1/knowledge/*`)

      if (kind === 'direct') {
        assert.ok(typeof realGatewayToken === 'string' && realGatewayToken.startsWith('sk-dsmatrix-'), 'direct mode issues real gateway key')
        const badProxy = await fetch(base + '/llm/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + kbToken, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [] }),
        })
        assert.equal(badProxy.status, 401, 'kb token rejected by model proxy')
        const badMcp = await fetch(base + '/mcp/test', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + kbToken, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(badMcp.status, 401, 'kb token rejected by MCP proxy')
      }
    } finally {
      await app.close()
    }
  }
  console.log('✓ all 3 gateway modes (none/litellm/direct) issue kb-dsmatrix-* tokens with cross-plane isolation')

  // 2. Full functional, security, ACL, Range, preview, submission, idle timeout, and GC suite.
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: secret,
    DATABASE_URL: dbUrl,
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: tenantId,
    DSMATRIX_TENANT_NAME: 'KB Full Test',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-full',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: kbDir,
    DSMATRIX_KNOWLEDGE_MAX_FILE_MB: '2',
    DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB: '1',
    DSMATRIX_KNOWLEDGE_MAX_VERSIONS: '3',
    DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS: '1',
  })
  const db = await openDb(dbUrl)
  ctx.db = db
  const app = await createApp({ config: cfg, db })
  ctx.app = app

  Object.assign(ctx, { app, cfg, db, upstream })
}
