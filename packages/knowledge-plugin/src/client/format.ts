import type { CSSProperties } from 'react'
import { normalizeRelPath } from './selection.ts'
import type { TranslateFn } from './types.ts'

export function formatText(t: TranslateFn, key: string, params?: Record<string, string | number>): string {
  const raw = t(key, params)
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name: string) => (
    name in params ? String(params[name]) : match
  ))
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  const mb = bytes / (1024 * 1024)
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}

export function parentDirOf(relPath: string): string {
  const norm = normalizeRelPath(relPath)
  const idx = norm.lastIndexOf('/')
  return idx < 0 ? '' : norm.slice(0, idx)
}

export function depthStyle(depth: number): CSSProperties {
  return { '--kb-depth': depth } as CSSProperties
}

const KNOWN_KB_ERROR_KEYS: Readonly<Record<string, string>> = {
  kb_slug_exists: 'err.slugExists',
  kb_creator_space_limit: 'err.creatorSpaceLimit',
  kb_space_limit_reached: 'err.spaceLimitReached',
  kb_cross_dept_forbidden: 'err.crossDeptForbidden',
  kb_manage_delegation_forbidden: 'err.manageDelegationForbidden',
  kb_self_delegation_forbidden: 'err.selfDelegationForbidden',
  kb_project_space_only: 'err.projectSpaceOnly',
  kb_project_space_user_only: 'err.projectSpaceUserOnly',
  kb_client_project_space_only: 'err.clientProjectSpaceOnly',
  kb_project_space_profile_forbidden: 'err.projectSpaceProfileForbidden',
  kb_folder_profile_rewrite_forbidden: 'err.folderProfileRewriteForbidden',
  kb_space_in_use: 'err.spaceInUse',
  kb_space_archived: 'err.spaceArchived',
  kb_space_not_found: 'err.spaceNotFound',
  kb_space_doc_limit: 'err.spaceDocLimit',
  kb_document_not_found: 'err.documentNotFound',
  kb_version_not_found: 'err.versionNotFound',
  kb_blob_not_found: 'err.blobNotFound',
  kb_folder_not_found: 'err.folderNotFound',
  kb_folder_not_empty: 'err.folderNotEmpty',
  kb_path_conflict: 'err.pathConflict',
  kb_file_too_large: 'err.fileTooLarge',
  kb_quota_exceeded: 'err.quotaExceeded',
  kb_space_quota_exceeded: 'err.spaceQuotaExceeded',
  kb_storage_full: 'err.storageFull',
  kb_storage_unwritable: 'err.storageUnwritable',
  kb_submission_limit: 'err.submissionLimit',
  kb_contributions_disabled: 'err.contributionsDisabled',
  kb_submission_already_reviewed: 'err.submissionAlreadyReviewed',
  kb_submission_not_found: 'err.submissionNotFound',
  kb_preview_too_large: 'err.previewTooLarge',
  kb_preview_unsupported: 'err.previewUnsupported',
  kb_target_not_space_member: 'err.targetNotSpaceMember',
  invalid_kb_slug: 'err.invalidSlug',
  invalid_kb_name: 'err.invalidName',
  invalid_kb_description: 'err.invalidDescription',
  invalid_kb_path: 'err.invalidPath',
  invalid_kb_folder_path: 'err.invalidFolderPath',
  invalid_kb_folder_rename: 'err.invalidFolderRename',
  invalid_kb_permission: 'err.invalidPermission',
  invalid_kb_update: 'err.invalidUpdate',
  invalid_kb_member: 'err.invalidMember',
  invalid_kb_tags: 'err.invalidTags',
  invalid_kb_header: 'err.invalidHeader',
  user_not_found: 'err.userNotFound',
  department_not_found: 'err.departmentNotFound',
  read_only: 'err.readOnly',
  kb_run_read_only: 'err.runReadOnly',
  kb_version_conflict: 'err.versionConflict',
  http_413_payload_too_large: 'err.payloadTooLarge',
  'create space failed': 'err.createSpaceFailed',
  'update space failed': 'err.updateSpaceFailed',
  'archive space failed': 'err.archiveSpaceFailed',
  'update space members failed': 'err.updateMembersFailed',
  'load organization targets failed': 'err.loadTargetsFailed',
  'refresh spaces failed': 'err.refreshSpacesFailed',
  'invalid knowledge spaces payload': 'err.refreshSpacesFailed',
  'too many concurrent uploads': 'err.tooManyUploads',
  'target knowledge space is unavailable': 'err.spaceUnavailable',
  'upload session not found': 'err.uploadSessionExpired',
  'upload session closed': 'err.uploadSessionExpired',
  'invalid base64 chunk': 'err.uploadCorrupted',
  'only regular files can be shared': 'err.regularFileOnly',
  'only regular files can be uploaded': 'err.regularFileOnly',
  'session workspace directory is unavailable': 'err.workspaceUnavailable',
  'symlink target escapes session workspace': 'err.pathOutsideWorkspace',
  'file path is outside the session workspace': 'err.pathOutsideWorkspace',
  'refusing to share files from dsh home directory': 'err.sensitiveShareBlocked',
  'refusing to share files already inside knowledge directory': 'err.alreadyInKnowledge',
  'refusing to share sensitive credential file': 'err.sensitiveShareBlocked',
  'document not found': 'err.documentNotFound',
  'invalid document path': 'err.invalidPath',
  'invalid submission filename': 'err.invalidPath',
  'knowledge sync engine disposed': 'sync.connectionError',
  'knowledge space not found after update': 'err.spaceNotFound',
  aborted: 'err.aborted',
}

function parseFileLimitBytes(raw: string): number | undefined {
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

export function formatRemoteError(
  error: { code?: string; message?: string } | undefined,
  fallback: string,
  t: TranslateFn,
  options?: { forbiddenKey?: string },
): string {
  const code = error?.code?.trim() ?? ''
  const message = error?.message?.trim() ?? ''

  const directKey = KNOWN_KB_ERROR_KEYS[code] ?? KNOWN_KB_ERROR_KEYS[message]
  if (directKey !== undefined) return t(directKey)
  if (code === 'kb_forbidden' || message === 'kb_forbidden') return t(options?.forbiddenKey ?? 'browse.rangeForbidden')

  const limitBytes = parseFileLimitBytes(message) ?? parseFileLimitBytes(code)
  if (limitBytes !== undefined) {
    return formatText(t, 'err.fileTooLargeWithLimit', { limit: formatSize(limitBytes) })
  }

  const chunkMatch = /^chunk exceeds limit of (\d+) bytes$/i.exec(message)
  if (chunkMatch?.[1] !== undefined) {
    const chunkLimit = Number(chunkMatch[1])
    if (Number.isFinite(chunkLimit) && chunkLimit > 0) {
      return formatText(t, 'err.chunkTooLarge', { limit: formatSize(chunkLimit) })
    }
  }

  if (/^upload incomplete:/i.test(message)) {
    return t('err.uploadIncomplete')
  }

  // Handle legacy host wrapper messages that embed server JSON payloads, e.g. "upload failed (413): {...}".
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
          return formatText(t, 'err.fileTooLargeWithLimit', { limit: formatSize(Number(innerLimit[1])) })
        }
      }
      return formatRemoteError({ code: parsed.error, message: typeof parsed.message === 'string' ? parsed.message : '' }, fallback, t, options)
    }
  }

  if (
    code === 'gateway/carrier-lost'
    || (code === 'gateway/internal' && /failed to fetch|no longer mounted|client api:/i.test(message))
    || /failed to fetch/i.test(message)
  ) {
    return t('sync.connectionError')
  }
  if (code === 'unauthorized' || /\b401\b|knowledge credential missing|unauthorized/i.test(message)) {
    return t('sync.authError')
  }

  const statusMatch = /\((\d{3})\)(?::|$)/.exec(message)
  if (statusMatch?.[1] !== undefined) {
    const status = Number(statusMatch[1])
    if (status === 413) return t('err.payloadTooLarge')
    if (status === 403) return t(options?.forbiddenKey ?? 'browse.rangeForbidden')
    if (status === 404) return t('err.documentNotFound')
    if (status === 429) return t('err.submissionLimit')
    if (status === 507) return t('err.storageFull')
    if (status >= 500) return formatText(t, 'err.serverStatus', { status: String(status) })
  }

  return message !== '' ? message : fallback
}

export function formatUnknownError(
  error: unknown,
  fallback: string,
  t: TranslateFn,
  options?: { forbiddenKey?: string },
): string {
  if (error instanceof Error) {
    const rawCode = (error as { code?: unknown }).code
    return formatRemoteError(
      { ...(typeof rawCode === 'string' ? { code: rawCode } : {}), message: error.message },
      fallback,
      t,
      options,
    )
  }
  if (error !== null && typeof error === 'object') {
    const e = error as { code?: unknown; message?: unknown }
    return formatRemoteError(
      {
        ...(typeof e.code === 'string' ? { code: e.code } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
      },
      fallback,
      t,
      options,
    )
  }
  return fallback
}
