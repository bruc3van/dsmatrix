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
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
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
  kb_project_space_only: 'err.projectSpaceOnly',
  kb_project_space_user_only: 'err.projectSpaceUserOnly',
  kb_client_project_space_only: 'err.clientProjectSpaceOnly',
  kb_space_in_use: 'err.spaceInUse',
  kb_space_archived: 'err.spaceArchived',
  kb_space_not_found: 'err.spaceNotFound',
  invalid_kb_slug: 'err.invalidSlug',
  invalid_kb_name: 'err.invalidName',
  invalid_kb_description: 'err.invalidDescription',
  invalid_kb_permission: 'err.invalidPermission',
  invalid_kb_update: 'err.invalidUpdate',
  invalid_kb_member: 'err.invalidMember',
  user_not_found: 'err.userNotFound',
  read_only: 'err.readOnly',
  kb_run_read_only: 'err.runReadOnly',
  kb_version_conflict: 'err.versionConflict',
  'create space failed': 'err.createSpaceFailed',
  'update space failed': 'err.updateSpaceFailed',
  'archive space failed': 'err.archiveSpaceFailed',
  'update space members failed': 'err.updateMembersFailed',
  'load organization targets failed': 'err.loadTargetsFailed',
  'refresh spaces failed': 'err.refreshSpacesFailed',
  'invalid knowledge spaces payload': 'err.refreshSpacesFailed',
}

export function formatRemoteError(
  error: { code?: string; message?: string } | undefined,
  fallback: string,
  t: TranslateFn,
  options?: { forbiddenKey?: string },
): string {
  const code = error?.code ?? ''
  const message = error?.message ?? ''
  const directKey = KNOWN_KB_ERROR_KEYS[code] ?? KNOWN_KB_ERROR_KEYS[message.trim()]
  if (directKey !== undefined) return t(directKey)
  if (code === 'kb_forbidden' || message.trim() === 'kb_forbidden') return t(options?.forbiddenKey ?? 'browse.rangeForbidden')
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
  return message !== '' ? message : fallback
}
