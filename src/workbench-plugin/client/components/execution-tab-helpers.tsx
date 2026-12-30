import type { ApprovalItem, ComputerNodeItem, MemberRunArtifactItem, TranslateFn } from '../types.ts'

export const ON_DEMAND_CLOUD_NODE_ID = 'cloud-workspace:on-demand'

export function isOnDemandCloudNode(node: ComputerNodeItem): boolean {
  return node.workspaceProvisioning === 'on_demand' || node.deviceId === ON_DEMAND_CLOUD_NODE_ID
}

export function isDispatchableNode(node: ComputerNodeItem): boolean {
  return node.remoteDispatchEnabled && (
    node.online
    || (node.deviceKind === 'web_managed' && node.workspaceStatus === 'sleeping')
  )
}

export function formatNodeDisplayName(node: ComputerNodeItem, t: TranslateFn): string {
  return isOnDemandCloudNode(node) ? t('wb.exec.nodeOnDemandTitle') : node.hostname
}

export function formatNodeKindLabel(node: ComputerNodeItem, t: TranslateFn): string {
  if (isOnDemandCloudNode(node)) {
    return t('wb.exec.nodeOnDemand')
  }
  if (node.workspaceKind === 'virtual_desktop') return t('wb.exec.nodeVirtualDesktop')
  if (node.workspaceKind === 'web' || node.deviceKind === 'web_managed') return t('wb.exec.nodeWeb')
  return t('wb.exec.nodePhysical')
}

export function isActiveRunStatus(status: string | undefined): boolean {
  return status === 'queued'
    || status === 'leased'
    || status === 'running'
    || status === 'awaiting_approval'
    || status === 'awaiting_takeover'
}

export interface ParsedQuestionOption {
  label: string
  description?: string
}

export interface ParsedQuestion {
  id: string
  question: string
  detail?: string
  options: ParsedQuestionOption[]
  multiSelect: boolean
  isApprovalIntent: boolean
}

export interface QuestionDraft {
  selected: string[]
  custom: string
}

export type PendingConfirm =
  | { kind: 'cancel_run'; runId: string }
  | { kind: 'cancel_takeover'; item: ApprovalItem }

export type RunSemanticFilter = 'all' | 'active' | 'succeeded' | 'abnormal'

export function matchesRunSemanticFilter(status: string | undefined, filter: RunSemanticFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return isActiveRunStatus(status)
  if (filter === 'succeeded') return status === 'succeeded' || status === 'handed_off'
  return status === 'failed' || status === 'cancelled' || status === 'timed_out'
}

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]+$/u
const SAFE_ARTIFACT_URL_RE = /^\/v1\/artifacts\/[A-Za-z0-9_-]+$/u

export function parseApprovalQuestions(payload: Record<string, unknown>): ParsedQuestion[] {
  const raw = payload['questions']
  if (!Array.isArray(raw)) return []
  const out: ParsedQuestion[] = []
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx]
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : `q-${String(idx + 1)}`
    const question = typeof rec['question'] === 'string' ? rec['question'].trim() : ''
    if (question === '') continue
    const detail = typeof rec['detail'] === 'string' && rec['detail'].trim() !== '' ? rec['detail'].trim() : undefined
    const rawOpts = Array.isArray(rec['options']) ? rec['options'] : []
    const options: ParsedQuestionOption[] = []
    for (const opt of rawOpts) {
      if (typeof opt === 'string' && opt.trim() !== '') {
        options.push({ label: opt.trim() })
      } else if (opt !== null && typeof opt === 'object') {
        const optRec = opt as Record<string, unknown>
        if (typeof optRec['label'] === 'string' && optRec['label'].trim() !== '') {
          options.push({
            label: optRec['label'].trim(),
            ...(typeof optRec['description'] === 'string' && optRec['description'].trim() !== ''
              ? { description: optRec['description'].trim() }
              : {}),
          })
        }
      }
    }
    const intent = rec['intent'] !== null && typeof rec['intent'] === 'object'
      ? rec['intent'] as Record<string, unknown>
      : undefined
    out.push({
      id,
      question,
      ...(detail !== undefined ? { detail } : {}),
      options,
      multiSelect: rec['multiSelect'] === true,
      isApprovalIntent: intent?.['kind'] === 'approval',
    })
  }
  return out
}

export function formatPayloadPreviewValue(val: unknown): string {
  if (typeof val === 'string') return val.length > 140 ? `${val.slice(0, 140)}…` : val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  if (val === null || val === undefined) return '—'
  const text = JSON.stringify(val)
  return text.length > 140 ? `${text.slice(0, 140)}…` : text
}

export function formatRunStatus(status: string, t: TranslateFn): string {
  const key = `wb.exec.status.${status}`
  const translated = t(key)
  return translated === key ? status : translated
}

export function runStatusTone(status: string): string {
  if (status === 'succeeded') return 'is-ok'
  if (status === 'failed' || status === 'timed_out' || status === 'cancelled') return 'is-err'
  if (status === 'awaiting_approval' || status === 'awaiting_takeover' || status === 'running' || status === 'leased') return 'is-warn'
  return ''
}

export function isSafeArtifact(art: MemberRunArtifactItem): boolean {
  return SAFE_ARTIFACT_ID_RE.test(art.id) && SAFE_ARTIFACT_URL_RE.test(art.downloadUrl)
}

export function formatQueueDiag(
  diag: { code?: string; missingLabels?: readonly string[] } | null | undefined,
  t: TranslateFn,
): string | null {
  const code = diag?.code
  if (!code || code === 'ready') return null
  const key = `wb.exec.queueDiag.${code}`
  const translated = t(key)
  const label = translated === key ? code : translated
  if (code === 'no_matching_label_runner' && Array.isArray(diag?.missingLabels) && diag.missingLabels.length > 0) {
    return `${label} (${diag.missingLabels.join(', ')})`
  }
  return label
}

export function renderSkeletonRows(count: number) {
  return (
    <div className="dsh_wb_execSkeletonList" aria-busy="true">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="dsh_wb_execSkeletonGroup">
          <div className="dsh_wb_execSkeletonLine" />
          <div className="dsh_wb_execSkeletonLine is-short" />
        </div>
      ))}
    </div>
  )
}
