/** Verify outbound proxy parsing, env injection, .npmrc detection, and plugin-manager overlay composition. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { load } from 'js-yaml'

const root = fileURLToPath(new URL('..', import.meta.url))
const runtimeBoot = join(root, '.runtime', 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
const appBootPath = existsSync(runtimeBoot)
  ? runtimeBoot
  : createRequire(join(root, 'upstream', 'deepseek-harness', 'apps', 'desktop', 'package.json')).resolve('@deepseek-ai/dsh-app-boot')
const { composeEntries, loadOverlayPatches } = await import(pathToFileURL(appBootPath).href)

const temp = mkdtempSync(join(tmpdir(), 'dsh-runtime-network-'))
try {
  const outfile = join(temp, 'runtime-network.mjs')
  await build({
    entryPoints: ['src/pro/network/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
  })
  const mod = await import(pathToFileURL(outfile).href)

  assert.equal(mod.parseElectronProxyResult('DIRECT'), undefined)
  assert.equal(mod.parseElectronProxyResult('SOCKS5 127.0.0.1:1080'), undefined)
  assert.equal(mod.parseElectronProxyResult('PROXY 127.0.0.1:7890; DIRECT'), 'http://127.0.0.1:7890')
  assert.equal(mod.parseElectronProxyResult('SOCKS5 127.0.0.1:1080; HTTPS proxy.corp:8443'), 'https://proxy.corp:8443')

  assert.equal(mod.redactProxyUrlForDisplay('http://alice:secret@127.0.0.1:7890/'), 'http://127.0.0.1:7890')
  assert.equal(mod.redactPluginRegistryUrlForDisplay('https://bob:token@npm.corp.local/registry?auth=123#frag'), 'https://npm.corp.local/registry/')
  assert.equal(mod.normalizeDesktopProxyUrl('socks5://127.0.0.1:1080'), undefined)
  assert.equal(mod.normalizePluginRegistryUrl('https://npm.corp.local/registry'), 'https://npm.corp.local/registry/')

  const sysEnv = mod.runtimeNetworkEnv({
    proxyMode: 'system',
    systemProxy: 'http://127.0.0.1:7890',
    baseEnv: {},
  })
  assert.equal(sysEnv.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(sysEnv.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(sysEnv.npm_config_fetch_timeout, '30000')
  assert.equal(sysEnv.npm_config_fetch_retries, '1')
  assert.match(sysEnv.NO_PROXY, /localhost,127\.0\.0\.1,::1,\[::1\]/)

  const explicitEnv = mod.runtimeNetworkEnv({
    proxyMode: 'system',
    systemProxy: 'http://127.0.0.1:7890',
    baseEnv: { https_proxy: 'http://10.0.0.2:8080', npm_config_fetch_timeout: '60000' },
  })
  assert.equal(explicitEnv.HTTPS_PROXY, undefined, 'explicit proxy env must not be overwritten in system mode')
  assert.equal(explicitEnv.npm_config_fetch_timeout, undefined, 'explicit pnpm timeout must be preserved')

  const directEnv = mod.runtimeNetworkEnv({
    proxyMode: 'direct',
    systemProxy: 'http://127.0.0.1:7890',
    baseEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', Http_Proxy: 'http://127.0.0.1:7890', All_Proxy: 'socks5://127.0.0.1:1080' },
  })
  assert.equal('HTTP_PROXY' in directEnv && directEnv.HTTP_PROXY === undefined, true)
  assert.equal('Http_Proxy' in directEnv && directEnv.Http_Proxy === undefined, true)
  assert.equal('All_Proxy' in directEnv && directEnv.All_Proxy === undefined, true)
  assert.equal('all_proxy' in directEnv && directEnv.all_proxy === undefined, true)

  const customEnv = mod.runtimeNetworkEnv({
    proxyMode: 'custom',
    proxyUrl: 'http://127.0.0.1:8888',
    baseEnv: {
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      All_Proxy: 'socks5://127.0.0.1:1080',
      Http_Proxy: 'http://127.0.0.1:7890',
      No_Proxy: 'corp.local',
    },
  })
  assert.equal(customEnv.HTTP_PROXY, 'http://127.0.0.1:8888')
  assert.equal('Http_Proxy' in customEnv && customEnv.Http_Proxy === undefined, true)
  assert.equal('ALL_PROXY' in customEnv && customEnv.ALL_PROXY === undefined, true)
  assert.equal('All_Proxy' in customEnv && customEnv.All_Proxy === undefined, true)
  assert.equal('all_proxy' in customEnv && customEnv.all_proxy === undefined, true)
  assert.equal('No_Proxy' in customEnv && customEnv.No_Proxy === undefined, true)
  assert.match(customEnv.NO_PROXY, /^corp\.local,localhost,127\.0\.0\.1/)

  const home = join(temp, 'home')
  const dshHome = join(temp, 'dsh')
  const profileDir = join(dshHome, 'profiles', 'web')
  const clientHome = join(temp, 'client')
  mkdirSync(home, { recursive: true })
  mkdirSync(profileDir, { recursive: true })

  writeFileSync(join(home, '.npmrc'), '# comment\nregistry=https://registry.npm.taobao.org/\n')
  const detectedTaobao = mod.readUserNpmRegistry(home, profileDir)
  assert.equal(detectedTaobao, 'https://registry.npm.taobao.org/')
  assert.equal(mod.isDeprecatedTaobaoRegistry(detectedTaobao), true)
  assert.equal(
    mod.readUserNpmRegistry(home, profileDir, { npm_config_registry: 'https://npm.internal.corp/' }),
    'https://npm.internal.corp/',
  )

  writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: plugin-manager\n  config:\n    versionListLimit: 40\n    registry: https://profile.example/\n')
  writeFileSync(join(dshHome, 'cordis.patch.yml'), '- id: plugin-manager\n  config:\n    versionListLimit: 60\n    registry: https://dshhome.example/\n')
  const existingConfig = mod.readExistingPluginManagerPatchConfig(profileDir, dshHome)
  assert.deepEqual(existingConfig, { versionListLimit: 60, registry: 'https://dshhome.example/' })

  const overlayConfig = mod.buildPluginManagerOverlayConfig({
    enterpriseActive: false,
    chinese: false,
    registryMode: 'auto',
    userNpmRegistry: detectedTaobao,
    existingConfig: { versionListLimit: 40 },
  })
  assert.equal(overlayConfig.versionListLimit, 40)
  assert.equal(overlayConfig.githubConnectionTimeoutMs, 15_000)
  assert.equal(overlayConfig.gitTransportTimeoutMs, 15_000)
  assert.equal(overlayConfig.registry, mod.NPMMIRROR_REGISTRY)
  assert.deepEqual(overlayConfig.fallbackRegistries, [mod.OFFICIAL_NPM_REGISTRY])

  const dshHomePreserved = mod.buildPluginManagerOverlayConfig({
    enterpriseActive: false,
    chinese: true,
    registryMode: 'auto',
    existingConfig,
  })
  assert.equal(dshHomePreserved.versionListLimit, 60)
  assert.equal(dshHomePreserved.registry, 'https://dshhome.example/')

  assert.equal(
    mod.buildPluginManagerOverlayConfig({
      enterpriseActive: true,
      chinese: true,
      registryMode: 'npmmirror',
    }),
    undefined,
  )

  const privateOverlay = mod.buildPluginManagerOverlayConfig({
    enterpriseActive: false,
    chinese: true,
    registryMode: 'auto',
    userNpmRegistry: 'https://npm.internal.corp/',
    existingConfig: {},
  })
  assert.equal(privateOverlay.registry, undefined, 'private .npmrc registry must not be overridden in auto mode')
  assert.equal(privateOverlay.githubConnectionTimeoutMs, 15_000)

  const overlayPath = mod.writeRuntimeNetworkOverlayPatch(clientHome, overlayConfig)
  const parsedYaml = load(readFileSync(overlayPath, 'utf8'))
  assert.equal(Array.isArray(parsedYaml), true)

  const composed = composeEntries([
    [{ insert: [{ id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager', config: { registry: 'https://registry.npmjs.org/' } }] }],
    loadOverlayPatches('dsh', overlayPath),
  ])
  const pmRow = composed.find(row => row.id === 'plugin-manager')
  assert.equal(pmRow?.config?.versionListLimit, 40)
  assert.equal(pmRow?.config?.githubConnectionTimeoutMs, 15_000)
  assert.equal(pmRow?.config?.registry, mod.NPMMIRROR_REGISTRY)

  // ensureLoopbackNoProxyEnv leaves clean / disabled env untouched and merges all case variants when proxy env is active.
  const cleanEnv = {}
  mod.ensureLoopbackNoProxyEnv(cleanEnv)
  assert.equal(cleanEnv.NO_PROXY, undefined)
  assert.equal(cleanEnv.no_proxy, undefined)

  const disabledEnvProxy = { NODE_USE_ENV_PROXY: '0' }
  mod.ensureLoopbackNoProxyEnv(disabledEnvProxy)
  assert.equal(disabledEnvProxy.NO_PROXY, undefined)

  const disabledEnvProxyFalse = { NODE_USE_ENV_PROXY: 'false' }
  mod.ensureLoopbackNoProxyEnv(disabledEnvProxyFalse)
  assert.equal(disabledEnvProxyFalse.NO_PROXY, undefined)

  const proxyEnv = { HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'a.local', no_proxy: 'b.local', No_Proxy: 'corp.local' }
  mod.ensureLoopbackNoProxyEnv(proxyEnv)
  assert.equal(proxyEnv.No_Proxy, undefined)
  assert.equal(proxyEnv.NO_PROXY, 'a.local,b.local,corp.local,localhost,127.0.0.1,::1,[::1]')
  assert.equal(proxyEnv.no_proxy, proxyEnv.NO_PROXY)

  const wildcardEnv = { NODE_USE_ENV_PROXY: '1', NO_PROXY: '*' }
  mod.ensureLoopbackNoProxyEnv(wildcardEnv)
  assert.equal(wildcardEnv.NO_PROXY, '*')

  // createDirectLoopbackFetch bypasses env proxy, handles null-body/binary/timeout/abort/non-loopback, and retries idempotent reads.
  let settingsAttempts = 0
  let writeAttempts = 0
  let sleepAbortAttempts = 0
  const binaryFixture = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
  const hangingSockets = new Set()
  const loopbackServer = createServer((req, res) => {
    if (req.url === '/api/settings/describe') {
      settingsAttempts += 1
      if (settingsAttempts <= 2) {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, attempts: settingsAttempts }))
      return
    }
    if (req.url === '/api/credentials/describe') {
      sleepAbortAttempts += 1
      req.socket.destroy()
      return
    }
    if (req.url === '/api/credentials/set') {
      writeAttempts += 1
      req.socket.destroy()
      return
    }
    if (req.url === '/api/redirect-test') {
      res.writeHead(302, { location: '/elsewhere' })
      res.end()
      return
    }
    if (req.url === '/api/status-204') { res.writeHead(204); res.end(); return }
    if (req.url === '/api/status-205') { res.writeHead(205); res.end(); return }
    if (req.url === '/api/status-304') { res.writeHead(304); res.end(); return }
    if (req.url === '/api/binary') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.from(binaryFixture))
      return
    }
    if (req.url === '/api/hang') {
      hangingSockets.add(req.socket)
      req.socket.once('close', () => { hangingSockets.delete(req.socket) })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  await new Promise((resolve) => loopbackServer.listen(0, '127.0.0.1', resolve))
  const savedEnvProxy = {
    NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  }
  try {
    const addr = loopbackServer.address()
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`
    process.env.NODE_USE_ENV_PROXY = '1'
    process.env.HTTP_PROXY = 'http://127.0.0.1:1'
    delete process.env.NO_PROXY
    delete process.env.no_proxy

    let fallbackCalls = 0
    const loopbackFetch = mod.createDirectLoopbackFetch({
      retryDelaysMs: [10, 20],
      timeoutMs: 1_000,
      fallbackFetch: async (url) => {
        fallbackCalls += 1
        return new Response(`fallback:${String(url)}`, { status: 200 })
      },
    })
    const okRes = await loopbackFetch(`${baseUrl}/api/settings/describe`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', cookie: 'dsh-desktop-session=test' },
      body: JSON.stringify({ type: 'client-request' }),
    })
    assert.equal(okRes.status, 200)
    const okJson = await okRes.json()
    assert.deepEqual(okJson, { ok: true, attempts: 3 })

    for (const statusCode of [204, 205, 304]) {
      const emptyRes = await loopbackFetch(`${baseUrl}/api/status-${String(statusCode)}`, { method: 'GET' })
      assert.equal(emptyRes.status, statusCode)
      assert.equal(emptyRes.body, null)
    }

    const binRes = await loopbackFetch(`${baseUrl}/api/binary`, { method: 'GET' })
    assert.equal(binRes.status, 200)
    assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), binaryFixture)

    const remoteRes = await loopbackFetch('https://remote.example/path', { method: 'GET' })
    assert.equal(await remoteRes.text(), 'fallback:https://remote.example/path')
    assert.equal(fallbackCalls, 1)

    const timeoutFetch = mod.createDirectLoopbackFetch({ retryDelaysMs: [], timeoutMs: 80 })
    await assert.rejects(
      () => timeoutFetch(`${baseUrl}/api/hang`, { method: 'GET' }),
      (err) => err instanceof Error && err.message.includes('ETIMEDOUT') && err.cause instanceof Error,
      'hanging loopback request must time out with ETIMEDOUT',
    )

    await assert.rejects(
      () => loopbackFetch(`${baseUrl}/api/credentials/set`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      (err) => err instanceof Error
        && err.message.includes('local host request failed (/api/credentials/set)')
        && /ECONNRESET|socket hang up/u.test(err.message)
        && err.cause instanceof Error,
      'non-idempotent write must not retry and must preserve cause',
    )
    assert.equal(writeAttempts, 1, 'non-idempotent write must only be attempted once')

    await assert.rejects(
      () => loopbackFetch(`${baseUrl}/api/redirect-test`, { method: 'GET', redirect: 'error' }),
      (err) => err instanceof TypeError && /redirect/i.test(err.message),
      'redirect: error must reject 302 responses',
    )

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled-by-caller'))
    await assert.rejects(
      () => loopbackFetch(`${baseUrl}/api/settings/describe`, { method: 'POST', signal: aborted.signal }),
      /cancelled-by-caller/u,
      'aborted signal must reject immediately without retrying',
    )
    assert.equal(settingsAttempts, 3, 'aborted request must not perform additional attempts')

    // Abort during retry backoff sleep must reject promptly without waiting for the full delay.
    const slowRetryFetch = mod.createDirectLoopbackFetch({ retryDelaysMs: [5_000], timeoutMs: 1_000 })
    const sleepAbort = new AbortController()
    setTimeout(() => { sleepAbort.abort(new Error('aborted-during-sleep')) }, 30)
    const sleepStart = Date.now()
    await assert.rejects(
      () => slowRetryFetch(`${baseUrl}/api/credentials/describe`, { method: 'POST', signal: sleepAbort.signal }),
      /aborted-during-sleep/u,
      'aborting during retry sleep must cancel backoff immediately',
    )
    assert.ok(Date.now() - sleepStart < 1_500, 'retry sleep abort must not block for 5s')
    assert.equal(sleepAbortAttempts, 1)

    // Verify IPv6 [::1] loopback when host supports binding ::1.
    const ipv6Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ipv6: true }))
    })
    const ipv6Bound = await new Promise((resolve) => {
      ipv6Server.once('error', () => { resolve(false) })
      ipv6Server.listen(0, '::1', () => { resolve(true) })
    })
    if (ipv6Bound) {
      try {
        const ipv6Addr = ipv6Server.address()
        const ipv6Res = await loopbackFetch(`http://[::1]:${String(ipv6Addr.port)}/api/ping`, { method: 'GET' })
        assert.equal(ipv6Res.status, 200)
        assert.deepEqual(await ipv6Res.json(), { ipv6: true })
      } finally {
        await new Promise((resolve) => ipv6Server.close(resolve))
      }
    }
  } finally {
    for (const sock of hangingSockets) sock.destroy()
    if (savedEnvProxy.NODE_USE_ENV_PROXY === undefined) delete process.env.NODE_USE_ENV_PROXY
    else process.env.NODE_USE_ENV_PROXY = savedEnvProxy.NODE_USE_ENV_PROXY
    if (savedEnvProxy.HTTP_PROXY === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = savedEnvProxy.HTTP_PROXY
    if (savedEnvProxy.NO_PROXY === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = savedEnvProxy.NO_PROXY
    if (savedEnvProxy.no_proxy === undefined) delete process.env.no_proxy
    else process.env.no_proxy = savedEnvProxy.no_proxy
    await new Promise((resolve) => loopbackServer.close(resolve))
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
console.log('runtime-network: PASS (proxy parsing, env injection, .npmrc detection, loopback direct fetch, and plugin-manager overlay compose)')
