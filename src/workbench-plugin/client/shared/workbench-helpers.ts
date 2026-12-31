import type { ComputerNodeItem, EnterpriseAccountOverview, PersonalImStatusView } from '../types.ts'

export type AccountDeviceItem = EnterpriseAccountOverview['devices'][number]

export interface PartitionedAccountDevices {
  localDevices: AccountDeviceItem[]
  cloudWorkspaces: AccountDeviceItem[]
  quotaDeviceCount: number
}

export function partitionAccountDevices(devices: readonly AccountDeviceItem[]): PartitionedAccountDevices {
  const localDevices: AccountDeviceItem[] = []
  const cloudWorkspaces: AccountDeviceItem[] = []
  let quotaDeviceCount = 0
  for (const device of devices) {
    if (device.deviceKind === 'web_managed') {
      cloudWorkspaces.push(device)
      continue
    }
    localDevices.push(device)
    if (
      device.deviceKind === undefined
      || device.deviceKind === 'desktop'
      || device.deviceKind === 'computer_node'
    ) {
      quotaDeviceCount += 1
    }
  }
  return { localDevices, cloudWorkspaces, quotaDeviceCount }
}

export function shouldShowKnowledgeTab(params: {
  mode: 'personal' | 'file' | 'server' | 'invalid' | undefined
  signedIn?: boolean
  knowledgeEnabled?: boolean
  knowledgeAvailable: boolean
  knowledgeAuthError: string | null
  knowledgeSpacesCount: number
  canCreateSpace: boolean
}): boolean {
  if (params.mode !== 'server' || params.signedIn === false) return false
  if (params.knowledgeAuthError !== null) return true
  if (params.knowledgeSpacesCount > 0 || params.canCreateSpace) return true
  if (params.knowledgeEnabled === false) return false
  if (params.knowledgeEnabled === true) return true
  return params.knowledgeAvailable
}

export function shouldShowTasksTab(params: {
  mode: 'personal' | 'file' | 'server' | 'invalid' | undefined
  signedIn: boolean
  cloudExecutionEnabled?: boolean
  remoteNodesCount: number
  hasRuns: boolean
  hasApprovals: boolean
  hasOwnedService: boolean
  hasSchedules: boolean
  personalScheduleEnabled?: boolean
}): boolean {
  if (params.mode !== 'server' || !params.signedIn) return false
  if (params.cloudExecutionEnabled !== false) return true
  return (
    params.remoteNodesCount > 0
    || params.hasRuns
    || params.hasApprovals
    || params.hasOwnedService
    || params.hasSchedules
    || params.personalScheduleEnabled === true
  )
}

export function shouldShowSchedulesSubTab(params: {
  personalScheduleEnabled?: boolean
  schedulesCount: number
}): boolean {
  return params.personalScheduleEnabled !== false || params.schedulesCount > 0
}

export function shouldShowImSection(params: {
  mode: 'personal' | 'file' | 'server' | 'invalid' | undefined
  signedIn: boolean
  cloudExecutionEnabled?: boolean
  personalIm: PersonalImStatusView | null
  personalImLoaded: boolean
}): boolean {
  if (params.mode !== 'server' || !params.signedIn) return false
  const hasBoundAccounts = (params.personalIm?.personalAccounts.length ?? 0) > 0
  if (params.cloudExecutionEnabled === false) return hasBoundAccounts
  if (!params.personalImLoaded || params.personalIm === null) return false
  return (
    params.personalIm.personalDmEnabled
    || params.personalIm.personalWeixinEnabled
    || hasBoundAccounts
  )
}

export function isNodeDispatchable(node: ComputerNodeItem): boolean {
  if (!node.remoteDispatchEnabled) return false
  if (node.online) return true
  return node.deviceKind === 'web_managed' && (
    node.workspaceStatus === 'sleeping'
    || node.workspaceStatus === 'starting'
    || node.workspaceStatus === 'error'
  )
}

export function pickDefaultDispatchNodeId(
  nodes: readonly ComputerNodeItem[],
  currentDeviceId?: string,
): string {
  const dispatchable = nodes.filter(isNodeDispatchable)
  const nonLocalCloud = dispatchable.find((n) => n.deviceId !== currentDeviceId && n.deviceKind === 'web_managed')
  if (nonLocalCloud !== undefined) return nonLocalCloud.deviceId
  const nonLocalOther = dispatchable.find((n) => n.deviceId !== currentDeviceId)
  if (nonLocalOther !== undefined) return nonLocalOther.deviceId
  const local = dispatchable.find((n) => n.deviceId === currentDeviceId)
  if (local !== undefined) return local.deviceId
  return dispatchable[0]?.deviceId ?? ''
}

export function isRunCancelling(run: { status?: string; cancelled?: boolean | number }): boolean {
  if (run.cancelled !== true && run.cancelled !== 1) return false
  const st = run.status ?? ''
  return st === 'queued' || st === 'leased' || st === 'running' || st === 'awaiting_approval' || st === 'awaiting_takeover'
}

function parseTimestampMs(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw < 1_000_000_000_000 ? raw * 1000 : raw
  }
  const asNum = Number(raw)
  if (Number.isFinite(asNum) && /^\d+$/u.test(raw.trim())) {
    if (asNum <= 0) return null
    return asNum < 1_000_000_000_000 ? asNum * 1000 : asNum
  }
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) || parsed <= 0 ? null : parsed
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatRelativeRunTime(raw: number | string | null | undefined, nowMs: number, zh: boolean): string {
  const ms = parseTimestampMs(raw)
  if (ms === null) return ''
  const diffSec = Math.floor((nowMs - ms) / 1000)
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return zh ? `${diffHour} 小时前` : `${diffHour}h ago`
  const dt = new Date(ms)
  const nowDt = new Date(nowMs)
  const hhmm = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`
  const yesterday = new Date(nowDt.getFullYear(), nowDt.getMonth(), nowDt.getDate() - 1)
  if (
    dt.getFullYear() === yesterday.getFullYear()
    && dt.getMonth() === yesterday.getMonth()
    && dt.getDate() === yesterday.getDate()
  ) {
    return zh ? `昨天 ${hhmm}` : `Yesterday ${hhmm}`
  }
  return `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${hhmm}`
}

export interface ApprovalCountdownView {
  text: string
  urgent: boolean
  expired: boolean
}

export function formatApprovalCountdown(
  expiresAt: number | string | null | undefined,
  nowMs: number,
  zh: boolean,
): ApprovalCountdownView | null {
  const ms = parseTimestampMs(expiresAt)
  if (ms === null) return null
  const remainingMs = ms - nowMs
  if (remainingMs <= 0) {
    return { text: zh ? '已过期' : 'Expired', urgent: true, expired: true }
  }
  if (remainingMs < 60_000) {
    return { text: zh ? '剩余 <1 分钟' : '<1m left', urgent: true, expired: false }
  }
  const mins = Math.ceil(remainingMs / 60_000)
  if (mins < 60) {
    return {
      text: zh ? `剩余 ${mins} 分钟` : `${mins}m left`,
      urgent: mins <= 5,
      expired: false,
    }
  }
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return {
    text: zh
      ? (remMins > 0 ? `剩余 ${hours} 小时 ${remMins} 分` : `剩余 ${hours} 小时`)
      : (remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`),
    urgent: false,
    expired: false,
  }
}
