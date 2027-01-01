import { createWorkbenchRemoteContribution } from '../shared/remote-contract.ts'
import { createRemoteWorkbenchBridge, createWorkbenchController, getDesktopBridge, type CapabilitiesSubTab, type ExecutionDispatchDraft, type ExecutionSubTab, type SettingsSectionId, type WorkbenchTabId } from './bridge.ts'
import { CloudHandoffButton } from './components/CloudHandoffButton.tsx'
import { EnterpriseStatusFooter } from './components/EnterpriseChrome.tsx'
import { WorkbenchPage } from './components/WorkbenchPage.tsx'
import { createTrackedNavIcon, EnterpriseBrandMark, EnterpriseBrandName } from './icons.tsx'
import { createLiveKnowledgeActions } from './knowledge-actions.ts'
import { en, zh } from './locales.ts'
import { stageCompanySkillPrompt, type ChatHandoffServices } from './shared/chat-handoff.ts'
import { installDocumentBrandSync, type DocumentBrandSyncHandle } from './shared/document-brand.ts'
import { adoptStyles } from './styles.ts'
import type { ConnectionStatus, CordisClientContext, DesktopBridge, WorkbenchKnowledgeActions, WorkbenchKnowledgeSnapshot } from './types.ts'
import { installWebManagedProxyGuards } from './web-managed-guards.ts'

const NS = 'dsmatrixWorkbench'
export const WORKBENCH_PANEL_ID = 'dsmatrix-workbench'

export const inject = ['slots', 'locale', 'layout']

function panelIdForEpoch(epoch: number): string {
  return epoch === 0 ? WORKBENCH_PANEL_ID : `${WORKBENCH_PANEL_ID}-${epoch}`
}

function isChineseLocale(ctx: CordisClientContext): boolean {
  const snap = ctx.locale.getSnapshot()
  const active = typeof snap.active === 'string'
    ? snap.active
    : typeof snap.current === 'string'
      ? snap.current
      : ''
  const normalized = active.toLowerCase()
  if (normalized.startsWith('zh')) return true
  if (normalized.startsWith('en')) return false
  if (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')) return true
  if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')) return true
  return true
}

function readGenerationId(snapshot: unknown): number | undefined {
  if (snapshot === null || typeof snapshot !== 'object') return undefined
  const id = (snapshot as { id?: unknown }).id
  return typeof id === 'number' && Number.isFinite(id) ? id : undefined
}

function getOptionalConnection(ctx: CordisClientContext): CordisClientContext['connection'] {
  if (typeof ctx.get === 'function') {
    return ctx.get('connection') as CordisClientContext['connection']
  }
  return ctx.connection
}

export function apply(ctx: CordisClientContext): void {
  ctx.effect(() => adoptStyles(), 'dsmatrix-workbench: styles')
  if (typeof ctx.locale?.register === 'function') {
    ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsmatrix-workbench: dictionaries')
  }

  const desktopBridge = getDesktopBridge()
  if (desktopBridge !== undefined) {
    mountWorkbenchApp(ctx, desktopBridge)
    return
  }

  installWebManagedProxyGuards(ctx, NS)

  let documentBrandSync: DocumentBrandSyncHandle | undefined
  if (typeof document !== 'undefined') {
    ctx.effect(() => {
      const handle = installDocumentBrandSync(document, null)
      documentBrandSync = handle
      return () => {
        if (documentBrandSync === handle) documentBrandSync = undefined
        handle.dispose()
      }
    }, 'dsmatrix-workbench: web-document-brand')
  }

  // Non-Electron Web runtime (Linux Web CLI / Centralized Managed Web):
  // mount the Typert client contribution and drive the same workbench UI over
  // `ctx.remote.workbench` (zero direct Electron IPC dependency).
  ctx.inject(['remote'], (remoteCtx) => {
    const remote = remoteCtx.remote
    if (remote === undefined) return
    let disposed = false
    let unmountContribution: (() => Promise<void> | void) | undefined

    const attachWorkbenchService = (): void => {
      if (disposed) return
      remoteCtx.inject(['remote', 'remote:workbench'], (wbCtx) => {
        const remoteWorkbench = wbCtx.remote?.workbench
        if (remoteWorkbench === undefined) return
        mountWorkbenchApp(wbCtx, createRemoteWorkbenchBridge(remoteWorkbench), documentBrandSync)
      })
    }

    if (typeof remote.$mount === 'function') {
      void Promise.resolve(remote.$mount(createWorkbenchRemoteContribution())).then((cleanup) => {
        if (disposed) {
          void cleanup?.()
          return
        }
        unmountContribution = cleanup
        attachWorkbenchService()
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/not found|no host|unavailable|unsupported/iu.test(msg)) {
          console.warn('[dsmatrix-workbench] failed to mount remote workbench contribution:', err)
        }
      })
    } else if (remote.workbench !== undefined) {
      attachWorkbenchService()
    }

    return () => {
      disposed = true
      void unmountContribution?.()
    }
  })
}

function mountWorkbenchApp(
  ctx: CordisClientContext,
  bridge: DesktopBridge,
  documentBrandSync?: DocumentBrandSyncHandle,
): void {
  const t = ctx.locale.bind(NS)

  const controller = createWorkbenchController(bridge)
  ctx.effect(() => () => { controller.dispose() }, 'dsmatrix-workbench: controller')
  let initialized = false
  void controller.init().finally(() => {
    initialized = true
  })

  // Unified sidebar entry + main page for both Personal ("桌面设置") and Enterprise ("企业工作台").
  let disposeSidebarPanel: (() => void) | undefined
  let disposeEnterpriseFooter: (() => void) | undefined
  let disposeBranding: (() => void) | undefined
  let currentSidebarKey = ''
  let currentHasFooter = false
  let currentHasBranding = false
  let lastNotifiedHasSidebar: boolean | undefined
  let pinEpoch = 0
  let currentPanelId = WORKBENCH_PANEL_ID
  let navMountCount = 0
  let pinSyncTimer: ReturnType<typeof setTimeout> | undefined

  const clearPinTimer = (): void => {
    if (pinSyncTimer !== undefined) {
      clearTimeout(pinSyncTimer)
      pinSyncTimer = undefined
    }
  }

  const onNavPresenceChange = (inNav: boolean): void => {
    if (inNav) {
      navMountCount += 1
      clearPinTimer()
      controller.setSidebarPinned(true)
      return
    }
    navMountCount = Math.max(0, navMountCount - 1)
    clearPinTimer()
    pinSyncTimer = setTimeout(() => {
      pinSyncTimer = undefined
      if (navMountCount === 0 && (typeof document === 'undefined' || document.querySelector('nav') !== null)) {
        controller.setSidebarPinned(false)
      }
    }, 60)
  }

  let latestKnowledgeMaxFileBytes: number | undefined
  const applyKnowledgeSnapshot = (snap: WorkbenchKnowledgeSnapshot): void => {
    const nextMax = snap.limits?.maxFileBytes ?? snap.maxFileBytes
    latestKnowledgeMaxFileBytes = typeof nextMax === 'number' && Number.isFinite(nextMax) && nextMax > 0
      ? nextMax
      : undefined
    controller.store.patch({
      knowledgeAvailable: true,
      knowledgeSyncing: snap.syncing,
      knowledgeAuthError: snap.authError ?? null,
      knowledgeSpaces: Array.isArray(snap.spaces) ? snap.spaces : [],
      knowledgeCreationPolicy: snap.creationPolicy ?? null,
    })
  }

  let liveKnowledgeActions: WorkbenchKnowledgeActions | undefined
  let refreshKnowledgeSnapshot: (() => Promise<void>) | undefined
  let liveChatServices: ChatHandoffServices | undefined
  let lastKnowledgeMode: string | undefined
  let lastKnowledgeRevision: number | undefined

  const knownKbErrorMap: Readonly<Record<string, string>> = {
    kb_slug_exists: 'wb.kb.err.slugExists',
    kb_creator_space_limit: 'wb.kb.err.creatorSpaceLimit',
    kb_space_limit_reached: 'wb.kb.err.spaceLimitReached',
    kb_cross_dept_forbidden: 'wb.kb.err.crossDeptForbidden',
    kb_manage_delegation_forbidden: 'wb.kb.err.manageDelegationForbidden',
    kb_self_delegation_forbidden: 'wb.kb.err.selfDelegationForbidden',
    kb_project_space_only: 'wb.kb.err.projectSpaceOnly',
    kb_project_space_user_only: 'wb.kb.err.projectSpaceUserOnly',
    kb_client_project_space_only: 'wb.kb.err.clientProjectSpaceOnly',
    kb_project_space_profile_forbidden: 'wb.kb.err.projectSpaceProfileForbidden',
    kb_folder_profile_rewrite_forbidden: 'wb.kb.err.folderProfileRewriteForbidden',
    kb_space_in_use: 'wb.kb.err.spaceInUse',
    kb_space_archived: 'wb.kb.err.spaceArchived',
    kb_space_not_found: 'wb.kb.err.spaceNotFound',
    kb_space_doc_limit: 'wb.kb.err.spaceDocLimit',
    kb_document_not_found: 'wb.kb.err.documentNotFound',
    kb_version_not_found: 'wb.kb.err.versionNotFound',
    kb_blob_not_found: 'wb.kb.err.blobNotFound',
    kb_folder_not_found: 'wb.kb.err.folderNotFound',
    kb_folder_not_empty: 'wb.kb.err.folderNotEmpty',
    kb_path_conflict: 'wb.kb.err.pathConflict',
    kb_file_too_large: 'wb.kb.err.fileTooLarge',
    kb_quota_exceeded: 'wb.kb.err.quotaExceeded',
    kb_space_quota_exceeded: 'wb.kb.err.spaceQuotaExceeded',
    kb_storage_full: 'wb.kb.err.storageFull',
    kb_storage_unwritable: 'wb.kb.err.storageUnwritable',
    kb_submission_limit: 'wb.kb.err.submissionLimit',
    kb_contributions_disabled: 'wb.kb.err.contributionsDisabled',
    kb_submission_already_reviewed: 'wb.kb.err.submissionAlreadyReviewed',
    kb_submission_not_found: 'wb.kb.err.submissionNotFound',
    kb_preview_too_large: 'wb.kb.err.previewTooLarge',
    kb_preview_unsupported: 'wb.kb.err.previewUnsupported',
    kb_target_not_space_member: 'wb.kb.err.targetNotSpaceMember',
    kb_forbidden: 'wb.kb.err.forbidden',
    invalid_kb_slug: 'wb.kb.err.invalidSlug',
    invalid_kb_name: 'wb.kb.err.invalidName',
    invalid_kb_description: 'wb.kb.err.invalidDescription',
    invalid_kb_path: 'wb.kb.err.invalidPath',
    invalid_kb_folder_path: 'wb.kb.err.invalidFolderPath',
    invalid_kb_folder_rename: 'wb.kb.err.invalidFolderRename',
    invalid_kb_permission: 'wb.kb.err.invalidPermission',
    invalid_kb_update: 'wb.kb.err.invalidUpdate',
    invalid_kb_member: 'wb.kb.err.invalidMember',
    invalid_kb_tags: 'wb.kb.err.invalidTags',
    invalid_kb_header: 'wb.kb.err.invalidHeader',
    user_not_found: 'wb.kb.err.userNotFound',
    department_not_found: 'wb.kb.err.departmentNotFound',
    read_only: 'wb.kb.err.readOnly',
    kb_run_read_only: 'wb.kb.err.runReadOnly',
    kb_version_conflict: 'wb.kb.err.versionConflict',
    http_413_payload_too_large: 'wb.kb.err.payloadTooLarge',
    'too many concurrent uploads': 'wb.kb.err.tooManyUploads',
    'target knowledge space is unavailable': 'wb.kb.err.spaceUnavailable',
    'upload session not found': 'wb.kb.err.uploadSessionExpired',
    'upload session closed': 'wb.kb.err.uploadSessionExpired',
    'invalid base64 chunk': 'wb.kb.err.uploadCorrupted',
    'only regular files can be shared': 'wb.kb.err.regularFileOnly',
    'only regular files can be uploaded': 'wb.kb.err.regularFileOnly',
    'document not found': 'wb.kb.err.documentNotFound',
    'invalid document path': 'wb.kb.err.invalidPath',
    'invalid submission filename': 'wb.kb.err.invalidPath',
    'knowledge sync engine disposed': 'wb.kb.connectionError',
    'knowledge space not found after update': 'wb.kb.err.spaceNotFound',
    aborted: 'wb.kb.err.aborted',
  }

  const formatKbBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
    const mb = bytes / (1024 * 1024)
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
  }

  const parseKbLimitBytes = (raw: string): number | undefined => {
    const tagged = /^kb_file_too_large:(\d+)$/.exec(raw)
    if (tagged?.[1] !== undefined) {
      const n = Number(tagged[1])
      return Number.isFinite(n) && n > 0 ? n : undefined
    }
    const hostMsg = /^(?:file|blob) exceeds limit of (\d+) bytes$/i.exec(raw)
    if (hostMsg?.[1] !== undefined) {
      const n = Number(hostMsg[1])
      return Number.isFinite(n) && n > 0 ? n : undefined
    }
    return undefined
  }

  const extractRemoteErrorCode = (error: { message?: string; code?: string } | undefined): string | undefined => {
    const code = error?.code?.trim() ?? ''
    if (code !== '' && code in knownKbErrorMap) return code
    const msg = error?.message?.trim() ?? ''
    if (msg !== '' && msg in knownKbErrorMap) return msg
    return code !== '' ? code : undefined
  }

  const formatRemoteError = (error: { message?: string; code?: string } | undefined): string => {
    const code = error?.code?.trim() ?? ''
    const message = error?.message?.trim() ?? ''
    const mappedKey = knownKbErrorMap[code] ?? knownKbErrorMap[message]
    if (mappedKey !== undefined) return t(mappedKey)

    const limitBytes = parseKbLimitBytes(message) ?? parseKbLimitBytes(code)
    if (limitBytes !== undefined) {
      return t('wb.kb.err.fileTooLargeWithLimit', { limit: formatKbBytes(limitBytes) })
    }
    const chunkMatch = /^chunk exceeds limit of (\d+) bytes$/i.exec(message)
    if (chunkMatch?.[1] !== undefined) {
      const chunkLimit = Number(chunkMatch[1])
      if (Number.isFinite(chunkLimit) && chunkLimit > 0) {
        return t('wb.kb.err.chunkTooLarge', { limit: formatKbBytes(chunkLimit) })
      }
    }
    if (/^upload incomplete:/i.test(message)) {
      return t('wb.kb.err.uploadIncomplete')
    }

    const embeddedJsonIdx = message.indexOf('{')
    if (embeddedJsonIdx > 0) {
      let parsed: { error?: unknown; message?: unknown } | undefined
      try {
        parsed = JSON.parse(message.slice(embeddedJsonIdx)) as { error?: unknown; message?: unknown }
      } catch (_notEmbeddedJson) {
        // Non-JSON suffix falls through to HTTP status code matching below.
      }
      if (parsed !== undefined && typeof parsed.error === 'string' && parsed.error !== '') {
        if (parsed.error === 'kb_file_too_large' && typeof parsed.message === 'string') {
          const innerLimit = /\blimit of (\d+) bytes\b/i.exec(parsed.message)
          if (innerLimit?.[1] !== undefined) {
            return t('wb.kb.err.fileTooLargeWithLimit', { limit: formatKbBytes(Number(innerLimit[1])) })
          }
        }
        return formatRemoteError({ code: parsed.error, message: typeof parsed.message === 'string' ? parsed.message : '' })
      }
    }

    if (
      code === 'gateway/carrier-lost'
      || (code === 'gateway/internal' && /failed to fetch|no longer mounted|client api:/i.test(message))
      || /failed to fetch/i.test(message)
    ) {
      return t('wb.kb.connectionError')
    }
    if (code === 'unauthorized' || /\b401\b|knowledge credential missing|unauthorized/i.test(message)) {
      return t('wb.kb.authError')
    }

    const statusMatch = /\((\d{3})\)(?::|$)/.exec(message)
    if (statusMatch?.[1] !== undefined) {
      const status = Number(statusMatch[1])
      if (status === 413) return t('wb.kb.err.payloadTooLarge')
      if (status === 403) return t('wb.kb.err.forbidden')
      if (status === 404) return t('wb.kb.err.documentNotFound')
      if (status === 429) return t('wb.kb.err.submissionLimit')
      if (status === 507) return t('wb.kb.err.storageFull')
      if (status >= 500) return t('wb.kb.err.serverStatus', { status })
    }

    return message || code || t('wb.kb.err.requestFailed')
  }

  const knowledgeError = (error: unknown): string => {
    if (error instanceof Error) {
      const rawCode = (error as { code?: unknown }).code
      const code = typeof rawCode === 'string' ? rawCode : undefined
      return formatRemoteError({ ...(code !== undefined ? { code } : {}), message: error.message })
    }
    if (error !== null && typeof error === 'object') {
      const e = error as { code?: unknown; message?: unknown }
      return formatRemoteError({
        ...(typeof e.code === 'string' ? { code: e.code } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
      })
    }
    return formatRemoteError({ message: String(error) })
  }

  const knowledgeActionsFacade: WorkbenchKnowledgeActions = {
    async syncNow() {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.syncNow() } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async setSubscription(spaceId, subscribed) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.setSubscription(spaceId, subscribed) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceDocuments(spaceId) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSpaceDocuments(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceTree(spaceId) {
      if (liveKnowledgeActions?.listSpaceTree === undefined) {
        if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
        try {
          const docsRes = await liveKnowledgeActions.listSpaceDocuments(spaceId)
          if (!docsRes.ok) return docsRes
          const space = controller.store.getSnapshot().knowledgeSpaces.find(s => s.id === spaceId)
          return { ok: true, documents: docsRes.documents ?? [], folders: space?.folders ?? [] }
        } catch (error) { return { ok: false, error: knowledgeError(error) } }
      }
      try { return await liveKnowledgeActions.listSpaceTree(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async previewDocument(spaceId, relPath) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.previewDocument(spaceId, relPath) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async downloadDocument(spaceId, relPath) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.downloadDocument(spaceId, relPath) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async uploadFile(spaceId, relPath, file, options) {
      if (liveKnowledgeActions?.uploadFile === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.uploadFile(spaceId, relPath, file, options) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async deleteDocument(spaceId, docId, expected) {
      if (liveKnowledgeActions?.deleteDocument === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.deleteDocument(spaceId, docId, expected) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) {
      if (liveKnowledgeActions?.moveDocument === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async createFolder(spaceId, path) {
      if (liveKnowledgeActions?.createFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.createFolder(spaceId, path) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) {
      if (liveKnowledgeActions?.renameFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async deleteFolder(spaceId, path, recursive) {
      if (liveKnowledgeActions?.deleteFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.deleteFolder(spaceId, path, recursive) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceMembers(spaceId) {
      if (liveKnowledgeActions?.listSpaceMembers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSpaceMembers(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listFolderPermissions(spaceId) {
      if (liveKnowledgeActions?.listFolderPermissions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listFolderPermissions(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async setFolderSharers(spaceId, pathPrefix, userIds) {
      if (liveKnowledgeActions?.setFolderSharers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.setFolderSharers(spaceId, pathPrefix, userIds) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSubmissions(spaceId) {
      if (liveKnowledgeActions?.listSubmissions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSubmissions(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async reviewSubmission(submissionId, decision, reviewNote) {
      if (liveKnowledgeActions?.reviewSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.reviewSubmission(submissionId, decision, reviewNote) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async previewSubmission(submissionId) {
      if (liveKnowledgeActions?.previewSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.previewSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async downloadSubmission(submissionId) {
      if (liveKnowledgeActions?.downloadSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.downloadSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async withdrawSubmission(submissionId) {
      if (liveKnowledgeActions?.withdrawSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.withdrawSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async getOrgPicker() {
      if (liveKnowledgeActions?.getOrgPicker === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.getOrgPicker() } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async createSpace(payload) {
      if (liveKnowledgeActions?.createSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.createSpace(payload) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async updateSpace(spaceId, patch) {
      if (liveKnowledgeActions?.updateSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.updateSpace(spaceId, patch) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async archiveSpace(spaceId) {
      if (liveKnowledgeActions?.archiveSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.archiveSpace(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async updateSpaceMembers(spaceId, members) {
      if (liveKnowledgeActions?.updateSpaceMembers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.updateSpaceMembers(spaceId, members) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
  }

  ctx.inject(['remote', 'remote:knowledge'], (kbCtx) => {
    const remoteKnowledge = kbCtx.remote?.knowledge
    if (remoteKnowledge === undefined) return
    let stopped = false
    let streamDispose: (() => Promise<void> | void) | undefined

    liveKnowledgeActions = createLiveKnowledgeActions({
      remoteKnowledge,
      applyKnowledgeSnapshot,
      getSpaces: () => controller.store.getSnapshot().knowledgeSpaces,
      getMaxFileBytes: () => latestKnowledgeMaxFileBytes,
      formatRemoteError,
      extractRemoteErrorCode,
      knowledgeError,
      t,
    })

    controller.store.patch({ knowledgeAvailable: true })

    refreshKnowledgeSnapshot = async () => {
      try {
        const snap = await remoteKnowledge.getSnapshot()
        if (stopped) return
        if (snap.ok) applyKnowledgeSnapshot(snap.value)
      } catch {
        // Leave existing state untouched on transient snapshot errors.
      }
    }

    const providerKey = Symbol.for('dsmatrix.knowledgeSnapshotProvider')
    interface SharedSnapshotProvider {
      getSnapshot(): WorkbenchKnowledgeSnapshot
      subscribe(listener: () => void): () => void
    }
    let unsubShared: (() => void) | undefined
    const attachSharedProvider = (): boolean => {
      const candidate = (globalThis as Record<PropertyKey, unknown>)[providerKey] as SharedSnapshotProvider | undefined
      if (candidate === undefined || typeof candidate.getSnapshot !== 'function' || typeof candidate.subscribe !== 'function') {
        return false
      }
      if (streamDispose !== undefined) {
        void streamDispose()
        streamDispose = undefined
      }
      unsubShared?.()
      applyKnowledgeSnapshot(candidate.getSnapshot())
      unsubShared = candidate.subscribe(() => {
        if (!stopped) applyKnowledgeSnapshot(candidate.getSnapshot())
      })
      return true
    }

    const onProviderReady = (): void => {
      if (!stopped) attachSharedProvider()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('dsmatrix:knowledge-snapshot-ready', onProviderReady)
    }

    if (!attachSharedProvider()) {
      void (async () => {
        if (stopped) return
        if (typeof kbCtx.remote?.$stream !== 'function') {
          await refreshKnowledgeSnapshot?.()
          return
        }
        const stream = kbCtx.remote.$stream({
          name: 'workbench-knowledge-watch',
          open: (signal) => remoteKnowledge.watch(signal),
          ended: () => {
            const err = new Error('knowledge stream ended') as Error & { code: string }
            err.code = 'gateway/carrier-lost'
            return err
          },
        })
        if (stopped || unsubShared !== undefined) {
          void stream.dispose()
          return
        }
        streamDispose = () => stream.dispose()
        try {
          for await (const item of stream) {
            if (stopped || unsubShared !== undefined) break
            item.accept()
            applyKnowledgeSnapshot(item.value)
          }
        } catch {
          // Stream terminated during unload or reconnect.
        }
      })()
    }

    return () => {
      stopped = true
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('dsmatrix:knowledge-snapshot-ready', onProviderReady)
      }
      unsubShared?.()
      unsubShared = undefined
      liveKnowledgeActions = undefined
      refreshKnowledgeSnapshot = undefined
      latestKnowledgeMaxFileBytes = undefined
      void streamDispose?.()
      controller.store.patch({
        knowledgeAvailable: false,
        knowledgeSyncing: false,
        knowledgeAuthError: null,
        knowledgeSpaces: [],
        knowledgeCreationPolicy: null,
      })
    }
  })

  ctx.inject(['sessions', 'workspaces', 'uiWorkspace', 'conversation'], (chatCtx) => {
    liveChatServices = {
      sessions: chatCtx.sessions,
      workspaces: chatCtx.workspaces,
      uiWorkspace: chatCtx.uiWorkspace,
      conversation: chatCtx.conversation,
    }
    const disposeHandoff = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: 'dsmatrix.cloud-handoff',
      order: 60,
      locale: NS,
      inject: (sessionId?: string) => {
        // Upstream conversation.input.left provides standard `useInput` and `inputActions` props directly.
        // Fall back to `conversation.input.for(scope)` defensively only when available and retained.
        let inputShell: ReturnType<NonNullable<NonNullable<NonNullable<typeof chatCtx.conversation>['input']>['for']>> | undefined
        const scope = sessionId !== undefined ? chatCtx.sessions?.scope?.(sessionId) : undefined
        if (scope !== undefined) {
          try {
            inputShell = chatCtx.conversation?.input?.for?.(scope)
          } catch (_unretainedScope) {
            // Unretained session scopes throw in InputHub.for; standard slot props still supply useInput/inputActions.
          }
        }
        return {
          hooks: {
            workbench: controller.store,
            ...(inputShell?.state !== undefined ? { input: inputShell.state } : {}),
          },
          ...(inputShell !== undefined
            ? {
                setDraft: (value: string) => { inputShell?.setDraft(value) },
                removeAttachment: (id: unknown) => { inputShell?.removeAttachment?.(id) },
              }
            : {}),
          bridge,
          onOpenRun: (runId: string) => {
            controller.focusExecutionRun(runId)
            ctx.layout.selectPanel(currentPanelId)
          },
        }
      },
    }, CloudHandoffButton))
    return () => {
      disposeHandoff()
      liveChatServices = undefined
    }
  })

  const openWorkbench = (tab?: WorkbenchTabId): void => {
    const targetTab = tab ?? controller.store.getSnapshot().activeTab
    if (tab !== undefined) {
      controller.setActiveTab(tab)
    } else if (targetTab === 'quotas' || targetTab === 'overview') {
      void controller.loadQuotas()
    } else if (targetTab === 'capabilities' || targetTab === 'plugins') {
      void controller.loadPlugins()
    }
    if (targetTab === 'knowledge' && refreshKnowledgeSnapshot !== undefined) {
      void refreshKnowledgeSnapshot()
    }
    ctx.layout.selectPanel(currentPanelId)
  }

  const onRepinToSidebar = (): void => {
    const status = controller.store.getSnapshot().status
    if (status !== null) {
      mountSidebarPanel(status, { bumpEpoch: true, keepSelected: true })
    }
  }

  const workbenchInject = () => ({
    hooks: { workbench: controller.store },
    isChinese: () => isChineseLocale(ctx),
    onSelectTab: (tab: WorkbenchTabId) => { controller.setActiveTab(tab) },
    onSelectSettingsSection: (section: SettingsSectionId) => { controller.setSettingsSection(section) },
    onSelectCapabilitiesSubTab: (subTab: CapabilitiesSubTab) => { controller.setCapabilitiesSubTab(subTab) },
    onSelectExecutionSubTab: (subTab: ExecutionSubTab) => { controller.setExecutionSubTab(subTab) },
    onOpenExecutionDispatch: (draft: ExecutionDispatchDraft) => { controller.openExecutionDispatch(draft) },
    onClearExecutionDispatchDraft: () => { controller.clearExecutionDispatchDraft() },
    onClearQuotaHighlight: (epoch?: number) => { controller.clearQuotaHighlight(epoch) },
    onFocusRun: (runId: string) => { controller.focusExecutionRun(runId) },
    onClearFocusedRun: (runId?: string) => { controller.clearFocusedRun(runId) },
    onSetExecutionPresence: (presence: Parameters<typeof controller.setExecutionPresence>[0]) => { controller.setExecutionPresence(presence) },
    onUpdatePendingApprovalsCount: (count: number) => { controller.updatePendingApprovalsCount(count) },
    onReloadEnterpriseExtras: () => controller.reloadEnterpriseExtras(),
    onRefreshStatus: async () => { await controller.refreshStatus() },
    onRepinToSidebar,
    onLoadSkills: async () => { await Promise.all([controller.loadSkills(), controller.loadSkillSubmissions()]) },
    onLoadMcps: () => controller.loadMcps(),
    onLoadPlugins: () => controller.loadPlugins(),
    onLoadQuotas: () => controller.loadQuotas(),
    onLoadAccount: () => controller.loadAccount(),
    onLoadSessions: () => controller.loadSessionsCatalog(),
    onRevokeDevice: async (id: string) => {
      if (typeof bridge.connection.revokeEnterpriseDevice !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await bridge.connection.revokeEnterpriseDevice(id)
      if (res.ok && res.account !== undefined) {
        controller.store.patch({ account: res.account })
      } else if (res.ok) {
        await controller.loadAccount()
      }
      return res
    },
    onChangePassword: async (payload: { currentPassword: string; newPassword: string }) => {
      if (typeof bridge.connection.changeEnterprisePassword !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await bridge.connection.changeEnterprisePassword(payload)
      if (res.ok) await controller.loadAccount()
      return res
    },
    ...(bridge.platform !== 'web' || typeof bridge.connection.submitEnterpriseSkill === 'function'
      ? {
          onSubmitSkill: async (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => {
            if (typeof bridge.connection.submitEnterpriseSkill !== 'function') return { ok: false, error: 'Unsupported' }
            const res = await bridge.connection.submitEnterpriseSkill(payload)
            if (res.ok && res.submissions !== undefined) {
              controller.store.patch({ skillSubmissions: res.submissions, skillSubmissionsLoaded: true })
            }
            return res
          },
        }
      : {}),
    ...(bridge.platform !== 'web' || typeof bridge.connection.withdrawEnterpriseSkillSubmission === 'function'
      ? {
          onWithdrawSkillSubmission: async (id: string) => {
            if (typeof bridge.connection.withdrawEnterpriseSkillSubmission !== 'function') return { ok: false, error: 'Unsupported' }
            const res = await bridge.connection.withdrawEnterpriseSkillSubmission(id)
            if (res.ok && res.submissions !== undefined) {
              controller.store.patch({ skillSubmissions: res.submissions, skillSubmissionsLoaded: true })
            }
            return res
          },
        }
      : {}),
    onOpenSkillChat: () => stageCompanySkillPrompt(liveChatServices, t('wb.skills.chatPrompt')),
    onToggleSkill: async (skill: { id: string }, installed: boolean) => {
      const res = await bridge.connection.setEnterpriseSkill({ id: skill.id, installed })
      if (res.saved && res.skills !== undefined) {
        controller.store.patch({ skills: res.skills })
      }
      return res
    },
    onToggleMcp: async (mcp: { id: string }, installed: boolean) => {
      const res = await bridge.connection.setEnterpriseMcp({ id: mcp.id, installed })
      if (res.saved && res.mcps !== undefined) {
        controller.store.patch({ mcps: res.mcps })
      }
      return res
    },
    ...(bridge.platform !== 'web' || typeof bridge.connection.installEnterprisePlugin === 'function'
      ? {
          onInstallPlugin: async (plugin: { name: string }) => {
            if (typeof bridge.connection.installEnterprisePlugin !== 'function') return { installed: false, error: 'Unsupported' }
            const res = await bridge.connection.installEnterprisePlugin({ name: plugin.name })
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
          onRemovePlugin: async (plugin: { name: string }) => {
            if (typeof bridge.connection.removeEnterprisePlugin !== 'function') return { removed: false, error: 'Unsupported' }
            const res = await bridge.connection.removeEnterprisePlugin({ name: plugin.name })
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
          onInstallAllPlugins: async () => {
            if (typeof bridge.connection.installAllEnterprisePlugins !== 'function') {
              return { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: ['Unsupported'] }
            }
            const res = await bridge.connection.installAllEnterprisePlugins()
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
        }
      : {}),
    onEnterpriseAction: (action: 'sync' | 'diagnostics' | 'use-personal' | 'sign-out') => bridge.connection.enterpriseAction(action),
    knowledgeActions: knowledgeActionsFacade,
    bridge,
  })

  const clearSidebarPanel = (): void => {
    clearPinTimer()
    disposeSidebarPanel?.()
    disposeSidebarPanel = undefined
    currentSidebarKey = ''
  }

  const clearEnterpriseFooter = (): void => {
    disposeEnterpriseFooter?.()
    disposeEnterpriseFooter = undefined
    currentHasFooter = false
  }

  const clearBranding = (): void => {
    disposeBranding?.()
    disposeBranding = undefined
    currentHasBranding = false
  }

  function mountSidebarPanel(status: ConnectionStatus, options: { bumpEpoch?: boolean; keepSelected?: boolean } = {}): void {
    const ent = status.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
    const navTitle = ent?.branding?.workbenchTitle ?? ''
    const sidebarKey = isEnterprise ? `ent:${navTitle}` : 'personal'
    const prevDispose = disposeSidebarPanel
    const prevPanelId = currentPanelId
    const panelInfoSnap = ctx.layout.panelInfo.getSnapshot()
    const activePanel = panelInfoSnap.activePanelId ?? panelInfoSnap.activePanel ?? null
    const wasSelected = options.keepSelected === true || activePanel === prevPanelId

    if (options.bumpEpoch === true) {
      pinEpoch += 1
    }
    const nextPanelId = panelIdForEpoch(pinEpoch)
    if (prevDispose !== undefined && nextPanelId === prevPanelId) {
      disposeSidebarPanel = undefined
      prevDispose()
    }
    currentPanelId = nextPanelId
    currentSidebarKey = sidebarKey

    const NavIcon = createTrackedNavIcon(isEnterprise ? 'enterprise' : 'personal', onNavPresenceChange)
    const disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: nextPanelId,
      locale: NS,
      inject: workbenchInject,
    }, WorkbenchPage))
    const disposeNav = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: nextPanelId,
      order: 15,
      label: () => isEnterprise
        ? (navTitle !== '' ? navTitle : t('nav.enterprise'))
        : t('nav.settings'),
    }, NavIcon))

    disposeSidebarPanel = () => {
      disposeNav()
      disposeMain()
    }
    if (wasSelected) {
      ctx.layout.selectPanel(nextPanelId)
    }
    if (prevDispose !== undefined && nextPanelId !== prevPanelId) {
      prevDispose()
    }
    if (options.bumpEpoch === true) {
      clearPinTimer()
      controller.setSidebarPinned(true)
    }
  }

  const syncSlotsFromStatus = (status: ConnectionStatus | null): void => {
    if (status !== null) documentBrandSync?.update(status)
    const ent = status?.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
    const currentMode = ent?.mode
    const currentRevision = ent?.revision
    if (
      currentMode === 'server'
      && (lastKnowledgeMode !== 'server' || lastKnowledgeRevision !== currentRevision)
      && refreshKnowledgeSnapshot !== undefined
    ) {
      void refreshKnowledgeSnapshot()
    }
    lastKnowledgeMode = currentMode
    lastKnowledgeRevision = currentRevision
    const navTitle = ent?.branding?.workbenchTitle ?? ''
    const sidebarKey = status === null ? 'loading' : isEnterprise ? `ent:${navTitle}` : 'personal'

    if (status !== null && currentSidebarKey !== sidebarKey) {
      mountSidebarPanel(status)
    }

    const wantsFooter = status !== null
    if (!wantsFooter && currentHasFooter) {
      clearEnterpriseFooter()
    } else if (wantsFooter && !currentHasFooter) {
      currentHasFooter = true
      disposeEnterpriseFooter = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsmatrix.status-toast',
        locale: NS,
        inject: () => ({
          hooks: { workbench: controller.store },
          isChinese: () => isChineseLocale(ctx),
          onOpenWorkbench: (tab?: WorkbenchTabId) => { openWorkbench(tab ?? 'overview') },
          onDismissRemovedPlugins: () => {
            void bridge.connection.dismissRemovedPlugins?.().then(() => controller.refreshStatus())
          },
        }),
      }, EnterpriseStatusFooter))
    }

    if (!currentHasBranding) {
      currentHasBranding = true
      const brandInject = () => ({ hooks: { workbench: controller.store } })
      const disposeMark = ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
        name: 'sidebar.brand.mark',
        priority: -5,
        inject: brandInject,
      }, EnterpriseBrandMark))
      const disposeName = ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
        name: 'sidebar.brand.name',
        priority: -5,
        inject: brandInject,
      }, EnterpriseBrandName))
      disposeBranding = () => {
        disposeName()
        disposeMark()
      }
    }

    const hasSidebar = status !== null
    if (lastNotifiedHasSidebar !== hasSidebar) {
      lastNotifiedHasSidebar = hasSidebar
      bridge.workbench?.notifyMounted({ mounted: true, hasSidebar })
    }
  }

  ctx.effect(() => {
    syncSlotsFromStatus(controller.store.getSnapshot().status)
    const unsubscribe = controller.store.subscribe(() => {
      syncSlotsFromStatus(controller.store.getSnapshot().status)
    })
    return () => {
      unsubscribe()
      clearBranding()
      clearEnterpriseFooter()
      clearSidebarPanel()
      lastNotifiedHasSidebar = undefined
      bridge.workbench?.notifyMounted({ mounted: false, hasSidebar: false })
    }
  }, 'dsmatrix-workbench: dynamic slots')

  if (typeof ctx.on === 'function') {
    let connectedGen = readGenerationId(getOptionalConnection(ctx)?.generation?.getSnapshot())
    ctx.effect(() => ctx.on?.('connection/reset', () => {
      const nextGen = readGenerationId(getOptionalConnection(ctx)?.generation?.getSnapshot())
      const genChanged = nextGen !== undefined && connectedGen !== undefined && nextGen !== connectedGen
      connectedGen = nextGen
      if (initialized || genChanged) {
        void controller.refreshAfterReconnect()
        void refreshKnowledgeSnapshot?.()
      }
    }), 'dsmatrix-workbench: reconnect-refresh')
  }

  if (bridge.workbench?.onNavigate !== undefined) {
    ctx.effect(() => bridge.workbench?.onNavigate((payload) => {
      if ((payload.target === 'workbench' || payload.target === 'settings') && currentSidebarKey !== '' && currentSidebarKey !== 'loading') {
        openWorkbench(payload.tab)
      }
    }), 'dsmatrix-workbench: main navigation listener')
  }
}
