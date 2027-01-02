import { registerReviewRc14AutomationTests } from './review-rc14-regressions.mjs'
import { registerAutomationAuditHardeningTests } from './audit-hardening.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'

export function registerDepartmentMissingTests({ reqJson }) {
  test('deleted department sets departmentMissing on runners, tokens, and service accounts and supports runner reassignment', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-auto-dept-missing-'))
    let db
    let app
    try {
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'dept-missing.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: 's'.repeat(48),
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.dept-missing.local',
        DSMATRIX_TENANT_ID: `t_dept_miss_${randomBytes(3).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-dept-missing-token-0123456789abcdef',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const tenantId = app.store.tenantId

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-dept-missing-token-0123456789abcdef' })
      assert.equal(boot.status, 200)
      const adminHdr = { cookie: boot.setCookie.map((c) => c.split(';')[0]).join('; ') }

      const deptGone = (await reqJson(base, 'POST', '/admin/api/departments', { name: '即将撤销的部门' }, adminHdr)).json
      const deptValid = (await reqJson(base, 'POST', '/admin/api/departments', { name: '新归属部门' }, adminHdr)).json
      const owner = (await reqJson(base, 'POST', '/admin/api/users', { name: '李四', email: 'lisi@dept-missing.example', departmentId: deptValid.id }, adminHdr)).json
      const svc = (await reqJson(base, 'POST', '/admin/api/service-accounts', { name: 'DeptSvc', ownerUserId: owner.id, departmentId: deptGone.id }, adminHdr)).json
      const tok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', { name: 'DeptTok', departmentId: deptGone.id, labels: ['linux'] }, adminHdr)).json
      const rKey = generateKeyPairSync('ed25519')
      const rReg = (await reqJson(base, 'POST', API.runnerRegister, {
        token: tok.token,
        name: 'dept-bound-runner',
        publicKey: rKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
      })).json
      assert.ok(rReg.runnerId)

      // Issue a second unused token referencing the soon-to-be-deleted department.
      const staleTok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', { name: 'StaleDeptTok', departmentId: deptGone.id, labels: ['linux'] }, adminHdr)).json

      // Simulate directory sync removing the department while runner/token/service account still reference it.
      await db.run('DELETE FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, deptGone.id])

      // Registering with a token bound to a deleted department must fail closed without incrementing used_count.
      const rKey2 = generateKeyPairSync('ed25519')
      const staleRegRes = await reqJson(base, 'POST', API.runnerRegister, {
        token: staleTok.token,
        name: 'should-not-register',
        publicKey: rKey2.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
      })
      assert.equal(staleRegRes.status, 400)
      assert.equal(staleRegRes.json?.error, 'runner_token_department_missing')
      const staleTokRow = await db.get('SELECT used_count FROM runner_tokens WHERE tenant_id = $1 AND id = $2', [tenantId, staleTok.record.id])
      assert.equal(Number(staleTokRow?.used_count), 0)

      // Bind a minimal tenant profile with one model route so pollNextRun can compose & lease the queued run.
      const prof = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'DeptMissingTestProfile',
        spec: {
          models: {
            providers: {
              corp: { api: 'openai-completions', baseURL: 'https://llm.dept-missing.local/v1', models: [{ id: 'm1', name: 'M1' }] },
            },
            default: { provider: 'corp', model: 'm1' },
          },
        },
      }, adminHdr)).json
      assert.ok(prof.id)
      await reqJson(base, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, adminHdr)

      // Both runner & service account still point to the deleted department -> dispatch must fail closed (not ready).
      const runnerRowObj = await app.automationStore.getRunner(rReg.runnerId)
      const job = await app.automationStore.saveJob(undefined, {
        name: 'dept-gone-job',
        ownerUserId: svc.id,
        prompt: 'check fail closed',
        scheduleKind: 'at',
        scheduleExpr: new Date(Date.now() + 60_000).toISOString(),
        timeZone: 'UTC',
        requiredLabels: ['linux'],
        enabled: true,
      }, 'bootstrap', undefined)
      await app.automationStore.enqueueRunForJob(job, 'manual', 'bootstrap')
      const diagBefore = await app.automationStore.diagnoseRunnerDispatch({
        ownerDeptId: deptGone.id,
        ownerStatus: 'active',
        requiredLabels: ['linux'],
      })
      assert.notEqual(diagBefore.code, 'ready', 'runner on deleted department must not match service account on same deleted ID')
      const polledBefore = await app.automationStore.pollNextRun(runnerRowObj)
      assert.equal(polledBefore, null, 'runner on deleted department must fail closed and not claim queued run')

      const runnersRes = await reqJson(base, 'GET', '/admin/api/runners', undefined, adminHdr)
      assert.equal(runnersRes.status, 200)
      const runnerRow = runnersRes.json.runners.find((r) => r.id === rReg.runnerId)
      const tokenRow = runnersRes.json.tokens.find((t) => t.id === tok.record.id)
      assert.equal(runnerRow?.departmentName, null)
      assert.equal(runnerRow?.departmentMissing, true, 'runner with deleted department must expose departmentMissing=true')
      assert.equal(tokenRow?.departmentName, null)
      assert.equal(tokenRow?.departmentMissing, true, 'runner token with deleted department must expose departmentMissing=true')

      const svcListRes = await reqJson(base, 'GET', '/admin/api/service-accounts', undefined, adminHdr)
      assert.equal(svcListRes.status, 200)
      const svcRow = svcListRes.json.find((a) => a.id === svc.id)
      assert.equal(svcRow?.departmentName, null)
      assert.equal(svcRow?.departmentMissing, true, 'service account with deleted department must expose departmentMissing=true')

      const svcSummaryRes = await reqJson(base, 'GET', `/admin/api/service-accounts/${encodeURIComponent(svc.id)}/summary`, undefined, adminHdr)
      assert.equal(svcSummaryRes.status, 200)
      assert.equal(svcSummaryRes.json.account.departmentMissing, true)

      // Reject reassigning to nonexistent department (404 consistent across server).
      const badReassign = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: deptGone.id }, adminHdr)
      assert.equal(badReassign.status, 404)
      assert.equal(badReassign.json?.error, 'department_not_found')

      // Atomic validation: combined { departmentId, status: 'invalid' } must not persist department change.
      const badCombo = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: deptValid.id, status: 'invalid' }, adminHdr)
      assert.equal(badCombo.status, 400)
      const stillGone = (await reqJson(base, 'GET', '/admin/api/runners', undefined, adminHdr)).json.runners.find((r) => r.id === rReg.runnerId)
      assert.equal(stillGone?.department_id, deptGone.id, 'invalid combo PATCH must not partially update department_id')

      // Reassigning while revoking is rejected.
      const badRevokeCombo = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: deptValid.id, status: 'revoked' }, adminHdr)
      assert.equal(badRevokeCombo.status, 400)

      // Reassign to valid department clears departmentMissing and writes audit log.
      const okReassign = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: deptValid.id }, adminHdr)
      assert.equal(okReassign.status, 200)
      const afterValid = (await reqJson(base, 'GET', '/admin/api/runners', undefined, adminHdr)).json.runners.find((r) => r.id === rReg.runnerId)
      assert.equal(afterValid?.departmentName, '新归属部门')
      assert.equal(afterValid?.departmentMissing, false)
      const auditRow = await db.get(
        "SELECT detail FROM audit_events WHERE tenant_id = $1 AND action = 'runner.department_updated' AND target = $2 ORDER BY seq DESC LIMIT 1",
        [tenantId, rReg.runnerId],
      )
      assert.ok(auditRow, 'runner.department_updated audit log must be recorded')

      // Reassign to org-wide (null) keeps departmentMissing=false and allows claiming the queued job.
      const okOrgWide = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: null }, adminHdr)
      assert.equal(okOrgWide.status, 200)
      const afterOrg = (await reqJson(base, 'GET', '/admin/api/runners', undefined, adminHdr)).json.runners.find((r) => r.id === rReg.runnerId)
      assert.equal(afterOrg?.department_id, null)
      assert.equal(afterOrg?.departmentName, null)
      assert.equal(afterOrg?.departmentMissing, false)
      const polledAfter = await app.automationStore.pollNextRun(await app.automationStore.getRunner(rReg.runnerId))
      assert.ok(polledAfter, 'reassigned org-wide runner must claim queued job')

      // Revoked runner cannot be reassigned.
      await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { status: 'revoked' }, adminHdr)
      const revokedReassign = await reqJson(base, 'PATCH', `/admin/api/runners/${encodeURIComponent(rReg.runnerId)}`, { departmentId: deptValid.id }, adminHdr)
      assert.equal(revokedReassign.status, 400)
      assert.equal(revokedReassign.json?.error, 'runner_already_revoked')

      console.log('✓ deleted department missing-binding detection, fail-closed dispatch, & atomic runner scope reassignment verified')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  registerReviewRc14AutomationTests()
  registerAutomationAuditHardeningTests({ reqJson })
}
