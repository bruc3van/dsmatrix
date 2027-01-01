import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

export function registerDownloadAndPresetsTests({ apiDownload, setUnauthorizedHandler, verifiedDownload, MCP_PRESETS }) {
  test('apiDownload and verifiedDownload 401 unauthorized routing and auth broadcast', async () => {
    {
      // apiDownload and verifiedDownload must trigger unauthorizedHandler on 401 without navigating to raw JSON.
      const origFetch = globalThis.fetch
      const unauthorizedCalls = []
      setUnauthorizedHandler((path, code) => { unauthorizedCalls.push({ path, code }) })
      globalThis.fetch = async (url) => {
        const href = String(url)
        if (href.includes('/admin/api/audit/export')) {
          return new Response(JSON.stringify({ error: 'session_idle_expired' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes('/admin/api/me')) {
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        throw new Error('unexpected fetch: ' + href)
      }
      try {
        await assert.rejects(() => apiDownload('/admin/api/audit/export?format=csv', 'audit.csv'), error => error.status === 401 && error.code === 'session_idle_expired')
        await assert.rejects(() => verifiedDownload('/admin/api/kb/documents/doc1/download', 'doc.pdf'), error => error.status === 401 && error.code === 'unauthorized')
        assert.deepEqual(unauthorizedCalls, [
          { path: '/admin/api/audit/export?format=csv', code: 'session_idle_expired' },
          { path: '/admin/api/me', code: 'unauthorized' },
        ])
      } finally {
        globalThis.fetch = origFetch
        setUnauthorizedHandler(null)
      }
      console.log('✓ console apiDownload and verifiedDownload route 401 through unauthorizedHandler')
    }

    {
      // Audit export must handle 401 inside busy() rather than chaining .catch() onto busy() (which swallows errors and toasts).
      const consoleSrcDir = new URL('../../../apps/console/src/', import.meta.url)
      const auditSource = readFileSync(new URL('page-audit.ts', consoleSrcDir), 'utf8')
      assert.doesNotMatch(auditSource, /busy\([\s\S]{0,120}apiDownload[\s\S]{0,120}\)\.catch\(/, 'audit export must not chain .catch() on busy(), which double-toasts 401')
      assert.match(auditSource, /catch \(error\) \{\s*if \((?:!isApiError\(error\) \|\| error\.status !== 401|error\?\.status !== 401)\)/, 'audit export must skip toast on 401 inside busy() callback')
      const appSource = readFileSync(new URL('app.ts', consoleSrcDir), 'utf8')
      assert.match(appSource, /handleSelfPasswordReset\(\)(?::\s*void)?[\s\S]{0,400}broadcastAuthInvalid\('password_changed'\)/, 'self password reset must broadcast password_changed rather than password_reset')
      console.log('✓ audit export 401 suppression and self-password-change broadcast verified')
    }

    {
      // MCP_PRESETS exported from presets.ts must include enterprise RAGFlow and Dify templates with tamper-proof identityHeaders.
      const ragflow = MCP_PRESETS.find(item => item.id === 'ragflow')
      const dify = MCP_PRESETS.find(item => item.id === 'dify')
      assert.ok(ragflow !== undefined, 'MCP_PRESETS must include ragflow preset')
      assert.ok(dify !== undefined, 'MCP_PRESETS must include dify preset')
      for (const preset of [ragflow, dify]) {
        assert.equal(preset.proxy, true, `${preset.id} preset must default proxy=true`)
        assert.equal(preset.config.transport, 'streamable-http')
        assert.ok(Array.isArray(preset.identityHeaders) && preset.identityHeaders.length >= 3, `${preset.id} preset must configure identityHeaders`)
        assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.id}}' && rule.required === true), `${preset.id} must require {{user.id}} identity header`)
        assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.email}}'), `${preset.id} must pass {{user.email}} identity header`)
        assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.department}}'), `${preset.id} must pass {{user.department}} identity header`)
      }
      console.log('✓ MCP_PRESETS RAGFlow and Dify enterprise RAG presets with identityHeaders verified')
    }

    {
      const { resolveOverviewActiveMemberCounts } = await import('../../../apps/console/src/page-overview.ts')
      assert.deepEqual(
        resolveOverviewActiveMemberCounts({ people: 3, activeMembers: 2 }, 2),
        { active: 2, total: 2, inactiveOrOther: 1 },
        'overview active member KPI must exclude disabled/other accounts from numerator',
      )
      assert.deepEqual(
        resolveOverviewActiveMemberCounts({ people: 3 }, 2),
        { active: 2, total: 2, inactiveOrOther: 1 },
        'fallback against older servers omitting activeMembers must still clamp active <= total',
      )
      assert.deepEqual(
        resolveOverviewActiveMemberCounts({ people: 1, activeMembers: 1 }, 5),
        { active: 1, total: 5, inactiveOrOther: 0 },
      )
      console.log('✓ overview 30-day active member count reconciliation verified')
    }
  })
}
