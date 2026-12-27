import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { validateDesiredState } from '@dsmatrix/protocol'
import { applyDesiredState, cleanupPendingKnowledgeWipe, DESKTOP_PROFILE } from '@dsmatrix/runtime-reconciler'

export const MANAGED_STATE_VARIABLE = 'DSH_DESKTOP_MANAGED_STATE'

export interface ManagedBootRequest {
  home: string
  statePath: string
  clientHome?: string
  lockedOverlayPath?: string
  policyPluginAvailable?: boolean
  serverUrl?: string
}

export function prepareManagedDesktopProfile(request: ManagedBootRequest): { changed: boolean; problems: string[] } {
  if (request.policyPluginAvailable !== true) {
    throw new Error('安装包缺少企业策略插件 / The installation is missing the organisation policy plugin')
  }
  cleanupPendingKnowledgeWipe(request.home)
  const cached = JSON.parse(readFileSync(request.statePath, 'utf8')) as { state?: unknown }
  const state = validateDesiredState(cached.state)
  if (!state.ok) throw new Error('cached desired state ' + state.path + ' ' + state.reason)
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
