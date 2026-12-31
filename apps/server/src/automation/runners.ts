import {
  RUNNER_TOKEN_PREFIX,
  verifyDeviceProof,
  type QueueDiagnostic,
} from '@dsmatrix/protocol'
import { appendAuditInTransaction } from '../audit.ts'
import { newId, randomToken, sha256 } from '../crypto.ts'
import { retryTransaction } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import type { AutomationSharedOps } from './shared.ts'
import {
  DEVICE_ONLINE_WINDOW_MS,
  MAX_RUNNER_CONCURRENCY,
  RUNNER_LAST_SEEN_THROTTLE_MS,
  isRunnerOnline,
  normalizeLabels,
  parseEd25519Spki,
  parseJsonStringArray,
  type AutomationBaseContext,
  type RunnerRow,
  type RunnerTokenRow,
  type TaskRunRow,
} from './types.ts'

export function createAutomationRunnerOps(base: AutomationBaseContext, shared: AutomationSharedOps) {
  const { db, tenantId, store, approvalStore } = base
  const { emitRunTerminal, getRun, revokeRunCredentials } = shared

  async function listRunnerTokens(): Promise<Array<Omit<RunnerTokenRow, 'token_hash'>>> {
    const rows = await db.all<RunnerTokenRow>(
      'SELECT * FROM runner_tokens WHERE tenant_id = $1 ORDER BY created_at DESC',
      [tenantId],
    )
    return rows.map(({ token_hash: _omit, ...rest }) => rest)
  }

  async function createRunnerToken(input: {
    name: string
    departmentId?: string | null
    labels?: unknown
    maxUses?: number | null
    expiresAt?: number | null
    createdBy: string
  }): Promise<{ token: string; record: Omit<RunnerTokenRow, 'token_hash'> }> {
    const name = input.name.trim()
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_name', 'token name must be 1-120 characters')
    const departmentId = input.departmentId !== undefined && input.departmentId !== null && input.departmentId !== ''
      ? input.departmentId
      : null
    if (departmentId !== null) {
      const dep = await db.get<{ id: string }>('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, departmentId])
      if (dep === undefined) throw new HttpError(404, 'department_not_found')
    }
    const labels = normalizeLabels(input.labels)
    let maxUses: number | null = null
    if (input.maxUses !== undefined && input.maxUses !== null) {
      if (!Number.isSafeInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 1000) {
        throw new HttpError(400, 'invalid_max_uses', 'maxUses must be 1-1000')
      }
      maxUses = input.maxUses
    }
    const expiresAt = input.expiresAt !== undefined && input.expiresAt !== null && Number.isFinite(input.expiresAt)
      ? Math.floor(input.expiresAt)
      : null
    const id = newId('rtok')
    const token = RUNNER_TOKEN_PREFIX + randomToken(32)
    const tokenHash = sha256(token)
    const now = Date.now()
    await db.run(
      `INSERT INTO runner_tokens (id, tenant_id, department_id, name, token_hash, labels_json, max_uses, used_count, expires_at, created_by, created_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, NULL)`,
      [id, tenantId, departmentId, name, tokenHash, JSON.stringify(labels), maxUses, expiresAt, input.createdBy, now],
    )
    return {
      token,
      record: {
        id,
        tenant_id: tenantId,
        department_id: departmentId,
        name,
        labels_json: JSON.stringify(labels),
        max_uses: maxUses,
        used_count: 0,
        expires_at: expiresAt,
        created_by: input.createdBy,
        created_at: now,
        revoked_at: null,
      },
    }
  }

  async function revokeRunnerToken(id: string): Promise<void> {
    const changed = await db.run(
      'UPDATE runner_tokens SET revoked_at = $1 WHERE tenant_id = $2 AND id = $3 AND revoked_at IS NULL',
      [Date.now(), tenantId, id],
    )
    if (changed === 0) {
      const exists = await db.get<{ id: string }>('SELECT id FROM runner_tokens WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (exists === undefined) throw new HttpError(404, 'runner_token_not_found')
    }
  }

  async function listRunners(): Promise<RunnerRow[]> {
    return db.all<RunnerRow>('SELECT * FROM runners WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
  }

  async function getRunner(id: string): Promise<RunnerRow | undefined> {
    return db.get<RunnerRow>('SELECT * FROM runners WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function registerRunner(input: {
    token: string
    name: string
    publicKey: string
    labels?: unknown
    maxConcurrency?: number
    version?: string
  }): Promise<RunnerRow> {
    if (!input.token.startsWith(RUNNER_TOKEN_PREFIX)) {
      throw new HttpError(401, 'runner_token_invalid', 'invalid runner registration token')
    }
    const name = input.name.trim()
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_name', 'runner name must be 1-120 characters')
    const { canonicalBase64 } = parseEd25519Spki(input.publicKey)
    const requestedLabels = normalizeLabels(input.labels)
    const maxConcurrency = input.maxConcurrency === undefined
      ? 1
      : Math.max(1, Math.min(MAX_RUNNER_CONCURRENCY, Math.floor(input.maxConcurrency)))
    const version = typeof input.version === 'string' && input.version.trim() !== '' ? input.version.trim().slice(0, 64) : null
    const tokenHash = sha256(input.token)
    const now = Date.now()

    const runnerId = await retryTransaction(db, async (tx) => {
      const tok = await tx.get<RunnerTokenRow>(
        'SELECT * FROM runner_tokens WHERE tenant_id = $1 AND token_hash = $2',
        [tenantId, tokenHash],
      )
      if (tok === undefined || tok.revoked_at !== null) {
        throw new HttpError(401, 'runner_token_invalid', 'invalid or revoked runner token')
      }
      if (tok.expires_at !== null && Number(tok.expires_at) <= now) {
        throw new HttpError(401, 'runner_token_expired', 'runner registration token expired')
      }
      if (tok.max_uses !== null && Number(tok.used_count) >= Number(tok.max_uses)) {
        throw new HttpError(401, 'runner_token_exhausted', 'runner registration token usage limit reached')
      }
      const updated = tok.max_uses !== null
        ? await tx.run(
            'UPDATE runner_tokens SET used_count = used_count + 1 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL AND used_count < $3',
            [tenantId, tok.id, tok.max_uses],
          )
        : await tx.run(
            'UPDATE runner_tokens SET used_count = used_count + 1 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL',
            [tenantId, tok.id],
          )
      if (updated !== 1) throw new HttpError(401, 'runner_token_exhausted', 'runner registration token usage limit reached')
      const tokenLabels = parseJsonStringArray(tok.labels_json) ?? []
      if (tokenLabels.length > 0 && requestedLabels.some(label => !tokenLabels.includes(label))) {
        throw new HttpError(403, 'runner_labels_not_allowed', 'requested runner labels must be a subset of token labels')
      }
      if (tok.department_id !== null && tok.department_id !== '') {
        const dept = await tx.get<{ id: string }>(
          'SELECT id FROM departments WHERE tenant_id = $1 AND id = $2',
          [tenantId, tok.department_id],
        )
        if (dept === undefined) {
          throw new HttpError(400, 'runner_token_department_missing', 'runner registration token references a deleted department')
        }
      }
      const mergedLabels = tokenLabels.length > 0
        ? (requestedLabels.length > 0 ? requestedLabels : tokenLabels)
        : requestedLabels
      const id = newId('runr')
      await tx.run(
        `INSERT INTO runners (id, tenant_id, department_id, name, public_key, labels_json, max_concurrency, status, version, last_seen_at, created_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, $9, NULL)`,
        [id, tenantId, tok.department_id, name, canonicalBase64, JSON.stringify(mergedLabels), maxConcurrency, version, now],
      )
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'system',
        action: 'runner.registered',
        target: id,
        detail: { name, departmentId: tok.department_id ?? undefined, tokenId: tok.id },
      })
      return id
    }, { isolation: 'read_committed' })

    return (await getRunner(runnerId)) as RunnerRow
  }

  async function authenticateRunnerProof(
    runnerId: string | undefined,
    proof: string | undefined,
    method: string,
    pathWithQuery: string,
    body: string,
    now = Date.now(),
    options?: { allowDisabled?: boolean },
  ): Promise<RunnerRow> {
    if (runnerId === undefined || runnerId === '' || proof === undefined || proof === '') {
      throw new HttpError(401, 'unauthorized', 'runner identity and proof headers required')
    }
    const runner = await getRunner(runnerId)
    if (runner === undefined || runner.status === 'revoked') {
      throw new HttpError(401, 'runner_revoked', 'runner is revoked')
    }
    if (runner.status === 'disabled' && options?.allowDisabled !== true) {
      throw new HttpError(403, 'runner_disabled', 'runner is disabled')
    }
    if (runner.status !== 'active' && !(runner.status === 'disabled' && options?.allowDisabled === true)) {
      throw new HttpError(401, 'runner_revoked', 'runner is not active')
    }
    const { key } = parseEd25519Spki(runner.public_key)
    const checked = verifyDeviceProof(key, proof, method, pathWithQuery, now, body)
    if (!checked.ok) {
      if (checked.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'runner clock skew exceeds allowed window', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_proof', 'invalid runner request proof')
    }
    const proofHash = sha256('runner:' + runnerId + ':' + proof)
    const inserted = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [tenantId, proofHash, now + 10 * 60 * 1000],
    )
    if (inserted === 0) {
      throw new HttpError(401, 'proof_replayed', 'runner request proof already used')
    }
    if (runner.last_seen_at === null || now - Number(runner.last_seen_at) >= RUNNER_LAST_SEEN_THROTTLE_MS) {
      await db.run('UPDATE runners SET last_seen_at = $1 WHERE tenant_id = $2 AND id = $3', [now, tenantId, runnerId])
    }
    return runner
  }

  async function updateRunnerStatus(id: string, status: 'active' | 'disabled' | 'revoked', actorId: string): Promise<RunnerRow> {
    const existing = await getRunner(id)
    if (existing === undefined) throw new HttpError(404, 'runner_not_found')
    if (existing.status === 'revoked' && status !== 'revoked') {
      throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be reactivated')
    }
    const now = Date.now()
    await db.run(
      'UPDATE runners SET status = $1, revoked_at = $2 WHERE tenant_id = $3 AND id = $4',
      [status, status === 'revoked' ? now : null, tenantId, id],
    )
    if (status === 'revoked') {
      const activeRuns = await db.all<TaskRunRow>(
        "SELECT * FROM task_runs WHERE tenant_id = $1 AND runner_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
        [tenantId, id],
      )
      for (const run of activeRuns) {
        await revokeRunCredentials(run.id, run.gateway_key_sealed)
        const updated = await db.run(
          "UPDATE task_runs SET status = 'cancelled', cancelled = 1, error_summary = 'runner_revoked', lease_token = NULL, lease_expires_at = NULL, finished_at = $1 WHERE tenant_id = $2 AND id = $3 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
          [now, tenantId, run.id],
        )
        if (updated === 1) {
          if (approvalStore !== undefined) {
            await approvalStore.cancelPendingApprovalsForRun(run.id, 'runner_revoked', now)
          }
          if (run.job_id !== null) {
            await shared.updateJobLastRunStatus(db, run.job_id, run, 'cancelled', now)
          }
          emitRunTerminal(await getRun(run.id))
        }
      }
    }
    await store.audit({
      actorType: 'admin',
      actorId,
      action: status === 'revoked' ? 'runner.revoked' : 'runner.updated',
      target: id,
      detail: { status },
    })
    return (await getRunner(id)) as RunnerRow
  }

  async function updateRunnerDepartment(id: string, departmentId: string | null, actorId: string): Promise<RunnerRow> {
    await retryTransaction(db, async (tx) => {
      const existing = await tx.get<RunnerRow>(
        'SELECT * FROM runners WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      )
      if (existing === undefined) throw new HttpError(404, 'runner_not_found')
      if (existing.status === 'revoked') {
        throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be reassigned')
      }
      if (departmentId !== null) {
        const dept = await tx.get<{ id: string }>(
          'SELECT id FROM departments WHERE tenant_id = $1 AND id = $2',
          [tenantId, departmentId],
        )
        if (dept === undefined) {
          throw new HttpError(404, 'department_not_found', 'target department does not exist')
        }
      }
      const updated = await tx.run(
        "UPDATE runners SET department_id = $1 WHERE tenant_id = $2 AND id = $3 AND status <> 'revoked'",
        [departmentId, tenantId, id],
      )
      if (updated !== 1) {
        const latest = await tx.get<{ status: string }>(
          'SELECT status FROM runners WHERE tenant_id = $1 AND id = $2',
          [tenantId, id],
        )
        if (latest === undefined) throw new HttpError(404, 'runner_not_found')
        throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be reassigned')
      }
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'admin',
        actorId,
        action: 'runner.department_updated',
        target: id,
        detail: {
          previousDepartmentId: existing.department_id,
          departmentId,
        },
      })
    }, { isolation: 'read_committed' })
    return (await getRunner(id)) as RunnerRow
  }

  async function updateRunnerDepartmentAndStatus(
    id: string,
    departmentId: string | null,
    status: 'active' | 'disabled',
    actorId: string,
  ): Promise<RunnerRow> {
    await retryTransaction(db, async (tx) => {
      const existing = await tx.get<RunnerRow>(
        'SELECT * FROM runners WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      )
      if (existing === undefined) throw new HttpError(404, 'runner_not_found')
      if (existing.status === 'revoked') {
        throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be modified')
      }
      if (departmentId !== null) {
        const dept = await tx.get<{ id: string }>(
          'SELECT id FROM departments WHERE tenant_id = $1 AND id = $2',
          [tenantId, departmentId],
        )
        if (dept === undefined) {
          throw new HttpError(404, 'department_not_found', 'target department does not exist')
        }
      }
      const updated = await tx.run(
        "UPDATE runners SET department_id = $1, status = $2, revoked_at = NULL WHERE tenant_id = $3 AND id = $4 AND status <> 'revoked'",
        [departmentId, status, tenantId, id],
      )
      if (updated !== 1) {
        const latest = await tx.get<{ status: string }>(
          'SELECT status FROM runners WHERE tenant_id = $1 AND id = $2',
          [tenantId, id],
        )
        if (latest === undefined) throw new HttpError(404, 'runner_not_found')
        throw new HttpError(400, 'runner_already_revoked', 'revoked runners cannot be modified')
      }
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'admin',
        actorId,
        action: 'runner.department_updated',
        target: id,
        detail: {
          previousDepartmentId: existing.department_id,
          departmentId,
        },
      })
      await appendAuditInTransaction(tx, tenantId, {
        actorType: 'admin',
        actorId,
        action: 'runner.updated',
        target: id,
        detail: { status },
      })
    }, { isolation: 'read_committed' })
    return (await getRunner(id)) as RunnerRow
  }

  async function listActiveRunCountsByRunner(): Promise<Map<string, number>> {
    const rows = await db.all<{ runner_id: string; n: number }>(
      `SELECT runner_id, COUNT(*) AS n
       FROM task_runs
       WHERE tenant_id = $1 AND runner_id IS NOT NULL
         AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
       GROUP BY runner_id`,
      [tenantId],
    )
    return new Map(rows.map((r) => [r.runner_id, Number(r.n ?? 0)]))
  }

  function buildDepartmentSubtreeMatcher(deptRows: ReadonlyArray<{ id: string; parent_id: string | null }>) {
    const parentById = new Map(deptRows.map((d) => [d.id, d.parent_id]))
    return (userDeptId: string | null, runnerDeptId: string | null): boolean => {
      if (runnerDeptId === null || runnerDeptId === '') return true
      if (!parentById.has(runnerDeptId)) return false
      if (userDeptId === null || userDeptId === '' || !parentById.has(userDeptId)) return false
      const seen = new Set<string>()
      let cur: string | null = userDeptId
      while (cur !== null && !seen.has(cur)) {
        if (cur === runnerDeptId) return true
        seen.add(cur)
        cur = parentById.get(cur) ?? null
      }
      return false
    }
  }

  function evaluateRunnerDispatchSync(input: {
    runners: readonly RunnerRow[]
    activeByRunner: ReadonlyMap<string, number>
    inDept: (userDeptId: string | null, runnerDeptId: string | null) => boolean
    ownerDeptId: string | null
    ownerStatus: string
    requiredLabels: readonly string[]
    jobActiveCount: number
    jobMaxConcurrency: number
    now: number
  }): QueueDiagnostic {
    const nonRevokedRunners = input.runners.filter((r) => r.status !== 'revoked')
    const onlineRunners = nonRevokedRunners.filter((r) => isRunnerOnline(r, input.now))
    const base = {
      totalOnlineRunners: onlineRunners.length,
      totalRegisteredRunners: nonRevokedRunners.length,
    }
    if (input.ownerStatus !== 'active') {
      return { code: 'service_account_disabled', matchedOnlineRunners: 0, ...base }
    }
    if (nonRevokedRunners.length === 0) {
      return { code: 'no_registered_runners', matchedOnlineRunners: 0, ...base }
    }
    if (onlineRunners.length === 0) {
      return { code: 'no_online_runners', matchedOnlineRunners: 0, ...base }
    }
    const deptMatched = onlineRunners.filter((r) => input.inDept(input.ownerDeptId, r.department_id))
    if (deptMatched.length === 0) {
      return { code: 'no_matching_department_runner', matchedOnlineRunners: 0, ...base }
    }
    const required = input.requiredLabels.map((l) => l.trim().toLowerCase()).filter(Boolean)
    const labelMatched = deptMatched.filter((r) => {
      const labels = new Set((parseJsonStringArray(r.labels_json) ?? []).map((s) => s.toLowerCase()))
      return required.every((req) => labels.has(req))
    })
    if (labelMatched.length === 0) {
      const availableLabels = new Set<string>()
      for (const r of deptMatched) {
        for (const lb of parseJsonStringArray(r.labels_json) ?? []) availableLabels.add(lb.toLowerCase())
      }
      const missingLabels = required.filter((req) => !availableLabels.has(req))
      return {
        code: 'no_matching_label_runner',
        matchedOnlineRunners: 0,
        ...base,
        ...(missingLabels.length > 0 ? { missingLabels } : { missingLabels: required }),
      }
    }
    if (input.jobMaxConcurrency > 0 && input.jobActiveCount >= input.jobMaxConcurrency) {
      return { code: 'job_concurrency_full', matchedOnlineRunners: labelMatched.length, ...base }
    }
    const hasFreeSlot = labelMatched.some((r) => (input.activeByRunner.get(r.id) ?? 0) < Number(r.max_concurrency))
    if (!hasFreeSlot) {
      return { code: 'runner_capacity_full', matchedOnlineRunners: labelMatched.length, ...base }
    }
    return { code: 'ready', matchedOnlineRunners: labelMatched.length, ...base }
  }

  async function diagnoseRunnerDispatch(input: {
    ownerDeptId: string | null
    ownerStatus?: string
    requiredLabels: readonly string[]
    jobId?: string | null
    jobMaxConcurrency?: number
    now?: number
  }): Promise<QueueDiagnostic> {
    const now = input.now ?? Date.now()
    const [runners, activeByRunner, deptRows, jobActiveRow] = await Promise.all([
      listRunners(),
      listActiveRunCountsByRunner(),
      db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId]),
      input.jobId !== undefined && input.jobId !== null && input.jobId !== ''
        ? db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id = $2 AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')",
            [tenantId, input.jobId],
          )
        : Promise.resolve(undefined),
    ])
    const inDept = buildDepartmentSubtreeMatcher(deptRows)
    return evaluateRunnerDispatchSync({
      runners,
      activeByRunner,
      inDept,
      ownerDeptId: input.ownerDeptId,
      ownerStatus: input.ownerStatus ?? 'active',
      requiredLabels: input.requiredLabels,
      jobActiveCount: Number(jobActiveRow?.n ?? 0),
      jobMaxConcurrency: input.jobMaxConcurrency ?? 0,
      now,
    })
  }

  async function diagnoseQueuedRuns(runs: readonly TaskRunRow[], now = Date.now()): Promise<Map<string, QueueDiagnostic>> {
    const queued = runs.filter((r) => r.status === 'queued' && r.cancelled === 0)
    const out = new Map<string, QueueDiagnostic>()
    if (queued.length === 0) return out

    const workspaceIds = [...new Set(queued.map((r) => r.target_workspace_id).filter((id): id is string => id !== null && id !== ''))]
    const wsRows = workspaceIds.length > 0
      ? await db.all<{ id: string; status: string; device_id: string | null; pending_workspace_kind: string | null }>(
          `SELECT id, status, device_id, pending_workspace_kind FROM web_workspaces WHERE tenant_id = $1 AND id IN (${workspaceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
          [tenantId, ...workspaceIds],
        )
      : []
    const workspaceById = new Map(wsRows.map((w) => [w.id, w]))

    const deviceIds = [
      ...new Set([
        ...queued.map((r) => r.device_id).filter((id): id is string => id !== null && id !== ''),
        ...wsRows.map((w) => w.device_id).filter((id): id is string => id !== null && id !== ''),
      ]),
    ]
    const headlessRuns = queued.filter((r) => r.device_id === null && r.target_workspace_id === null)
    const userIds = [...new Set(headlessRuns.map((r) => r.user_id))]
    const jobIds = [...new Set(headlessRuns.map((r) => r.job_id).filter((id): id is string => id !== null && id !== ''))]

    const [runners, activeByRunner, deptRows, users, jobRows, jobActiveRows, deviceRows] = await Promise.all([
      headlessRuns.length > 0 ? listRunners() : Promise.resolve([] as RunnerRow[]),
      headlessRuns.length > 0 ? listActiveRunCountsByRunner() : Promise.resolve(new Map<string, number>()),
      headlessRuns.length > 0
        ? db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId])
        : Promise.resolve([] as Array<{ id: string; parent_id: string | null }>),
      userIds.length > 0 ? store.usersByIds(userIds) : Promise.resolve([] as User[]),
      jobIds.length > 0
        ? db.all<{ id: string; max_concurrency: number }>(
            `SELECT id, max_concurrency FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${jobIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [tenantId, ...jobIds],
          )
        : Promise.resolve([] as Array<{ id: string; max_concurrency: number }>),
      jobIds.length > 0
        ? db.all<{ job_id: string; n: number }>(
            `SELECT job_id, COUNT(*) AS n FROM task_runs WHERE tenant_id = $1 AND job_id IN (${jobIds.map((_, i) => '$' + String(i + 2)).join(', ')}) AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover') GROUP BY job_id`,
            [tenantId, ...jobIds],
          )
        : Promise.resolve([] as Array<{ job_id: string; n: number }>),
      deviceIds.length > 0
        ? db.all<{ id: string; status: string; last_seen_at: number | null }>(
            `SELECT id, status, last_seen_at FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [tenantId, ...deviceIds],
          )
        : Promise.resolve([] as Array<{ id: string; status: string; last_seen_at: number | null }>),
    ])

    const inDept = buildDepartmentSubtreeMatcher(deptRows)
    const userById = new Map(users.map((u) => [u.id, u]))
    const jobMaxById = new Map(jobRows.map((j) => [j.id, Number(j.max_concurrency ?? 1)]))
    const jobActiveById = new Map(jobActiveRows.map((j) => [j.job_id, Number(j.n ?? 0)]))
    const deviceById = new Map(deviceRows.map((d) => [d.id, d]))

    for (const run of queued) {
      let effectiveDeviceId: string | null = run.device_id
      const targetWsId = run.target_workspace_id
      if (targetWsId !== null && targetWsId !== undefined && targetWsId !== '') {
        const ws = workspaceById.get(targetWsId)
        if (ws === undefined || ws.status !== 'running' || ws.device_id === null || ws.pending_workspace_kind !== null) {
          out.set(run.id, {
            code: 'workspace_starting',
            matchedOnlineRunners: 0,
            totalOnlineRunners: 0,
            totalRegisteredRunners: 0,
          })
          continue
        }
        effectiveDeviceId = effectiveDeviceId ?? ws.device_id
      }
      if (effectiveDeviceId !== null && effectiveDeviceId !== '') {
        const dev = deviceById.get(effectiveDeviceId)
        const devOnline = dev !== undefined
          && dev.status === 'active'
          && dev.last_seen_at !== null
          && (now - Number(dev.last_seen_at)) <= DEVICE_ONLINE_WINDOW_MS
        out.set(run.id, {
          code: devOnline ? 'waiting_device_slot' : 'target_device_offline',
          matchedOnlineRunners: 0,
          totalOnlineRunners: 0,
          totalRegisteredRunners: 0,
        })
        continue
      }
      const owner = userById.get(run.user_id)
      const requiredLabels = parseJsonStringArray(run.required_labels_json) ?? []
      out.set(run.id, evaluateRunnerDispatchSync({
        runners,
        activeByRunner,
        inDept,
        ownerDeptId: owner?.department_id ?? null,
        ownerStatus: owner?.status ?? 'disabled',
        requiredLabels,
        jobActiveCount: run.job_id !== null ? (jobActiveById.get(run.job_id) ?? 0) : 0,
        jobMaxConcurrency: run.job_id !== null ? (jobMaxById.get(run.job_id) ?? 1) : 0,
        now,
      }))
    }
    return out
  }

  return {
    listRunnerTokens,
    createRunnerToken,
    revokeRunnerToken,
    listRunners,
    getRunner,
    registerRunner,
    authenticateRunnerProof,
    updateRunnerStatus,
    updateRunnerDepartment,
    updateRunnerDepartmentAndStatus,
    listActiveRunCountsByRunner,
    diagnoseRunnerDispatch,
    diagnoseQueuedRuns,
  }
}

export type AutomationRunnerOps = ReturnType<typeof createAutomationRunnerOps>
