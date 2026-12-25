/**
 * End-to-end regression suite for the 9 role workflow improvements:
 * 1. Client password change + employee self-service account overview & device self-revoke (P0-1 & P1-6)
 * 2. Profile-distributed Skills surfaced in client company Skills API (P0-2)
 * 3. Password-mode CSV bulk onboarding with generated initial passwords (P0-3)
 * 4. Audit search, custom date range, high-risk / tool.denied filters, and CSV/JSON export with hash chain (P1-5)
 * 5. Join address smart paste sanitization & dsmatrix://join deep-link parsing (P2-7)
 * 6. Employee Skill co-building submission -> admin review/approve/reject workflow (P2-9)
 * 7. Workbench plugin runtime checks for file-mode read-only Skills/MCPs, unified proxy/registry settings, and employee overview (P1-4, P1-6, P2-8, P2-9)
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'
import { extractJoinAddressInput, parseJoinAddress } from '../src/pro/enterprise/controller.ts'

const APP_DIR = join(import.meta.dirname, '..')
const work = mkdtempSync(join(tmpdir(), 'dsh-role-workflows-'))

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
  DSMATRIX_SERVER_SECRET: 'r'.repeat(40),
  PORT: '0',
  HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme',
  DSMATRIX_TENANT_NAME: 'Acme Corp',
  DSMATRIX_DEV_LOGIN: '1',
  DSMATRIX_BOOTSTRAP_TOKEN: 'boot-token-123',
  DSMATRIX_GATEWAY: 'direct',
  DSMATRIX_ACCESS_TOKEN_SECONDS: '60',
  DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'releases'),
  DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
})

const app = await createApp({ config, db: await openDb('sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base

async function req(method, path, body, cookie = '') {
  const headers = { origin: base }
  if (cookie) headers.cookie = cookie
  let payload
  if (typeof body === 'string') {
    headers['content-type'] = 'text/csv; charset=utf-8'
    payload = body
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(base + path, { method, headers, body: payload })
  const text = await res.text()
  let parsed = text
  try { parsed = text ? JSON.parse(text) : undefined } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, body: parsed, text }
}

function browserForDev(email) {
  return async (url) => {
    const page = await fetch(url, { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
    assert.ok(flow, 'sign-in page must include flow id')
    const submitted = await fetch(base + '/v1/auth/dev', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ flow, email }),
    })
    assert.equal(submitted.status, 302)
    await fetch(submitted.headers.get('location'))
  }
}

try {
  // ---- P2-7: Join address sanitization & dsmatrix://join parsing ----
  const fp1 = '0123456789ABCDEF0123456789ABCDEF'
  const fp2 = 'FEDCBA9876543210FEDCBA9876543210'
  const cleaned = parseJoinAddress(`请打开桌面端粘贴加入地址：「https://dsh.company.com/#key=${fp1}」。`)
  assert.equal('problem' in cleaned, false)
  assert.equal(cleaned.server, 'https://dsh.company.com')
  assert.equal(cleaned.fingerprint, '0123-4567-89AB-CDEF-0123-4567-89AB-CDEF')

  const deepLinkUrl = 'dsmatrix://join?url=' + encodeURIComponent(`https://dsh.company.com/#key=${fp2}`)
  assert.equal(extractJoinAddressInput(deepLinkUrl), `https://dsh.company.com/#key=${fp2}`)
  const parsedDeep = parseJoinAddress(deepLinkUrl)
  assert.equal('problem' in parsedDeep, false)
  assert.equal(parsedDeep.server, 'https://dsh.company.com')
  assert.equal(parsedDeep.fingerprint, 'FEDC-BA98-7654-3210-FEDC-BA98-7654-3210')

  assert.equal('problem' in parseJoinAddress('dsmatrix://join?url=javascript:alert(1)'), true)
  assert.equal(parseJoinAddress('   ').problem, 'empty')

  // IPv6 loopback must remain valid and not have brackets stripped
  const ipv6 = parseJoinAddress('http://[::1]:3000')
  assert.equal('problem' in ipv6, false)
  assert.equal(ipv6.server, 'http://[::1]:3000')

  // Unencoded #key= in dsmatrix://join?url=... must preserve the fingerprint check code
  const unencodedDeep = parseJoinAddress(`dsmatrix://join?url=https://dsh.company.com/#key=${fp1}`)
  assert.equal('problem' in unencodedDeep, false)
  assert.equal(unencodedDeep.server, 'https://dsh.company.com')
  assert.equal(unencodedDeep.fingerprint, '0123-4567-89AB-CDEF-0123-4567-89AB-CDEF')

  // server + key query params form
  const serverKeyDeep = parseJoinAddress(`dsmatrix://join?server=${encodeURIComponent('https://dsh.company.com')}&key=${fp2}`)
  assert.equal('problem' in serverKeyDeep, false)
  assert.equal(serverKeyDeep.server, 'https://dsh.company.com')
  assert.equal(serverKeyDeep.fingerprint, 'FEDC-BA98-7654-3210-FEDC-BA98-7654-3210')

  // Hostname prefix spoofing (dsmatrix://join-evil) must not unwrap
  assert.equal('problem' in parseJoinAddress('dsmatrix://join-evil?url=https://dsh.company.com'), true)
  console.log('✓ P2-7: join address smart-paste extraction, IPv6 & dsmatrix://join parsing verified')

  // ---- Bootstrap login & organization setup ----
  const bootRes = await req('POST', '/admin/api/session', { token: 'boot-token-123' })
  assert.equal(bootRes.status, 200)
  const adminCookie = (bootRes.headers.get('set-cookie') ?? '').split(';')[0]
  assert.ok(adminCookie)
  const enrollment = (await req('GET', '/admin/api/enrollment', undefined, adminCookie)).body
  assert.equal(enrollment.server, base)

  assert.equal((await req('PATCH', '/admin/api/organization', {
    passwordLoginMode: 'all',
    maxDevicesPerUser: 3,
    deviceLimitPolicy: 'reject',
  }, adminCookie)).status, 200)

  // ---- P0-3: CSV bulk import with generated random initial passwords ----
  const csv = [
    'name,email,department,role',
    'Alice Admin,alice@acme.example,IT,admin',
    'Bob Auditor,bob@acme.example,Compliance,auditor',
    'Carol Member,carol@acme.example,Finance,member',
    'Dave Member,dave@acme.example,Engineering,member',
  ].join('\n')
  const importRes = await req('POST', '/admin/api/users/import?generatePasswords=1', csv, adminCookie)
  assert.equal(importRes.status, 200)
  assert.equal(importRes.body.created, 4)
  assert.equal(importRes.body.credentials.length, 4)
  const carolCred = importRes.body.credentials.find(c => c.email === 'carol@acme.example')
  const bobCred = importRes.body.credentials.find(c => c.email === 'bob@acme.example')
  assert.ok(carolCred && carolCred.password.length >= 12)
  assert.ok(bobCred && bobCred.password.length >= 12)

  // Re-importing existing users must NOT generate or overwrite passwords
  const reImportRes = await req('POST', '/admin/api/users/import?generatePasswords=1', csv, adminCookie)
  assert.equal(reImportRes.status, 200)
  assert.equal(reImportRes.body.created, 0)
  assert.equal(reImportRes.body.credentials.length, 0)
  console.log('✓ P0-3: CSV bulk import generates one-time initial passwords for new users only')

  // ---- P0-2: Profile-distributed Skills surfaced in client /v1/skills ----
  const deptsRes = await req('GET', '/admin/api/departments', undefined, adminCookie)
  const financeDept = deptsRes.body.find(d => d.name === 'Finance')
  assert.ok(financeDept)

  const createSkill = await req('PUT', '/admin/api/skills/finance-audit', {
    title: '财务对账助手',
    description: '财务部专用对账规范',
    distribution: 'profile',
    files: { 'SKILL.md': '---\nname: finance-audit\ndescription: Finance audit\n---\n\n# Finance Audit\n' },
  }, adminCookie)
  assert.equal(createSkill.status, 200)

  const createProfile = await req('POST', '/admin/api/profiles', {
    name: '财务岗位场景包',
    spec: {
      skillLibrary: ['finance-audit'],
      tools: { deny: ['web_fetch'] },
    },
  }, adminCookie)
  assert.equal(createProfile.status, 200)

  const bindRes = await req('POST', '/admin/api/bindings', {
    profileId: createProfile.body.id,
    targetType: 'department',
    targetId: financeDept.id,
  }, adminCookie)
  assert.equal(bindRes.status, 200)

  // Enroll two devices for Carol (Finance) and one for Dave (Engineering)
  const carolDev1 = new ServerSession({
    enrollment,
    home: join(work, 'carol-dev-1'),
    secrets: PLAIN_CODEC,
    openBrowser: browserForDev('carol@acme.example'),
    clientVersion: '0.12.2',
    signInTimeoutMs: 5000,
  })
  const carolDev2 = new ServerSession({
    enrollment,
    home: join(work, 'carol-dev-2'),
    secrets: PLAIN_CODEC,
    openBrowser: browserForDev('carol@acme.example'),
    clientVersion: '0.12.2',
    signInTimeoutMs: 5000,
  })
  const daveDev = new ServerSession({
    enrollment,
    home: join(work, 'dave-dev-1'),
    secrets: PLAIN_CODEC,
    openBrowser: browserForDev('dave@acme.example'),
    clientVersion: '0.12.2',
    signInTimeoutMs: 5000,
  })

  await carolDev1.signIn()
  await carolDev2.signIn()
  await daveDev.signIn()

  const carolSkills = await carolDev1.listSkills()
  const financeSkill = carolSkills.find(s => s.id === 'finance-audit')
  assert.ok(financeSkill, 'Carol must see profile-distributed Skill from her assigned profile')
  assert.equal(financeSkill.distribution, 'profile')
  assert.equal(financeSkill.installed, true)
  assert.deepEqual(financeSkill.sourceProfiles, ['财务岗位场景包'])

  const daveSkills = await daveDev.listSkills()
  assert.equal(daveSkills.find(s => s.id === 'finance-audit'), undefined, 'Dave must NOT see Finance profile Skill')
  console.log('✓ P0-2: profile-distributed Skills surfaced accurately per user effective profiles')

  // Profile-distributed MCP and optional MCP referenced by profile
  const createProfileMcp = await req('PUT', '/admin/api/mcps/finance-ledger', {
    title: '财务总账 MCP',
    distribution: 'profile',
    config: { transport: 'streamable-http', url: 'https://mcp.acme.example/ledger', enabled: true },
  }, adminCookie)
  assert.equal(createProfileMcp.status, 200)
  const createOptionalMcp = await req('PUT', '/admin/api/mcps/finance-export', {
    title: '财务导出助手',
    distribution: 'optional',
    config: { transport: 'streamable-http', url: 'https://mcp.acme.example/export', enabled: true },
  }, adminCookie)
  assert.equal(createOptionalMcp.status, 200)
  const updateProfileWithMcp = await req('PUT', `/admin/api/profiles/${createProfile.body.id}`, {
    baseVersion: 1,
    spec: {
      skillLibrary: ['finance-audit'],
      mcpLibrary: ['finance-ledger', 'finance-export'],
      tools: { deny: ['web_fetch'] },
    },
  }, adminCookie)
  assert.equal(updateProfileWithMcp.status, 200)

  const carolState = await carolDev1.fetchDesiredState()
  assert.deepEqual((carolState.mcp ?? []).map(m => m.name).sort(), ['finance-export', 'finance-ledger'])
  const daveState = await daveDev.fetchDesiredState()
  assert.equal((daveState.mcp ?? []).some(m => m.name === 'finance-ledger' || m.name === 'finance-export'), false)

  const carolMcps = await carolDev1.listMcps()
  const carolLedgerMcp = carolMcps.find(m => m.id === 'finance-ledger')
  assert.ok(carolLedgerMcp, 'Carol must see profile-distributed MCP from her assigned profile')
  assert.equal(carolLedgerMcp.distribution, 'profile')
  assert.equal(carolLedgerMcp.installed, true)
  assert.deepEqual(carolLedgerMcp.sourceProfiles, ['财务岗位场景包'])

  const carolExportMcp = carolMcps.find(m => m.id === 'finance-export')
  assert.ok(carolExportMcp, 'Carol must see optional MCP upgraded to profile when enforced by profile')
  assert.equal(carolExportMcp.distribution, 'profile')
  assert.equal(carolExportMcp.installed, true)
  assert.deepEqual(carolExportMcp.sourceProfiles, ['财务岗位场景包'])

  const daveMcps = await daveDev.listMcps()
  assert.equal(daveMcps.find(m => m.id === 'finance-ledger'), undefined, 'Dave must NOT see Finance profile MCP')
  const daveExportMcp = daveMcps.find(m => m.id === 'finance-export')
  assert.ok(daveExportMcp)
  assert.equal(daveExportMcp.distribution, 'optional')
  assert.equal(daveExportMcp.installed, false)
  console.log('✓ profile-distributed MCPs surfaced and delivered strictly per user effective profiles')

  // ---- P0-1 & P1-6: Account overview, device self-revoke, and password change ----
  const overview = await carolDev1.getAccount()
  assert.equal(overview.user.email, 'carol@acme.example')
  assert.equal(overview.passwordLoginMode, 'all')
  assert.equal(overview.user.hasPassword, true)
  assert.equal(overview.deviceLimit.max, 3)
  assert.deepEqual(overview.profiles.map(p => p.name), ['财务岗位场景包'])
  assert.equal(overview.devices.length, 2)
  const currentDev = overview.devices.find(d => d.current)
  const otherDev = overview.devices.find(d => !d.current)
  assert.ok(currentDev && otherDev)

  // Cannot self-revoke current device
  await assert.rejects(
    () => carolDev1.revokeDevice(currentDev.id),
    /current device/i,
  )

  // Cannot revoke another user's device
  const daveOverview = await daveDev.getAccount()
  await assert.rejects(
    () => carolDev1.revokeDevice(daveOverview.devices[0].id),
    /no longer active/i,
  )

  // Can self-revoke own old device
  await carolDev1.revokeDevice(otherDev.id)
  const overviewAfter = await carolDev1.getAccount()
  assert.equal(overviewAfter.devices.length, 1)
  assert.equal(overviewAfter.devices[0].id, currentDev.id)

  // Client self-service password change
  await carolDev1.changePassword(carolCred.password, 'NewStrongPass99')
  const overviewAfterPw = await carolDev1.getAccount()
  assert.equal(overviewAfterPw.user.hasPassword, true)
  console.log('✓ P0-1 & P1-6: account overview, device self-revoke, and client password change verified')

  // ---- P2-9: Employee Skill co-building submission -> approve & reject ----
  const submit1 = await carolDev1.submitSkill({
    skillId: 'expense-helper',
    title: '报销核对助手',
    description: '一键核对差旅发票合规性',
    note: '财务团队实测有效，建议分享给全公司',
    files: { 'SKILL.md': '---\nname: expense-helper\ndescription: Expense helper\n---\n\n# 报销核对助手\n\n检查发票抬头与日期。\n' },
  })
  assert.equal(submit1.status, 'pending')

  const submit2 = await carolDev1.submitSkill({
    skillId: 'draft-notes',
    title: '草稿模板',
    description: '测试驳回流程',
    files: { 'SKILL.md': '---\nname: draft-notes\ndescription: Draft\n---\n\n# Draft\n' },
  })
  assert.equal(submit2.status, 'pending')

  const mySubs = await carolDev1.listSkillSubmissions()
  assert.equal(mySubs.length, 2)

  // Auditor login (using generated initial password -> forced change -> console session)
  const bobLogin = await req('POST', '/admin/api/login/password', { email: 'bob@acme.example', password: bobCred.password })
  assert.equal(bobLogin.status, 200)
  assert.equal(bobLogin.body.status, 'must_change_password')
  const flowCookie = (bobLogin.headers.get('set-cookie') ?? '').split(';')[0]
  const bobChanged = await req('POST', '/admin/api/login/password/change', {
    flowId: bobLogin.body.flowId,
    newPassword: 'AuditorPass2026',
    confirmPassword: 'AuditorPass2026',
  }, flowCookie)
  assert.equal(bobChanged.status, 200)
  const bobCookie = (bobChanged.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).find(c => c.startsWith('dsmatrix_console='))
  assert.ok(bobCookie)

  // Auditor can read submissions, cannot approve or reject
  const auditorSubs = await req('GET', '/admin/api/skill-submissions', undefined, bobCookie)
  assert.equal(auditorSubs.status, 200)
  assert.equal(auditorSubs.body.length, 2)
  assert.equal((await req('POST', `/admin/api/skill-submissions/${submit1.id}/approve`, { distribution: 'optional' }, bobCookie)).status, 403)
  assert.equal((await req('POST', '/admin/api/skills/batch', {
    distribution: 'optional',
    skills: [{ id: 'auditor-blocked', title: 'Blocked', files: { 'SKILL.md': '# Blocked\n' } }],
  }, bobCookie)).status, 403)
  assert.equal((await req('POST', `/admin/api/skill-submissions/${submit2.id}/reject`, { reviewNote: 'no' }, bobCookie)).status, 403)

  // Admin approves submit1 & rejects submit2
  const approveRes = await req('POST', `/admin/api/skill-submissions/${submit1.id}/approve`, {
    distribution: 'optional',
    reviewNote: '已通过合规审核，上架供全员自选',
  }, adminCookie)
  assert.equal(approveRes.status, 200)
  assert.equal(approveRes.body.submission.status, 'approved')
  assert.equal(approveRes.body.skill.id, 'expense-helper')

  const rejectRes = await req('POST', `/admin/api/skill-submissions/${submit2.id}/reject`, {
    reviewNote: '内容过于简略，请补充步骤说明',
  }, adminCookie)
  assert.equal(rejectRes.status, 200)
  assert.equal(rejectRes.body.status, 'rejected')

  // Dave can now see the newly approved optional Skill!
  const daveSkillsAfter = await daveDev.listSkills()
  assert.ok(daveSkillsAfter.some(s => s.id === 'expense-helper' && s.distribution === 'optional'))

  // Submitting a colliding skillId must return 409 skill_already_exists unless overwrite: true
  const collideSub = await carolDev1.submitSkill({
    skillId: 'expense-helper',
    title: '报销核对助手 v2',
    description: '更新版',
    files: { 'SKILL.md': '---\nname: expense-helper\ndescription: v2\n---\n\n# v2\n' },
  })
  const collideBlocked = await req('POST', `/admin/api/skill-submissions/${collideSub.id}/approve`, { distribution: 'optional' }, adminCookie)
  assert.equal(collideBlocked.status, 409)
  assert.equal(collideBlocked.body.error, 'skill_already_exists')
  const collideAllowed = await req('POST', `/admin/api/skill-submissions/${collideSub.id}/approve`, { distribution: 'optional', overwrite: true }, adminCookie)
  assert.equal(collideAllowed.status, 200)
  assert.equal(collideAllowed.body.skill.version, 2)

  // Pending submission cap per user (10 max) -> 11th rejected with 429 too_many_pending_submissions
  for (let i = 0; i < 10; i += 1) {
    await daveDev.submitSkill({
      skillId: `cap-skill-${i}`,
      title: `Cap ${i}`,
      files: { 'SKILL.md': `---\nname: cap-skill-${i}\ndescription: test\n---\n\n# Cap ${i}\n` },
    })
  }
  await assert.rejects(
    () => daveDev.submitSkill({
      skillId: 'cap-skill-overflow',
      title: 'Overflow',
      files: { 'SKILL.md': '---\nname: cap-skill-overflow\ndescription: test\n---\n\n# Overflow\n' },
    }),
    /pending|待审核/i,
  )

  // Null JSON body returns 400 (never 500) on hardened login/identity endpoints
  for (const path of ['/admin/api/login/password', '/admin/api/login/password/change', '/admin/api/login/dev']) {
    const nullRes = await fetch(base + path, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: 'null',
    })
    assert.equal(nullRes.status, 400, `${path} must return 400 on null JSON body`)
  }
  console.log('✓ P2-9: employee Skill submission, collision guard, pending cap, auditor read-only guard, and admin approve/reject verified')

  // ---- P1-5: Audit search, risk filter, client tool.denied, CSRF download guard, and auditor CSV/JSON export ----
  await carolDev1.sendAudit([
    { at: Date.now(), action: 'tool.denied', target: 'web_fetch', detail: { reason: 'policy' } },
    { at: Date.now(), action: 'tool.denied', target: '=HYPERLINK("http://evil")', detail: { reason: 'csv-check' } },
  ])

  const crossSiteExport = await fetch(base + '/admin/api/audit/export?format=csv', {
    headers: { cookie: bobCookie, 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(crossSiteExport.status, 403, 'cross-site /admin/api/audit/export must be blocked')

  const riskEvents = await req('GET', '/admin/api/audit?risk=1', undefined, bobCookie)
  assert.equal(riskEvents.status, 200)
  assert.ok(riskEvents.body.some(e => e.action === 'device.self_revoked'))
  assert.ok(riskEvents.body.some(e => e.action === 'client.tool.denied'))

  const searchEvents = await req('GET', '/admin/api/audit?q=expense-helper', undefined, bobCookie)
  assert.equal(searchEvents.status, 200)
  assert.ok(searchEvents.body.some(e => e.action === 'skill.submission.approved'))

  const clientEvents = await req('GET', '/admin/api/audit?source=client&action=client.tool.denied', undefined, bobCookie)
  assert.equal(clientEvents.status, 200)
  assert.ok(clientEvents.body.length >= 1)

  const csvExport = await req('GET', '/admin/api/audit/export?format=csv&risk=1', undefined, bobCookie)
  assert.equal(csvExport.status, 200)
  assert.ok(csvExport.text.startsWith('seq,time,actor_type,actor_id,actor_name,action,target,source,detail,hash'))
  assert.ok(csvExport.text.includes('device.self_revoked'))
  assert.ok(csvExport.text.includes("'=HYPERLINK"), 'CSV audit export must neutralize formula prefixes')

  const jsonExport = await req('GET', '/admin/api/audit/export?format=json&risk=1', undefined, bobCookie)
  assert.equal(jsonExport.status, 200)
  assert.equal(jsonExport.body.integrity.ok, true)
  assert.ok(Array.isArray(jsonExport.body.events) && jsonExport.body.events.length >= 2)

  // Verify audit hash chain stays intact across all new events
  const verify = await req('GET', '/admin/api/audit/verify', undefined, bobCookie)
  assert.equal(verify.status, 200)
  assert.equal(verify.body.ok, true)
  console.log('✓ P1-5: audit search, high-risk/source filters, cross-site export block, CSV formula escape, and hash chain verified')

  // ---- P1-4, P1-6, P2-8, P2-9: Built workbench bundle smoke checks for file-mode Skills/MCPs & proxy/registry ----
  const clientBundle = readFileSync(join(APP_DIR, '.build', 'workbench-plugin', 'lib', 'client.js'), 'utf8')
  let loadedModule
  let statusListener
  const fileModeStatus = {
    mode: 'local',
    targetUrl: 'http://127.0.0.1:3080',
    desktopVersion: '0.12.2',
    dshVersion: '0.2.3',
    savedServerUrl: '',
    selectedMode: 'smart',
    canSwitch: false,
    bundledMarketEnabled: true,
    networkProxyMode: 'system',
    networkProxyUrl: '',
    pluginRegistryMode: 'auto',
    pluginRegistryUrl: '',
    enterprise: {
      mode: 'file',
      joinable: false,
      organization: 'Acme Offline',
      revision: 3,
      problems: [],
      policy: {
        models: ['deepseek-chat'],
        defaultModel: 'deepseek-chat',
        deniedTools: ['web_fetch'],
      },
    },
  }
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { loadedModule = entry } },
    desktop: {
      platform: 'darwin',
      versions: { electron: '44', chrome: '130', node: '22' },
      connection: {
        getStatus: async () => fileModeStatus,
        enterpriseSkills: async () => ({
          ok: true,
          skills: [{ id: 'offline-sop', title: 'offline-sop', description: 'Offline SOP skill', distribution: 'everyone', version: 3, updatedAt: new Date().toISOString(), installed: true }],
        }),
        enterpriseMcps: async () => ({
          ok: true,
          mcps: [{ id: 'offline-mcp', title: 'offline-mcp', transport: 'streamable-http', distribution: 'everyone', version: 3, updatedAt: new Date().toISOString(), installed: true }],
        }),
        setNetworkProxy: async () => ({ saved: true, networkProxyMode: 'system', networkProxyUrl: '' }),
        setPluginRegistry: async () => ({ saved: true, pluginRegistryMode: 'npmmirror', pluginRegistryUrl: '' }),
        subscribe: (listener) => { statusListener = listener; return () => {} },
      },
      update: { getStatus: async () => ({ phase: 'idle', currentVersion: '0.12.2', info: null, progress: null, error: null, dismissed: false }), subscribe: () => () => {} },
      workbench: { notifyMounted: () => {}, onNavigate: () => () => {} },
    },
  }
  vm.runInNewContext(clientBundle, { window: fakeWindow, globalThis: fakeWindow })
  const jsxStub = (type, props) => ({ type, props })
  const exported = loadedModule.factory((id) => {
    if (id === 'react') {
      return {
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useMemo: (factory) => factory(),
        useCallback: (fn) => fn,
        useRef: (v) => ({ current: v }),
      }
    }
    if (id === 'react/jsx-runtime') return { jsx: jsxStub, jsxs: jsxStub, Fragment: Symbol('Fragment') }
    return {}
  })
  const regs = []
  exported.apply({
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    inject: () => () => {},
    locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'zh', revision: 1 }), subscribe: () => () => {} },
    layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanel: 'dsmatrix-workbench' }), subscribe: () => () => {} } },
    slots: { inject: (_k, cb) => cb(), register: (options, component) => { regs.push({ options, component }); return () => {} } },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const renderDeep = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(renderDeep)
    if (typeof node.type === 'function') return renderDeep(node.type(node.props ?? {}))
    if (node.props && typeof node.props === 'object') return { ...node, props: { ...node.props, children: renderDeep(node.props.children) } }
    return node
  }
  const mainReg = regs.find(r => r.options.name === 'main')
  const props = mainReg.options.inject()
  const useWb = (sel) => sel(props.hooks.workbench.getSnapshot())

  props.hooks.workbench.patch({ activeTab: 'skills' })
  const skillsJson = JSON.stringify(renderDeep(mainReg.component({ ...props, useWorkbench: useWb, t: (k) => k })))
  assert.ok(skillsJson.includes('offline-sop'), 'file mode SkillsTab must render read-only managedSkills')
  assert.ok(!skillsJson.includes('wb.skills.install'), 'file mode SkillsTab must not show server install action')

  props.hooks.workbench.patch({ activeTab: 'mcps' })
  const mcpsJson = JSON.stringify(renderDeep(mainReg.component({ ...props, useWorkbench: useWb, t: (k) => k })))
  assert.ok(mcpsJson.includes('offline-mcp'), 'file mode McpsTab must render read-only managedMcps')
  assert.ok(mcpsJson.includes('wb.cap.fileModeNote'), 'file mode CapabilitiesTab must render unified fileModeNote')
  assert.ok(!mcpsJson.includes('wb.skills.fileModeNote'), 'file mode CapabilitiesTab must not duplicate Skills fileModeNote')
  assert.ok(mcpsJson.includes('"aria-pressed":"true"'), 'filter pills must expose aria-pressed')

  props.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'general' })
  const clientTree = renderDeep(mainReg.component({ ...props, useWorkbench: useWb, t: (k) => k }))
  const clientJson = JSON.stringify(clientTree)
  assert.ok(clientJson.includes('set.proxy.title'), 'enterprise client tab general section must expose unified network proxy settings')
  assert.ok(clientJson.includes('set.client.sectionNav') && clientJson.includes('"role":"tablist"'), 'enterprise client tab must expose section tablist navigator')
  assert.ok(clientJson.includes('dsh-wb-settings-panel-general'), 'enterprise client tab must mount active general tabpanel')

  props.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'updates' })
  const clientUpdatesJson = JSON.stringify(renderDeep(mainReg.component({ ...props, useWorkbench: useWb, t: (k) => k })))
  assert.ok(clientUpdatesJson.includes('set.update.title'), 'enterprise client tab updates section must render update controls')

  // Switch to personal mode and verify PluginRegistrySection exposes aligned auto/npmmirror/official/custom options
  statusListener({ ...fileModeStatus, enterprise: { mode: 'personal', joinable: true, problems: [] } })
  await new Promise(resolve => setTimeout(resolve, 10))
  const personalReg = regs.filter(r => r.options.name === 'main').at(-1)
  const personalProps = personalReg.options.inject()
  const usePersonalWb = (sel) => sel(personalProps.hooks.workbench.getSnapshot())
  personalProps.hooks.workbench.patch({ activeTab: 'connection' })
  const personalConnJson = JSON.stringify(renderDeep(personalReg.component({ ...personalProps, useWorkbench: usePersonalWb, t: (k) => k })))
  assert.ok(personalConnJson.includes('set.registry.auto') && personalConnJson.includes('set.registry.npmmirror'), 'personal connection tab must use aligned auto/npmmirror registry modes')
  assert.ok(!personalConnJson.includes('set.registry.china'), 'stale china registry key must not be used')
  console.log('✓ P1-4 & P2-8: workbench bundle verified for file-mode Skills/MCPs, unified proxy, and aligned plugin registry modes')

  console.log('role-workflows: PASS')
} finally {
  await app.close()
  rmSync(work, { recursive: true, force: true })
}
