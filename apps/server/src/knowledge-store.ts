/**
 * Enterprise knowledge base storage, ACL, CAS blobs, streaming upload/download,
 * safe preview classification, submission workflow, device tokens, and delayed GC.
 * @module @dsmatrix/server/knowledge-store
 */

import { resolve, sep } from 'node:path'
import type { ServerConfig } from './config.ts'
import type { Sealer } from './crypto.ts'
import { HttpError, parseSingleRange, type ParsedRange } from './http.ts'
import type { Store } from './store.ts'
import { createKnowledgeBlobOps, createLocalBlobStorage } from './knowledge/blob-storage.ts'
import { createKnowledgeChunkedUploadOps } from './knowledge/chunked-uploads.ts'
import { createKnowledgeCoreHelpers } from './knowledge/core-helpers.ts'
import { createKnowledgeDocumentOps } from './knowledge/documents.ts'
import {
  classifyPreview,
  collectDepartmentSubtreeIds,
  decodeKbHeader,
  emptyManifestHash,
  formatRfc5987Attachment,
  inferMimeType,
  isBinaryMagicSafeForImage,
  isIsoDate,
  isStorageFullError,
  matchesIfNoneMatch,
  matchPathPrefix,
  normalizeFolderPrefix,
  normalizeRelPath,
  normalizeTags,
  parseTags,
  permRank,
  reducePrefixes,
  validateSpaceSlug,
} from './knowledge/path-mime.ts'
import { createKnowledgePermissionOps } from './knowledge/permissions.ts'
import { createKnowledgeSpaceOps } from './knowledge/spaces-folders.ts'
import { createKnowledgeSubmissionOps } from './knowledge/submissions.ts'
import { createKnowledgeTokenSearchRetentionOps } from './knowledge/tokens-search-retention.ts'
import {
  KB_DEVICE_TOKEN_RENEW_BEFORE_MS,
  KB_TOKEN_CREDENTIAL_REF,
  KB_TOKEN_PREFIX,
  type BlobStorage,
  type KbAccessPermission,
  type KbDocumentRow,
  type KbDocumentVersionRow,
  type KbFolderPermissionView,
  type KbFolderRow,
  type KbPermissionInput,
  type KbPermissionRow,
  type KbPreviewClassification,
  type KbQuotaInfo,
  type KbSpaceAdminView,
  type KbSpaceMemberView,
  type KbSpaceRow,
  type KbStorageVolumeInfo,
  type KbSubmissionRow,
  type KbTokenAuth,
  type KnowledgeAccess,
  type KnowledgeBaseContext,
  type StagedBlob,
} from './knowledge/types.ts'

export {
  parseSingleRange,
  KB_TOKEN_PREFIX,
  KB_TOKEN_CREDENTIAL_REF,
  KB_DEVICE_TOKEN_RENEW_BEFORE_MS,
  permRank,
  collectDepartmentSubtreeIds,
  validateSpaceSlug,
  normalizeRelPath,
  normalizeFolderPrefix,
  matchPathPrefix,
  reducePrefixes,
  emptyManifestHash,
  inferMimeType,
  isBinaryMagicSafeForImage,
  classifyPreview,
  formatRfc5987Attachment,
  decodeKbHeader,
  matchesIfNoneMatch,
  isIsoDate,
  type ParsedRange,
  type KbAccessPermission,
  type KbStorageVolumeInfo,
  type BlobStorage,
  type KbSpaceRow,
  type KbFolderRow,
  type KbPermissionRow,
  type KbDocumentRow,
  type KbDocumentVersionRow,
  type KbSubmissionRow,
  type KbPermissionInput,
  type KnowledgeAccess,
  type KbQuotaInfo,
  type KbSpaceAdminView,
  type KbSpaceMemberView,
  type KbFolderPermissionView,
  type StagedBlob,
  type KbPreviewClassification,
  type KbTokenAuth,
}

export function createKnowledgeStore(store: Store, config: ServerConfig, sealer: Sealer) {
  const { db, tenantId } = store
  const rootBase = resolve(config.knowledgeDir)
  const tenantRoot = resolve(rootBase, tenantId)
  if (!tenantRoot.startsWith(rootBase + sep)) {
    throw new Error('knowledge storage directory escapes configured root')
  }

  const storage = createLocalBlobStorage(rootBase, tenantRoot)
  const blobPath = (digest: string): string => storage.blobPath(digest)

  function storageUnwritableError(error: NodeJS.ErrnoException): HttpError {
    if (isStorageFullError(error)) {
      console.error('[kb] knowledge storage volume is full (' + tenantRoot + '): ' + (error.code ?? error.message))
      return new HttpError(507, 'kb_storage_full', 'knowledge base storage volume has insufficient free space')
    }
    console.error('[kb] knowledge storage directory is not writable (' + tenantRoot + '): ' + (error.code ?? error.message) + '; verify DSMATRIX_KNOWLEDGE_DIR and directory permissions')
    return new HttpError(500, 'kb_storage_unwritable', 'knowledge storage directory is not writable')
  }

  let reserveChain: Promise<void> = Promise.resolve()
  function withReserveLock<T>(work: () => Promise<T>): Promise<T> {
    const next = reserveChain.then(work)
    reserveChain = next.then(() => undefined, () => undefined)
    return next
  }

  const base: KnowledgeBaseContext = {
    store,
    config,
    sealer,
    db,
    tenantId,
    rootBase,
    tenantRoot,
    storage,
    blobPath,
    ensureTenantRoot: () => storage.ensureRoot(),
    storageUnwritableError,
    tenantLimits: async () => {
      const tenant = await store.tenant()
      const maxFileBytes = tenant.kb_max_file_bytes ?? config.knowledgeMaxFileBytes
      const rawAutoSync = tenant.kb_auto_sync_max_file_bytes ?? config.knowledgeAutoSyncMaxFileBytes
      return {
        quotaBytes: tenant.kb_storage_quota_bytes ?? config.knowledgeDefaultQuotaBytes,
        maxFileBytes,
        autoSyncMaxFileBytes: Math.min(maxFileBytes, rawAutoSync),
      }
    },
    withReserveLock,
    reserveState: {
      inFlightTenantBytes: 0,
      inFlightSpaceBytes: new Map(),
      inFlightDocKeys: new Set(),
      inFlightSubmissionCount: 0,
      inFlightUserSubmissionCount: new Map(),
      inFlightUserSubmissionBytes: new Map(),
    },
  }

  const core = createKnowledgeCoreHelpers(base)
  const blobs = createKnowledgeBlobOps(base, core)
  const perms = createKnowledgePermissionOps(base, core)
  const spaces = createKnowledgeSpaceOps(base, core, perms)
  const docs = createKnowledgeDocumentOps(base, core, blobs, perms)
  const submissions = createKnowledgeSubmissionOps(base, core, blobs, perms, docs)
  const chunkedUploads = createKnowledgeChunkedUploadOps(base, core, blobs, perms, docs, submissions)
  const tokSearch = createKnowledgeTokenSearchRetentionOps(base, core, perms, {
    cleanupExpiredChunkedUploads: chunkedUploads.cleanupExpiredChunkedUploads,
  })

  return {
    tenantRoot,
    blobPath,
    tenantLimits: base.tenantLimits,
    quotaInfo: blobs.quotaInfo,
    updateQuota: blobs.updateQuota,
    stageStreamToTemp: blobs.stageStreamToTemp,
    cleanupStagedBlob: blobs.cleanupStagedBlob,
    ingestStreamToCas: blobs.ingestStreamToCas,
    assertSpaceWritable: core.assertSpaceWritable,
    resolveUserSpaces: perms.resolveUserSpaces,
    effectiveAccess: perms.effectiveAccess,
    listEffectiveSpacePermissions: perms.listEffectiveSpacePermissions,
    managedSpaceIds: perms.managedSpaceIds,
    managedActiveProjectSpaceIds: perms.managedActiveProjectSpaceIds,
    countActiveSpacesCreatedBy: core.countActiveSpacesCreatedBy,
    toManagedSpaces: perms.toManagedSpaces,
    requireSpaceAccess: perms.requireSpaceAccess,
    assertPathPermission: perms.assertPathPermission,
    assertFolderParentPermission: perms.assertFolderParentPermission,
    listSpacesAdmin: spaces.listSpacesAdmin,
    listFoldersBySpace: spaces.listFoldersBySpace,
    getSpaceRow: core.getSpaceRow,
    createSpace: spaces.createSpace,
    updateSpace: spaces.updateSpace,
    archiveSpace: spaces.archiveSpace,
    restoreSpace: spaces.restoreSpace,
    pruneUnauthorizedSubscriptions: core.pruneUnauthorizedSubscriptions,
    listPermissions: perms.listPermissions,
    listSpaceMembers: perms.listSpaceMembers,
    listFolderPermissions: perms.listFolderPermissions,
    replacePermissions: perms.replacePermissions,
    assertProfileKnowledgeAllowed: perms.assertProfileKnowledgeAllowed,
    createFolder: spaces.createFolder,
    deleteFolder: spaces.deleteFolder,
    renameFolder: spaces.renameFolder,
    setSubscription: spaces.setSubscription,
    listDocuments: docs.listDocuments,
    countDocuments: docs.countDocuments,
    existingDocPaths: core.existingDocPaths,
    getDocument: docs.getDocument,
    saveUploadedDocument: docs.saveUploadedDocument,
    updateDocument: docs.updateDocument,
    deleteDocument: docs.deleteDocument,
    rollbackDocument: docs.rollbackDocument,
    buildManifest: docs.buildManifest,
    bumpMinIncrementalRevisions: docs.bumpMinIncrementalRevisions,
    getSpaceChanges: docs.getSpaceChanges,
    searchDocuments: tokSearch.searchDocuments,
    backfillSearchIndexBatch: tokSearch.backfillSearchIndexBatch,
    precheckSubmission: submissions.precheckSubmission,
    createSubmission: submissions.createSubmission,
    listSubmissions: submissions.listSubmissions,
    pendingSubmissionCount: submissions.pendingSubmissionCount,
    getSubmission: submissions.getSubmission,
    canAccessSubmission: submissions.canAccessSubmission,
    withdrawSubmission: submissions.withdrawSubmission,
    reviewSubmission: submissions.reviewSubmission,
    canReadBlob: perms.canReadBlob,
    ensureDeviceToken: tokSearch.ensureDeviceToken,
    authenticateToken: tokSearch.authenticateToken,
    issueRunToken: tokSearch.issueRunToken,
    revokeRunToken: tokSearch.revokeRunToken,
    authenticateRunToken: tokSearch.authenticateRunToken,
    revokeDeviceToken: tokSearch.revokeDeviceToken,
    revokeUserTokens: tokSearch.revokeUserTokens,
    revokeOtherUserTokens: tokSearch.revokeOtherUserTokens,
    commitBatchRevision: docs.commitBatchRevision,
    streamBlob: blobs.streamBlob,
    readBlobHead: blobs.readBlobHead,
    initChunkedUpload: chunkedUploads.initChunkedUpload,
    getChunkedUploadStatus: chunkedUploads.getChunkedUploadStatus,
    uploadChunkedPart: chunkedUploads.uploadChunkedPart,
    completeChunkedUpload: chunkedUploads.completeChunkedUpload,
    abortChunkedUpload: chunkedUploads.abortChunkedUpload,
    cleanupExpiredChunkedUploads: chunkedUploads.cleanupExpiredChunkedUploads,
    runRetention: tokSearch.runRetention,
    parseTags,
    normalizeTags,
  }
}

export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>
