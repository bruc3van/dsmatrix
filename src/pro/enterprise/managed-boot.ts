import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { validateDesiredState, verifyDocument, type PublicKeyRecord } from '@dsmatrix/protocol'
import { applyDesiredState, cleanupPendingKnowledgeWipe, DESKTOP_PROFILE } from '@dsmatrix/runtime-reconciler'

export const MANAGED_STATE_VARIABLE = 'DSH_DESKTOP_MANAGED_STATE'

export interface ManagedBootRequest {
  home: string
  statePath: string
  clientHome?: string
  lockedOverlayPath?: string
  policyPluginAvailable?: boolean
  serverUrl?: string
  enrollmentKeys?: readonly PublicKeyRecord[]
  organizationId?: string
}

export function prepareManagedDesktopProfile(request: ManagedBootRequest): { changed: boolean; problems: string[] } {
  if (request.policyPluginAvailable !== true) {
    throw new Error('安装包缺少企业策略插件 / The installation is missing the organisation policy plugin')
  }
  cleanupPendingKnowledgeWipe(request.home)
  const cached = JSON.parse(readFileSync(request.statePath, 'utf8')) as { source?: unknown; state?: unknown; envelope?: unknown }
  let rawState: unknown = cached.state
  if (request.enrollmentKeys !== undefined) {
    if (cached.source !== 'server') {
      throw new Error('cached desired state must come from server mode when enrollment keys are configured')
    }
    const verified = verifyDocument(cached.envelope, request.enrollmentKeys)
    if (!verified.ok) {
      throw new Error('cached desired state signature invalid: ' + verified.reason)
    }
    rawState = verified.value
  }
  const state = validateDesiredState(rawState)
  if (!state.ok) throw new Error('cached desired state ' + state.path + ' ' + state.reason)
  if (request.enrollmentKeys !== undefined && request.organizationId !== undefined && state.value.organization.id !== request.organizationId) {
    throw new Error('cached desired state organization mismatch')
  }
  return applyDesiredState(state.value, {
    dshHome: request.home,
    targetProfile: DESKTOP_PROFILE,
    skillBlobsDir: join(dirname(request.statePath), 'skill-blobs'),
    ...request.clientHome !== undefined && { clientHome: request.clientHome },
    ...request.lockedOverlayPath !== undefined && { lockedOverlayPath: request.lockedOverlayPath },
    ...request.serverUrl !== undefined && { serverUrl: request.serverUrl },
    policyPluginAvailable: true,
  })
}
