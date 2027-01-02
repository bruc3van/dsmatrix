import { runBounded } from './app-helpers.ts'
import { runAutomationRetention } from './artifacts.ts'
import type { Auth } from './auth.ts'
import type { AutomationStore } from './automation-store.ts'
import type { createBrowserGateway } from './browser-gateway.ts'
import type { ClientReleaseStore } from './client-releases.ts'
import type { Composer } from './compose.ts'
import { DEFAULT_VD_IDLE_DEMOTE_MINUTES, type ServerConfig } from './config.ts'
import { type createRevisionNotifier, type Db, leaderLockId } from './db.ts'
import type { ImStore } from './im/index.ts'
import type { createKnowledgeStore } from './knowledge-store.ts'
import type { Market } from './market.ts'
import { startRetention } from './retention.ts'
import type { RuntimePackStore } from './runtime-packs.ts'
import { startAutomationScheduler } from './scheduler.ts'
import type { Store } from './store.ts'
import type { WebProxy } from './web-proxy.ts'
import { resolveWorkspaceTierSpec, type WebWorkspaceRow, type WebWorkspaceStore } from './web-workspace-store.ts'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import type { WebWorkspaceKind } from '@dsmatrix/protocol'

export interface WorkspaceLifecycleDeps {
  readonly db: Db
  readonly config: ServerConfig
  readonly store: Store
  readonly auth: Auth
  readonly market: Market
  readonly knowledgeStore: ReturnType<typeof createKnowledgeStore>
  readonly automationStore: AutomationStore
  readonly imStore: ImStore
  readonly webWorkspaceStore: WebWorkspaceStore
  readonly webProxy: WebProxy
  readonly orchestratorClient: OrchestratorClient | undefined
  readonly browserGateway: ReturnType<typeof createBrowserGateway>
  readonly composer: Composer
  readonly clientReleases: ClientReleaseStore
  readonly runtimePacks: RuntimePackStore
  readonly revisionNotifier: ReturnType<typeof createRevisionNotifier>
}

export function createWorkspaceLifecycle(deps: WorkspaceLifecycleDeps) {
  const {
    db, config, store, auth, market, knowledgeStore, automationStore,
    imStore, webWorkspaceStore, webProxy, orchestratorClient,
    browserGateway, composer, clientReleases, runtimePacks,
    revisionNotifier,
  } = deps

  const escalationFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlightEscalations = new Map<string, Promise<void>>()

  const clearEscalationTimer = (workspaceId: string): void => {
    const existing = escalationFallbackTimers.get(workspaceId)
    if (existing !== undefined) {
      clearTimeout(existing)
      escalationFallbackTimers.delete(workspaceId)
    }
  }

  const cancelPendingEscalationForWorkspace = async (workspaceId: string, reason: string, now = Date.now()): Promise<void> => {
    clearEscalationTimer(workspaceId)
    await webWorkspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null }, now).catch(() => undefined)
    const queuedEscalations = await db.all<{ id: string }>(
      `SELECT id FROM task_runs
       WHERE tenant_id = $1 AND target_workspace_id = $2 AND trigger_kind = 'escalation_resume' AND status = 'queued'`,
      [store.tenantId, workspaceId],
    )
    for (const row of queuedEscalations) {
      await automationStore.markQueuedRunFailed(row.id, 'workspace_escalation_cancelled', reason, now).catch(() => undefined)
    }
  }

  const executeEscalationSwap = (workspaceId: string, resumeRunId: string): Promise<void> => {
    clearEscalationTimer(workspaceId)
    const existing = inFlightEscalations.get(workspaceId)
    if (existing !== undefined) return existing
    const task = (async () => {
      const runSwap = async (): Promise<void> => {
        const ws = await webWorkspaceStore.getWorkspace(workspaceId)
        if (
          ws === undefined
          || ws.pending_workspace_kind !== 'virtual_desktop'
          || Number(ws.kind_locked_by_admin ?? 0) === 1
        ) {
          return
        }
        const resumeRun = await automationStore.getRun(resumeRunId)
        if (
          resumeRun === undefined
          || resumeRun.trigger_kind !== 'escalation_resume'
          || resumeRun.status !== 'queued'
          || resumeRun.cancelled === 1
        ) {
          await webWorkspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null }).catch(() => undefined)
          return
        }
        const previousKind: WebWorkspaceKind = ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
        const previousTierSpec = resolveWorkspaceTierSpec(config, previousKind)
        try {
          const escalated = await webProxy.escalateWorkspaceInPlace(workspaceId, 'virtual_desktop')
          if (escalated !== undefined) {
            await store.audit({
              actorType: 'system',
              actorId: ws.user_id,
              action: 'workspace.escalated',
              target: workspaceId,
              detail: { targetKind: 'virtual_desktop', resumeRunId },
            }).catch(() => undefined)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[escalation] workspace swap failed:', workspaceId, message)
          await webWorkspaceStore.updateWorkspace(workspaceId, {
            status: 'error',
            workspaceKind: previousKind,
            memoryLimitBytes: previousTierSpec.memoryLimitBytes,
            pendingWorkspaceKind: null,
            lastGuiActiveAt: null,
            internalEndpoint: null,
            vncInternalEndpoint: null,
            expectedStatus: 'starting',
          }).catch(() => undefined)
          await automationStore.markQueuedRunFailed(
            resumeRunId,
            'workspace_escalation_failed',
            `Virtual desktop escalation failed: ${message}`,
          ).catch(() => undefined)
          await store.audit({
            actorType: 'system',
            actorId: ws.user_id,
            action: 'workspace.escalation_failed',
            target: workspaceId,
            detail: { resumeRunId, reason: message.slice(0, 500) },
          }).catch(() => undefined)
        }
      }
      if (db.withBlockingLock !== undefined) {
        await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${workspaceId}`), runSwap)
      } else {
        await runSwap()
      }
    })().finally(() => {
      if (inFlightEscalations.get(workspaceId) === task) {
        inFlightEscalations.delete(workspaceId)
      }
    })
    inFlightEscalations.set(workspaceId, task)
    return task
  }

  const deleteWorkspaceCompletely = async (
    ws: WebWorkspaceRow,
    opts: { removeVolume: boolean; reason: string; actorType: 'admin' | 'system'; actorId?: string; now?: number },
  ): Promise<void> => {
    const now = opts.now ?? Date.now()
    await cancelPendingEscalationForWorkspace(ws.id, opts.reason, now)
    await automationStore.cancelRunsForWorkspaceOrDevice({
      workspaceId: ws.id,
      ...(ws.device_id !== null ? { deviceId: ws.device_id } : {}),
      reason: opts.reason,
      now,
    })
    if (ws.device_id !== null) {
      const pendingDeviceApprovals = await db.all<{ id: string }>(
        "SELECT id FROM approval_requests WHERE tenant_id = $1 AND device_id = $2 AND status = 'pending'",
        [store.tenantId, ws.device_id],
      )
      const cancelJson = JSON.stringify({ action: 'cancel', note: opts.reason })
      for (const apr of pendingDeviceApprovals) {
        const changed = await db.run(
          "UPDATE approval_requests SET status = 'cancelled', decision_json = $1, decided_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'pending'",
          [cancelJson, now, store.tenantId, apr.id],
        )
        if (changed === 1) {
          webProxy.closeTakeoverVnc(apr.id)
          void revisionNotifier.notify(`apr_wake:${apr.id}`)
        }
      }
      await browserGateway.closeByDevice(ws.device_id).catch(() => undefined)
      const devRevoked = await db.run(
        "UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2 AND device_kind = 'web_managed' AND status = 'active'",
        [store.tenantId, ws.device_id],
      )
      if (devRevoked > 0) {
        await auth.revokeDeviceSessions(ws.device_id, 'device_revoked')
        await composer.revokeDeviceKey(ws.device_id)
        await knowledgeStore.revokeDeviceToken(ws.device_id)
        await market.revokeSkillDeviceToken(ws.device_id)
        void revisionNotifier.notify('device_revoked')
      }
    }
    if (!opts.removeVolume) {
      await webWorkspaceStore.markVolumeRetained({
        volumeRef: ws.volume_ref,
        workspaceId: ws.id,
        userId: ws.user_id,
        reason: opts.reason,
        actorId: opts.actorId ?? null,
        now,
      })
    }
    await webProxy.removeWorkspace(ws, opts.removeVolume)
    if (opts.removeVolume) {
      await webWorkspaceStore.clearVolumeGcState(ws.volume_ref).catch(() => undefined)
    }
    await store.audit({
      actorType: opts.actorType,
      ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
      action: 'workspace.removed',
      target: ws.id,
      detail: { userId: ws.user_id, removeVolume: opts.removeVolume, reason: opts.reason },
    }).catch(() => undefined)
  }

  const reconcileWorkspaceRuntimes = async (
    now = Date.now(),
    opts?: { graceMs?: number; staleStartingMs?: number },
  ): Promise<{ stoppedOrphans: number; syncedToSleeping: number; recoveredStarting: number; cleanedTerminal: number }> => {
    if (orchestratorClient === undefined) {
      return { stoppedOrphans: 0, syncedToSleeping: 0, recoveredStarting: 0, cleanedTerminal: 0 }
    }
    const graceMs = opts?.graceMs ?? 120_000
    const staleStartingMs = opts?.staleStartingMs ?? 180_000
    const runtimes = await orchestratorClient.list()
    const runtimeByWsId = new Map(runtimes.map((rt) => [rt.workspaceId, rt]))
    const allRows = await webWorkspaceStore.listAllWorkspacesForReconcile()
    const rowById = new Map(allRows.map((row) => [row.id, row]))

    let stoppedOrphans = 0
    let syncedToSleeping = 0
    let recoveredStarting = 0
    let cleanedTerminal = 0

    // Pass A: Reconcile live orchestrator runtimes against DB truth.
    await runBounded(runtimes, 4, async (rt) => {
      if (webProxy.hasInFlightOp(rt.workspaceId) || inFlightEscalations.has(rt.workspaceId)) return
      const row = rowById.get(rt.workspaceId)
      if (rt.terminal === true) {
        if (row === undefined && rt.tenantId !== store.tenantId) return
        try {
          await orchestratorClient.stop(rt.workspaceId)
        } catch (stopErr) {
          console.warn('[reconcile] failed to stop terminal runtime:', rt.workspaceId, stopErr)
          return
        }
        cleanedTerminal += 1
        if (row !== undefined && (row.status === 'running' || row.status === 'starting')) {
          await webWorkspaceStore.updateWorkspace(row.id, {
            status: 'sleeping',
            internalEndpoint: null,
            vncInternalEndpoint: null,
            stoppedAt: now,
            expectedStatus: row.status,
            requireNoPendingEscalation: true,
          }, now).catch(() => undefined)
        }
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_cleaned_terminal',
          target: rt.workspaceId,
          detail: { status: rt.status },
        }).catch(() => undefined)
        return
      }
      if (row === undefined) {
        // Multi-tenant isolation: only stop orphan runtimes explicitly belonging to this tenant.
        if (rt.tenantId !== store.tenantId) return
        const ageAnchor = rt.startedAt ?? rt.createdAt ?? 0
        if (ageAnchor <= 0) {
          console.warn('[reconcile] skipping orphan workspace stop without age anchor:', rt.workspaceId)
          return
        }
        if (now - ageAnchor < graceMs) return
        try {
          await orchestratorClient.stop(rt.workspaceId)
        } catch (stopErr) {
          console.warn('[reconcile] failed to stop orphan runtime:', rt.workspaceId, stopErr)
          return
        }
        stoppedOrphans += 1
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_stopped_orphan',
          target: rt.workspaceId,
          detail: { reason: 'missing_db_row', status: rt.status },
        }).catch(() => undefined)
        return
      }
      if (row.user_status !== 'active') {
        if (rt.status === 'running' || rt.status === 'starting') {
          try {
            await webProxy.sleepWorkspace(row)
          } catch (sleepErr) {
            console.warn('[reconcile] failed to sleep inactive-owner runtime:', row.id, sleepErr)
            return
          }
          stoppedOrphans += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_stopped_orphan',
            target: row.id,
            detail: { reason: 'owner_inactive' },
          }).catch(() => undefined)
        }
        return
      }
      if ((row.status === 'sleeping' || row.status === 'error') && (rt.status === 'running' || rt.status === 'starting')) {
        if (now - Number(row.updated_at) < graceMs) return
        const fresh = await webWorkspaceStore.getWorkspace(row.id)
        if (
          fresh === undefined
          || (fresh.status !== 'sleeping' && fresh.status !== 'error')
          || fresh.pending_workspace_kind !== null
          || webProxy.hasInFlightOp(fresh.id)
        ) {
          return
        }
        try {
          await webProxy.sleepWorkspace(fresh)
        } catch (sleepErr) {
          console.warn('[reconcile] failed to sleep drifted runtime:', fresh.id, sleepErr)
          return
        }
        stoppedOrphans += 1
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_stopped_orphan',
          target: fresh.id,
          detail: { reason: `db_status_${fresh.status}` },
        }).catch(() => undefined)
      }
    })

    // Pass B: Reconcile stale 'starting' and vanished 'running' DB rows.
    await runBounded(allRows, 4, async (row) => {
      if (webProxy.hasInFlightOp(row.id) || inFlightEscalations.has(row.id)) return
      if (row.status === 'starting' && now - Number(row.updated_at) >= staleStartingMs) {
        const rt = runtimeByWsId.get(row.id)
        const escalatingToVd = row.pending_workspace_kind === 'virtual_desktop'
        const vncReady = rt?.vncInternalEndpoint !== undefined && rt.vncInternalEndpoint !== ''
        if (
          rt !== undefined
          && rt.status === 'running'
          && rt.terminal !== true
          && rt.internalEndpoint !== undefined
          && rt.internalEndpoint !== ''
          && row.user_status === 'active'
          && (!escalatingToVd || vncReady)
        ) {
          const effectiveKind: WebWorkspaceKind = escalatingToVd
            ? 'virtual_desktop'
            : (row.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
          const isVd = effectiveKind === 'virtual_desktop'
          const updated = await webWorkspaceStore.updateWorkspace(row.id, {
            status: 'running',
            workspaceKind: effectiveKind,
            memoryLimitBytes: resolveWorkspaceTierSpec(config, effectiveKind).memoryLimitBytes,
            pendingWorkspaceKind: null,
            internalEndpoint: rt.internalEndpoint,
            vncInternalEndpoint: isVd ? (rt.vncInternalEndpoint ?? null) : null,
            startedAt: rt.startedAt ?? now,
            lastActiveAt: now,
            ...(isVd ? { lastGuiActiveAt: now } : {}),
            expectedStatus: 'starting',
          }, now)
          if (updated !== undefined) {
            recoveredStarting += 1
            await store.audit({
              actorType: 'system',
              action: 'workspace.reconcile_recovered_starting',
              target: row.id,
              detail: { outcome: 'recovered_running' },
            }).catch(() => undefined)
          }
          return
        }
        if (rt !== undefined) {
          await orchestratorClient.stop(row.id).catch(() => undefined)
        }
        if (row.pending_workspace_kind !== null) {
          await cancelPendingEscalationForWorkspace(row.id, 'workspace_starting_timeout', now)
        }
        const rollbackToWeb = escalatingToVd && Number(row.kind_locked_by_admin ?? 0) !== 1
        const marked = await webWorkspaceStore.updateWorkspace(row.id, {
          status: 'error',
          pendingWorkspaceKind: null,
          ...(rollbackToWeb ? { workspaceKind: 'web', memoryLimitBytes: resolveWorkspaceTierSpec(config, 'web').memoryLimitBytes, lastGuiActiveAt: null } : {}),
          internalEndpoint: null,
          vncInternalEndpoint: null,
          expectedStatus: 'starting',
        }, now)
        if (marked !== undefined) {
          recoveredStarting += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_recovered_starting',
            target: row.id,
            detail: { outcome: 'marked_error' },
          }).catch(() => undefined)
        }
        return
      }
      const rt = runtimeByWsId.get(row.id)
      const runtimeInactive = rt === undefined || rt.status === 'sleeping' || rt.status === 'error'
      if (row.status === 'running' && row.pending_workspace_kind === null && runtimeInactive) {
        const startedAnchor = Number(row.started_at ?? row.updated_at)
        if (now - startedAnchor < graceMs) return
        let confirmed: Awaited<ReturnType<typeof orchestratorClient.status>> | undefined
        try {
          confirmed = await orchestratorClient.status(row.id)
        } catch (_statusErr) {
          // Transient orchestrator status failure must not falsely flip a running workspace to sleeping.
          return
        }
        const confirmedAbsentOrStopped = confirmed === null
          || confirmed.status === 'sleeping'
          || confirmed.status === 'error'
        if (!confirmedAbsentOrStopped) return
        const updated = await webWorkspaceStore.updateWorkspace(row.id, {
          status: 'sleeping',
          internalEndpoint: null,
          vncInternalEndpoint: null,
          stoppedAt: now,
          expectedStatus: 'running',
          requireNoPendingEscalation: true,
        }, now)
        if (updated !== undefined) {
          syncedToSleeping += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_synced_sleeping',
            target: row.id,
            detail: { confirmedStatus: confirmed === null ? 'missing' : confirmed.status },
          }).catch(() => undefined)
        }
      }
    })

    return { stoppedOrphans, syncedToSleeping, recoveredStarting, cleanedTerminal }
  }

  const runWorkspaceRetention = async (
    now = Date.now(),
    opts?: { orphanVolumeGraceMs?: number },
  ): Promise<{ purgedOffboarded: number; purgedOrphanVolumes: number }> => {
    if (orchestratorClient === undefined) {
      return { purgedOffboarded: 0, purgedOrphanVolumes: 0 }
    }
    let purgedOffboarded = 0
    let purgedOrphanVolumes = 0

    if (config.retention.offboardedWorkspaceDays > 0) {
      const cutoff = now - config.retention.offboardedWorkspaceDays * 86_400_000
      const offboardedRows = await webWorkspaceStore.listOffboardedWorkspacesForPurge(cutoff)
      for (const ws of offboardedRows) {
        if (webProxy.hasInFlightOp(ws.id) || inFlightEscalations.has(ws.id)) continue
        try {
          await deleteWorkspaceCompletely(ws, {
            removeVolume: true,
            reason: 'offboarded_retention_purge',
            actorType: 'system',
            now,
          })
          purgedOffboarded += 1
        } catch (err) {
          console.warn('[retention] failed to purge offboarded workspace:', ws.id, err)
        }
      }
    }

    if (orchestratorClient.listVolumes !== undefined && orchestratorClient.removeVolume !== undefined) {
      const orphanVolumeGraceMs = opts?.orphanVolumeGraceMs ?? (24 * 60 * 60_000)
      let volumes: Awaited<ReturnType<NonNullable<typeof orchestratorClient.listVolumes>>> = []
      try {
        volumes = await orchestratorClient.listVolumes()
      } catch (err) {
        console.warn('[retention] failed to list orchestrator volumes:', err)
      }
      if (volumes.length > 0) {
        let liveRuntimes: Awaited<ReturnType<typeof orchestratorClient.list>>
        try {
          liveRuntimes = await orchestratorClient.list()
        } catch (listErr) {
          console.warn('[retention] aborting orphan volume GC because orchestrator list() failed:', listErr)
          return { purgedOffboarded, purgedOrphanVolumes }
        }
        const allRows = await webWorkspaceStore.listAllWorkspacesForReconcile()
        const gcStates = await webWorkspaceStore.listVolumeGcStates()
        const retainedVolumeRefs = new Set(gcStates.filter((s) => s.state === 'retained').map((s) => s.volume_ref))
        const orphanFirstSeenByRef = new Map(
          gcStates.filter((s) => s.state === 'orphan_observed').map((s) => [s.volume_ref, s.first_seen_at]),
        )
        const knownVolumeRefs = new Set(allRows.map((r) => r.volume_ref))
        const knownWorkspaceIds = new Set(allRows.map((r) => r.id))
        const activeWorkspaceIds = new Set(liveRuntimes.map((r) => r.workspaceId))
        const seenVolumeRefs = new Set<string>()
        for (const vol of volumes) {
          if (vol.tenantId !== store.tenantId) continue
          seenVolumeRefs.add(vol.volumeRef)
          if (retainedVolumeRefs.has(vol.volumeRef)) continue
          const referenced = knownVolumeRefs.has(vol.volumeRef)
            || (
              vol.workspaceId !== undefined
              && (knownWorkspaceIds.has(vol.workspaceId) || activeWorkspaceIds.has(vol.workspaceId) || webProxy.hasInFlightOp(vol.workspaceId))
            )
          if (referenced) {
            if (orphanFirstSeenByRef.has(vol.volumeRef)) {
              await webWorkspaceStore.clearVolumeGcState(vol.volumeRef).catch(() => undefined)
            }
            continue
          }
          const existingFirstSeen = orphanFirstSeenByRef.get(vol.volumeRef)
          if (existingFirstSeen === undefined) {
            await webWorkspaceStore.recordOrphanVolumeObservation({
              volumeRef: vol.volumeRef,
              workspaceId: vol.workspaceId ?? null,
              now,
            })
            continue
          }
          if (now - existingFirstSeen < orphanVolumeGraceMs) continue
          try {
            await orchestratorClient.removeVolume(vol.volumeRef, {
              ...(vol.workspaceId !== undefined ? { workspaceId: vol.workspaceId } : {}),
              tenantId: store.tenantId,
            })
            await webWorkspaceStore.clearVolumeGcState(vol.volumeRef).catch(() => undefined)
            purgedOrphanVolumes += 1
            await store.audit({
              actorType: 'system',
              action: 'workspace.orphan_volume_purged',
              target: vol.volumeRef,
              detail: { workspaceId: vol.workspaceId ?? '' },
            }).catch(() => undefined)
          } catch (err) {
            console.warn('[retention] failed to purge orphan volume:', vol.volumeRef, err)
          }
        }
        for (const observedRef of orphanFirstSeenByRef.keys()) {
          if (!seenVolumeRefs.has(observedRef)) {
            await webWorkspaceStore.clearVolumeGcState(observedRef).catch(() => undefined)
          }
        }
      }
    }

    return { purgedOffboarded, purgedOrphanVolumes }
  }

  let lastReconcileAt = 0
  const stopRetention = startRetention(db, store.tenantId, {
    ...config.retention,
    tempDirs: [clientReleases.dir(), runtimePacks.dir(), config.artifactsDir],
    runKnowledgeRetention: (now) => knowledgeStore.runRetention(now).then(() => undefined),
    backfillKnowledgeSearch: () => knowledgeStore.backfillSearchIndexBatch(50).then(() => undefined),
    runAutomationRetention: (now) => runAutomationRetention(db, store.tenantId, config.artifactsDir, config.retention.runDays, now).then(() => undefined),
    runWorkspaceRetention: (now) => runWorkspaceRetention(now).then(() => undefined),
    runImRetention: (now) => imStore.pruneImRetention(now),
  })
  const scheduler = startAutomationScheduler(db, store.tenantId, automationStore, {
    onWorkspaceMaintenance: orchestratorClient === undefined
      ? undefined
      : async (now: number) => {
          let woken = 0
          let slept = 0
          const wokenIds = new Set<string>()
          const dueSpaces = await webWorkspaceStore.listSleepingWorkspacesDueForSchedule(now, 60_000)
          await runBounded(dueSpaces, 4, async (ws) => {
            try {
              await webProxy.ensureWorkspaceRunning(ws)
              wokenIds.add(ws.id)
              woken += 1
              await store.audit({
                actorType: 'system',
                actorId: ws.user_id,
                action: 'workspace.woken_for_schedule',
                target: ws.id,
              })
            } catch (err) {
              console.warn('[scheduler] failed to wake workspace for personal schedule:', ws.id, err)
            }
          })
          // Recover stale pending escalations left behind after multi-replica / server restart.
          const staleCutoffMs = now - 180_000
          const stalePending = await webWorkspaceStore.listStalePendingEscalations(staleCutoffMs)
          for (const staleWs of stalePending) {
            if (inFlightEscalations.has(staleWs.id) || webProxy.hasInFlightOp(staleWs.id)) continue
            const recoverStale = async (): Promise<void> => {
              if (inFlightEscalations.has(staleWs.id) || webProxy.hasInFlightOp(staleWs.id)) return
              const claimed = await webWorkspaceStore.claimStalePendingEscalation(staleWs.id, staleCutoffMs, now)
              if (claimed === undefined) return
              await cancelPendingEscalationForWorkspace(
                claimed.id,
                'Virtual desktop escalation timed out during server handoff',
                now,
              )
              if (claimed.status === 'starting') {
                await webProxy.sleepWorkspace(claimed).catch(() => undefined)
              }
              await store.audit({
                actorType: 'system',
                actorId: claimed.user_id,
                action: 'workspace.escalation_stale_recovered',
                target: claimed.id,
              }).catch(() => undefined)
            }
            if (db.withBlockingLock !== undefined) {
              await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${staleWs.id}`), recoverStale)
            } else {
              await recoverStale()
            }
          }
          // Tier 1: Demote idle virtual_desktop workspaces back to lightweight web tier.
          const defaultDemoteMinutes = config.orchestrator?.vdIdleDemoteMinutes ?? DEFAULT_VD_IDLE_DEMOTE_MINUTES
          const scanMinMinutes = Math.min(5, defaultDemoteMinutes)
          const demoteCandidates = await webWorkspaceStore.listRunningVirtualDesktopsForDemotion(
            now - scanMinMinutes * 60_000,
            now,
          )
          await runBounded(demoteCandidates, 4, async (ws) => {
            if (wokenIds.has(ws.id)) return
            if (webProxy.hasActiveVncTunnel(ws.id)) return
            const owner = await store.user(ws.user_id)
            if (owner === undefined) return
            const policy = await composer.effectiveWorkspacePolicy(owner)
            if (!policy.allowedKinds.includes('web')) return
            const effectiveMinutes = Math.max(5, policy.vdIdleDemoteMinutes)
            const checkNow = Date.now()
            const guiBeforeMs = checkNow - effectiveMinutes * 60_000
            const lastGui = Number(ws.last_gui_active_at ?? ws.started_at ?? ws.updated_at)
            if (lastGui > guiBeforeMs) return
            if (webProxy.hasActiveAppTunnel(ws.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(ws.id) ?? Number(ws.last_active_at ?? ws.started_at ?? ws.updated_at)
              const appQuietThresholdMs = Math.max(effectiveMinutes, 15) * 60_000
              if (checkNow - lastBiz < appQuietThresholdMs) return
            }
            // Fresh per-workspace SQL + tunnel check immediately before stopping to prevent TOCTOU.
            const fresh = await webWorkspaceStore.isWorkspaceStillIdle(ws.id, {
              now: checkNow,
              guiIdleBeforeMs: guiBeforeMs,
              requireVirtualDesktopUnlocked: true,
            })
            if (fresh === undefined || webProxy.hasActiveVncTunnel(fresh.id)) return
            try {
              const webTier = resolveWorkspaceTierSpec(config, 'web')
              const demoted = await webProxy.sleepWorkspace(fresh, {
                demoteToWeb: { memoryLimitBytes: webTier.memoryLimitBytes },
                shouldProceed: async () => {
                  if (webProxy.hasActiveVncTunnel(fresh.id)) return false
                  const recheckNow = Date.now()
                  if (webProxy.hasActiveAppTunnel(fresh.id)) {
                    const lastBiz = webProxy.lastAppBusinessActivityAt(fresh.id) ?? Number(fresh.last_active_at ?? fresh.started_at ?? fresh.updated_at)
                    const appQuietThresholdMs = Math.max(effectiveMinutes, 15) * 60_000
                    if (recheckNow - lastBiz < appQuietThresholdMs) return false
                  }
                  const stillIdle = await webWorkspaceStore.isWorkspaceStillIdle(fresh.id, {
                    now: recheckNow,
                    guiIdleBeforeMs: recheckNow - effectiveMinutes * 60_000,
                    requireVirtualDesktopUnlocked: true,
                  })
                  return stillIdle !== undefined && !webProxy.hasActiveVncTunnel(fresh.id)
                },
              })
              if (demoted !== undefined) {
                slept += 1
                await store.audit({
                  actorType: 'system',
                  actorId: fresh.user_id,
                  action: 'workspace.demoted_idle',
                  target: fresh.id,
                  detail: { fromKind: 'virtual_desktop', toKind: 'web', effectiveMinutes },
                })
              }
            } catch (err) {
              console.warn('[scheduler] failed to demote idle virtual_desktop workspace:', ws.id, err)
            }
          })

          // Tier 2: Sleep all idle running workspaces (an open browser tab with no business activity does not keep a container awake forever).
          const idleMinutes = config.orchestrator?.idleTimeoutMinutes ?? 30
          const idleThresholdMs = idleMinutes * 60_000
          const idleBeforeMs = now - idleThresholdMs
          const idleSpaces = await webWorkspaceStore.listIdleRunningWorkspaces(idleBeforeMs, now)
          await runBounded(idleSpaces, 4, async (ws) => {
            if (wokenIds.has(ws.id)) return
            if (webProxy.hasActiveVncTunnel(ws.id)) return
            const checkNow = Date.now()
            if (webProxy.hasActiveAppTunnel(ws.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(ws.id) ?? Number(ws.last_active_at ?? ws.started_at ?? ws.updated_at)
              if (checkNow - lastBiz < idleThresholdMs) return
            }
            const fresh = await webWorkspaceStore.isWorkspaceStillIdle(ws.id, {
              now: checkNow,
              activeIdleBeforeMs: checkNow - idleThresholdMs,
            })
            if (fresh === undefined || webProxy.hasActiveVncTunnel(fresh.id)) return
            if (webProxy.hasActiveAppTunnel(fresh.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(fresh.id) ?? Number(fresh.last_active_at ?? fresh.started_at ?? fresh.updated_at)
              if (Date.now() - lastBiz < idleThresholdMs) return
            }
            try {
              const sleptRow = await webProxy.sleepWorkspace(fresh, {
                requireNoPendingEscalation: true,
                shouldProceed: async () => {
                  if (webProxy.hasActiveVncTunnel(fresh.id)) return false
                  const recheckNow = Date.now()
                  if (webProxy.hasActiveAppTunnel(fresh.id)) {
                    const lastBiz = webProxy.lastAppBusinessActivityAt(fresh.id) ?? Number(fresh.last_active_at ?? fresh.started_at ?? fresh.updated_at)
                    if (recheckNow - lastBiz < idleThresholdMs) return false
                  }
                  const stillIdle = await webWorkspaceStore.isWorkspaceStillIdle(fresh.id, {
                    now: recheckNow,
                    activeIdleBeforeMs: recheckNow - idleThresholdMs,
                  })
                  return stillIdle !== undefined && !webProxy.hasActiveVncTunnel(fresh.id)
                },
              })
              if (sleptRow !== undefined) {
                slept += 1
                await store.audit({
                  actorType: 'system',
                  actorId: fresh.user_id,
                  action: 'workspace.slept_idle',
                  target: fresh.id,
                })
              }
            } catch (err) {
              console.warn('[scheduler] failed to sleep idle workspace:', ws.id, err)
            }
          })

          if (now - lastReconcileAt >= 60_000) {
            lastReconcileAt = now
            await reconcileWorkspaceRuntimes(now).catch((err: unknown) => {
              console.warn('[scheduler] workspace runtime reconcile failed:', err)
            })
          }
          return { woken, slept }
        },
  })

  function scheduleEscalationFallback(workspaceId: string, resumeRunId: string, delayMs = 5_000): void {
    clearEscalationTimer(workspaceId)
    const fallbackTimer = setTimeout(() => {
      escalationFallbackTimers.delete(workspaceId)
      void executeEscalationSwap(workspaceId, resumeRunId)
    }, delayMs)
    fallbackTimer.unref()
    escalationFallbackTimers.set(workspaceId, fallbackTimer)
  }

  async function waitInFlightEscalation(workspaceId: string): Promise<void> {
    const pendingEsc = inFlightEscalations.get(workspaceId)
    if (pendingEsc !== undefined) await pendingEsc.catch(() => undefined)
  }

  function clearEscalationTimers(): void {
    for (const timer of escalationFallbackTimers.values()) clearTimeout(timer)
    escalationFallbackTimers.clear()
  }

  async function drainInFlight(): Promise<void> {
    await webProxy.drainInFlightOps(10_000)
    if (inFlightEscalations.size > 0) {
      let escTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...inFlightEscalations.values()]),
        new Promise<void>((resolve) => {
          escTimer = setTimeout(resolve, 10_000)
          escTimer.unref()
        }),
      ])
      if (escTimer !== undefined) clearTimeout(escTimer)
    }
  }

  return {
    scheduleEscalationFallback,
    waitInFlightEscalation,
    clearEscalationTimer,
    clearEscalationTimers,
    cancelPendingEscalationForWorkspace,
    executeEscalationSwap,
    deleteWorkspaceCompletely,
    reconcileWorkspaceRuntimes,
    runWorkspaceRetention,
    stopRetention,
    scheduler,
    drainInFlight,
  }
}

export type WorkspaceLifecycle = ReturnType<typeof createWorkspaceLifecycle>
