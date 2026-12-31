import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { validateProfileSpec } from '@dsmatrix/protocol'
import { SECURITY_PROFILE_PRESETS } from '@dsmatrix/security-policy/catalog'
import {
  affectedCliSkills,
  applyPermissionMode,
  countFineToolExceptions,
  detectPermissionMode,
  getCuaState,
  getFilesystemState,
  getHostAdminState,
  getNetworkState,
  getPersonalScheduleAllowed,
  getTerminalState,
  isToolCoveredByDomain,
  LEGACY_SHELL_TOOLS,
  PRIMARY_PERMISSION_MODES,
  setCuaState,
  setFilesystemState,
  setHostAdminAllowed,
  setNetworkAllowed,
  setPersonalScheduleAllowed,
  setTerminalAllowed,
  summarizeProfileChanges,
  summarizeSecurityTierPreset,
} from '../../../apps/console/src/profiles/policy-model.ts'

export function registerProfilePolicyModelTests() {
  test('profile policy model: unified modes, legacy detection, capability linkage, lossless host-control split, and change summary', () => {
    // 1. All 5 permission modes round-trip and produce valid ProfileSpecs.
    for (const mode of [...PRIMARY_PERMISSION_MODES, 'unrestricted']) {
      const spec = {}
      applyPermissionMode(spec, mode)
      const valid = validateProfileSpec(spec)
      assert.equal(valid.ok, true, `${mode} must produce valid ProfileSpec: ${JSON.stringify(valid)}`)
      assert.deepEqual(detectPermissionMode(spec), { mode }, `${mode} must round-trip via detectPermissionMode`)
    }

    // 2. readonly-qa does not leak enter_worktree/exit_worktree into custom tools or extra fine exceptions.
    const readonlySpec = {}
    applyPermissionMode(readonlySpec, 'readonly-qa')
    assert.deepEqual(countFineToolExceptions(readonlySpec), {
      extraGroupCount: 0,
      customToolCount: 0,
      denyMcpCount: 0,
      hasMessage: false,
    })

    // 3. Legacy profiles (office, strict, readonly) detection & upgrade.
    const legacyHr = {
      tools: {
        deny: [...LEGACY_SHELL_TOOLS],
        message: '管理员已为该岗位禁用命令行与终端工具。',
      },
      skillLibrary: ['hr-recruiting-pipeline', 'lark-im', 'playwright-cli'],
    }
    assert.deepEqual(detectPermissionMode(legacyHr), { mode: 'custom', legacyHint: 'office' })
    assert.deepEqual(detectPermissionMode({ tools: { deny: [...LEGACY_SHELL_TOOLS, 'run_code'] } }), { mode: 'custom', legacyHint: 'strict' })
    assert.deepEqual(
      detectPermissionMode({ tools: { deny: [...LEGACY_SHELL_TOOLS, 'run_code', 'write', 'edit', 'str_replace_editor', 'apply_patch', 'web_fetch', 'web_search'] } }),
      { mode: 'custom', legacyHint: 'readonly' },
    )
    const termState = getTerminalState(legacyHr)
    assert.equal(termState.state, 'partial')
    assert.equal(termState.deniedGroups, 3)
    assert.equal(termState.totalGroups, 4)
    assert.equal(termState.affectsPython, true)
    assert.equal(termState.restrictedPlatforms, 'all')
    const fineCount = countFineToolExceptions(legacyHr)
    assert.equal(fineCount.extraGroupCount, 3, 'terminal_* 6 tools collapse to 1 logical group + bash + pwsh = 3')
    assert.equal(fineCount.customToolCount, 0)
    assert.equal(fineCount.hasMessage, true)
    assert.deepEqual(affectedCliSkills(legacyHr).sort(), ['lark-im', 'playwright-cli'])

    // Single-platform bash / pwsh restriction still flags affectsPython with exact platform scope.
    const bashOnly = getTerminalState({ tools: { deny: ['bash'] } })
    assert.equal(bashOnly.affectsPython, true)
    assert.equal(bashOnly.restrictedPlatforms, 'unix')
    const pwshOnly = getTerminalState({ tools: { deny: ['pwsh'] } })
    assert.equal(pwshOnly.affectsPython, true)
    assert.equal(pwshOnly.restrictedPlatforms, 'windows')

    // Upgrading legacy HR to doc-analysis-office clears terminal restriction and sets CUA disabled.
    applyPermissionMode(legacyHr, 'doc-analysis-office')
    assert.deepEqual(detectPermissionMode(legacyHr), { mode: 'doc-analysis-office' })
    assert.equal(getTerminalState(legacyHr).state, 'allowed')
    assert.equal(getTerminalState(legacyHr).affectsPython, false)
    assert.equal(getCuaState(legacyHr), 'disabled')

    // 4. Lossless personal schedule toggle from doc-analysis-office (4 core host-admin tools) does NOT leak extra tools.
    const officeRoundTrip = {}
    applyPermissionMode(officeRoundTrip, 'doc-analysis-office')
    setPersonalScheduleAllowed(officeRoundTrip, false)
    assert.equal(getPersonalScheduleAllowed(officeRoundTrip), false)
    assert.equal(officeRoundTrip.tools?.denyCapabilities?.includes('host-control') ?? false, false)
    setPersonalScheduleAllowed(officeRoundTrip, true)
    assert.deepEqual(detectPermissionMode(officeRoundTrip), { mode: 'doc-analysis-office' })
    assert.equal(officeRoundTrip.tools?.deny?.includes('load_workspace_dependencies') ?? false, false)

    // 5. Reset to unrestricted clears cua approval-required and tools.denyMcp cleanly.
    const approvalAndMcp = {
      cua: { mode: 'approval-required' },
      tools: { denyMcp: [{ server: 'gh', tool: 'push' }] },
      schedule: { personalEnabled: false },
    }
    assert.equal(detectPermissionMode(approvalAndMcp).mode, 'custom')
    assert.equal(countFineToolExceptions(approvalAndMcp).denyMcpCount, 1)
    applyPermissionMode(approvalAndMcp, 'unrestricted')
    assert.deepEqual(detectPermissionMode(approvalAndMcp), { mode: 'unrestricted' })
    assert.equal(approvalAndMcp.cua, undefined)
    assert.equal(approvalAndMcp.schedule, undefined)
    assert.equal(approvalAndMcp.tools, undefined)

    // 6. Single-tool CUA denial surfaces as partial and is counted in fine exceptions (never invisible).
    const singleCua = { tools: { deny: ['cua'] } }
    assert.equal(getCuaState(singleCua), 'partial')
    assert.equal(countFineToolExceptions(singleCua).extraGroupCount, 1)
    setCuaState(singleCua, 'enabled')
    assert.equal(getCuaState(singleCua), 'enabled')
    assert.equal(singleCua.tools, undefined)

    // 7. Filesystem 3-state switching & redundant tool cleanup.
    const fsSpec = {}
    assert.equal(getFilesystemState(fsSpec), 'readwrite')
    setFilesystemState(fsSpec, 'readonly')
    assert.equal(getFilesystemState(fsSpec), 'readonly')
    assert.equal(fsSpec.tools?.deny?.includes('write'), true)
    setFilesystemState(fsSpec, 'disabled')
    assert.equal(getFilesystemState(fsSpec), 'disabled')
    assert.deepEqual(fsSpec.tools?.denyCapabilities, ['filesystem'])
    assert.equal(fsSpec.tools?.deny, undefined, 'disabling filesystem domain must strip redundant write tool entries')
    assert.equal(isToolCoveredByDomain(fsSpec, ['write']), 'filesystem')
    setFilesystemState(fsSpec, 'readwrite')
    assert.equal(getFilesystemState(fsSpec), 'readwrite')
    assert.equal(fsSpec.tools, undefined)

    // 8. Lossless host-control split & coalesce from text-office (full host-control capability).
    const hostSpec = {}
    applyPermissionMode(hostSpec, 'text-office')
    assert.equal(getPersonalScheduleAllowed(hostSpec), false)
    assert.equal(getHostAdminState(hostSpec), 'disabled')
    assert.equal(isToolCoveredByDomain(hostSpec, ['plugin_manager', 'plugin_market', 'cordis_inspect']), 'host-control')
    setPersonalScheduleAllowed(hostSpec, true)
    assert.equal(getPersonalScheduleAllowed(hostSpec), true)
    assert.equal(getHostAdminState(hostSpec), 'disabled', 're-enabling personal schedule must keep plugin/host admin disabled')
    assert.equal(hostSpec.tools?.denyCapabilities?.includes('host-control') ?? false, false)
    setPersonalScheduleAllowed(hostSpec, false)
    assert.equal(getPersonalScheduleAllowed(hostSpec), false)
    assert.equal(getHostAdminState(hostSpec), 'disabled')
    assert.equal(hostSpec.tools?.denyCapabilities?.includes('host-control'), true, 're-disabling both coalesces back to host-control')
    setHostAdminAllowed(hostSpec, true)
    assert.equal(getHostAdminState(hostSpec), 'allowed')
    assert.equal(getPersonalScheduleAllowed(hostSpec), false, 're-enabling host admin must keep personal schedule disabled')

    // 9. Network, terminal, and CUA synchronization.
    const capSpec = {}
    setTerminalAllowed(capSpec, false)
    assert.equal(getTerminalState(capSpec).state, 'disabled')
    assert.equal(isToolCoveredByDomain(capSpec, ['bash']), 'terminal')
    setNetworkAllowed(capSpec, false)
    assert.equal(getNetworkState(capSpec), 'disabled')
    setCuaState(capSpec, 'approval-required')
    assert.equal(getCuaState(capSpec), 'approval-required')
    assert.equal(capSpec.tools?.denyCapabilities?.includes('desktop-automation') ?? false, false)
    setCuaState(capSpec, 'disabled')
    assert.equal(getCuaState(capSpec), 'disabled')
    assert.equal(capSpec.tools?.denyCapabilities?.includes('desktop-automation'), true)
    assert.equal(validateProfileSpec(capSpec).ok, true)

    // 10. Security tier preset summary & key-order-independent change summary (including mcpPolicy and model route fields).
    assert.ok(summarizeSecurityTierPreset(SECURITY_PROFILE_PRESETS.strict).includes('直接拦截'))
    assert.ok(summarizeSecurityTierPreset(SECURITY_PROFILE_PRESETS.standard).includes('自动脱敏'))

    const reorderedChanges = summarizeProfileChanges(
      { workspace: { browserPoolMode: 'enabled', autoEscalateMode: 'disabled' } },
      { workspace: { autoEscalateMode: 'disabled', browserPoolMode: 'enabled' } },
      { name: 'A', description: '' },
      { name: 'A', description: '' },
    )
    assert.deepEqual(reorderedChanges, [], 'reordered JSON keys must not produce false change summary items')

    const savedSpec = {
      knowledgeLibrary: ['kb_hr'],
      models: { providers: { gw: { displayName: 'GW', api: 'openai-completions', baseURL: 'https://a.example/v1', credential: 'K', models: [{ id: 'm1' }] } } },
    }
    const draftSpec = {
      knowledgeLibrary: ['kb_hr', 'kb_policy'],
      models: { providers: { gw: { displayName: 'GW', api: 'openai-completions', baseURL: 'https://b.example/v1', credential: 'K', models: [{ id: 'm1' }] } } },
      mcpPolicy: { allowUserDefined: false },
      securityProfile: 'strict',
    }
    applyPermissionMode(draftSpec, 'doc-analysis-office')
    const changes = summarizeProfileChanges(
      savedSpec,
      draftSpec,
      { name: '人力资源', description: '' },
      { name: '人力资源部', description: 'HR 团队专用' },
    )
    assert.ok(changes.some(c => c.section === '基本信息' && c.detail.includes('人力资源 → 人力资源部')))
    assert.ok(changes.some(c => c.section === '模型' && c.detail.includes('模型路由')))
    assert.ok(changes.some(c => c.section === '知识库' && c.detail.includes('kb_policy')))
    assert.ok(changes.some(c => c.section === '权限与安全' && c.detail.includes('文档分析与办公')))
    assert.ok(changes.some(c => c.section === '权限与安全' && c.detail.includes('自定义 MCP 策略')))
    assert.ok(changes.some(c => c.section === '权限与安全' && c.detail.includes('严格')))

    // 11. Guard against regressing enterprise bundled-first default copy in advanced-tab.ts.
    const advSrc = readFileSync(new URL('../../../apps/console/src/profiles/advanced-tab.ts', import.meta.url), 'utf8')
    assert.ok(advSrc.includes('跟随默认（内置运行时优先，环境一致）'), 'advanced-tab.ts must advertise enterprise bundled-first default')
    assert.ok(advSrc.includes('Python 运行环境（默认：内置运行时优先）'), 'advanced-tab.ts summary must advertise bundled-first default')
    console.log('✓ profile policy model, lossless host-control split, legacy detection, bundled copy, and change summaries verified')
  })
}
