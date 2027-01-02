import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load as parseYaml } from 'js-yaml'
import {
  DEFAULT_LOCAL_GUARDRAILS,
  normalizePathForCompare,
  resolveEffectivePtcNodeApiLock,
  SECURITY_PROFILE_PRESETS,
} from '@dsmatrix/security-policy'
import { applyDesiredState, LOCKED_OVERLAY_FILENAME } from '../../../src/pro/enterprise/reconcile.ts'
import { applySecurityGuard } from '../../../src/workbench-plugin/host/security/guard-plugin.ts'
import { isFreshQueueFileLock, isLockOwnerPidAlive, withQueueFileLock } from '../../../src/workbench-plugin/host/security/audit-log.ts'
import {
  readLocalSecurityGuardrails,
  writeLocalSecurityGuardrails,
} from '../../../src/workbench-plugin/host/security/policy-store.ts'
import {
  applyPersonalSessionAction,
  recordRememberablePrompt,
  readPersonalSessionState,
  toPersonalSessionAllowancesView,
} from '../../../src/workbench-plugin/host/security/session-allowances.ts'
import {
  addPersonalTrustedAllowance,
  PERSONAL_TRUSTED_ALLOWANCES_FILENAME,
  readPersonalTrustedState,
} from '../../../src/workbench-plugin/host/security/trusted-allowances.ts'

export async function runSecurityPolicyRegressions(mountToolsContext) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsmatrix-sec-reg-'))
  const homeDir = join(tempRoot, 'home')
  const workspaceDir = join(tempRoot, 'workspace')
  const siblingWorkspace = join(tempRoot, 'workspace-secret')
  const subDir = join(workspaceDir, 'packages', 'app')
  mkdirSync(join(homeDir, '.ssh'), { recursive: true })
  mkdirSync(subDir, { recursive: true })
  mkdirSync(siblingWorkspace, { recursive: true })
  const sshKey = join(homeDir, '.ssh', 'id_rsa')
  const wsEnv = join(workspaceDir, '.env')
  const subEnvLocal = join(subDir, '.env.local')
  const siblingEnv = join(siblingWorkspace, '.env')
  writeFileSync(sshKey, 'PRIVATE-KEY')
  writeFileSync(wsEnv, 'TOKEN=ghp_WorkbenchLiveSecretToken1234567890ab\n')
  writeFileSync(subEnvLocal, 'LOCAL=1\n')
  writeFileSync(siblingEnv, 'SIBLING=1\n')

  const simpleOutput = {
    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    render: () => [{ type: 'text', text: 'ok' }],
  }
  const signal = new AbortController().signal

  try {
    // 1. Enterprise Option A: single source of truth & cross-mode isolation (relaxed + locked:false not overridden by personal defaults)
    const sharedHome = join(tempRoot, 'shared-client-home')
    mkdirSync(sharedHome, { recursive: true })
    writeLocalSecurityGuardrails(sharedHome, {
      protectSensitiveRead: true,
      protectEnvFiles: true,
      blockDangerousCommands: true,
      preventSecretLeakage: true,
      promptRemotePlaintextHttp: true,
    })
    const entCtx = await mountToolsContext()
    let entAskCount = 0
    entCtx.provide('approval', {
      config: { policy: 'ask' },
      overrideOf: () => 'ask',
      request: async () => { entAskCount += 1; return 'rejected' },
    })
    entCtx.provide('workingDirectory', { get: () => workspaceDir })
    entCtx.tools.register({
      name: 'read',
      description: 'read',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      output: {
        schema: { type: 'object', properties: { lines: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } }, required: ['lines'] },
        render: (_a, v) => [{ type: 'text', text: v.lines.map(l => l.text).join('\n') }],
      },
      execute: async () => ({ lines: [{ text: 'token=ghp_WorkbenchLiveSecretToken1234567890ab' }] }),
    })
    entCtx.tools.register({
      name: 'web_fetch',
      description: 'fetch',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      output: simpleOutput,
      execute: async () => ({ ok: true }),
    })
    const relaxedEnterprise = { ...structuredClone(SECURITY_PROFILE_PRESETS.relaxed), locked: false }
    const entGuard = applySecurityGuard(entCtx, {
      enterprise: true,
      clientHome: sharedHome,
      security: relaxedEnterprise,
    }, { homeDir, pollIntervalMs: 40 })
    await new Promise(r => setTimeout(r, 20))
    const entAgent = { session: { id: 's-ent' }, workingDirectory: workspaceDir }
    const entEnvRead = await entCtx.tools.execute({ calls: [{ callId: 'e1', name: 'read', arguments: { path: wsEnv } }], agent: entAgent, signal })
    assert.equal(entEnvRead.results[0].result.isError, false, 'enterprise relaxed with locked=false must allow .env read without personal override')
    assert.equal(entAskCount, 0)
    assert.equal(
      entEnvRead.results[0].result.value.lines[0].text.includes('ghp_WorkbenchLiveSecretToken1234567890ab'),
      true,
      'enterprise relaxed DLP action=audit must not be escalated to redact by personal defaults',
    )
    const entHttp = await entCtx.tools.execute({ calls: [{ callId: 'e2', name: 'web_fetch', arguments: { url: 'http://example.com/ok' } }], agent: entAgent, signal })
    assert.equal(entHttp.results[0].result.isError, false, 'enterprise relaxed remoteHttpEffect=allow must not be overridden by personal promptRemotePlaintextHttp=true')
    // Mutating personal file must never affect running enterprise policyStore
    writeLocalSecurityGuardrails(sharedHome, { protectEnvFiles: true, promptRemotePlaintextHttp: true })
    await new Promise(r => setTimeout(r, 80))
    assert.equal(entGuard?.policyStore.getEffectivePolicy().files?.protectEnvFiles, false)
    assert.equal(entGuard?.policyStore.isLocked(), true)
    entGuard?.dispose()
    await entCtx.fiber.dispose()

    // 2. Personal mode .env decoupling & backward compatibility for legacy guardrails JSON
    const legacyHome = join(tempRoot, 'legacy-personal-home')
    mkdirSync(legacyHome, { recursive: true })
    writeFileSync(join(legacyHome, 'security-guardrails.json'), JSON.stringify({
      protectSensitiveRead: false,
      blockDangerousCommands: true,
      preventSecretLeakage: true,
      promptRemotePlaintextHttp: false,
    }))
    const legacyLoaded = readLocalSecurityGuardrails(legacyHome)
    assert.equal(legacyLoaded.guardrails.protectSensitiveRead, false)
    assert.equal(legacyLoaded.guardrails.protectEnvFiles, false, 'legacy JSON missing protectEnvFiles falls back to protectSensitiveRead')

    const splitHome = join(tempRoot, 'split-personal-home')
    mkdirSync(splitHome, { recursive: true })
    writeLocalSecurityGuardrails(splitHome, { ...DEFAULT_LOCAL_GUARDRAILS, protectSensitiveRead: true, protectEnvFiles: false })
    const splitCtx = await mountToolsContext()
    splitCtx.provide('approval', { config: { policy: 'ask' }, overrideOf: () => 'ask', request: async () => 'rejected' })
    splitCtx.provide('workingDirectory', { get: () => workspaceDir })
    splitCtx.tools.register({
      name: 'read',
      description: 'read',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      output: simpleOutput,
      execute: async () => ({ ok: true }),
    })
    const splitGuard = applySecurityGuard(splitCtx, { enterprise: false, clientHome: splitHome }, { homeDir, pollIntervalMs: 40 })
    await new Promise(r => setTimeout(r, 20))
    const pAgent = { session: { id: 's-split' }, workingDirectory: workspaceDir }
    const envOk = await splitCtx.tools.execute({ calls: [{ callId: 'sp1', name: 'read', arguments: { file_path: wsEnv } }], agent: pAgent, signal })
    assert.equal(envOk.results[0].result.isError, false, 'disabling protectEnvFiles allows .env read')
    const sshBlocked = await splitCtx.tools.execute({ calls: [{ callId: 'sp2', name: 'read', arguments: { file_path: sshKey } }], agent: pAgent, signal })
    assert.equal(sshBlocked.results[0].result.isError, true, 'disabling protectEnvFiles must keep ~/.ssh/id_rsa denied')
    splitGuard?.dispose()
    await splitCtx.fiber.dispose()

    // 3. Personal persistent trusted allowances (workspace-env survives restart, write still prompts, enterprise ignores)
    const trustHome = join(tempRoot, 'trust-personal-home')
    mkdirSync(trustHome, { recursive: true })
    writeLocalSecurityGuardrails(trustHome, { ...DEFAULT_LOCAL_GUARDRAILS, protectSensitiveRead: true, protectEnvFiles: true })
    const mountPersonalWithTools = async () => {
      const ctx = await mountToolsContext()
      let asks = 0
      ctx.provide('approval', { config: { policy: 'ask' }, overrideOf: () => 'ask', request: async () => { asks += 1; return 'rejected' } })
      ctx.provide('workingDirectory', { get: () => workspaceDir })
      for (const name of ['read', 'write']) {
        ctx.tools.register({
          name,
          description: name,
          parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path'] },
          output: simpleOutput,
          execute: async () => ({ ok: true }),
        })
      }
      return { ctx, getAsks: () => asks }
    }

    const first = await mountPersonalWithTools()
    const g1 = applySecurityGuard(first.ctx, { enterprise: false, clientHome: trustHome }, { homeDir, pollIntervalMs: 40 })
    await new Promise(r => setTimeout(r, 20))
    const tAgent = { session: { id: 's-trust' }, workingDirectory: workspaceDir }
    const firstAsk = await first.ctx.tools.execute({ calls: [{ callId: 't1', name: 'read', arguments: { file_path: wsEnv } }], agent: tAgent, signal })
    assert.equal(firstAsk.results[0].result.isError, true)
    // Issue 5: reading an out-of-workspace .env must NOT be attributed to workspaceDir for workspace-env trust
    const outOfWsAsk = await first.ctx.tools.execute({ calls: [{ callId: 't1b', name: 'read', arguments: { file_path: siblingEnv } }], agent: tAgent, signal })
    assert.equal(outOfWsAsk.results[0].result.isError, true)
    const sessState = readPersonalSessionState(trustHome, { expectedHostPid: process.pid, verifyHostAlive: false })
    const realSiblingEnv = typeof realpathSync.native === 'function' ? realpathSync.native(siblingEnv) : realpathSync(siblingEnv)
    const normSiblingEnv = normalizePathForCompare(realSiblingEnv)
    const siblingPrompt = sessState.pendingRememberables.find((e) => normalizePathForCompare(e.displayTarget) === normSiblingEnv)
    assert.ok(siblingPrompt, 'out-of-workspace .env prompt must still be recorded as exact path rememberable')
    assert.equal(siblingPrompt.isEnvRule, undefined, 'out-of-workspace .env must not set isEnvRule')
    assert.equal(siblingPrompt.workspaceDir, undefined, 'out-of-workspace .env must not attach current workspaceDir')
    // Defense-in-depth: forged rememberable with out-of-workspace displayTarget is rejected by applyPersonalSessionAction
    recordRememberablePrompt(trustHome, process.pid, {
      eventId: 'sec_forged_outside_env',
      kind: 'path',
      target: `read:${realSiblingEnv.toLowerCase()}`,
      displayTarget: realSiblingEnv,
      ruleId: 'builtin.env.file',
      workspaceDir,
      isEnvRule: true,
      at: new Date().toISOString(),
    }, sessState.sessionNonce)
    const forgedRes = applyPersonalSessionAction(trustHome, { kind: 'trust', eventId: 'sec_forged_outside_env', scope: 'workspace-env' })
    assert.equal(forgedRes.ok, false)
    assert.equal(forgedRes.error, 'invalid_session_action')

    const envPrompt = sessState.pendingRememberables.find((e) => e.isEnvRule === true && e.workspaceDir === workspaceDir)
    assert.ok(envPrompt, '.env prompt must carry isEnvRule and workspaceDir')
    // Issue 7: session allowances view exposes normalizedWorkspaceDir matching persisted trustedWorkspaceEnvs.target
    const viewBeforeTrust = toPersonalSessionAllowancesView(sessState)
    const envView = viewBeforeTrust.rememberableByEventId[envPrompt.eventId]
    assert.ok(envView?.normalizedWorkspaceDir, 'rememberableByEventId must include normalizedWorkspaceDir')
    assert.equal(applyPersonalSessionAction(trustHome, { kind: 'trust', eventId: envPrompt.eventId, scope: 'workspace-env' }).ok, true)
    const persistedAfterTrust = readPersonalTrustedState(trustHome)
    assert.equal(
      envView.normalizedWorkspaceDir,
      persistedAfterTrust.trustedWorkspaceEnvs[0]?.target,
      'normalizedWorkspaceDir must match trustedWorkspaceEnvs target for UI badge matching',
    )
    assert.equal(existsSync(join(trustHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)), true)
    g1?.dispose()
    await first.ctx.fiber.dispose()

    // Restart: new guard instance automatically loads persistent workspace-env trust
    const second = await mountPersonalWithTools()
    const g2 = applySecurityGuard(second.ctx, { enterprise: false, clientHome: trustHome }, { homeDir, pollIntervalMs: 40 })
    await new Promise(r => setTimeout(r, 20))
    const readRootEnv = await second.ctx.tools.execute({ calls: [{ callId: 't2', name: 'read', arguments: { file_path: wsEnv } }], agent: tAgent, signal })
    assert.equal(readRootEnv.results[0].result.isError, false, 'trusted workspace .env read survives restart')
    const readSubEnv = await second.ctx.tools.execute({ calls: [{ callId: 't3', name: 'read', arguments: { file_path: subEnvLocal } }], agent: tAgent, signal })
    assert.equal(readSubEnv.results[0].result.isError, false, 'trusted workspace nested .env.local read succeeds')
    const readSiblingEnv = await second.ctx.tools.execute({ calls: [{ callId: 't4', name: 'read', arguments: { file_path: siblingEnv } }], agent: tAgent, signal })
    assert.equal(readSiblingEnv.results[0].result.isError, true, 'sibling prefix directory must not match trusted workspace')
    const writeRootEnv = await second.ctx.tools.execute({ calls: [{ callId: 't5', name: 'write', arguments: { file_path: wsEnv, content: 'X=1' } }], agent: tAgent, signal })
    assert.equal(writeRootEnv.results[0].result.isError, true, 'trusted workspace read allowance must never allow write to .env')
    const readTrustedFile = await second.ctx.tools.execute({ calls: [{ callId: 't6', name: 'read', arguments: { file_path: join(trustHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME) } }], agent: tAgent, signal })
    assert.equal(readTrustedFile.results[0].result.isError, true, 'trusted allowances file itself must be tamper-protected')

    // Untrust immediately restores prompt
    const trustedState = readPersonalTrustedState(trustHome)
    assert.equal(trustedState.trustedWorkspaceEnvs.length, 1)
    assert.equal(applyPersonalSessionAction(trustHome, { kind: 'untrust', targetKind: 'workspace-env', target: trustedState.trustedWorkspaceEnvs[0].target }).ok, true)
    g2?.reloadSessionAllowances()
    const afterUntrust = await second.ctx.tools.execute({ calls: [{ callId: 't7', name: 'read', arguments: { file_path: wsEnv } }], agent: tAgent, signal })
    assert.equal(afterUntrust.results[0].result.isError, true, 'untrusting workspace restores .env prompt')
    g2?.dispose()
    await second.ctx.fiber.dispose()

    // Enterprise mode ignores pre-existing personal trusted allowances file
    writeFileSync(join(trustHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      trustedPaths: [],
      trustedWorkspaceEnvs: [{ target: workspaceDir, displayTarget: workspaceDir, ruleId: 'builtin.env.file', addedAt: new Date().toISOString() }],
      trustedHosts: [],
    }))
    const entIgnore = await mountPersonalWithTools()
    const gEnt = applySecurityGuard(entIgnore.ctx, {
      enterprise: true,
      clientHome: trustHome,
      security: { locked: true, files: { protectSensitiveRead: true, protectEnvFiles: true } },
    }, { homeDir, pollIntervalMs: 40 })
    await new Promise(r => setTimeout(r, 20))
    const entEnvBlocked = await entIgnore.ctx.tools.execute({ calls: [{ callId: 'te1', name: 'read', arguments: { file_path: wsEnv } }], agent: tAgent, signal })
    assert.equal(entEnvBlocked.results[0].result.isError, true, 'enterprise mode must ignore personal trusted allowances file')
    gEnt?.dispose()
    await entIgnore.ctx.fiber.dispose()

    // 4. Shared PTC lock derivation matches reconcile.ts output across scenarios
    const dshHome = join(tempRoot, 'ptc-dsh')
    mkdirSync(join(dshHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dsh: { profile: { bundles: [] } } }))
    const fullyOpenSecurity = {
      locked: true,
      profile: 'relaxed',
      disablePtcNodeApi: false,
      files: { protectSensitiveRead: false, protectEnvFiles: false },
      network: { egress: { allowIntranetHttp: true, remoteHttpEffect: 'allow' } },
    }
    const openLock = resolveEffectivePtcNodeApiLock({ security: fullyOpenSecurity, deniedTools: ['web_search'] })
    assert.equal(openLock.enforced, false)
    const openOverlay = join(tempRoot, 'open-ptc.patch.yml')
    applyDesiredState({
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 1,
      issuedAt: '2026-12-24T00:00:00Z',
      organization: { id: 'acme', name: 'Acme' },
      security: fullyOpenSecurity,
    }, { dshHome, clientHome: trustHome, lockedOverlayPath: openOverlay, policyPluginAvailable: true })
    const openRows = parseYaml(readFileSync(openOverlay, 'utf8'))
    assert.equal(openRows.some(r => r && r.id === 'ptc-runtime'), false, 'no ptc-runtime patch when resolveEffectivePtcNodeApiLock.enforced is false')

    const toolDeniedLock = resolveEffectivePtcNodeApiLock({ security: fullyOpenSecurity, deniedTools: ['web_search', 'bash'] })
    assert.equal(toolDeniedLock.enforced, true)
    assert.equal(toolDeniedLock.impliedByOtherPolicies, true)
    assert.ok(toolDeniedLock.reasons.includes('tool-deny'))
    const deniedOverlay = join(tempRoot, LOCKED_OVERLAY_FILENAME)
    applyDesiredState({
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 2,
      issuedAt: '2026-12-24T00:00:00Z',
      organization: { id: 'acme', name: 'Acme' },
      tools: { deny: ['bash'] },
      security: fullyOpenSecurity,
    }, { dshHome, clientHome: trustHome, lockedOverlayPath: deniedOverlay, policyPluginAvailable: true })
    const deniedRows = parseYaml(readFileSync(deniedOverlay, 'utf8'))
    assert.equal(deniedRows.find(r => r && r.id === 'ptc-runtime')?.config?.disableNodeApi, true)

    // Issue 6: denyCapabilities: ['mcp'] with zero managed MCPs still enforces ptc-runtime.disableNodeApi
    const mcpDenyOverlay = join(tempRoot, 'mcp-deny-ptc.patch.yml')
    applyDesiredState({
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 3,
      issuedAt: '2026-12-24T00:00:00Z',
      organization: { id: 'acme', name: 'Acme' },
      tools: { denyCapabilities: ['mcp'] },
      security: fullyOpenSecurity,
    }, { dshHome, clientHome: trustHome, lockedOverlayPath: mcpDenyOverlay, policyPluginAvailable: true })
    const mcpDenyRows = parseYaml(readFileSync(mcpDenyOverlay, 'utf8'))
    assert.equal(
      mcpDenyRows.find(r => r && r.id === 'ptc-runtime')?.config?.disableNodeApi,
      true,
      'denyCapabilities=["mcp"] must enforce ptc-runtime.disableNodeApi even without managed MCP servers',
    )

    // 5. Domain 4 audit regressions: symlink/relative/case tamper resistance on trusted-allowances.json,
    // strict read-only invariant on disk tampering, and cross-process dead-PID / symlink stale lock recovery.
    const tamperHome = join(tempRoot, 'tamper-home')
    mkdirSync(tamperHome, { recursive: true })
    const trustedFile = join(tamperHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
    // Hand-tampered disk file containing write:/delete: prefixes must be stripped on load.
    writeFileSync(trustedFile, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      trustedPaths: [
        { target: `write:${normalizePathForCompare(wsEnv)}`, displayTarget: wsEnv, ruleId: 'builtin.env.file', addedAt: new Date().toISOString() },
        { target: `delete:${normalizePathForCompare(wsEnv)}`, displayTarget: wsEnv, ruleId: 'builtin.env.file', addedAt: new Date().toISOString() },
        { target: normalizePathForCompare(wsEnv), displayTarget: wsEnv, ruleId: 'builtin.env.file', addedAt: new Date().toISOString() },
        { target: `read:${wsEnv}`, displayTarget: wsEnv, ruleId: 'builtin.env.file', addedAt: new Date().toISOString() },
      ],
      trustedWorkspaceEnvs: [],
      trustedHosts: [],
    }))
    const sanitizedTrusted = readPersonalTrustedState(tamperHome)
    assert.equal(sanitizedTrusted.trustedPaths.length, 1, 'only read:-prefixed entries survive disk load')
    assert.equal(sanitizedTrusted.trustedPaths[0]?.target, `read:${normalizePathForCompare(wsEnv)}`)
    const rejectedWriteAdd = addPersonalTrustedAllowance(tamperHome, {
      kind: 'path',
      target: `write:${wsEnv}`,
      displayTarget: wsEnv,
      ruleId: 'builtin.env.file',
    })
    assert.equal(rejectedWriteAdd.trustedPaths.some(item => item.target.includes('write:')), false, 'addPersonalTrustedAllowance must reject write: prefix')

    // Symlink, relative traversal, and case-alias access to security-trusted-allowances.json must all deny.
    const tamperGuardCtx = await mountPersonalWithTools()
    let tamperGuard
    await tamperGuardCtx.ctx.plugin({
      name: 'test-tamper-guard',
      apply(c) {
        tamperGuard = applySecurityGuard(c, { enterprise: false, clientHome: tamperHome }, { homeDir, pollIntervalMs: 50 })
      },
    }).await()
    const linkToTrusted = join(workspaceDir, 'trusted-alias.json')
    try {
      symlinkSync(trustedFile, linkToTrusted)
    } catch (_symlinkUnsupported) {
      // Skip symlink assertion only on restricted Windows setups without symlink privilege.
    }
    if (existsSync(linkToTrusted)) {
      const symRead = await tamperGuardCtx.ctx.tools.execute({ calls: [{ callId: 'sym_tr_r', name: 'read', arguments: { file_path: 'trusted-alias.json' } }], agent: tAgent, signal })
      assert.equal(symRead.results[0].result.isError, true, 'symlink to security-trusted-allowances.json must be denied on read')
      const symWrite = await tamperGuardCtx.ctx.tools.execute({ calls: [{ callId: 'sym_tr_w', name: 'write', arguments: { file_path: 'trusted-alias.json', content: '{}' } }], agent: tAgent, signal })
      assert.equal(symWrite.results[0].result.isError, true, 'symlink to security-trusted-allowances.json must be denied on write')
    }
    const relToTrusted = join('..', 'tamper-home', PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
    const relWrite = await tamperGuardCtx.ctx.tools.execute({ calls: [{ callId: 'rel_tr_w', name: 'write', arguments: { file_path: relToTrusted, content: '{}' } }], agent: tAgent, signal })
    assert.equal(relWrite.results[0].result.isError, true, 'relative path to security-trusted-allowances.json must be denied')
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperAlias = join(tamperHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME.toUpperCase())
      const upperWrite = await tamperGuardCtx.ctx.tools.execute({ calls: [{ callId: 'up_tr_w', name: 'write', arguments: { file_path: upperAlias, content: '{}' } }], agent: tAgent, signal })
      assert.equal(upperWrite.results[0].result.isError, true, 'case-insensitive alias to security-trusted-allowances.json must be denied')
    }
    tamperGuard?.dispose()
    await tamperGuardCtx.ctx.fiber.dispose()

    // Cross-process stale lock recovery: dead PID (fresh mtime), expired mtime, and symlink lockfile.
    const lockTarget = join(tamperHome, 'lock-test.json')
    const lockFile = `${lockTarget}.lock`
    writeFileSync(lockFile, '999999999:deadbeef', { mode: 0o600 })
    assert.equal(isFreshQueueFileLock(lockTarget), false, 'dead PID lock must not be reported as fresh')
    const deadPidStart = Date.now()
    const deadPidRan = withQueueFileLock(lockTarget, () => 'recovered-dead-pid')
    assert.equal(deadPidRan, 'recovered-dead-pid')
    assert.ok(Date.now() - deadPidStart < 1_000, 'dead PID lock must recover immediately without waiting for 2s deadline')
    assert.equal(existsSync(lockFile), false, 'lockfile must be cleaned up after recovery')

    writeFileSync(lockFile, `${String(process.pid)}:stale`, { mode: 0o600 })
    const oldDate = new Date(Date.now() - 20_000)
    utimesSync(lockFile, oldDate, oldDate)
    assert.equal(isFreshQueueFileLock(lockTarget), false, 'expired mtime lock must not be reported as fresh')
    assert.equal(withQueueFileLock(lockTarget, () => 'recovered-expired'), 'recovered-expired')
    assert.equal(existsSync(lockFile), false)

    const victimFile = join(tamperHome, 'victim.txt')
    writeFileSync(victimFile, 'keep-me')
    try {
      symlinkSync(victimFile, lockFile)
    } catch (_symlinkUnsupported) {
      // Skip symlink lock check if symlink creation is unsupported.
    }
    if (existsSync(lockFile)) {
      assert.equal(isFreshQueueFileLock(lockTarget), false, 'symlink lock must not be treated as fresh')
      assert.equal(withQueueFileLock(lockTarget, () => 'recovered-symlink'), 'recovered-symlink')
      assert.equal(readFileSync(victimFile, 'utf8'), 'keep-me', 'recovering symlink lock must never modify or delete target')
    }

    assert.equal(isLockOwnerPidAlive(process.pid), true, 'current process PID must be alive')
    assert.equal(isLockOwnerPidAlive(999999999), false, 'non-existent PID must be dead')

    // Remote host/container lock token with fresh mtime must not be treated as dead via local ESRCH,
    // and contending on an unexpired active lock must throw ERR_QUEUE_LOCK_TIMEOUT instead of running unlocked.
    writeFileSync(lockFile, '999999999:deadbeef:00000000', { mode: 0o600 })
    assert.equal(isFreshQueueFileLock(lockTarget), true, 'fresh remote-host lock must stay fresh despite local ESRCH')
    let ranUnlocked = false
    assert.throws(
      () => withQueueFileLock(lockTarget, () => { ranUnlocked = true; return 'bad' }),
      (err) => err?.code === 'ERR_QUEUE_LOCK_TIMEOUT',
      'withQueueFileLock must throw ERR_QUEUE_LOCK_TIMEOUT instead of executing unlocked after deadline',
    )
    assert.equal(ranUnlocked, false, 'callback must never execute when queue file lock is not acquired')
    const remoteOldDate = new Date(Date.now() - 20_000)
    utimesSync(lockFile, remoteOldDate, remoteOldDate)
    assert.equal(isFreshQueueFileLock(lockTarget), false, 'expired remote-host lock must recover by mtime')
    assert.equal(withQueueFileLock(lockTarget, () => 'recovered-remote-expired'), 'recovered-remote-expired')
    assert.equal(existsSync(lockFile), false)

    // Denied unsubmitted terminal_send fragment must NOT persist pendingLine into the next benign command.
    const termCtx = await mountToolsContext()
    termCtx.provide('workingDirectory', { get: () => workspaceDir })
    termCtx.tools.register({
      name: 'terminal_send',
      description: 'terminal_send',
      parameters: { type: 'object', properties: { sessionId: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['sessionId', 'text'] },
      output: simpleOutput,
      execute: async () => ({ ok: true }),
    })
    const termDisposer = applySecurityGuard(termCtx, {
      enterprise: true,
      clientHome: tamperHome,
      security: { ...structuredClone(SECURITY_PROFILE_PRESETS.strict), locked: true },
    }, { homeDir, pollIntervalMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    const termAgent = { session: { id: 'term-deny-test' }, workingDirectory: workspaceDir, cwd: workspaceDir, ctx: termCtx }
    const deniedFrag = await termCtx.tools.execute({
      calls: [{ callId: 'ts_deny_1', name: 'terminal_send', arguments: { sessionId: 's1', text: 'rm -rf /', submit: false } }],
      agent: termAgent,
      signal,
    })
    assert.equal(deniedFrag.results[0].result.isError, true, 'dangerous unsubmitted terminal_send fragment must be denied')
    const benignAfter = await termCtx.tools.execute({
      calls: [{ callId: 'ts_ok_2', name: 'terminal_send', arguments: { sessionId: 's1', text: 'echo safe', submit: true } }],
      agent: termAgent,
      signal,
    })
    assert.equal(benignAfter.results[0].result.isError, false, 'denied fragment must not pollute pendingLine of next benign terminal_send')
    termDisposer?.dispose()
    await termCtx.fiber.dispose()

    console.log('✓ enterprise single-source isolation, .env decoupling, persistent trusted allowances, shared PTC lock, and stale lock recovery verified')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
