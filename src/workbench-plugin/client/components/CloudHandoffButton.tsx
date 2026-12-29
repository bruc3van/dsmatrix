import { useCallback, useEffect, useRef, useState } from 'react'
import { CloudForwardIcon, type UseWorkbenchHook } from '../icons.tsx'
import { formatWorkbenchError } from '../shared/exec-format.ts'
import type { DesktopBridge, TranslateFn } from '../types.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface ComposerInputSnapshot {
  readonly draft?: string
  readonly attachmentIds?: readonly unknown[]
  readonly phase?: string
  readonly occurrences?: readonly unknown[]
}

export interface ComposerInputActions {
  setDraft?(text: string): void
  removeAttachment?(id: unknown): void
}

export type UseInputHook = <T>(selector: (state: ComposerInputSnapshot) => T) => T

export interface CloudHandoffButtonProps {
  useWorkbench: UseWorkbenchHook
  useInput?: UseInputHook
  inputActions?: ComposerInputActions
  setDraft?: (text: string) => void
  removeAttachment?: (id: unknown) => void
  bridge: DesktopBridge
  t: TranslateFn
  onOpenRun: (runId: string) => void
}

const AT_MENTION_TOKEN_RE = /(?<![A-Za-z0-9._%+-])@(?:"([^"\r\n]+)"|([^\s@"'`<>()（）[\]【】{}，。；：！？,;!?]+))/gu
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[/\\]/u
const NPM_SCOPED_PKG_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9_-]*$/u
const DOTFILE_RE = /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/u
const FILE_EXT_RE = /\.([A-Za-z0-9]{1,10})$/u

const KNOWN_EXTENSIONLESS_FILENAMES = new Set([
  'makefile', 'dockerfile', 'jenkinsfile', 'procfile', 'gemfile', 'rakefile',
  'vagrantfile', 'license', 'readme', 'changelog', 'contributing', 'codeowners',
])

const KNOWN_LOCAL_FILE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonl', 'md', 'markdown',
  'txt', 'log', 'csv', 'tsv', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf',
  'env', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'svg', 'py', 'pyi',
  'go', 'rs', 'java', 'kt', 'kts', 'c', 'cc', 'cpp', 'cxx', 'h', 'hpp', 'cs',
  'rb', 'php', 'swift', 'scala', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'prisma', 'tf', 'hcl', 'lock', 'pdf',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'odt', 'ods', 'odp',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'mp3', 'mp4', 'wav',
  'webm', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'wasm', 'pem',
  'crt', 'key', 'p12', 'sqlite', 'db', 'parquet', 'ipynb', 'r', 'rmd', 'tex',
  'bib', 'vue', 'svelte', 'astro', 'dart', 'lua', 'pl', 'ex', 'exs', 'erl',
  'hs', 'ml', 'clj', 'zig', 'nim', 'v', 'sol', 'cmake', 'mk', 'patch', 'diff',
])

function isLocalPathMentionToken(token: string): boolean {
  const cleaned = token.replace(/[.:]+$/u, '')
  if (cleaned === '') return false
  if (/^https?:\/\//iu.test(cleaned)) return false
  if (
    cleaned.startsWith('./')
    || cleaned.startsWith('../')
    || cleaned.startsWith('~/')
    || cleaned.startsWith('/')
    || WINDOWS_DRIVE_PREFIX_RE.test(cleaned)
  ) {
    return true
  }
  if (cleaned.includes('/') || cleaned.includes('\\')) {
    if (NPM_SCOPED_PKG_RE.test(cleaned)) return false
    return true
  }
  const lower = cleaned.toLowerCase()
  if (KNOWN_EXTENSIONLESS_FILENAMES.has(lower)) return true
  if (DOTFILE_RE.test(cleaned)) return true
  const extMatch = FILE_EXT_RE.exec(cleaned)
  if (extMatch?.[1] !== undefined && KNOWN_LOCAL_FILE_EXTS.has(extMatch[1].toLowerCase())) {
    return true
  }
  return false
}

function hasLocalPathMention(draft: string): boolean {
  AT_MENTION_TOKEN_RE.lastIndex = 0
  let match = AT_MENTION_TOKEN_RE.exec(draft)
  while (match !== null) {
    if (match[1] !== undefined && match[1].trim() !== '') return true
    if (match[2] !== undefined && isLocalPathMentionToken(match[2])) return true
    match = AT_MENTION_TOKEN_RE.exec(draft)
  }
  return false
}

const EMPTY_ATTACHMENTS: readonly unknown[] = []
const EMPTY_INPUT_SNAPSHOT: ComposerInputSnapshot = {}

function useEmptyInputSnapshot<T>(selector: (state: ComposerInputSnapshot) => T): T {
  return selector(EMPTY_INPUT_SNAPSHOT)
}

export function hasLocalHandoffRisk(snapshot: ComposerInputSnapshot): boolean {
  const occurrences = Array.isArray(snapshot.occurrences) ? snapshot.occurrences : []
  const attachments = Array.isArray(snapshot.attachmentIds) ? snapshot.attachmentIds : []
  const draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
  return occurrences.length > 0 || attachments.length > 0 || hasLocalPathMention(draft)
}

export function isCloudHandoffButtonEnabled(snapshot: ComposerInputSnapshot, busy: boolean): boolean {
  if (busy) return false
  const phase = snapshot.phase ?? 'plain'
  const draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
  return phase === 'plain' && draft.trim() !== ''
}

export function CloudHandoffButton({
  useWorkbench,
  useInput,
  inputActions,
  setDraft,
  removeAttachment,
  bridge,
  t,
  onOpenRun,
}: CloudHandoffButtonProps) {
  const status = useWorkbench((s) => s.status)
  // Always invoke a hook unconditionally so React Hook call order never varies across renders.
  const stableUseInput = useInput ?? useEmptyInputSnapshot
  const inputSnapshot = stableUseInput((s) => s)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [errorModalOpen, setErrorModalOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const draft = typeof inputSnapshot.draft === 'string' ? inputSnapshot.draft : ''
  const prevDraftRef = useRef(draft)
  useEffect(() => {
    if (prevDraftRef.current !== draft) {
      prevDraftRef.current = draft
      if (errorText !== null) setErrorText(null)
      setErrorModalOpen(false)
    }
  }, [draft, errorText])

  const submitHandoff = useCallback(async (promptText: string, attachmentIds: readonly unknown[], viaConfirm: boolean): Promise<void> => {
    if (submittingRef.current) return
    if (typeof bridge.connection.createEnterpriseRun !== 'function') return
    submittingRef.current = true
    setBusy(true)
    setErrorText(null)
    try {
      const res = await bridge.connection.createEnterpriseRun({
        targetCloudWorkspace: true,
        prompt: promptText,
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        const msg = t('wb.handoff.failed', { error: formatWorkbenchError(res.error, t, 'wb.err.failed') })
        setErrorText(msg)
        if (!viaConfirm) setErrorModalOpen(true)
        return
      }
      // Run succeeded on server; isolate local draft/attachment cleanup so a UI helper error never
      // masks the created run or blocks navigation.
      if (typeof inputActions?.setDraft === 'function' || typeof setDraft === 'function') {
        try {
          if (typeof inputActions?.setDraft === 'function') inputActions.setDraft('')
          else setDraft?.('')
        } catch (_clearDraftErr) {
          // Draft clear failure is non-fatal once cloud run has been created.
        }
      }
      if (typeof inputActions?.removeAttachment === 'function' || typeof removeAttachment === 'function') {
        for (const id of attachmentIds) {
          try {
            if (typeof inputActions?.removeAttachment === 'function') inputActions.removeAttachment(id)
            else removeAttachment?.(id)
          } catch (_removeAttErr) {
            // Continue removing remaining draft attachments independently.
          }
        }
      }
      setConfirmOpen(false)
      setErrorModalOpen(false)
      setErrorText(null)
      if (typeof res.run?.id === 'string' && res.run.id !== '') {
        onOpenRun(res.run.id)
      }
    } catch (err) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : String(err)
      const msg = t('wb.handoff.failed', { error: formatWorkbenchError(raw, t, 'wb.err.failed') })
      setErrorText(msg)
      if (!viaConfirm) setErrorModalOpen(true)
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, inputActions, onOpenRun, removeAttachment, setDraft, t])

  const isDesktop = status?.runtimeEnvironment !== 'web_cli' && status?.runtimeEnvironment !== 'web_managed'
  const isEnterpriseServer = status?.enterprise?.mode === 'server'
  const cloudEnabled = status?.enterprise?.workspace?.cloudExecutionEnabled === true

  const attachments = Array.isArray(inputSnapshot.attachmentIds) ? inputSnapshot.attachmentIds : EMPTY_ATTACHMENTS
  const enabled = isCloudHandoffButtonEnabled(inputSnapshot, busy)

  const handleConfirm = useCallback(() => {
    void submitHandoff(draft.trim(), attachments, true)
  }, [attachments, draft, submitHandoff])

  const handleCancel = useCallback(() => {
    if (!busy) {
      setConfirmOpen(false)
      setErrorText(null)
    }
  }, [busy])

  const handleCloseError = useCallback(() => {
    setErrorModalOpen(false)
    setErrorText(null)
  }, [])

  const handleClick = useCallback(() => {
    if (!enabled || submittingRef.current) return
    setErrorText(null)
    if (hasLocalHandoffRisk(inputSnapshot)) {
      setConfirmOpen(true)
      return
    }
    void submitHandoff(draft.trim(), attachments, false)
  }, [attachments, draft, enabled, inputSnapshot, submitHandoff])

  if (!isDesktop || !isEnterpriseServer || !cloudEnabled) return null

  return (
    <>
      <Tooltip label={t('wb.handoff.tooltip')} side="top">
        <button
          type="button"
          className="dsh_wb_iconBtn"
          aria-label={t('wb.handoff.ariaLabel')}
          disabled={!enabled}
          onClick={handleClick}
        >
          <CloudForwardIcon size={15} />
        </button>
      </Tooltip>
      <ConfirmModal
        open={confirmOpen}
        title={t('wb.handoff.confirmTitle')}
        detail={t('wb.handoff.confirmDetail')}
        tone="warning"
        confirmLabel={t('wb.handoff.confirmProceed')}
        cancelLabel={t('wb.handoff.confirmCancel')}
        busy={busy}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
      >
        {errorText !== null && (
          <p className="dsh_wb_caption is-err" role="alert">{errorText}</p>
        )}
      </ConfirmModal>
      <ConfirmModal
        open={errorModalOpen && !confirmOpen}
        title={t('wb.handoff.errorTitle')}
        detail={errorText ?? ''}
        tone="danger"
        confirmLabel={t('wb.handoff.close')}
        cancelLabel={t('wb.handoff.confirmCancel')}
        hideCancel={true}
        busy={false}
        onConfirm={handleCloseError}
        onCancel={handleCloseError}
      />
    </>
  )
}
