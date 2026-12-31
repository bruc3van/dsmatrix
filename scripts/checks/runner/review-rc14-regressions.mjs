import assert from 'node:assert/strict'
import { createPrivateKey, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { API, createDeviceProof, RUNNER_ID_HEADER, RUNNER_LEASE_HEADER, RUNNER_PROOF_HEADER } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { registerRunnerNode, runRunnerDaemon } from '../../../packages/runner/src/daemon.ts'

export function registerReviewRc14RunnerTests() {
  test('Review rc.14 runner regression (15): disabled runner returns 403 runner_disabled, backs off without exiting, drains in-flight runs, while revoked exits', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-runner-'))
    const secret = randomBytes(32).toString('hex')
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'runner.sqlite')}`
    const tenantId = `rc14-runner-${randomBytes(4).toString('hex')}`
    let db
    let app
    try {
      db = await openDb(dbUrl)
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: secret,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'art'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'rel'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'pack'),
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base

      const admin = await app.store.createUser({ name: 'runner-admin', role: 'admin' })
      const svc = await app.store.createServiceAccount({ name: 'runner-svc', ownerUserId: admin.id })
      const prof = await app.store.createProfile({
        name: 'rc14-runner-prof',
        spec: {
          models: {
            providers: { gw: { api: 'openai-completions', baseURL: 'http://127.0.0.1/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] } },
            default: { provider: 'gw', model: 'm1' },
          },
        },
      }, admin.id)
      await app.store.bind({ profileId: prof.id, targetType: 'user', targetId: svc.id }, admin.id)
      const job = await app.automationStore.saveJob(undefined, {
        name: 'drain-job',
        ownerUserId: svc.id,
        prompt: 'finish cleanly',
        scheduleKind: 'daily',
        scheduleExpr: '12:00',
        timeZone: 'UTC',
      }, admin.id, admin)
      const tok = await app.automationStore.createRunnerToken({ name: 'rc14', createdBy: admin.id })
      const stateFile = join(work, 'runner-state.enc.json')
      const masterKey = randomBytes(32)
      const reg = await registerRunnerNode({ stateFile, masterKey, serverUrl: base, token: tok.token, name: 'rc14-daemon' })

      // Lease a run while active, then disable the runner: poll must return 403 runner_disabled,
      // while in-flight heartbeat and complete must still succeed.
      const run = await app.automationStore.enqueueRunForJob(job, 'manual', admin.id)
      const runnerRow = await app.automationStore.getRunner(reg.runnerId)
      const leased = await app.automationStore.pollNextRun(runnerRow)
      assert.equal(leased?.runId, run.id)

      await app.automationStore.updateRunnerStatus(reg.runnerId, 'disabled', admin.id)

      const { readSealedState } = await import('../../../packages/runner/src/seal.ts')
      const state = readSealedState(stateFile, masterKey)

      const signedPost = async (path, bodyObj, leaseToken) => {
        const bodyText = JSON.stringify(bodyObj)
        const proof = createDeviceProof(createPrivateKey(state.privateKeyPem), 'POST', path, Date.now(), bodyText)
        const res = await fetch(base + path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RUNNER_ID_HEADER]: reg.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            ...(leaseToken ? { [RUNNER_LEASE_HEADER]: leaseToken } : {}),
          },
          body: bodyText,
        })
        return { status: res.status, json: await res.json().catch(() => ({})) }
      }

      const pollWhileDisabled = await signedPost(API.runnerPoll, { availableSlots: 1 })
      assert.equal(pollWhileDisabled.status, 403)
      assert.equal(pollWhileDisabled.json?.error, 'runner_disabled', 'Issue 15: disabled runner poll must return 403 runner_disabled')

      const hbWhileDisabled = await signedPost(`${API.runnerRuns}/${encodeURIComponent(run.id)}/heartbeat`, { status: 'running' }, leased.leaseToken)
      assert.equal(hbWhileDisabled.status, 200, 'Issue 15: in-flight run heartbeat must succeed while runner is disabled')
      const compWhileDisabled = await signedPost(
        `${API.runnerRuns}/${encodeURIComponent(run.id)}/complete`,
        { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false },
        leased.leaseToken,
      )
      assert.equal(compWhileDisabled.status, 200, 'Issue 15: in-flight run completion must succeed while runner is disabled')

      // Daemon loop stays alive while disabled (does not throw runner_revoked) until signal aborts.
      let daemonErr = null
      const ac = new AbortController()
      const daemonPromise = runRunnerDaemon({ stateFile, masterKey, signal: ac.signal }).catch((err) => { daemonErr = err })
      await delay(350)
      ac.abort()
      await daemonPromise
      assert.equal(daemonErr, null, 'Issue 15: disabled daemon must back off instead of throwing fatal exit error')

      // Re-enabling allows polling again without restarting/re-registering.
      await app.automationStore.updateRunnerStatus(reg.runnerId, 'active', admin.id)
      const resumed = await runRunnerDaemon({ stateFile, masterKey, once: true })
      assert.deepEqual(resumed, [])

      // Revoking still throws fatal 401 runner_revoked.
      await app.automationStore.updateRunnerStatus(reg.runnerId, 'revoked', admin.id)
      await assert.rejects(
        () => runRunnerDaemon({ stateFile, masterKey, signal: AbortSignal.timeout(2_000) }),
        (err) => err?.status === 401 && err?.code === 'runner_revoked',
        'Issue 15: revoked runner must still exit with 401 runner_revoked',
      )

      console.log('✓ Review rc.14 runner regression (15) verified')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
