/** The shared protocol: validation, signatures, profile merge and device proofs (node:test suite). */
import assert from 'node:assert/strict'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  API, canonicalJson, checkDeviceProof, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, encodeQrMatrix, generateOrganizationKey, isLoopbackHost, isValidSkillRelativePath, keyFingerprint, logoToSafeImageUrl, mergeProfiles,
  OAUTH_CLIENT_ID, PROTOCOL_HEADER, PROTOCOL_VERSION, parseAndValidateCaPem, qrMatrixToSvgPath, signClientUpdateFeed, signDocument, TLS_CA_SCHEMA, usableOffline, validateDesiredState, validateEnrollment, validateProfileSpec,
  validateSafeLogoSvg, verifyClientUpdateFeed, verifyDeviceProof, verifyDocument, verifyEnterpriseTlsCaBundle,
} from '@dsmatrix/protocol'
import { generateTestCaAndLeaf } from './lib/test-x509.mjs'

const base = {
  schema: 'dsmatrix/desired-state', version: 1, revision: 3, issuedAt: '2026-11-15T00:00:00Z',
  organization: { id: 'acme', name: 'Acme' },
}

const full = {
  ...base,
  models: { providers: { 'acme-gateway': { api: 'openai-completions', baseURL: 'https://llm.acme.example/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat', contextWindow: 128000, maxTokens: 16384, input: ['text', 'image'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' } }] } } },
  credentials: { DSMATRIX_ORG_GATEWAY_KEY: 'sk-virtual' },
  plugins: { indexes: ['https://market.acme.example/index.json'], registry: 'https://npm.acme.example/', required: [{ name: 'dsh-im', spec: 'dsh-im@1.2.3' }], blocked: ['dsh-purge'] },
  skills: [{ name: 'invoice', files: { 'SKILL.md': '---\nname: invoice\ndescription: x\n---\n' } }],
  tools: { deny: ['bash', 'pwsh'], message: 'Blocked by Acme IT' },
  updates: { feedUrl: 'https://mirror.acme.example/dsmatrix-latest.json' }, offline: { graceDays: 3 },
}

describe('protocol contract', () => {
  test('desired-state validation accepts the full shape and names the first violation', () => {
    assert.equal(validateDesiredState(full).ok, true, JSON.stringify(validateDesiredState(full)))
    for (const [label, doc, path] of [
      ['unknown field', { ...base, colour: 'blue' }, '$.colour'],
      ['future version', { ...base, version: 2 }, '$.version'],
      ['floating plugin version', { ...base, plugins: { required: [{ name: 'x', spec: 'x@^1.0.0' }] } }, '$.plugins.required[0].spec'],
      ['unpinned git', { ...base, plugins: { required: [{ name: 'x', spec: 'git+https://example.com/x.git#main' }] } }, '$.plugins.required[0].spec'],
      ['required and blocked', { ...base, plugins: { blocked: ['x'], required: [{ name: 'x', spec: 'x@1.0.0' }] } }, '$.plugins.required[0].name'],
      ['escaping skill path', { ...base, skills: [{ name: 's', files: { 'SKILL.md': '', '../x': '' } }] }, '$.skills[0].files.../x'],
      ['skill without SKILL.md', { ...base, skills: [{ name: 's', files: { 'a.md': '' } }] }, '$.skills[0].files'],
      ['credential-bearing URL', { ...base, plugins: { indexes: ['https://u:p@x.example/i.json'] } }, '$.plugins.indexes[0]'],
      ['lowercase credential', { ...base, credentials: { key: 'v' } }, '$.credentials.key'],
      ['empty model input', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', input: [] }] } } } }, '$.models.providers.p.models[0].input'],
      ['unknown model modality', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', input: ['text', 'video'] }] } } } }, '$.models.providers.p.models[0].input[1]'],
      ['empty reasoningEfforts', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: {} }] } } } }, '$.models.providers.p.models[0].reasoningEfforts'],
      ['reasoningEfforts off only', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: { off: null } }] } } } }, '$.models.providers.p.models[0].reasoningEfforts'],
      ['reasoningEfforts null non-off', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: { low: null } }] } } } }, '$.models.providers.p.models[0].reasoningEfforts.low'],
      ['reasoningEfforts empty wire', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: { high: '' } }] } } } }, '$.models.providers.p.models[0].reasoningEfforts.high'],
      ['reasoningEfforts unknown level', { ...base, models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: { ultra: 'ultra' } }] } } } }, '$.models.providers.p.models[0].reasoningEfforts.ultra'],
    ]) {
      const result = validateDesiredState(doc)
      assert.equal(result.ok, false, label)
      assert.equal(result.path, path, label + ': ' + JSON.stringify(result))
    }
    assert.equal(validateDesiredState({
      ...base,
      models: { providers: { p: { api: 'openai-completions', baseURL: 'https://x.example/v1', models: [{ id: 'm', reasoningEfforts: false, input: ['text', 'text'] }] } } },
    }).ok, true, 'reasoningEfforts: false and deduplicated input modalities are valid')

    const repeatedArgs = validateDesiredState({
      ...base,
      mcp: [{ name: 'docker', transport: 'stdio', command: 'docker', args: ['--volume', '/a:/a', '--volume', '/b:/b'] }],
    })
    assert.equal(repeatedArgs.ok, true, 'repeated CLI flags are meaningful and must be accepted')
    assert.equal(validateDesiredState({ ...base, mcp: [{ name: 'bad', transport: 'stdio', command: 'x', args: [1] }] }).ok, false, 'args remain strings')
  })

  test('Ed25519 signatures, enrollment origins, and protocol constants', () => {
    assert.equal(canonicalJson({ b: 1, a: [true, { d: null, c: 'x' }], u: undefined }), '{"a":[true,{"c":"x","d":null}],"b":1}')
    const org = generateOrganizationKey()
    const signed = signDocument(full, org.privateKeyPem)
    assert.deepEqual(verifyDocument(JSON.parse(JSON.stringify(signed)), [org.record]), { ok: true, value: full })
    const signedWithKeyObject = signDocument(full, createPrivateKey(org.privateKeyPem), org.record.keyId)
    assert.deepEqual(verifyDocument(JSON.parse(JSON.stringify(signedWithKeyObject)), [org.record]), { ok: true, value: full }, 'signDocument accepts cached KeyObject and keyId')
    const tampered = structuredClone(signed); tampered.payload.tools.deny = []
    assert.equal(verifyDocument(tampered, [org.record]).ok, false, 'a changed payload fails')
    assert.equal(verifyDocument(signed, [generateOrganizationKey().record]).ok, false, 'an unpinned key fails')
    const forged = { ...org.record, keyId: signed.signature.keyId, publicKey: generateOrganizationKey().record.publicKey }
    assert.equal(verifyDocument(signed, [forged]).ok, false, 'a key relabelled with another id fails')

    const enrollment = { schema: 'dsmatrix/enrollment', version: 1, server: 'https://dsh.acme.example', organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }
    assert.equal(validateEnrollment(enrollment).ok, true)
    assert.equal(validateEnrollment({ ...enrollment, server: 'https://dsh.acme.example/app' }).ok, false)
    assert.equal(validateEnrollment({ ...enrollment, keys: [] }).ok, false)

    assert.equal(OAUTH_CLIENT_ID, 'dsmatrix')
    assert.equal(DEVICE_ID_HEADER, 'x-dsmatrix-device-id')
    assert.equal(DEVICE_PROOF_HEADER, 'x-dsmatrix-device-proof')
    assert.equal(PROTOCOL_HEADER, 'x-dsmatrix-protocol')
    assert.equal(validateDesiredState({ ...base, schema: 'dsh-desktop-pro/desired-state' }).ok, false, 'legacy desired-state schema must be rejected')
    assert.equal(validateEnrollment({ ...enrollment, schema: 'dsh-desktop-pro/enrollment' }).ok, false, 'legacy enrollment schema must be rejected')
    assert.equal(PROTOCOL_VERSION, 20)
    const v15PrefsDoc = validateDesiredState({
      ...base,
      preferences: {
        manualPlugins: ['@acme/helper-plugin', 'plain-tool'],
        defaultModel: { provider: 'corp-gw', model: 'deepseek-chat' },
        uiPrefs: { theme: 'dark', compact: true, fontSize: 14 },
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
    })
    assert.equal(v15PrefsDoc.ok, true, JSON.stringify(v15PrefsDoc))
    assert.deepEqual(v15PrefsDoc.value.preferences?.manualPlugins, ['@acme/helper-plugin', 'plain-tool'])
    assert.equal(validateDesiredState({
      ...base,
      preferences: { defaultModel: null },
    }).ok, true)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { extra: true },
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { uiPrefs: { bad: { nested: 1 } } },
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { manualPlugins: ['../bad-pkg'] },
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      telemetry: { enabled: true, endpoint: 'https://srv.acme.example/v1/runner/runs/r1/events', batchSize: 50, flushIntervalMs: 5000, maxSpoolBytes: 1024 * 1024, uploadArtifacts: true },
    }).ok, true, 'valid telemetry block accepted')
    assert.equal(validateDesiredState({ ...base, telemetry: { batchSize: 0 } }).ok, false, 'batchSize below 1 rejected')
    assert.equal(validateDesiredState({ ...base, telemetry: { endpoint: 'ftp://invalid.example/e' } }).ok, false, 'non-http telemetry endpoint rejected')
    assert.equal(validateDesiredState({ ...base, telemetry: { extra: true } }).ok, false, 'unknown telemetry field rejected')
  })

  test('profile merge accumulates restrictions and follows most specific settings', () => {
    const company = validateProfileSpec({ tools: { deny: ['bash'] }, plugins: { blocked: ['dsh-purge'], required: [{ name: 'a', spec: 'a@1.0.0' }] }, offline: { graceDays: 7 } })
    const finance = validateProfileSpec({ tools: { deny: ['web_fetch'] }, plugins: { required: [{ name: 'a', spec: 'a@2.0.0' }, { name: 'dsh-purge', spec: 'dsh-purge@1.0.0' }] }, offline: { graceDays: 30 } })
    assert.equal(company.ok && finance.ok, true)
    const merged = mergeProfiles([company.value, finance.value])
    assert.deepEqual(merged.tools.deny, ['bash', 'web_fetch'], 'denials accumulate')
    assert.deepEqual(merged.plugins.required, [{ name: 'a', spec: 'a@2.0.0' }], 'specific wins, blocked never required')
    assert.equal(merged.offline.graceDays, 7, 'the shorter grace wins')
    assert.equal(validateProfileSpec({ credentials: {} }).ok, false, 'profiles never carry credentials')
    const route = id => ({ api: 'openai-completions', baseURL: 'https://example.invalid/v1', models: [{ id }] })
    const sharedModels = { models: { providers: { shared: route('old') }, default: { provider: 'shared', model: 'old' } } }
    const personalModels = { models: { providers: { shared: route('new') } } }
    const combined = mergeProfiles([sharedModels, personalModels])
    assert.equal(combined.models.default, undefined, 'an inherited default cannot point at a replaced model')
    assert.equal(validateProfileSpec(combined).ok, true)
    assert.deepEqual(mergeProfiles([sharedModels, personalModels, { models: { providers: { shared: route('old') } } }]).models.default, sharedModels.models.default)
    const withMcpLibs = mergeProfiles([{ mcpLibrary: ['context7', 'github'] }, { mcpLibrary: ['github', 'fetch'] }])
    assert.deepEqual(withMcpLibs.mcpLibrary, ['context7', 'github', 'fetch'], 'mcpLibrary unions across profile layers in order')
  })

  test('device proofs, nonces, clock skew classification, and offline grace window', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const proof = createDeviceProof(privateKey, 'get', '/v1/desired-state', 1_800_000_000_000)
    assert.equal(checkDeviceProof(publicKey, proof, 'GET', '/v1/desired-state', 1_800_000_060_000), true)
    assert.equal(checkDeviceProof(publicKey, proof, 'GET', '/v1/status', 1_800_000_060_000), false, 'bound to the path')
    assert.equal(checkDeviceProof(publicKey, proof, 'GET', '/v1/desired-state', 1_800_001_000_000), false, 'expires')
    const posted = createDeviceProof(privateKey, 'POST', '/v1/status', 1_800_000_000_000, '{"result":"applied"}')
    assert.equal(checkDeviceProof(publicKey, posted, 'POST', '/v1/status', 1_800_000_000_000, '{"result":"applied"}'), true)
    assert.equal(checkDeviceProof(publicKey, posted, 'POST', '/v1/status', 1_800_000_000_000, '{"result":"failed"}'), false, 'bound to the body')
    const proofA = createDeviceProof(privateKey, 'GET', '/v1/desired-state', 1_800_000_000_000, '')
    const proofB = createDeviceProof(privateKey, 'GET', '/v1/desired-state', 1_800_000_000_000, '')
    assert.notEqual(proofA, proofB, 'same-millisecond device proofs include unique nonces')
    assert.equal(checkDeviceProof(publicKey, proofA, 'GET', '/v1/desired-state', 1_800_000_000_000, ''), true)
    assert.equal(checkDeviceProof(publicKey, proofB, 'GET', '/v1/desired-state', 1_800_000_000_000, ''), true)
    const legacyProof = createDeviceProof(privateKey, 'GET', '/v1/desired-state', 1_800_000_000_000, '', '')
    assert.equal(legacyProof.split('.').length, 2, 'empty nonce produces legacy 2-part proof')
    assert.equal(checkDeviceProof(publicKey, legacyProof, 'GET', '/v1/desired-state', 1_800_000_000_000, ''), true, 'legacy 2-part proof remains accepted')

    const now = 1_800_000_000_000
    const validProof = createDeviceProof(privateKey, 'GET', '/v1/desired-state', now, '')
    assert.deepEqual(verifyDeviceProof(publicKey, validProof, 'GET', '/v1/desired-state', now, ''), { ok: true })
    assert.deepEqual(verifyDeviceProof(publicKey, 'not-a-proof', 'GET', '/v1/desired-state', now, ''), { ok: false, reason: 'malformed' })

    const skewedProof = createDeviceProof(privateKey, 'GET', '/v1/desired-state', now - 10 * 60_000, '')
    assert.deepEqual(verifyDeviceProof(publicKey, skewedProof, 'GET', '/v1/desired-state', now, ''), { ok: false, reason: 'clock_skew' })
    assert.equal(checkDeviceProof(publicKey, skewedProof, 'GET', '/v1/desired-state', now, ''), false)

    const parts = skewedProof.split('.')
    const tamperedSig = parts[0] + '.' + parts[1] + '.' + Buffer.from('tampered-signature').toString('base64')
    assert.deepEqual(
      verifyDeviceProof(publicKey, tamperedSig, 'GET', '/v1/desired-state', now, ''),
      { ok: false, reason: 'invalid_signature' },
      'invalid signature must fail before disclosing clock_skew',
    )

    const day = 86_400_000
    assert.equal(usableOffline({ ...base, offline: { graceDays: 3 } }, 0, 2 * day), true)
    assert.equal(usableOffline({ ...base, offline: { graceDays: 3 } }, 0, 4 * day), false)
    assert.equal(usableOffline({ ...base, expiresAt: '1970-01-02T00:00:00Z' }, 0, 1.5 * day), false)
  })

  test('enterprise branding SVG sanitization and tarball plugin specs', () => {
    const branded = validateDesiredState({
      ...base,
      branding: {
        appName: 'Acme AI',
        workbenchTitle: 'Acme Workspace',
        logoSvg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
      },
    })
    assert.equal(branded.ok, true)
    assert.equal(branded.value.branding.appName, 'Acme AI')
    assert.equal(validateDesiredState({
      ...base,
      branding: { logoSvg: '<svg><script>alert(1)</script></svg>' },
    }).ok, false, 'unsafe SVG in branding must be rejected')
    assert.throws(() => validateSafeLogoSvg('<svg onload="x()"></svg>'))
    assert.equal(
      validateSafeLogoSvg('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=').startsWith('data:image/png;base64,'),
      true,
    )
    assert.equal(
      validateSafeLogoSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0%" stop-color="#111"/></linearGradient></defs><path fill="url(#g)" d="M0 0h24v24H0z"/></svg>').includes('xmlns="http://www.w3.org/2000/svg"'),
      true,
      'legitimate SVG with xmlns and local gradient url(#id) must be accepted',
    )
    assert.ok(logoToSafeImageUrl('<svg viewBox="0 0 24 24"><rect width="20" height="20"/></svg>')?.startsWith('data:image/svg+xml;charset=utf-8,'))
    assert.equal(logoToSafeImageUrl('<svg><script>alert(1)</script></svg>'), null)
    assert.throws(() => validateSafeLogoSvg('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='))
    for (const attack of [
      '<svg><a href="jav&#x61;script:alert(1)"><rect width="10" height="10"/></a></svg>',
      '<svg><rect fill="url(//evil.com/track)" width="10" height="10"/></svg>',
      '<svg><path d="M0 0" fill="&#x6a;avascript:x"/></svg>',
      '<svg><style>body{background:url(//evil.com)}</style></svg>',
      '<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>',
      '<svg><set attributeName="onbegin" to="alert(1)"/></svg>',
      '<svg style="background:url(//evil.com/x)"><rect/></svg>',
      '<svg xmlns="http://evil.example/ns"><rect/></svg>',
      '<svg><rect/><script/></svg>',
    ]) {
      assert.throws(() => validateSafeLogoSvg(attack), 'must reject unsafe SVG vector: ' + attack)
    }
    for (const spec of ['http://npm.internal/a.tgz', 'https://cdn.example/a.tar.gz']) {
      assert.equal(validateDesiredState({ ...base, plugins: { required: [{ name: 'a', spec }] } }).ok, true, 'tarball spec accepted: ' + spec)
    }
    for (const [label, spec] of [
      ['tarball with credentials', 'http://u:p@host/a.tgz'],
      ['non-tarball URL', 'http://host/a.zip'],
    ]) {
      const res = validateDesiredState({ ...base, plugins: { required: [{ name: 'a', spec }] } })
      assert.equal(res.ok, false, label)
      assert.equal(res.path, '$.plugins.required[0].spec')
    }
  })

  test('agentRuntime, updates, CUA, plugin install policies, security v11, and knowledge extensions', () => {
    const validAr = validateDesiredState({
      ...base,
      agentRuntime: {
        python: 'bundled',
        packages: {
          'win-x64': { sha256: 'A'.repeat(64), url: 'http://intranet.example/rt.zip' },
          'mac-arm64': { sha256: 'b'.repeat(64) },
          'mac-x64': { sha256: 'c'.repeat(64) },
          'linux-x64': { sha256: 'd'.repeat(64) },
        },
      },
    })
    assert.equal(validAr.ok, true)
    assert.equal(validAr.value.agentRuntime.packages['win-x64'].sha256, 'a'.repeat(64), 'sha256 normalizes to lowercase')
    assert.equal(validAr.value.agentRuntime.packages['mac-x64'].sha256, 'c'.repeat(64))
    assert.equal(validAr.value.agentRuntime.packages['linux-x64'].sha256, 'd'.repeat(64))

    for (const [label, arDoc, path] of [
      ['invalid python mode', { python: 'system' }, '$.agentRuntime.python'],
      ['unknown platform key', { packages: { 'linux-arm64': { sha256: 'a'.repeat(64) } } }, '$.agentRuntime.packages.linux-arm64'],
      ['short sha256', { packages: { 'win-x64': { sha256: 'abcd' } } }, '$.agentRuntime.packages.win-x64.sha256'],
      ['non-hex sha256', { packages: { 'win-x64': { sha256: 'g'.repeat(64) } } }, '$.agentRuntime.packages.win-x64.sha256'],
      ['url with credentials', { packages: { 'mac-arm64': { sha256: 'a'.repeat(64), url: 'https://u:p@host/rt.zip' } } }, '$.agentRuntime.packages.mac-arm64.url'],
      ['non-http url', { packages: { 'mac-arm64': { sha256: 'a'.repeat(64), url: 'file:///tmp/rt.zip' } } }, '$.agentRuntime.packages.mac-arm64.url'],
    ]) {
      const res = validateDesiredState({ ...base, agentRuntime: arDoc })
      assert.equal(res.ok, false, label)
      assert.equal(res.path, path, label + ': ' + JSON.stringify(res))
    }

    const arMerged = mergeProfiles([
      { agentRuntime: { python: 'bundled', packages: { 'win-x64': { sha256: '1'.repeat(64) } } } },
      { agentRuntime: { python: 'local-first', packages: { 'mac-arm64': { sha256: '2'.repeat(64) } } } },
    ])
    assert.equal(arMerged.agentRuntime.python, 'local-first')
    assert.equal(arMerged.agentRuntime.packages['win-x64'].sha256, '1'.repeat(64))
    assert.equal(arMerged.agentRuntime.packages['mac-arm64'].sha256, '2'.repeat(64))
    assert.equal(validateProfileSpec(arMerged).ok, true)

    assert.equal(PROTOCOL_VERSION, 20)
    const v15PrefsDoc = validateDesiredState({
      ...base,
      preferences: {
        manualPlugins: ['@acme/helper-plugin', 'plain-tool'],
        defaultModel: { provider: 'corp-gw', model: 'deepseek-chat' },
        uiPrefs: { theme: 'dark', compact: true, fontSize: 14 },
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
    })
    assert.equal(v15PrefsDoc.ok, true, JSON.stringify(v15PrefsDoc))
    assert.deepEqual(v15PrefsDoc.value.preferences?.manualPlugins, ['@acme/helper-plugin', 'plain-tool'])
    assert.equal(validateDesiredState({
      ...base,
      preferences: { defaultModel: null },
    }).ok, true)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { extra: true },
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { uiPrefs: { bad: { nested: 1 } } },
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      preferences: { manualPlugins: ['../bad-pkg'] },
    }).ok, false)
    const v11Doc = validateDesiredState({
      ...base,
      mcpPolicy: { allowUserDefined: false },
      tools: {
        deny: ['bash', 'mcp__GitHub__get-Issue'],
        denyCapabilities: ['desktop-automation', 'host-control'],
        denyMcp: [{ server: 'github', tool: 'admin.reset' }, { server: 'jira' }],
        message: 'Disabled by policy',
      },
      security: {
        locked: true,
        profile: 'strict',
        disallowDangerFullAccess: true,
        disablePtcNodeApi: true,
        files: { protectSensitiveRead: true, protectEnvFiles: true },
        commands: { enabled: true, optionalHardening: { wsl: true, osascript: false } },
        network: { egress: { allowIntranetHttp: false, remoteHttpEffect: 'deny', denyDomains: ['*.evil.example'] } },
        dlp: { enabled: true, action: 'redact', excludePublicExamples: true },
        gatewayDlpSummary: { enabled: true, action: 'block' },
      },
    })
    assert.equal(v11Doc.ok, true)
    assert.equal(validateDesiredState({
      ...base,
      tools: { denyCapabilities: ['unknown-cap'] },
    }).ok, false)
    const v11ProfileA = validateProfileSpec({
      tools: { denyCapabilities: ['desktop-automation'], denyMcp: [{ server: 'jira' }] },
      mcpPolicy: { allowUserDefined: true },
      securityProfile: 'relaxed',
    })
    const v11ProfileB = validateProfileSpec({
      tools: { denyCapabilities: ['host-control', 'desktop-automation'], denyMcp: [{ server: 'jira' }, { server: 'github', tool: 'delete' }] },
      mcpPolicy: { allowUserDefined: false },
      securityProfile: 'strict',
    })
    assert.equal(v11ProfileA.ok && v11ProfileB.ok, true)
    const v11Merged = mergeProfiles([v11ProfileA.value, v11ProfileB.value])
    assert.deepEqual(v11Merged.tools.denyCapabilities, ['desktop-automation', 'host-control'])
    assert.deepEqual(v11Merged.tools.denyMcp, [{ server: 'jira' }, { server: 'github', tool: 'delete' }])
    assert.equal(v11Merged.mcpPolicy.allowUserDefined, false)
    assert.equal(v11Merged.securityProfile, 'strict')

    const bundleDoc = validateDesiredState({
      ...base,
      skills: [{ name: 'bundled-skill', bundle: { sha256: 'a'.repeat(64), fileCount: 2, totalBytes: 128 } }],
    })
    assert.equal(bundleDoc.ok, true)
    assert.equal(validateDesiredState({
      ...base,
      skills: [{ name: 'both', files: { 'SKILL.md': '# hi' }, bundle: { sha256: 'a'.repeat(64), fileCount: 1, totalBytes: 4 } }],
    }).ok, false)
    assert.equal(validateDesiredState({
      ...base,
      skills: [{ name: 'bad-sha', bundle: { sha256: 'not-hex', fileCount: 1, totalBytes: 4 } }],
    }).ok, false)

    const kbDoc = validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://kb.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [
          { id: 'kbs_1', slug: 'specs', name: 'Specs', spaceType: 'department', isManager: true, permission: 'maintain', syncPolicy: 'auto', subscribed: true },
          { id: 'kbs_2', slug: 'docs', name: 'Docs', spaceType: 'project', isManager: false, permission: 'read', syncPolicy: 'auto', subscribed: true },
        ],
      },
    })
    assert.equal(kbDoc.ok, true)
    assert.equal(validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://kb.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [
          { id: 'kbs_1', slug: 'specs', name: 'Specs', spaceType: 'invalid', permission: 'read', syncPolicy: 'auto', subscribed: true },
        ],
      },
    }).ok, false)
    const kbDownloadRejected = validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://kb.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [
          { id: 'kbs_1', slug: 'specs', name: 'Specs', permission: 'read', syncPolicy: 'auto', subscribed: true, allowDownload: false },
        ],
      },
    })
    assert.equal(kbDownloadRejected.ok, false)
    assert.equal(kbDownloadRejected.path, '$.knowledge.spaces[0].allowDownload')

    const mandatoryDoc = validateDesiredState({
      ...base,
      updates: { feedUrl: 'https://intranet.example/v1/client-updates/dsmatrix-latest.json', autoCheck: true, force: true, minVersion: '0.11.0-rc.1' },
    })
    assert.equal(mandatoryDoc.ok, true)
    assert.equal(mandatoryDoc.value.updates.force, true)
    assert.equal(mandatoryDoc.value.updates.minVersion, '0.11.0-rc.1')
    for (const [label, updatesDoc, path] of [
      ['non-boolean force', { force: 'yes' }, '$.updates.force'],
      ['invalid minVersion prefix', { force: true, minVersion: 'v0.11.0' }, '$.updates.minVersion'],
      ['invalid minVersion text', { force: true, minVersion: 'latest' }, '$.updates.minVersion'],
      ['unknown updates key', { channel: 'beta' }, '$.updates.channel'],
    ]) {
      const res = validateDesiredState({ ...base, updates: updatesDoc })
      assert.equal(res.ok, false, label)
      assert.equal(res.path, path, label + ': ' + JSON.stringify(res))
    }
    const mergedUpdates = mergeProfiles([
      { updates: { feedUrl: 'https://server.example/v1/client-updates/dsmatrix-latest.json', autoCheck: true, force: true, minVersion: '0.11.0' } },
      { updates: { minVersion: '0.12.0' } },
    ])
    assert.deepEqual(mergedUpdates.updates, {
      feedUrl: 'https://server.example/v1/client-updates/dsmatrix-latest.json',
      autoCheck: true,
      force: true,
      minVersion: '0.12.0',
    })
    assert.equal(validateProfileSpec(mergedUpdates).ok, true)

    const cuaDoc = validateDesiredState({ ...base, cua: { disabled: true } })
    assert.equal(cuaDoc.ok, true)
    assert.equal(cuaDoc.value.cua?.disabled, true)
    assert.equal(validateDesiredState({ ...base, cua: { disabled: 'yes' } }).ok, false)
    assert.equal(validateDesiredState({ ...base, cua: { disabled: false, mode: 'disabled' } }).ok, false, 'parseCua must reject contradictory disabled:false with mode:disabled')
    const cuaMerged = mergeProfiles([{ cua: { disabled: true } }, { cua: { disabled: false } }])
    assert.equal(cuaMerged.cua?.disabled, true)
    assert.equal(validateProfileSpec(cuaMerged).ok, true)

    const pluginPoliciesDoc = validateDesiredState({
      ...base,
      plugins: {
        required: [
          { name: 'pkg-exact', spec: 'pkg-exact@1.0.0' },
          { name: 'pkg-min', spec: 'pkg-min@1.2.0', policy: 'min' },
          { name: 'pkg-seed', spec: 'pkg-seed@1.0.6', policy: 'seed' },
          { name: 'pkg-manual', spec: 'pkg-manual@2.0.0', policy: 'manual' },
        ],
      },
    })
    assert.equal(pluginPoliciesDoc.ok, true)
    assert.deepEqual(pluginPoliciesDoc.value.plugins?.required?.map(p => p.policy), [undefined, 'min', 'seed', 'manual'])
    for (const [label, badPlugin] of [
      ['invalid policy value', { name: 'pkg', spec: 'pkg@1.0.0', policy: 'always' }],
      ['non-string policy', { name: 'pkg', spec: 'pkg@1.0.0', policy: 1 }],
    ]) {
      const res = validateDesiredState({ ...base, plugins: { required: [badPlugin] } })
      assert.equal(res.ok, false, label)
      assert.equal(res.path, '$.plugins.required[0].policy', label)
    }
    const mergedPlugins = mergeProfiles([
      { plugins: { required: [{ name: 'pkg-a', spec: 'pkg-a@1.0.0', policy: 'seed' }, { name: 'pkg-b', spec: 'pkg-b@1.0.0', policy: 'exact' }] } },
      { plugins: { required: [{ name: 'pkg-a', spec: 'pkg-a@1.1.0', policy: 'min' }], blocked: ['pkg-b'] } },
    ])
    assert.deepEqual(mergedPlugins.plugins?.required, [{ name: 'pkg-a', spec: 'pkg-a@1.1.0', policy: 'min' }])
    assert.equal(validateProfileSpec(mergedPlugins).ok, true)

    const validKnowledge = validateDesiredState({
      ...base,
      credentials: { DSMATRIX_KB_TOKEN: 'kb-dsmatrix-token' },
      knowledge: {
        serverUrl: 'https://kb.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        maxFileBytes: 50 * 1024 * 1024,
        autoSyncMaxFileBytes: 25 * 1024 * 1024,
        maxLocalBytes: 5 * 1024 * 1024 * 1024,
        spaces: [
          {
            id: 'kbs_eng-01',
            slug: 'engineering-specs',
            name: '研发规范',
            permission: 'maintain',
            syncPolicy: 'auto',
            subscribed: true,
            allowContributions: true,
            manifestRevision: 4,
            manifestHash: 'a'.repeat(64),
          },
          {
            id: 'kbs_fin-01',
            slug: 'finance-policies',
            name: '财务制度',
            permission: 'read',
            syncPolicy: 'optional',
            subscribed: false,
            allowContributions: false,
          },
        ],
      },
    })
    assert.equal(validKnowledge.ok, true, JSON.stringify(validKnowledge))
    for (const [label, knowledge, path] of [
      ['unknown knowledge key', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [], extra: true }, '$.knowledge.extra'],
      ['invalid space id', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'bad_1', slug: 'eng', name: 'Eng', permission: 'read', syncPolicy: 'auto', subscribed: true }] }, '$.knowledge.spaces[0].id'],
      ['invalid slug dot prefix', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'kbs_1', slug: '.objects', name: 'Eng', permission: 'read', syncPolicy: 'auto', subscribed: true }] }, '$.knowledge.spaces[0].slug'],
      ['duplicate space id', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'kbs_1', slug: 'a', name: 'A', permission: 'read', syncPolicy: 'auto', subscribed: true }, { id: 'kbs_1', slug: 'b', name: 'B', permission: 'read', syncPolicy: 'auto', subscribed: true }] }, '$.knowledge.spaces[1].id'],
      ['duplicate space slug', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'kbs_1', slug: 'dup', name: 'A', permission: 'read', syncPolicy: 'auto', subscribed: true }, { id: 'kbs_2', slug: 'dup', name: 'B', permission: 'read', syncPolicy: 'auto', subscribed: true }] }, '$.knowledge.spaces[1].slug'],
      ['uppercase manifestHash', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'kbs_1', slug: 'a', name: 'A', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestHash: 'A'.repeat(64) }] }, '$.knowledge.spaces[0].manifestHash'],
      ['maxFileBytes out of range', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [], maxFileBytes: 524_288_001 }, '$.knowledge.maxFileBytes'],
      ['autoSyncMaxFileBytes out of range', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [], autoSyncMaxFileBytes: 524_288_001 }, '$.knowledge.autoSyncMaxFileBytes'],
      ['maxLocalBytes out of range', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [], maxLocalBytes: 107_374_182_401 }, '$.knowledge.maxLocalBytes'],
      ['invalid allowContributions type', { serverUrl: 'https://kb.acme.example', credential: 'DSMATRIX_KB_TOKEN', spaces: [{ id: 'kbs_1', slug: 'a', name: 'A', permission: 'read', syncPolicy: 'auto', subscribed: true, allowContributions: 'yes' }] }, '$.knowledge.spaces[0].allowContributions'],
      ['invalid credential ref', { serverUrl: 'https://kb.acme.example', credential: 'lower_ref', spaces: [] }, '$.knowledge.credential'],
    ]) {
      const res = validateDesiredState({ ...base, knowledge })
      assert.equal(res.ok, false, label)
      assert.equal(res.path, path, label + ': ' + JSON.stringify(res))
    }
    const kbProfileA = validateProfileSpec({ knowledgeLibrary: ['kbs_alpha', 'kbs_beta', 'kbs_alpha'] })
    const kbProfileB = validateProfileSpec({ knowledgeLibrary: ['kbs_beta', 'kbs_gamma'] })
    assert.equal(kbProfileA.ok && kbProfileB.ok, true)
    assert.deepEqual(kbProfileA.value.knowledgeLibrary, ['kbs_alpha', 'kbs_beta'])
    assert.deepEqual(mergeProfiles([kbProfileA.value, kbProfileB.value]).knowledgeLibrary, ['kbs_alpha', 'kbs_beta', 'kbs_gamma'])
    const kbFolders = validateProfileSpec({ knowledgeLibrary: [{ spaceId: 'kbs_alpha', pathPrefix: '/eng\\frontend/' }, { spaceId: 'kbs_alpha', pathPrefix: 'eng' }, 'kbs_alpha'] })
    assert.equal(kbFolders.ok, true)
    assert.deepEqual(kbFolders.value.knowledgeLibrary, ['kbs_alpha'])
    assert.equal(validateProfileSpec({ knowledgeLibrary: [{ spaceId: 'kbs_alpha', pathPrefix: 'eng//frontend' }] }).ok, false)
    assert.equal(validateProfileSpec({ knowledgeLibrary: ['invalid-id'] }).ok, false)
  })

  test('signed client update feed and enterprise TLS CA bundle verification', () => {
    const feedKey = generateOrganizationKey()
    const otherKey = generateOrganizationKey()
    const feedPayload = {
      version: '2.0.6',
      pubDate: '2026-12-21T00:00:00.000Z',
      notes: '### v2.0.6',
      server: 'http://10.188.199.22:8080',
      organizationId: 'acme',
      revision: 7,
      issuedAt: '2026-12-21T00:00:00.000Z',
      platforms: {
        'win-x64': {
          url: 'http://10.188.199.22:8080/v1/client-updates/files/' + 'a'.repeat(64) + '/dsmatrix-2.0.6-win-x64.exe',
          sha256: 'a'.repeat(64),
        },
      },
    }
    const signedFeed = signClientUpdateFeed(feedPayload, feedKey.privateKeyPem, feedKey.record.keyId)
    const verifiedFeed = verifyClientUpdateFeed(signedFeed, [feedKey.record])
    assert.equal(verifiedFeed.ok, true, JSON.stringify(verifiedFeed))
    assert.equal(verifiedFeed.value.version, '2.0.6')
    assert.equal(verifiedFeed.value.revision, 7)
    assert.equal(verifiedFeed.value.server, 'http://10.188.199.22:8080')
    assert.equal(verifiedFeed.value.organizationId, 'acme')
    assert.equal(verifyClientUpdateFeed(feedPayload, [feedKey.record]).ok, false, 'unsigned feed rejected')
    assert.equal(verifyClientUpdateFeed({ ...signedFeed, version: '2.0.7' }, [feedKey.record]).ok, false, 'tampered version rejected')
    assert.equal(verifyClientUpdateFeed({ ...signedFeed, revision: 8 }, [feedKey.record]).ok, false, 'tampered revision rejected')
    assert.equal(verifyClientUpdateFeed({ ...signedFeed, server: 'http://10.188.199.99:8080' }, [feedKey.record]).ok, false, 'tampered server rejected')
    assert.equal(verifyClientUpdateFeed({ ...signedFeed, organizationId: 'other' }, [feedKey.record]).ok, false, 'tampered org id rejected')
    assert.equal(verifyClientUpdateFeed({ ...signedFeed, platforms: { 'win-x64': { url: 'http://evil/a.exe', sha256: 'a'.repeat(64) } } }, [feedKey.record]).ok, false, 'tampered url rejected')
    assert.equal(verifyClientUpdateFeed(signedFeed, [otherKey.record]).ok, false, 'unknown key rejected')

    assert.equal(isLoopbackHost('localhost'), true)
    assert.equal(isLoopbackHost('sub.localhost'), true)
    assert.equal(isLoopbackHost('127.0.0.1'), true)
    assert.equal(isLoopbackHost('127.0.0.2'), true)
    assert.equal(isLoopbackHost('::1'), true)
    assert.equal(isLoopbackHost('[::1]'), true)
    assert.equal(isLoopbackHost('10.188.199.22'), false)

    const { caCertPem, leafCertPem, leafKeyPem } = generateTestCaAndLeaf()
    const expiredLeaf = generateTestCaAndLeaf({
      notBefore: new Date(Date.now() - 48 * 3600_000),
      notAfter: new Date(Date.now() - 24 * 3600_000),
    })
    assert.equal(parseAndValidateCaPem(caCertPem, { checkValidity: true }).certs.length, 1)
    assert.equal(parseAndValidateCaPem(caCertPem + '\n' + caCertPem).certs.length, 2)
    assert.throws(() => parseAndValidateCaPem(leafCertPem, { checkValidity: true }), /neither a CA certificate nor self-signed/i)
    assert.throws(() => parseAndValidateCaPem(expiredLeaf.leafCertPem, { checkValidity: true }), /not currently valid/i)
    assert.throws(() => parseAndValidateCaPem(''), /empty/i)
    assert.throws(() => parseAndValidateCaPem(caCertPem + '\n' + leafKeyPem), /only X\.509/i)

    const caDoc = {
      schema: TLS_CA_SCHEMA,
      version: 1,
      server: 'https://10.188.199.22:8443',
      organization: { id: 'acme', name: 'Acme' },
      keys: [feedKey.record],
      caPem: caCertPem,
    }
    const signedCa = signDocument(caDoc, feedKey.privateKeyPem, feedKey.record.keyId)
    const fp = keyFingerprint([feedKey.record])
    assert.equal(verifyEnterpriseTlsCaBundle(signedCa, { expectedServerOrigin: 'https://10.188.199.22:8443', pinnedKeys: [feedKey.record] }).ok, true)
    assert.equal(verifyEnterpriseTlsCaBundle(signedCa, { expectedServerOrigin: 'https://10.188.199.22:8443', expectedFingerprint: fp }).ok, true)
    assert.equal(verifyEnterpriseTlsCaBundle(signedCa, { expectedServerOrigin: 'https://10.188.199.22:8443', expectedFingerprint: '0000-0000-0000-0000-0000-0000-0000-0000' }).ok, false, 'wrong fingerprint rejected')
    assert.equal(verifyEnterpriseTlsCaBundle(signedCa, { expectedServerOrigin: 'https://other.example:8443', expectedFingerprint: fp }).ok, false, 'server origin mismatch rejected')

    // M1-1: non-canonical Base64 device proof signatures (unpadded or mutated trailing bits) must be rejected.
    const { privateKey: devPriv, publicKey: devPub } = generateKeyPairSync('ed25519')
    const proofNow = Date.now()
    const canonicalProof = createDeviceProof(devPriv, 'POST', '/v1/status', proofNow, '{}')
    const [pTs, pNonce, pSig] = canonicalProof.split('.')
    assert.ok(pSig.endsWith('=='))
    const unpaddedProof = `${pTs}.${pNonce}.${pSig.replace(/=+$/u, '')}`
    assert.deepEqual(verifyDeviceProof(devPub, unpaddedProof, 'POST', '/v1/status', proofNow, '{}'), { ok: false, reason: 'malformed' })
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const idx85 = b64Alphabet.indexOf(pSig[85])
    const mutatedChar = b64Alphabet[idx85 ^ 1]
    const mutatedSig = pSig.slice(0, 85) + mutatedChar + '=='
    assert.deepEqual(verifyDeviceProof(devPub, `${pTs}.${pNonce}.${mutatedSig}`, 'POST', '/v1/status', proofNow, '{}'), { ok: false, reason: 'malformed' })

    // M3-2: usableOffline must reject backward clock rollback beyond tolerance window.
    const receivedAt = Date.parse('2026-12-27T00:00:00Z')
    assert.equal(usableOffline({ ...base, issuedAt: '2026-12-27T00:00:00Z', offline: { graceDays: 7 } }, receivedAt, receivedAt - 10 * 60_000), false)
    assert.equal(usableOffline({ ...base, issuedAt: '2026-12-27T00:00:00Z', offline: { graceDays: 0 } }, receivedAt, receivedAt - 10 * 60_000), false)

    // M1-10: mergeProfiles must keep updates.force=true monotonic and take max minVersion.
    const updatesMerged = mergeProfiles([
      { updates: { force: true, minVersion: '2.2.0' } },
      { updates: { force: false, minVersion: '2.1.0' } },
    ])
    assert.equal(updatesMerged.updates?.force, true)
    assert.equal(updatesMerged.updates?.minVersion, '2.2.0')

    // M1-11: signed update feed rejects non-http URL and invalid sha256.
    const badUrlFeed = signClientUpdateFeed({ ...feedPayload, platforms: { 'win-x64': { url: 'file:///etc/passwd', sha256: 'a'.repeat(64) } } }, feedKey.privateKeyPem, feedKey.record.keyId)
    assert.equal(verifyClientUpdateFeed(badUrlFeed, [feedKey.record]).ok, false)
    const badShaFeed = signClientUpdateFeed({ ...feedPayload, platforms: { 'win-x64': { url: 'https://example.com/a.exe', sha256: 'not-a-sha' } } }, feedKey.privateKeyPem, feedKey.record.keyId)
    assert.equal(verifyClientUpdateFeed(badShaFeed, [feedKey.record]).ok, false)

    // B-11: forbidden skill path segments must be rejected case-insensitively.
    assert.equal(isValidSkillRelativePath('.dsmatrix-managed'), false)
    assert.equal(isValidSkillRelativePath('.DSMATRIX-MANAGED'), false)
    assert.equal(isValidSkillRelativePath('sub/.Dsmatrix-Managed'), false)
    assert.equal(isValidSkillRelativePath('__PROTO__/x.md'), false)
    assert.equal(isValidSkillRelativePath('SKILL.md'), true)
  })

  test('Phase 3 Protocol v16: CuaPolicy.mode, schedule policy, monotonic mergeProfiles, and Phase 3 API paths', () => {
    assert.equal(PROTOCOL_VERSION, 20)
    assert.equal(API.knowledgeOrgPicker, '/v1/knowledge/org-picker')
    assert.equal(API.computerNodes, '/v1/computer-nodes')
    assert.equal(API.runs, '/v1/runs')
    assert.equal(API.schedules, '/v1/schedules')
    assert.equal(API.approvals, '/v1/approvals')
    assert.equal(API.imWebhookBase, '/v1/im')
    assert.equal(API.deviceRunsPoll, '/v1/device/runs/poll')
    assert.equal(API.deviceRuns, '/v1/device/runs')

    assert.equal(validateDesiredState({ ...base, cua: { mode: 'approval-required' }, schedule: { personalEnabled: false } }).ok, true)
    assert.equal(validateDesiredState({ ...base, cua: { disabled: true, mode: 'disabled' } }).ok, true)
    assert.equal(validateDesiredState({ ...base, cua: { disabled: true, mode: 'enabled' } }).ok, false, 'contradictory disabled:true + mode:enabled must be rejected')
    assert.equal(validateDesiredState({ ...base, cua: { disabled: true, mode: 'approval-required' } }).ok, false, 'contradictory disabled:true + mode:approval-required must be rejected')
    assert.equal(validateDesiredState({ ...base, cua: { mode: 'invalid-mode' } }).ok, false)

    // Monotonic CUA mode merge: disabled > approval-required > enabled.
    const mergedApproval = mergeProfiles([
      { cua: { mode: 'enabled' } },
      { cua: { mode: 'approval-required' } },
      { cua: { mode: 'enabled' } },
    ])
    assert.equal(mergedApproval.cua?.mode, 'approval-required')
    assert.equal(mergedApproval.cua?.disabled, false)

    const mergedDisabled = mergeProfiles([
      { cua: { mode: 'approval-required' } },
      { cua: { disabled: true, mode: 'disabled' } },
      { cua: { mode: 'enabled' } },
    ])
    assert.equal(mergedDisabled.cua?.mode, 'disabled')
    assert.equal(mergedDisabled.cua?.disabled, true)

    // Monotonic personal schedule lock-off.
    const mergedSched = mergeProfiles([
      { schedule: { personalEnabled: true } },
      { schedule: { personalEnabled: false } },
      { schedule: { personalEnabled: true } },
    ])
    assert.equal(mergedSched.schedule?.personalEnabled, false)
  })

  test('Protocol v17: DesiredState.knowledge.creationPolicy and spaces[].description validation', () => {
    const validKb = validateDesiredState({
      ...base,
      credentials: { DSMATRIX_KB_TOKEN: 'kb-dsmatrix-demo' },
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [{
          id: 'kbs_proj01',
          slug: 'alpha-project',
          name: 'Alpha Project',
          description: 'Customer delivery materials',
          spaceType: 'project',
          isManager: true,
          permission: 'maintain',
          syncPolicy: 'auto',
          subscribed: true,
          allowContributions: true,
        }],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['project'],
          crossDeptAllowed: false,
          maxSpacesPerCreator: 10,
          createdCount: 1,
        },
      },
    })
    assert.equal(validKb.ok, true, JSON.stringify(validKb))
    assert.equal(validKb.value.knowledge?.spaces[0]?.description, 'Customer delivery materials')
    assert.equal(validKb.value.knowledge?.creationPolicy?.enabled, true)

    // Zero-space cold start with creationPolicy enabled must be accepted.
    const zeroSpaceValid = validateDesiredState({
      ...base,
      credentials: { DSMATRIX_KB_TOKEN: 'kb-dsmatrix-demo' },
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['project'],
          crossDeptAllowed: true,
          maxSpacesPerCreator: 0,
          createdCount: 0,
        },
      },
    })
    assert.equal(zeroSpaceValid.ok, true, JSON.stringify(zeroSpaceValid))

    // Reject invalid creationPolicy bounds, unknown keys, invalid spaceType, and oversized description.
    assert.equal(validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['project'],
          crossDeptAllowed: false,
          maxSpacesPerCreator: 201,
          createdCount: 0,
        },
      },
    }).ok, false, 'maxSpacesPerCreator > 200 must be rejected')

    assert.equal(validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['invalid'],
          crossDeptAllowed: false,
          maxSpacesPerCreator: 10,
          createdCount: 0,
        },
      },
    }).ok, false, 'unknown allowedSpaceTypes must be rejected')

    assert.equal(validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['project'],
          crossDeptAllowed: false,
          maxSpacesPerCreator: 10,
          createdCount: 0,
          extra: 1,
        },
      },
    }).ok, false, 'unknown creationPolicy key must be rejected')

    assert.equal(validateDesiredState({
      ...base,
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [{
          id: 'kbs_proj01',
          slug: 'alpha-project',
          name: 'Alpha Project',
          description: 'x'.repeat(501),
          permission: 'maintain',
          syncPolicy: 'auto',
          subscribed: true,
        }],
      },
    }).ok, false, 'description > 500 chars must be rejected')
  })

  test('Protocol v18: ProfileSpec.workspace three-state merge, static conflicts, DesiredState.workspace, and v18 API paths', () => {
    assert.equal(PROTOCOL_VERSION, 20)
    assert.equal(API.workspace, '/v1/workspace')
    assert.equal(API.workspaceEscalate, '/v1/workspace/escalate')
    assert.equal(API.workspaceEscalateAck, '/v1/workspace/escalate-ack')
    assert.equal(API.workspaceGuiActivity, '/v1/workspace/gui-activity')
    assert.equal(API.browserNavigate, '/v1/browser/navigate')
    assert.equal(API.browserInteract, '/v1/browser/interact')
    assert.equal(API.browserScreenshot, '/v1/browser/screenshot')
    assert.equal(API.browserClose, '/v1/browser/close')

    // Valid DesiredState.workspace
    const validDesiredWs = validateDesiredState({
      ...base,
      workspace: {
        cloudExecutionEnabled: true,
        defaultKind: 'web',
        allowedKinds: ['web', 'virtual_desktop'],
        autoEscalate: true,
        browserPoolEnabled: true,
        vdIdleDemoteMinutes: 15,
      },
    })
    assert.equal(validDesiredWs.ok, true, JSON.stringify(validDesiredWs))
    assert.equal(validDesiredWs.value.workspace?.autoEscalate, true)

    // Invalid DesiredState.workspace combinations
    assert.equal(validateDesiredState({
      ...base,
      workspace: {
        cloudExecutionEnabled: true,
        defaultKind: 'virtual_desktop',
        allowedKinds: ['web'],
        autoEscalate: false,
        browserPoolEnabled: false,
        vdIdleDemoteMinutes: 15,
      },
    }).ok, false, 'defaultKind not in allowedKinds must fail')
    assert.equal(validateDesiredState({
      ...base,
      workspace: {
        cloudExecutionEnabled: false,
        defaultKind: 'web',
        allowedKinds: ['web', 'virtual_desktop'],
        autoEscalate: true,
        browserPoolEnabled: false,
        vdIdleDemoteMinutes: 15,
      },
    }).ok, false, 'autoEscalate requires cloudExecutionEnabled')
    assert.equal(validateDesiredState({
      ...base,
      workspace: {
        cloudExecutionEnabled: true,
        defaultKind: 'web',
        allowedKinds: ['web'],
        autoEscalate: false,
        browserPoolEnabled: false,
        vdIdleDemoteMinutes: 4,
      },
    }).ok, false, 'vdIdleDemoteMinutes < 5 must fail')

    // ProfileSpec.workspace validation (detached from PROFILE_KEYS)
    const validProfileWs = validateProfileSpec({
      workspace: {
        defaultKind: 'web',
        allowedKinds: ['web', 'virtual_desktop'],
        autoEscalateMode: 'enabled',
        browserPoolMode: 'enabled',
        vdIdleDemoteMinutes: 20,
      },
    })
    assert.equal(validProfileWs.ok, true, JSON.stringify(validProfileWs))

    // Reject DesireState boolean shape on ProfileSpec.workspace
    assert.equal(validateProfileSpec({
      workspace: { autoEscalate: true },
    }).ok, false, 'ProfileSpec.workspace must reject DesiredState boolean keys')

    // Reject allowedKinds omitting baseline 'web'
    const missingWeb = validateProfileSpec({
      workspace: {
        allowedKinds: ['virtual_desktop'],
      },
    })
    assert.equal(missingWeb.ok, false)
    assert.equal(missingWeb.path, '$.workspace.allowedKinds')

    // Static conflict rejection when allowedKinds excludes virtual_desktop
    const conflictDefault = validateProfileSpec({
      workspace: {
        allowedKinds: ['web'],
        defaultKind: 'virtual_desktop',
      },
    })
    assert.equal(conflictDefault.ok, false)
    assert.equal(conflictDefault.path, '$.workspace.defaultKind')

    const conflictEscalate = validateProfileSpec({
      workspace: {
        allowedKinds: ['web'],
        autoEscalateMode: 'enabled',
      },
    })
    assert.equal(conflictEscalate.ok, false)
    assert.equal(conflictEscalate.path, '$.workspace.autoEscalateMode')

    // Three-layer three-state merge: org baseline omitted + role enabled + risk disabled
    const mergedOrgAndRole = mergeProfiles([
      { workspace: { vdIdleDemoteMinutes: 30 } },
      { workspace: { autoEscalateMode: 'enabled', browserPoolMode: 'enabled', vdIdleDemoteMinutes: 15 } },
    ])
    assert.equal(mergedOrgAndRole.workspace?.autoEscalateMode, 'enabled')
    assert.equal(mergedOrgAndRole.workspace?.browserPoolMode, 'enabled')
    assert.equal(mergedOrgAndRole.workspace?.vdIdleDemoteMinutes, 15)

    const mergedWithRisk = mergeProfiles([
      { workspace: { vdIdleDemoteMinutes: 30 } },
      { workspace: { autoEscalateMode: 'enabled', browserPoolMode: 'enabled', defaultKind: 'virtual_desktop' } },
      { workspace: { autoEscalateMode: 'disabled', browserPoolMode: 'disabled', allowedKinds: ['web'], cloudExecutionEnabled: false } },
    ])
    assert.equal(mergedWithRisk.workspace?.cloudExecutionEnabled, false)
    assert.equal(mergedWithRisk.workspace?.autoEscalateMode, 'disabled')
    assert.equal(mergedWithRisk.workspace?.browserPoolMode, 'disabled')
    assert.deepEqual(mergedWithRisk.workspace?.allowedKinds, ['web'])
    assert.equal(mergedWithRisk.workspace?.defaultKind, undefined)

    // Intersecting allowedKinds without explicit disabled narrows enabled autoEscalateMode to undefined
    const narrowed = mergeProfiles([
      { workspace: { autoEscalateMode: 'enabled', defaultKind: 'virtual_desktop' } },
      { workspace: { allowedKinds: ['web'] } },
    ])
    assert.deepEqual(narrowed.workspace?.allowedKinds, ['web'])
    assert.equal(narrowed.workspace?.defaultKind, undefined)
    assert.equal(narrowed.workspace?.autoEscalateMode, undefined)
  })

  test('ProfileSpec.im validates and merges three-state IM policy monotonically', () => {
    const valid = validateProfileSpec({
      im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' },
    })
    assert.equal(valid.ok, true, JSON.stringify(valid))

    const invalid = validateProfileSpec({ im: { personalDmMode: 'always' } })
    assert.equal(invalid.ok, false)

    const mergedEnabled = mergeProfiles([
      { im: {} },
      { im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' } },
    ])
    assert.equal(mergedEnabled.im?.personalDmMode, 'enabled')
    assert.equal(mergedEnabled.im?.personalWeixinMode, 'enabled')
    assert.equal(mergedEnabled.im?.replyBodyMode, 'summary')

    const mergedStrict = mergeProfiles([
      { im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' } },
      { im: { personalDmMode: 'disabled', personalWeixinMode: 'disabled', replyBodyMode: 'status_only' } },
      { im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' } },
    ])
    assert.equal(mergedStrict.im?.personalDmMode, 'disabled')
    assert.equal(mergedStrict.im?.personalWeixinMode, 'disabled')
    assert.equal(mergedStrict.im?.replyBodyMode, 'status_only')
  })

  test('QR matrix encoder produces valid square finder matrix and SVG path for Weixin URLs', () => {
    const url = 'https://ilinkai.weixin.qq.com/qr/login?code=dsm_test_0123456789abcdef&bot_type=3'
    const matrix = encodeQrMatrix(url)
    const size = matrix.length
    assert.ok(size >= 21, `expected QR size >= 21, got ${size}`)
    assert.equal(matrix[0].length, size)
    // Top-left, top-right, bottom-left 7x7 finder corners must be dark at outer corners.
    const at = (x, y) => matrix[y]?.[x] === true
    assert.equal(at(0, 0), true)
    assert.equal(at(6, 0), true)
    assert.equal(at(0, 6), true)
    assert.equal(at(size - 1, 0), true)
    assert.equal(at(size - 7, 0), true)
    assert.equal(at(0, size - 1), true)
    assert.equal(at(0, size - 7), true)

    const rendered = qrMatrixToSvgPath(matrix)
    assert.equal(rendered.size, size + 8)
    assert.ok(rendered.pathData.startsWith('M') && /h\d+v1h-\d+z/.test(rendered.pathData), 'expected valid SVG rect path commands')

    const larkRegistrationUrl = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&source=dsmatrix&name=' + encodeURIComponent('迪思矩阵助手') + '&createOnly=true&addons=' + 'H4sIAAAAAAAAA'.repeat(28)
    assert.ok(Buffer.byteLength(larkRegistrationUrl, 'utf8') >= 420)
    const largeMatrix = encodeQrMatrix(larkRegistrationUrl)
    assert.ok(largeMatrix.length >= 65 && largeMatrix.length <= 97)
    // Verify alignment pattern dark center at (6, 6)? No, near top-left excluded; verify bottom-right alignment pattern (size - 7, size - 7).
    assert.equal(largeMatrix[largeMatrix.length - 7]?.[largeMatrix.length - 7], true)
    assert.equal(largeMatrix[largeMatrix.length - 8]?.[largeMatrix.length - 7], false)
    assert.equal(largeMatrix[largeMatrix.length - 9]?.[largeMatrix.length - 7], true)
    const largeRendered = qrMatrixToSvgPath(largeMatrix)
    assert.equal(largeRendered.size, largeMatrix.length + 8)
    assert.ok(largeRendered.pathData.startsWith('M'))
    assert.throws(() => encodeQrMatrix('x'.repeat(667)), RangeError)
  })
})
