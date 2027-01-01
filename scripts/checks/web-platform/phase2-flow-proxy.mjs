import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { API, rewriteBrandTitle, WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import { bootstrapManagedWorkspaceSession, buildPluginPolicySnapshot, decorateWebCompanyPlugins, deriveManagedMasterKey, startUserControlBridge, summarizeEnterprisePolicy, UserSessionClient } from '@dsmatrix/runner'
import { verifyDesktopPluginPolicyHmac } from '../../../src/pro/enterprise/plugin-policy-cache.ts'
import { verifyWorkspaceTicket } from '../../../packages/enterprise-host-plugin/src/auth.ts'
import { deriveWorkspaceTicketSecret } from '../../../apps/server/src/web-proxy.ts'
import { rewriteWorkspaceHtmlBranding } from '../../../apps/server/src/web-proxy/html-brand.ts'
import { SERVER_SECRET, adminJson, webDevSignIn, encodeWsTextFrame, decodeWsTextFrame, openRawWsTunnel } from './harness.mjs'

export async function runPhase2ProxyAndScheduleFlow(ctx) {
  const {
    adminCookie, aliceId, base, db, liveWorkspaces, orchestratorEvents,
    orgKeys, receivedBackendRequests, server, tok2, verifiedV15, webCliDeviceId, webCliKp, work,
    getCapturedBootstrapToken, setHoldNextEnsure, setWakeGatePromise,
    getReleaseWakeGate, setReleaseWakeGate, setRevoked401Entered, getReleaseRevoked401Gate, setReleaseRevoked401Gate,
  } = ctx
      // --- 5. /app/:workspaceId/* reverse proxy & WebSocket upgrade tunnel (all 8 rules) ---
      const aliceWebCookie = await webDevSignIn(base, 'alice@dsmatrix.example')
      const bobWebCookie = await webDevSignIn(base, 'bob@dsmatrix.example')

      // Visiting /app provisions workspace and redirects to /app/:workspaceId/.
      const rootApp = await fetch(base + '/app', {
        redirect: 'manual',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(rootApp.status, 302)
      const wsLocation = rootApp.headers.get('location') ?? ''
      const wsMatch = /^\/app\/([^/]+)\/$/u.exec(wsLocation)
      assert.ok(wsMatch !== null, `expected /app/:id/ redirect, got ${wsLocation}`)
      const aliceWsId = decodeURIComponent(wsMatch[1])

      // Rule 2: /app/:workspaceId without trailing slash -> 308 Permanent Redirect.
      const noSlash = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}?foo=1`, {
        redirect: 'manual',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(noSlash.status, 308)
      assert.equal(noSlash.headers.get('location'), `/app/${encodeURIComponent(aliceWsId)}/?foo=1`)

      // Cross-user access -> 403 forbidden.
      const crossUser = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { cookie: bobWebCookie },
      })
      assert.equal(crossUser.status, 403)

      // Hold orchestrator ensure so first HTML request returns strict-CSP wake page and non-HTML returns 503.
      setWakeGatePromise(new Promise((resolve) => { setReleaseWakeGate(resolve) }))
      setHoldNextEnsure(true)
      const wakeHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { cookie: aliceWebCookie, accept: 'text/html' },
      })
      assert.equal(wakeHtmlRes.status, 200)
      const wakeCsp = wakeHtmlRes.headers.get('content-security-policy') ?? ''
      assert.ok(wakeCsp.includes("style-src 'self'") && wakeCsp.includes("script-src 'self'"), `wake page must enforce strict CSP, got: ${wakeCsp}`)
      const wakeHtml = await wakeHtmlRes.text()
      assert.equal(wakeHtml.includes('<style>'), false, 'wake page must not contain inline <style>')
      assert.equal(wakeHtml.includes('style="'), false, 'wake page must not contain inline style attribute')
      assert.ok(wakeHtml.includes('/v1/web/wake.css') && wakeHtml.includes('/v1/web/wake-poll.js'))
      assert.ok(wakeHtml.includes('<link rel="icon"'), 'wake page must include favicon link')

      const faviconRes = await fetch(base + '/favicon.ico')
      assert.ok(faviconRes.status === 200 || faviconRes.status === 204, `expected /favicon.ico 200 or 204, got ${String(faviconRes.status)}`)
      const loginHtml = await (await fetch(base + '/v1/auth/web-login')).text()
      assert.ok(loginHtml.includes('<link rel="icon"'), 'web-login page must include favicon link')

      const wakeCss = await fetch(base + '/v1/web/wake.css')
      const wakeJs = await fetch(base + '/v1/web/wake-poll.js')
      assert.equal(wakeCss.status, 200)
      assert.equal(wakeJs.status, 200)

      const wakeApi = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/ping`, {
        headers: { cookie: aliceWebCookie, accept: 'application/json' },
      })
      assert.equal(wakeApi.status, 503)

      // Release orchestrator ensure gate and wait for workspace status ready.
      getReleaseWakeGate()?.()
      let wsReady = false
      for (let i = 0; i < 40; i += 1) {
        const stRes = await fetch(base + `/v1/web/workspaces/${encodeURIComponent(aliceWsId)}/status`, {
          headers: { cookie: aliceWebCookie },
        })
        if (stRes.status === 200 && (await stRes.json()).ready === true) {
          wsReady = true
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(wsReady, true, 'workspace must become ready after orchestrator ensure completes')

      // Verify root HTML proxy rewrites upstream DSH Local Build title and whale favicons to DSMatrix / tenant branding,
      // strips conditional cache headers, supports /index.html, /preview.html, HEAD, >256KB streaming passthrough, and resists ReDoS.
      {
        const defaultHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
          headers: { cookie: aliceWebCookie, accept: 'text/html', 'if-none-match': '"upstream-html-v1"', 'accept-encoding': 'gzip, br' },
        })
        assert.equal(defaultHtmlRes.status, 200, 'proxy must strip If-None-Match so backend does not return stale 304')
        assert.equal(defaultHtmlRes.headers.get('etag'), null, 'rewritten workspace root HTML must drop stale upstream ETag')
        assert.equal(defaultHtmlRes.headers.get('last-modified'), null)
        assert.equal(defaultHtmlRes.headers.get('cache-control'), 'no-store')
        const rootBackendReq = receivedBackendRequests.at(-1)
        assert.equal(rootBackendReq?.ifNoneMatch, '', 'proxy must strip If-None-Match on root GET')
        assert.equal(rootBackendReq?.acceptEncoding, 'identity', 'proxy must force identity encoding on root GET')
        const defaultHtml = await defaultHtmlRes.text()
        assert.ok(defaultHtml.includes('<title lang="en">迪思矩阵科技有限公司</title>'), `expected tenant org name title in proxied HTML: ${defaultHtml}`)
        assert.ok(defaultHtml.includes('<meta name="dsmatrix-brand-name" content="迪思矩阵科技有限公司" />'), `expected brand meta tag in proxied HTML: ${defaultHtml}`)
        assert.equal(defaultHtml.includes('DSH Local Build'), false)
        assert.ok(defaultHtml.includes('href="/console/logo.svg"'), `expected default DSMatrix favicon in proxied HTML: ${defaultHtml}`)
        assert.equal(defaultHtml.includes('favicon-dark.svg'), false)

        // Explicit /index.html, /preview.html, and HEAD / must also align headers & branding; non-root /report.html must pass through untouched.
        for (const rel of ['index.html', 'preview.html']) {
          const r = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/${rel}`, {
            headers: { cookie: aliceWebCookie, accept: 'text/html' },
          })
          assert.equal(r.status, 200)
          const txt = await r.text()
          assert.ok(txt.includes('>迪思矩阵科技有限公司</title>'), `${rel} must be rewritten`)
        }
        const headRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
          method: 'HEAD',
          headers: { cookie: aliceWebCookie, 'if-none-match': '"upstream-html-v1"' },
        })
        assert.equal(headRes.status, 200)
        assert.equal(headRes.headers.get('etag'), null)
        assert.equal(headRes.headers.get('cache-control'), 'no-store')

        const nonRootRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/report.html`, {
          headers: { cookie: aliceWebCookie, accept: 'text/html' },
        })
        assert.equal(nonRootRes.status, 200)
        assert.equal(nonRootRes.headers.get('etag'), '"report-v1"', 'non-root HTML must preserve upstream ETag')
        assert.ok((await nonRootRes.text()).includes('<title>DSH Local Build</title>'), 'non-root HTML must pass through untouched')

        // >256KB chunked root HTML must switch cleanly to streaming passthrough without dropping body.
        const largeHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/?large=1`, {
          headers: { cookie: aliceWebCookie, accept: 'text/html' },
        })
        assert.equal(largeHtmlRes.status, 200)
        const largeBody = await largeHtmlRes.text()
        assert.ok(largeBody.length > 260_000 && largeBody.endsWith('</body></html>'), 'oversized HTML must stream through intact')

        // Upstream gzip-encoded root HTML must pass through intact (check raw bytes via Content-Encoding header).
        const gzipHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/?gzip=1`, {
          headers: { cookie: aliceWebCookie, accept: 'text/html' },
        })
        assert.equal(gzipHtmlRes.status, 200)
        assert.equal(gzipHtmlRes.headers.get('content-encoding'), 'gzip', 'proxy must preserve upstream content-encoding: gzip')
        const gzipBody = await gzipHtmlRes.text()
        assert.ok(gzipBody.includes('gzip-ok'), `gzipped upstream response must decode cleanly, got: ${gzipBody}`)

        const customLogoSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#111827"/></svg>'
        try {
          const brandPut = await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', {
            branding: { appName: '迪思矩阵科技有限公司', logoSvg: customLogoSvg },
          })
          assert.equal(brandPut.status, 200)
          const brandedHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
            headers: { cookie: aliceWebCookie, accept: 'text/html' },
          })
          assert.equal(brandedHtmlRes.status, 200)
          const brandedHtml = await brandedHtmlRes.text()
          assert.ok(brandedHtml.includes('<title lang="en">迪思矩阵科技有限公司</title>'), `expected custom tenant title in proxied HTML: ${brandedHtml}`)
          assert.ok(brandedHtml.includes('href="data:image/svg+xml;charset=utf-8,') && brandedHtml.includes('type="image/svg+xml"'), `expected custom safe SVG logo favicon: ${brandedHtml}`)
          assert.ok(brandedHtml.includes('<meta name="dsmatrix-brand-name" content="迪思矩阵科技有限公司" />'), `expected brand meta tag in proxied HTML: ${brandedHtml}`)
        } finally {
          await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', { branding: { appName: '', logoSvg: '' } })
        }

        // Updating organization name without branding.appName must immediately reflect in /app/:wsId/ HTML title and meta tag.
        try {
          const resetOrg = await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', { name: 'My Organisation' })
          assert.equal(resetOrg.status, 200)
          const defaultOrgHtml = await (await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
            headers: { cookie: aliceWebCookie, accept: 'text/html' },
          })).text()
          assert.ok(defaultOrgHtml.includes('<title lang="en">DSMatrix</title>'), `expected DSMatrix title for My Organisation: ${defaultOrgHtml}`)
          const orgPut = await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', { name: '迪思矩阵科技有限公司' })
          assert.equal(orgPut.status, 200)
          const orgHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
            headers: { cookie: aliceWebCookie, accept: 'text/html' },
          })
          assert.equal(orgHtmlRes.status, 200)
          const orgHtml = await orgHtmlRes.text()
          assert.ok(orgHtml.includes('<title lang="en">迪思矩阵科技有限公司</title>'), `expected org name fallback title in proxied HTML: ${orgHtml}`)
          assert.ok(orgHtml.includes('<meta name="dsmatrix-brand-name" content="迪思矩阵科技有限公司" />'), `expected org name brand meta tag: ${orgHtml}`)
          assert.match(orgHtml, /<meta name="dsmatrix-brand-revision" content="\d+" \/>/u, `expected brand revision meta tag: ${orgHtml}`)
        } finally {
          await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', { name: '迪思矩阵科技有限公司' })
        }

        // Pure html-brand & brand-title hardening checks: non-brand untouched, single-pass entities, prefix-brand session suffix, O(N) ReDoS guard.
        const nonBrandHtml = '<!doctype html><html><head><title>Safe Public Page</title></head><body>ok</body></html>'
        assert.equal(rewriteWorkspaceHtmlBranding(nonBrandHtml, { appName: '迪思矩阵科技有限公司' }), nonBrandHtml, 'non-DSH HTML titles must stay untouched')
        const iconOnlyNonBrand = '<!doctype html><html><head><link rel="icon" href="/favicon.svg"><title>Other Page</title></head><body>ok</body></html>'
        const iconOnlyOut = rewriteWorkspaceHtmlBranding(iconOnlyNonBrand, { appName: '迪思矩阵科技有限公司' }, '迪思矩阵科技有限公司', 42)
        assert.equal(iconOnlyOut.includes('dsmatrix-brand-name'), false, 'icon-only rewrite on non-DSH title must not inject brand meta tags')
        const entityHtml = '<!doctype html><html><head><title>A &amp;lt; B &#x2014; DSH Local Build</title></head><body></body></html>'
        const rewrittenEntityHtml = rewriteWorkspaceHtmlBranding(entityHtml, { appName: '迪思矩阵科技' })
        assert.ok(rewrittenEntityHtml.includes('<title>A &amp;lt; B — 迪思矩阵科技</title>'), `single-pass entity decoding must preserve &amp;lt;: ${rewrittenEntityHtml}`)
        for (const badLogo of [
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          'javascript:alert(1)',
        ]) {
          const downgraded = rewriteWorkspaceHtmlBranding(
            '<!doctype html><html><head><link rel="icon" href="/favicon.svg"><title>DSH Local Build</title></head><body></body></html>',
            { appName: 'DSMatrix', logoSvg: badLogo },
          )
          assert.ok(downgraded.includes('href="/console/logo.svg"'), `malicious logoSvg must downgrade to default /console/logo.svg: ${downgraded}`)
          assert.equal(downgraded.includes('javascript:'), false)
          assert.equal(downgraded.includes('<script'), false)
        }
        assert.equal(rewriteBrandTitle('DSMatrix 部署手册 — DSH 本地构建', 'DSMatrix').title, 'DSMatrix 部署手册 — DSMatrix')
        assert.equal(rewriteBrandTitle('DeepSeek Harness 调研 — DSH 本地构建', '迪思矩阵科技').title, 'DeepSeek Harness 调研 — 迪思矩阵科技')

        const t0 = Date.now()
        rewriteWorkspaceHtmlBranding('<link '.repeat(40_000) + '</head>', { appName: 'DSMatrix' })
        const elapsedMs = Date.now() - t0
        assert.ok(elapsedMs < 200, `rewriteWorkspaceHtmlBranding must run in linear time (<200ms), took ${String(elapsedMs)}ms`)
      }

      // Rules 1, 3, 6: prefix strip, spoofed x-dsmatrix-ticket stripped & replaced with valid HMAC ticket,
      // dsmatrix_* cookie request/response isolation, and Set-Cookie Domain strip + Path rewrite.
      const proxyRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/echo?x=1`, {
        headers: {
          cookie: `${aliceWebCookie}; app_session=keepme`,
          [WEB_TICKET_HEADER]: 'forged-client-ticket.invalid',
        },
      })
      assert.equal(proxyRes.status, 200)
      const proxyBody = await proxyRes.json()
      assert.equal(proxyBody.path, '/api/echo?x=1', 'proxy must strip /app/:workspaceId prefix')
      const provisionedVolRef = liveWorkspaces.get(aliceWsId)?.volumeRef ?? ''
      assert.match(provisionedVolRef, /^dsmatrix-workspace-[a-z0-9._-]+$/u, `new web workspace must use dsmatrix-workspace-* volumeRef, got: ${provisionedVolRef}`)
      assert.equal(/ws[-_]ws/iu.test(provisionedVolRef), false, `volumeRef must not duplicate ws prefix, got: ${provisionedVolRef}`)
      const lastBackendReq = receivedBackendRequests.at(-1)
      assert.ok(lastBackendReq !== undefined && lastBackendReq.ticket !== 'forged-client-ticket.invalid')
      assert.equal(lastBackendReq.cookie.includes('dsmatrix_web='), false, 'proxy must strip dsmatrix_* cookies from upstream request')
      assert.equal(lastBackendReq.cookie.includes('app_session=keepme'), true, 'proxy must forward non-dsmatrix app cookies')
      const derivedSecret = deriveWorkspaceTicketSecret(SERVER_SECRET, aliceWsId)
      const verifiedTicket = verifyWorkspaceTicket(lastBackendReq.ticket, derivedSecret, {
        tenantId: 'dsmatrix-p2',
        userId: aliceId,
        workspaceId: aliceWsId,
      })
      assert.ok(verifiedTicket !== undefined, 'proxy-injected ticket must verify against derived workspace secret')
      const rewrittenCookies = proxyRes.headers.getSetCookie?.() ?? []
      assert.ok(
        rewrittenCookies.some((c) => c.includes(`Path=/app/${encodeURIComponent(aliceWsId)}/`)),
        `Set-Cookie Path must be rewritten to /app/${aliceWsId}/, got: ${rewrittenCookies.join('; ')}`,
      )
      assert.equal(
        rewrittenCookies.some((c) => c.includes('dsmatrix_web=')),
        false,
        'proxy must drop dsmatrix_* cookies from upstream Set-Cookie',
      )
      assert.equal(
        rewrittenCookies.some((c) => /domain=/iu.test(c)),
        false,
        'proxy must strip Domain= attribute from upstream Set-Cookie',
      )

      // Unauthenticated API call returns 401 with x-dsmatrix-auth-required: 1 so SPA can redirect to web-login;
      // unauthenticated HTML navigation redirects directly to /v1/auth/web-login.
      const unauthApi = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/session/create`, {
        method: 'POST',
        headers: { accept: 'application/json' },
      })
      assert.equal(unauthApi.status, 401, 'unauthenticated API call must return 401')
      assert.equal(unauthApi.headers.get('x-dsmatrix-auth-required'), '1', 'unauthenticated API 401 must carry x-dsmatrix-auth-required: 1')
      const unauthHtml = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { accept: 'text/html' },
        redirect: 'manual',
      })
      assert.equal(unauthHtml.status, 302, 'unauthenticated HTML navigation must redirect 302')
      assert.equal(
        unauthHtml.headers.get('location'),
        `/v1/auth/web-login?returnTo=${encodeURIComponent(`/app/${encodeURIComponent(aliceWsId)}/`)}`,
      )

      // Upstream 401 on an HTML document request while dsmatrix_web is valid must render a localized HTML page, not raw plain text `unauthorized`.
      const upstream401Html = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/force-401`, {
        headers: { cookie: aliceWebCookie, accept: 'text/html' },
        redirect: 'manual',
      })
      assert.equal(upstream401Html.status, 401)
      assert.match(upstream401Html.headers.get('content-type') ?? '', /^text\/html/iu, 'upstream 401 on HTML request must return localized HTML error page')
      const upstream401Body = await upstream401Html.text()
      assert.equal(upstream401Body.trim() === 'unauthorized', false, 'upstream 401 HTML response must not leak raw plain text unauthorized')

      // Upstream spoofed x-dsmatrix-auth-required and x-dsmatrix-workspace-status headers must be stripped by reverse proxy.
      const spoofedAuthRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/spoof-auth-required`, {
        headers: { cookie: aliceWebCookie, accept: 'application/json' },
      })
      assert.equal(spoofedAuthRes.status, 401)
      assert.equal(spoofedAuthRes.headers.get('x-dsmatrix-auth-required'), null, 'proxy must strip spoofed x-dsmatrix-auth-required header from upstream')
      assert.equal(spoofedAuthRes.headers.get('x-dsmatrix-workspace-status'), null, 'proxy must strip spoofed x-dsmatrix-workspace-status header from upstream')

      // Upstream 401 on an HTML document request when dsmatrix_web was revoked in-flight must redirect 302 to /v1/auth/web-login.
      const tempAliceCookie = await webDevSignIn(base, 'alice@dsmatrix.example')
      const enteredPromise = new Promise((resolveEntered) => { setRevoked401Entered(resolveEntered) })
      const inFlight401Promise = fetch(base + `/app/${encodeURIComponent(aliceWsId)}/force-401-revoked`, {
        headers: { cookie: tempAliceCookie, accept: 'text/html' },
        redirect: 'manual',
      })
      try {
        await enteredPromise
        const logoutTemp = await fetch(base + API.webLogout, {
          method: 'POST',
          headers: { cookie: tempAliceCookie },
        })
        assert.equal(logoutTemp.status, 200)
      } finally {
        getReleaseRevoked401Gate()?.()
        setReleaseRevoked401Gate(null)
      }
      const revoked401Res = await inFlight401Promise
      assert.equal(revoked401Res.status, 302, 'upstream 401 HTML with revoked web session must redirect 302 to web-login')
      assert.equal(
        revoked401Res.headers.get('location'),
        `/v1/auth/web-login?returnTo=${encodeURIComponent(`/app/${encodeURIComponent(aliceWsId)}/force-401-revoked`)}`,
      )

      // SSRF path traversal, cross-origin Origin/Sec-Fetch-Site, and invalid Host rejections.
      for (const badPath of [
        `/app/${encodeURIComponent(aliceWsId)}/..%2f..%2fadmin/api/session`,
        `/app/${encodeURIComponent(aliceWsId)}//evil.example/foo`,
      ]) {
        const travRes = await fetch(base + badPath, { headers: { cookie: aliceWebCookie } })
        assert.ok(travRes.status === 400 || travRes.status === 404, `expected traversal reject for ${badPath}, got ${travRes.status}`)
      }
      const crossOriginPost = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/echo`, {
        method: 'POST',
        headers: {
          cookie: aliceWebCookie,
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
        },
      })
      assert.equal(crossOriginPost.status, 403, 'cross-origin non-GET proxy request must be rejected with 403')

      const badHostRes = await new Promise((resolveHost, rejectHost) => {
        const target = new URL(base)
        const s = net.connect({ host: target.hostname, port: Number(target.port) })
        s.once('error', rejectHost)
        s.once('connect', () => {
          s.write(`GET /app/${encodeURIComponent(aliceWsId)}/api/echo HTTP/1.1\r\nHost: evil.example\r\nCookie: ${aliceWebCookie}\r\nConnection: close\r\n\r\n`)
        })
        let data = ''
        s.on('data', (c) => { data += c.toString('latin1') })
        s.once('end', () => resolveHost(data.split('\r\n')[0] ?? ''))
      })
      assert.match(badHostRes, /400|403/u, `invalid Host header must be rejected, got: ${badHostRes}`)

      // Non-101 upstream WS response must NOT establish a bidirectional tunnel.
      const denyTunnel = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws-deny`, aliceWebCookie)
      assert.equal(denyTunnel.headers.startsWith('HTTP/1.1 101'), false, 'non-101 upstream WS must not return 101')
      denyTunnel.socket.destroy()

      // Bootstrap managed workspace device atomically via bootstrapManagedWorkspaceSession (no manual SQL link!).
      assert.ok(typeof getCapturedBootstrapToken() === 'string' && getCapturedBootstrapToken() !== '', 'proxy wake must pass DSMATRIX_WEB_BOOTSTRAP_TOKEN for new workspace')
      const managedKey = deriveManagedMasterKey(derivedSecret, aliceWsId)
      const managedStateFile = join(work, 'managed-state.json')
      const managedBoot = await bootstrapManagedWorkspaceSession({
        serverUrl: base,
        workspaceId: aliceWsId,
        bootstrapToken: getCapturedBootstrapToken(),
        stateFile: managedStateFile,
        masterKey: managedKey,
      })
      assert.equal(managedBoot.state.deviceKind, 'web_managed')
      assert.ok(managedBoot.state.deviceId.length > 0)
      const managedClient = new UserSessionClient({
        state: managedBoot.state,
        accessToken: managedBoot.accessToken,
        accessExpiresInSeconds: managedBoot.accessExpiresInSeconds,
      })

      // Verify buildPluginPolicySnapshot produces HMAC accepted by verifyDesktopPluginPolicyHmac.
      const hmacKeyHex = randomBytes(32).toString('hex')
      const policyPath = buildPluginPolicySnapshot(verifiedV15.value, work, hmacKeyHex)
      const policyJson = JSON.parse((await import('node:fs')).readFileSync(policyPath, 'utf8'))
      assert.equal(verifyDesktopPluginPolicyHmac(policyJson, hmacKeyHex), true, 'runner plugin policy HMAC must verify with desktop verifier')

      // Rule 4 & 8: live WebSocket upgrade tunnel + bidirectional frames + instant teardown on /v1/auth/web-logout.
      const tunnel1 = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws`, aliceWebCookie)
      assert.ok(tunnel1.headers.startsWith('HTTP/1.1 101'), `expected 101 upgrade, got: ${tunnel1.headers}`)
      const echo1Promise = new Promise((resolve, reject) => {
        tunnel1.socket.once('data', (chunk) => resolve(decodeWsTextFrame(chunk)))
        tunnel1.socket.once('error', reject)
      })
      tunnel1.socket.write(encodeWsTextFrame('hello-phase2'))
      assert.equal(await echo1Promise, 'echo:hello-phase2')

      const closedOnLogout = new Promise((resolve) => {
        tunnel1.socket.once('close', () => resolve(true))
        tunnel1.socket.once('end', () => resolve(true))
      })
      const logoutRes = await fetch(base + API.webLogout, {
        method: 'POST',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(logoutRes.status, 200)
      const didCloseLogout = await Promise.race([
        closedOnLogout,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ])
      assert.equal(didCloseLogout, true, 'web-logout must immediately terminate active WebSocket tunnels')
      tunnel1.socket.destroy()

      // --- 6. Personal schedules sync, scheduler active-only wake, idle sleep, and remote disable ---
      const soonIso = new Date(Date.now() + 30_000).toISOString()
      const sync1 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [
          {
            externalScheduleId: 'pers-active-1',
            name: '每日日报汇总',
            prompt: '汇总今日进展',
            scheduleKind: 'daily',
            scheduleExpr: '09:00',
            timeZone: 'Asia/Shanghai',
            status: 'active',
            scheduledAt: soonIso,
          },
          {
            externalScheduleId: 'pers-paused-1',
            name: '已暂停提醒',
            prompt: '不应触发唤醒',
            scheduleKind: 'daily',
            scheduleExpr: '10:00',
            timeZone: 'Asia/Shanghai',
            status: 'paused',
            scheduledAt: soonIso,
          },
        ],
      })
      assert.equal(sync1.synced, 2)

      // Verify console schedules list shows personal_synced jobs and admin can queue remote disable.
      const jobsList = await adminJson(base, adminCookie, 'GET', '/admin/api/schedules')
      assert.equal(jobsList.status, 200)
      const syncedActiveJob = jobsList.json.find((j) => j.external_schedule_id === 'pers-active-1')
      const syncedPausedJob = jobsList.json.find((j) => j.external_schedule_id === 'pers-paused-1')
      assert.ok(syncedActiveJob !== undefined && syncedActiveJob.source_kind === 'personal_synced' && syncedActiveJob.enabled === true)
      assert.equal(syncedActiveJob.prompt, '', 'admin schedules API must redact personal_synced prompt text')
      assert.equal(syncedActiveJob.promptPrivate, true, 'admin schedules API must flag personal_synced promptPrivate=true')
      assert.ok(syncedPausedJob !== undefined && syncedPausedJob.source_kind === 'personal_synced' && syncedPausedJob.enabled === false)
      assert.equal(syncedPausedJob.prompt, '', 'admin schedules API must redact paused personal_synced prompt text')

      // Put Alice's workspace to sleep, verify scheduler maintenance wakes it for due active schedule.
      const sleepAdmin = await adminJson(base, adminCookie, 'POST', `/admin/api/workspaces/${encodeURIComponent(aliceWsId)}/sleep`, {})
      assert.equal(sleepAdmin.status, 200)
      assert.equal(sleepAdmin.json.status, 'sleeping')
      const eventsBeforeWake = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.ok(
        orchestratorEvents.slice(eventsBeforeWake).some((e) => e.op === 'ensure' && e.workspaceId === aliceWsId),
        'scheduler maintenance must wake sleeping workspace for due active personal schedule',
      )

      // Disable the active schedule via admin remote-disable directive, verify privacy redaction (#4) + round-trip disableExternalIds + disableResults.
      const reqDisable = await adminJson(base, adminCookie, 'POST', `/admin/api/schedules/${encodeURIComponent(syncedActiveJob.id)}/disable-personal`, {})
      assert.equal(reqDisable.status, 200)
      assert.equal(reqDisable.json.prompt, '', 'disable-personal response must redact human personal prompt text (Issue #4)')
      assert.equal(reqDisable.json.promptPrivate, true, 'disable-personal response must set promptPrivate=true (Issue #4)')
      const sync2 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [{
          externalScheduleId: 'pers-active-1',
          name: '每日日报汇总',
          prompt: '汇总今日进展',
          scheduleKind: 'daily',
          scheduleExpr: '09:00',
          timeZone: 'Asia/Shanghai',
          status: 'active',
          scheduledAt: soonIso,
        }],
      })
      assert.deepEqual(sync2.disableExternalIds, ['pers-active-1'])

      const sync3 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [{
          externalScheduleId: 'pers-active-1',
          name: '每日日报汇总',
          prompt: '汇总今日进展',
          scheduleKind: 'daily',
          scheduleExpr: '09:00',
          timeZone: 'Asia/Shanghai',
          status: 'paused',
          scheduledAt: soonIso,
        }],
        disableResults: [{ externalScheduleId: 'pers-active-1', ok: true }],
      })
      assert.deepEqual(sync3.disableExternalIds, [], 'after reporting disableResults, directive must clear')

      // Idle workspace past idleSleepMinutes must be put to sleep by maintenance, and must NOT wake when only paused schedules exist.
      await db.run('UPDATE web_workspaces SET last_active_at = $1 WHERE id = $2', [Date.now() - 10 * 60_000, aliceWsId])
      const eventsBeforeIdle = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.ok(
        orchestratorEvents.slice(eventsBeforeIdle).some((e) => e.op === 'sleep' && e.workspaceId === aliceWsId),
        'idle running workspace must be put to sleep by maintenance',
      )
      const eventsAfterSleep = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.equal(
        orchestratorEvents.slice(eventsAfterSleep).some((e) => e.op === 'ensure' && e.workspaceId === aliceWsId),
        false,
        'sleeping workspace with only paused schedules must NOT be woken',
      )

      // --- 7. UserControlBridge web_managed_locked 403 & UserSessionClient 5-way concurrent single-flight refresh ---
      const bridge = await startUserControlBridge({
        socketDir: join(work, 'bridge'),
        webManaged: true,
        backend: {
          webManaged: true,
          getStatus: async () => ({ mode: 'enterprise' }),
          getSkills: async () => ({ ok: true, skills: [] }),
          setSkillSubscription: async () => ({ saved: true }),
          getMcps: async () => ({ ok: true, mcps: [] }),
          setMcpSubscription: async () => ({ saved: true }),
          getPlugins: async () => ({ ok: true, plugins: [] }),
          getQuotas: async () => ({ ok: true, quotas: [] }),
          getAccount: async () => ({ ok: true, account: null }),
          revokeDevice: async () => ({ ok: true }),
          changePassword: async () => ({ ok: true }),
          getPreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          updatePreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          listSessions: async () => ({ sessions: [] }),
          syncSessions: async () => ({ ok: true, synced: 0 }),
          syncPersonalSchedules: async () => ({ ok: true, synced: 0, disableExternalIds: [] }),
          syncNow: async () => ({ ok: true }),
          enterpriseAction: async () => ({ ok: true }),
          listSkillSubmissions: async () => ({ submissions: [{ id: 'sub_a', skillId: 'skill-a', title: 'Skill A', status: 'pending', createdAt: new Date().toISOString() }] }),
          submitSkill: async (payload) => ({ submissions: [{ id: 'sub_a', skillId: payload.skillId, title: payload.title, status: 'pending', createdAt: new Date().toISOString() }] }),
          withdrawSkillSubmission: async () => ({ submissions: [] }),
        },
      })
      try {
        const callBridgeJson = async (method, path, body) => {
          const isHttp = bridge.socketEndpoint.startsWith('http://')
          const payload = body !== undefined ? JSON.stringify(body) : undefined
          const httpMod = await import('node:http')
          const headers = {
            authorization: `Bearer ${bridge.token}`,
            ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
          }
          return await new Promise((resolveReq, rejectReq) => {
            const opts = isHttp
              ? { ...(() => { const u = new URL(path, bridge.socketEndpoint); return { hostname: u.hostname, port: u.port, path: u.pathname } })(), method, headers }
              : { socketPath: bridge.socketEndpoint, path, method, headers }
            const req = httpMod.request(opts, (res) => {
              const chunks = []
              res.on('data', (c) => chunks.push(c))
              res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
            })
            req.on('error', rejectReq)
            if (payload !== undefined) req.write(payload)
            req.end()
          })
        }
        for (const forbidden of ['use-personal', 'sign-out', 'sign-out-confirmed', 'leave-organisation']) {
          const r = await callBridgeJson('POST', '/enterprise-action', { action: forbidden })
          assert.equal(r.status, 403, `webManaged bridge must reject ${forbidden} with 403`)
          assert.equal(r.body.error, 'web_managed_locked')
        }
        const subListRes = await callBridgeJson('GET', '/skills/submissions')
        assert.equal(subListRes.status, 200)
        assert.equal(subListRes.body.submissions[0]?.id, 'sub_a')
        const subPostRes = await callBridgeJson('POST', '/skills/submissions', { skillId: 'web-skill', title: 'Web Skill', files: { 'SKILL.md': '# Web' } })
        assert.equal(subPostRes.status, 201)
        assert.equal(subPostRes.body.submissions[0]?.skillId, 'web-skill')
        const subDelRes = await callBridgeJson('DELETE', '/skills/submissions/sub_a')
        assert.equal(subDelRes.status, 200)
        assert.deepEqual(subDelRes.body.submissions, [])
      } finally {
        await bridge.close()
      }

      // Verify summarizeEnterprisePolicy and decorateWebCompanyPlugins (strips secret hosted registry URL and computes web profile install state).
      {
        const pol = summarizeEnterprisePolicy({
          schema: 'dsmatrix/desired-state',
          version: 1,
          revision: 3,
          issuedAt: new Date().toISOString(),
          organization: { id: 'org-1', name: '迪思矩阵科技有限公司' },
          models: {
            default: { provider: 'corp', model: 'deepseek-chat' },
            providers: {
              corp: {
                api: 'openai-completions',
                baseURL: 'https://gw.example/v1',
                models: [{ id: 'deepseek-chat', name: 'DeepSeek V3' }, { id: 'deepseek-reasoner' }],
              },
            },
          },
          tools: { deny: ['web_search', 'bash'] },
        })
        assert.deepEqual(pol, {
          models: ['DeepSeek V3', 'deepseek-reasoner'],
          defaultModel: 'DeepSeek V3',
          deniedTools: ['web_search', 'bash'],
        })
        const fakeWebDshHome = join(work, 'web-plugins-dsh-home')
        mkdirSync(join(fakeWebDshHome, 'profiles', 'web', 'node_modules', '@acme', 'installed-pkg'), { recursive: true })
        writeFileSync(
          join(fakeWebDshHome, 'profiles', 'web', 'package.json'),
          JSON.stringify({
            name: 'dsh-profile-web',
            dependencies: { '@acme/installed-pkg': '1.2.0' },
            dsh: { profile: { bundles: ['@acme/installed-pkg'] } },
          }),
        )
        writeFileSync(
          join(fakeWebDshHome, 'profiles', 'web', 'node_modules', '@acme', 'installed-pkg', 'package.json'),
          JSON.stringify({ name: '@acme/installed-pkg', version: '1.2.0' }),
        )
        const decorated = decorateWebCompanyPlugins([
          {
            name: '@acme/installed-pkg',
            title: 'Installed Pkg',
            version: '1.2.0',
            spec: '@acme/installed-pkg@1.2.0',
            distribution: 'exact',
            sourceType: 'hosted',
            registry: 'https://server.example/npm/secret-user-token-xyz/',
          },
          {
            name: '@acme/missing-pkg',
            title: 'Missing Pkg',
            version: '2.0.0',
            spec: '@acme/missing-pkg@2.0.0',
            distribution: 'min',
            sourceType: 'npm',
            registry: 'https://registry.npmjs.org',
          },
        ], fakeWebDshHome)
        assert.equal(decorated.length, 2)
        assert.equal('registry' in decorated[0], false, 'decorateWebCompanyPlugins must strip registry URL')
        assert.equal(decorated[0].installed, true)
        assert.equal(decorated[0].satisfied, true)
        assert.equal(decorated[0].actionRequired, false)
        assert.equal(decorated[0].canUninstall, false)
        assert.equal('registry' in decorated[1], false, 'decorateWebCompanyPlugins must strip registry URL for all items')
        assert.equal(decorated[1].installed, false)
        assert.equal(decorated[1].satisfied, false)
        assert.equal(decorated[1].actionRequired, true)
      }

      // Single-flight refresh test: 5 concurrent calls with expired accessToken must issue only 1 POST /v1/auth/token.
      let refreshCount = 0
      const countingFetch = async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (urlStr.endsWith(API.token) && String(init?.body ?? '').includes('grant_type=refresh_token')) {
          refreshCount += 1
        }
        return fetch(input, init)
      }
      const userSessionClient = new UserSessionClient({
        state: {
          serverUrl: base,
          organizationId: 'dsmatrix-p2',
          organizationName: '迪思矩阵科技有限公司',
          deviceId: webCliDeviceId,
          deviceKind: 'web_cli',
          keys: orgKeys,
          user: tok2.user,
          refreshToken: tok2.refresh_token,
          privateKeyPem: webCliKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          publicKeyDerBase64: webCliKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        },
        accessToken: 'expired-or-invalid-access-token',
        accessExpiresInSeconds: 0,
        fetchImpl: countingFetch,
      })
      const concurrentPrefs = await Promise.all([
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
      ])
      assert.equal(concurrentPrefs.length, 5)
      assert.equal(refreshCount, 1, '5 concurrent requests with expired token must single-flight to exactly 1 refresh_token rotation')

      // Offboard Alice while she has a fresh live WS tunnel: tunnel must tear down immediately and workspace must sleep.
      const wakeAgain = await adminJson(base, adminCookie, 'POST', `/admin/api/workspaces/${encodeURIComponent(aliceWsId)}/wake`, {})
      assert.equal(wakeAgain.status, 200)
      const aliceWebCookie2 = await webDevSignIn(base, 'alice@dsmatrix.example')
      const tunnel2 = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws`, aliceWebCookie2)
      assert.ok(tunnel2.headers.startsWith('HTTP/1.1 101'))
      const closedOnOffboard = new Promise((resolve) => {
        tunnel2.socket.once('close', () => resolve(true))
        tunnel2.socket.once('end', () => resolve(true))
      })
      const offboardRes = await adminJson(base, adminCookie, 'PATCH', `/admin/api/users/${encodeURIComponent(aliceId)}`, { status: 'disabled' })
      assert.equal(offboardRes.status, 200)
      const didCloseOffboard = await Promise.race([
        closedOnOffboard,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ])
      assert.equal(didCloseOffboard, true, 'user disable/offboard must immediately tear down active WebSocket tunnels')
      tunnel2.socket.destroy()

      const wsListAfter = await adminJson(base, adminCookie, 'GET', '/admin/api/workspaces')
      assert.equal(wsListAfter.status, 200)
      const aliceWsAfter = wsListAfter.json.workspaces.find((w) => w.id === aliceWsId)
      assert.equal(aliceWsAfter?.status, 'sleeping', 'offboarded user workspace must be put to sleep')

      console.log('✓ Phase 2 full web platform E2E passed (device-code, v15/v14 prefs, session catalog, /app proxy+WS teardown, personal schedules, bridge & single-flight refresh)')
}
