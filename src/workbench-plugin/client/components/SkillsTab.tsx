import { useEffect, useMemo, useRef, useState } from 'react'
import {
  analyzeSkillPackage,
  buildSkillPackageFromEntries,
  detectSecretFindings,
  isIgnoredSkillPath,
  isScriptPath,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_CHARS,
  MAX_SKILL_ZIP_BYTES,
  parseSkillZip,
  sortSkillFilePaths,
  type BuiltSkillPackage,
  type SkillSecretFinding,
} from '@dsmatrix/protocol/skill-package'
import { SearchIcon } from '../icons.tsx'
import type { CompanySkillItem, CompanySkillSubmissionItem, TranslateFn } from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import { Tooltip } from './Tooltip.tsx'

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]):not([tabindex="-1"]):not(.dsh_wb_hiddenInput), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

type SkillFilter = 'all' | 'profile' | 'everyone' | 'optional' | 'installed'
type SubmitMode = 'edit' | 'zip' | 'folder'

export interface SkillsTabProps {
  mode: 'file' | 'server' | 'invalid'
  skills: CompanySkillItem[]
  submissions?: CompanySkillSubmissionItem[]
  loading: boolean
  error: string | null
  t: TranslateFn
  embedded?: boolean
  externalQuery?: string
  openSubmitEpoch?: number
  onRefresh: () => Promise<void>
  onToggleSkill: (skill: CompanySkillItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
  onSubmitSkill?: (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => Promise<{ ok: boolean; error?: string }>
  onWithdrawSkillSubmission?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onOpenSkillChat?: () => Promise<{ ok: boolean; reason?: 'unavailable' | 'draft-exists' | 'cancelled' | 'failed'; message?: string }>
}

const DEFAULT_SKILL_MD = `---
name: my-skill
description: Brief description of what this skill helps with
---

# Instructions

1. Step one
2. Step two
`

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

async function inflateRawBrowser(compressed: Uint8Array): Promise<Uint8Array> {
  const DecompressionCtor = (globalThis as { DecompressionStream?: new (format: string) => { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> } }).DecompressionStream
  if (typeof DecompressionCtor !== 'function') {
    throw new Error('deflate_unsupported')
  }
  const ds = new DecompressionCtor('deflate-raw')
  const writer = ds.writable.getWriter()
  const copy = new Uint8Array(compressed.byteLength)
  copy.set(compressed)
  void writer.write(copy).then(() => writer.close(), () => {})
  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) {
      total += value.byteLength
      if (total > MAX_SKILL_FILE_BYTES) {
        void reader.cancel().catch(() => {})
        void writer.abort().catch(() => {})
        throw new Error('file_too_large')
      }
      chunks.push(value)
    }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export function SkillsTab({
  mode,
  skills,
  submissions = [],
  loading,
  error,
  t,
  embedded = false,
  externalQuery,
  openSubmitEpoch = 0,
  onRefresh,
  onToggleSkill,
  onSubmitSkill,
  onWithdrawSkillSubmission,
  onOpenSkillChat,
}: SkillsTabProps) {
  const [localQuery, setLocalQuery] = useState('')
  const query = externalQuery ?? localQuery
  const [filter, setFilter] = useState<SkillFilter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)

  const [submitOpen, setSubmitOpen] = useState(false)
  const lastSubmitEpochRef = useRef<number>(0)
  useEffect(() => {
    if (openSubmitEpoch > 0 && openSubmitEpoch !== lastSubmitEpochRef.current) {
      lastSubmitEpochRef.current = openSubmitEpoch
      setSubmitError(null)
      setSubmitOpen(true)
    }
  }, [openSubmitEpoch])
  const [submitMode, setSubmitMode] = useState<SubmitMode>('edit')
  const [skillId, setSkillId] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [content, setContent] = useState(DEFAULT_SKILL_MD)
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [importedPkg, setImportedPkg] = useState<BuiltSkillPackage | null>(null)
  const [activeFilePath, setActiveFilePath] = useState('SKILL.md')
  const [pkgFatalError, setPkgFatalError] = useState<string | null>(null)

  const zipInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const modalRef = useRef<HTMLDivElement | null>(null)
  const skillIdInputRef = useRef<HTMLInputElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const importSeqRef = useRef<number>(0)
  const nextImportSeq = (): number => {
    const next = (importSeqRef.current ?? 0) + 1
    importSeqRef.current = next
    return next
  }

  const readOnly = mode !== 'server'
  const closeSubmitModal = (): void => {
    nextImportSeq()
    setSubmitError(null)
    setSubmitOpen(false)
  }

  useEffect(() => {
    if (!submitOpen || typeof document === 'undefined') return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (skillIdInputRef.current !== null) {
      skillIdInputRef.current.focus()
    } else {
      modalRef.current?.focus()
    }
    return () => {
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      prev?.focus()
    }
  }, [submitOpen])

  useEffect(() => {
    if (!submitOpen || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submitting) {
        nextImportSeq()
        setSubmitError(null)
        setSubmitOpen(false)
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = modalRef.current
      if (container === null) return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !focusables.includes(active as HTMLElement)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || !focusables.includes(active as HTMLElement)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [submitOpen, submitting])

  const hasProfileSkills = useMemo(() => skills.some(item => item.distribution === 'profile'), [skills])
  const effectiveFilter: SkillFilter = readOnly || (!hasProfileSkills && filter === 'profile') ? 'all' : filter

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((item) => {
      if (effectiveFilter === 'profile' && item.distribution !== 'profile') return false
      if (effectiveFilter === 'everyone' && item.distribution !== 'everyone') return false
      if (effectiveFilter === 'optional' && item.distribution !== 'optional') return false
      if (effectiveFilter === 'installed' && !item.installed) return false
      if (q !== '') {
        const hay = `${item.title} ${item.description ?? ''} ${item.id} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [skills, query, effectiveFilter])

  const effectiveFiles = useMemo<Record<string, string>>(
    () => (importedPkg !== null ? { ...importedPkg.files, 'SKILL.md': content } : { 'SKILL.md': content }),
    [importedPkg, content],
  )

  const importedFilePaths = useMemo(
    () => (importedPkg === null ? [] : sortSkillFilePaths(Object.keys(effectiveFiles))),
    [importedPkg, effectiveFiles],
  )

  const liveValidation = useMemo(() => {
    const analysis = analyzeSkillPackage(effectiveFiles)
    const findings: SkillSecretFinding[] = detectSecretFindings(effectiveFiles)
    if (importedPkg !== null) {
      for (const item of importedPkg.secretFindings) {
        if (item.reason === 'sensitive_file' && !findings.some(existing => existing.path === item.path && existing.reason === item.reason)) {
          findings.push(item)
        }
      }
    }
    const errors: string[] = []
    if (importedPkg !== null && importedPkg.errors.includes('too_many_files')) {
      errors.push('too_many_files')
    }
    if (utf8ByteLength(content) > MAX_SKILL_FILE_BYTES) {
      errors.push('file_too_large')
    }
    if (analysis.totalChars > MAX_SKILL_TOTAL_CHARS) {
      errors.push('skill_too_large')
    }
    if (findings.length > 0) {
      errors.push('sensitive_skill_file')
    }
    return { analysis, findings, errors }
  }, [effectiveFiles, importedPkg, content])

  const livePkgError = useMemo(() => {
    if (pkgFatalError !== null) return pkgFatalError
    if (liveValidation.findings.length > 0) {
      const items = liveValidation.findings.slice(0, 5).map(item => `${item.path} (${item.reason})`).join(', ')
      return t('wb.skills.pkgSecretErr', { items })
    }
    if (liveValidation.errors.length > 0) {
      return t('wb.skills.pkgParseErr', { reason: liveValidation.errors.join(', ') })
    }
    return null
  }, [pkgFatalError, liveValidation, t])

  const applyImportedPackage = (pkg: BuiltSkillPackage, fatalError?: string): void => {
    if (fatalError !== undefined) {
      setImportedPkg(null)
      setPkgFatalError(t('wb.skills.pkgParseErr', { reason: fatalError }))
      return
    }
    setPkgFatalError(null)
    setImportedPkg(pkg)
    if (pkg.skillId !== '') setSkillId(pkg.skillId)
    if (pkg.title !== '') setTitle(pkg.title)
    if (pkg.description !== '') setDescription(pkg.description)
    const skillMd = pkg.files['SKILL.md']
    if (typeof skillMd === 'string') setContent(skillMd)
    const paths = sortSkillFilePaths(Object.keys(pkg.files))
    setActiveFilePath(paths[0] ?? 'SKILL.md')
  }

  const handleZipSelected = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const seq = nextImportSeq()
    if (file.size > MAX_SKILL_ZIP_BYTES) {
      setPkgFatalError(t('wb.skills.zipTooLarge', {
        max: String(Math.round(MAX_SKILL_ZIP_BYTES / (1024 * 1024))),
      }))
      return
    }
    try {
      const buffer = await file.arrayBuffer()
      if (seq !== importSeqRef.current) return
      const fallbackName = file.name.replace(/\.zip$/i, '')
      const parsed = await parseSkillZip(new Uint8Array(buffer), inflateRawBrowser, { fallbackName })
      if (seq !== importSeqRef.current) return
      applyImportedPackage(parsed, parsed.ok ? undefined : parsed.fatalError)
    } catch (err) {
      if (seq !== importSeqRef.current) return
      applyImportedPackage(
        {
          ok: false,
          skillId: '',
          title: '',
          description: '',
          files: {},
          filePaths: [],
          scriptFiles: [],
          totalBytes: 0,
          totalChars: 0,
          ignoredCount: 0,
          ignoredDirs: [],
          skippedFiles: [],
          secretFindings: [],
          analysis: { fileCount: 0, totalChars: 0, scriptFiles: [], languages: [], riskSignals: [] },
          errors: ['zip_invalid'],
        },
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  const handleFolderSelected = async (fileList: FileList | null): Promise<void> => {
    if (fileList === null || fileList.length === 0) return
    const seq = nextImportSeq()
    const MAX_FOLDER_SCAN_ENTRIES = 10_000
    try {
      const entries: Array<{ relativePath: string; size: number; readBytes: () => Promise<Uint8Array> }> = []
      let ignoredSkipped = 0
      let truncated = false
      for (let i = 0; i < fileList.length; i += 1) {
        const file = fileList[i]
        if (file === undefined) continue
        const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
        if (isIgnoredSkillPath(relativePath)) {
          ignoredSkipped += 1
          continue
        }
        entries.push({
          relativePath,
          size: file.size,
          readBytes: async () => new Uint8Array(await file.arrayBuffer()),
        })
        if (entries.length >= MAX_FOLDER_SCAN_ENTRIES) {
          truncated = i + 1 < fileList.length
          break
        }
      }
      if (entries.length === 0) {
        setPkgFatalError(t('wb.skills.folderEmpty'))
        return
      }
      const built = await buildSkillPackageFromEntries(entries)
      if (seq !== importSeqRef.current) return
      applyImportedPackage(
        ignoredSkipped > 0 ? { ...built, ignoredCount: built.ignoredCount + ignoredSkipped } : built,
        truncated ? t('wb.skills.folderTruncated', { max: String(MAX_FOLDER_SCAN_ENTRIES) }) : undefined,
      )
    } catch (err) {
      if (seq !== importSeqRef.current) return
      setPkgFatalError(t('wb.skills.pkgParseErr', { reason: err instanceof Error ? err.message : String(err) }))
    }
  }

  const handleClearPackage = (): void => {
    nextImportSeq()
    setImportedPkg(null)
    setPkgFatalError(null)
    setActiveFilePath('SKILL.md')
  }

  const handleOpenChat = async (): Promise<void> => {
    if (onOpenSkillChat === undefined) {
      setFeedback({ text: t('wb.skills.chatUnavailable'), isError: false })
      return
    }
    const res = await onOpenSkillChat()
    if (res.ok) return
    if (res.reason === 'draft-exists') {
      setFeedback({ text: t('wb.skills.chatDraftExists'), isError: false })
      return
    }
    setFeedback({ text: res.message ?? t('wb.skills.chatUnavailable'), isError: res.reason === 'failed' })
  }

  const handleToggle = async (skill: CompanySkillItem, nextInstalled: boolean): Promise<void> => {
    setBusyId(skill.id)
    setFeedback({ text: nextInstalled ? t('wb.skills.installing') : t('wb.skills.removing'), isError: false })
    try {
      const result = await onToggleSkill(skill, nextInstalled)
      if (!result.saved) throw new Error(result.error ?? 'Operation failed')
      const synced = result.synced === true
      const text = nextInstalled
        ? synced ? t('wb.skills.installedOk', { name: skill.title }) : t('wb.skills.installedPending', { name: skill.title })
        : synced ? t('wb.skills.removedOk', { name: skill.title }) : t('wb.skills.removedPending', { name: skill.title })
      setFeedback({ text, isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyId(null)
    }
  }

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (onSubmitSkill === undefined || submitting) return
    if (liveValidation.errors.length > 0) {
      setSubmitError(livePkgError ?? t('wb.skills.submitMissingSkillMd'))
      return
    }
    const trimmedId = skillId.trim()
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(trimmedId)) {
      setSubmitError(t('wb.skills.submitInvalidId'))
      return
    }
    if (content.trim() === '' || !Object.hasOwn(effectiveFiles, 'SKILL.md')) {
      setSubmitError(t('wb.skills.submitMissingSkillMd'))
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await onSubmitSkill({
        skillId: trimmedId,
        title: title.trim(),
        ...description.trim() !== '' && { description: description.trim() },
        files: effectiveFiles,
        ...note.trim() !== '' && { note: note.trim() },
      })
      if (!res.ok) throw new Error(res.error ?? 'Submit failed')
      setFeedback({ text: t('wb.skills.submitOk', { name: title.trim() || skillId.trim() }), isError: false })
      setSkillId('')
      setTitle('')
      setDescription('')
      setContent(DEFAULT_SKILL_MD)
      setNote('')
      setImportedPkg(null)
      setPkgFatalError(null)
      setSubmitMode('edit')
      setActiveFilePath('SKILL.md')
      setSubmitError(null)
      setSubmitOpen(false)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleWithdrawSubmission = async (id: string): Promise<void> => {
    if (onWithdrawSkillSubmission === undefined || withdrawingId !== null) return
    setWithdrawingId(id)
    setFeedback(null)
    try {
      const res = await onWithdrawSkillSubmission(id)
      if (!res.ok) throw new Error(res.error ?? 'Withdraw failed')
      setFeedback({ text: t('wb.skills.withdrawOk'), isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setWithdrawingId(null)
    }
  }

  const blockedByPkg = liveValidation.errors.length > 0

  return (
    <div className="dsh_wb_inner">
      {!embedded && mode === 'file' && (
        <div className="dsh_wb_notice">{t('wb.skills.fileModeNote')}</div>
      )}

      <div className="dsh_wb_toolbar">
        <div className="dsh_wb_toolbarLeft">
          {!embedded && (
            <div className="dsh_wb_searchWrap">
              <span className="dsh_wb_searchIcon"><SearchIcon /></span>
              <input
                type="search"
                className="dsh_wb_input has-icon"
                value={query}
                placeholder={t('wb.searchPlaceholder')}
                onChange={(event) => { setLocalQuery(event.target.value) }}
              />
            </div>
          )}
          <div className="dsh_wb_filters">
            {!readOnly && ([
              ['all', 'wb.filter.all'],
              ...hasProfileSkills ? [['profile', 'wb.filter.profile'] as const] : [],
              ['everyone', 'wb.filter.everyone'],
              ['optional', 'wb.filter.optional'],
              ['installed', 'wb.filter.installed'],
            ] as const).map(([key, labelKey]) => (
              <button
                key={key}
                type="button"
                aria-pressed={effectiveFilter === key ? 'true' : 'false'}
                className={`dsh_wb_filterPill ${effectiveFilter === key ? 'is-active' : ''}`}
                onClick={() => { setFilter(key) }}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="dsh_wb_toolbarActions">
          {!readOnly && onOpenSkillChat !== undefined && (
            <button
              type="button"
              className="dsh_wb_btn"
              onClick={() => { void handleOpenChat() }}
            >
              {t('wb.skills.chatSubmitBtn')}
            </button>
          )}
          {!readOnly && onSubmitSkill !== undefined && (
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              onClick={() => {
                setSubmitError(null)
                setSubmitOpen(true)
              }}
            >
              {t('wb.skills.submitBtn')}
            </button>
          )}
          {!embedded && (
            <button
              type="button"
              className="dsh_wb_btn"
              disabled={loading}
              onClick={() => { void onRefresh() }}
            >
              {t('wb.refresh')}
            </button>
          )}
        </div>
      </div>

      {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
      {feedback !== null && (
        <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}

      {!readOnly && submitOpen && onSubmitSkill !== undefined && (
        <div
          className="dsh_wb_modalBackdrop"
          role="presentation"
          onClick={() => {
            if (!submitting) {
              closeSubmitModal()
            }
          }}
        >
          <div
            ref={modalRef}
            tabIndex={-1}
            className="dsh_wb_modalCard dsh_wb_skillModal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dsh-wb-skill-submit-title"
            onClick={(event) => { event.stopPropagation() }}
          >
            <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
              <div className="dsh_wb_kb_modalTitleWrap">
                <h2 id="dsh-wb-skill-submit-title" className="dsh_wb_modalTitle">{t('wb.skills.submitTitle')}</h2>
                <div className="dsh_wb_kb_modalSub">{t('wb.skills.submitDesc')}</div>
              </div>
              <Tooltip label={t('wb.password.cancelBtn')}>
                <button
                  type="button"
                  className="dsh_wb_kb_iconClose"
                  aria-label={t('wb.password.cancelBtn')}
                  disabled={submitting}
                  onClick={() => {
                    closeSubmitModal()
                  }}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                    <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
                  </svg>
                </button>
              </Tooltip>
            </div>
            <form onSubmit={(event) => { void handleSubmit(event) }} className="dsh_wb_skillModalForm">
              <div className="dsh_wb_modalBody dsh_wb_kb_modalBody">
                <div className="dsh_wb_skillModeBar" role="tablist">
                  {([
                    ['edit', 'wb.skills.modeEdit'],
                    ['zip', 'wb.skills.modeZip'],
                    ['folder', 'wb.skills.modeFolder'],
                  ] as const).map(([key, labelKey]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      disabled={submitting}
                      aria-selected={submitMode === key ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${submitMode === key ? 'is-active' : ''}`}
                      onClick={() => {
                        nextImportSeq()
                        setSubmitMode(key)
                        if (key === 'edit') setPkgFatalError(null)
                      }}
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>

                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  tabIndex={-1}
                  disabled={submitting}
                  className="dsh_wb_hiddenInput"
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    event.target.value = ''
                    void handleZipSelected(file)
                  }}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  tabIndex={-1}
                  disabled={submitting}
                  className="dsh_wb_hiddenInput"
                  {...({ webkitdirectory: '' } as Record<string, string>)}
                  onChange={(event) => {
                    const files = event.target.files
                    void handleFolderSelected(files)
                    event.target.value = ''
                  }}
                />

                <div className="dsh_wb_formStack">
                {(submitMode === 'zip' || submitMode === 'folder' || importedPkg !== null) && (
                  <div className="dsh_wb_actionRow">
                    {submitMode === 'zip' && (
                      <button type="button" className="dsh_wb_btn" disabled={submitting} onClick={() => { zipInputRef.current?.click() }}>
                        {t('wb.skills.pickZip')}
                      </button>
                    )}
                    {submitMode === 'folder' && (
                      <button type="button" className="dsh_wb_btn" disabled={submitting} onClick={() => { folderInputRef.current?.click() }}>
                        {t('wb.skills.pickFolder')}
                      </button>
                    )}
                    {importedPkg !== null && (
                      <button type="button" className="dsh_wb_btn" disabled={submitting} onClick={handleClearPackage}>
                        {t('wb.skills.clearPackage')}
                      </button>
                    )}
                  </div>
                )}

                {submitError !== null && (
                  <div className="dsh_wb_notice is-err" role="alert">{submitError}</div>
                )}

                {livePkgError !== null && livePkgError !== submitError && (
                  <div className="dsh_wb_notice is-err" role="alert">{livePkgError}</div>
                )}

                {importedPkg !== null && (
                  <div className="dsh_wb_skillPkgMeta">
                    <span className="dsh_wb_badge is-ok">
                      {t('wb.skills.pkgSummary', {
                        files: liveValidation.analysis.fileCount,
                        scripts: liveValidation.analysis.scriptFiles.length,
                        chars: liveValidation.analysis.totalChars,
                      })}
                    </span>
                    {importedPkg.ignoredCount > 0 && (
                      <span>{t('wb.skills.pkgIgnored', { n: importedPkg.ignoredCount })}</span>
                    )}
                    {importedPkg.skippedFiles.length > 0 && (
                      <span>{t('wb.skills.pkgSkipped', { n: importedPkg.skippedFiles.length })}</span>
                    )}
                  </div>
                )}

                <div className="dsh_wb_splitGrid">
                  <label className="dsh_wb_fieldCol">
                    <span>{t('wb.skills.submitId')}</span>
                    <input
                      ref={skillIdInputRef}
                      type="text"
                      className="dsh_wb_input"
                      value={skillId}
                      disabled={submitting}
                      placeholder={t('wb.skills.submitIdPlaceholder')}
                      onChange={(event) => { setSkillId(event.target.value) }}
                      required
                    />
                  </label>
                  <label className="dsh_wb_fieldCol">
                    <span>{t('wb.skills.submitName')}</span>
                    <input
                      type="text"
                      className="dsh_wb_input"
                      value={title}
                      disabled={submitting}
                      placeholder={t('wb.skills.submitNamePlaceholder')}
                      onChange={(event) => { setTitle(event.target.value) }}
                      required
                    />
                  </label>
                </div>
                <label className="dsh_wb_fieldCol">
                  <span>{t('wb.skills.submitSummary')}</span>
                  <input
                    type="text"
                    className="dsh_wb_input"
                    value={description}
                    disabled={submitting}
                    placeholder={t('wb.skills.submitSummaryPlaceholder')}
                    onChange={(event) => { setDescription(event.target.value) }}
                  />
                </label>

                {importedPkg !== null && importedFilePaths.length > 0 ? (
                  <div className="dsh_wb_skillFileSplit">
                    <div className="dsh_wb_skillFileList" role="tablist">
                      {importedFilePaths.map(path => (
                        <button
                          key={path}
                          type="button"
                          role="tab"
                          aria-selected={activeFilePath === path ? 'true' : 'false'}
                          className={`dsh_wb_skillFileItem ${activeFilePath === path ? 'is-active' : ''}`}
                          onClick={() => { setActiveFilePath(path) }}
                        >
                          <span className="dsh_wb_skillFileName">{path}</span>
                          {isScriptPath(path) && <span className="dsh_wb_badge">JS/PY</span>}
                        </button>
                      ))}
                    </div>
                    <div className="dsh_wb_skillFilePreview">
                      <div className="dsh_wb_skillPkgMeta">
                        <span className="dsh_wb_mono">{activeFilePath}</span>
                        {activeFilePath !== 'SKILL.md' && <span>{t('wb.skills.pkgReadOnly')}</span>}
                      </div>
                      {activeFilePath === 'SKILL.md' ? (
                        <textarea
                          className="dsh_wb_input dsh_wb_textarea"
                          rows={9}
                          value={content}
                          disabled={submitting}
                          onChange={(event) => { setContent(event.target.value) }}
                          required
                        />
                      ) : (
                        <pre className="dsh_wb_skillCode">{importedPkg.files[activeFilePath] ?? ''}</pre>
                      )}
                    </div>
                  </div>
                ) : (
                  <label className="dsh_wb_fieldCol">
                    <span>{t('wb.skills.submitContent')}</span>
                    <textarea
                      className="dsh_wb_input dsh_wb_textarea"
                      rows={7}
                      value={content}
                      disabled={submitting}
                      onChange={(event) => { setContent(event.target.value) }}
                      required
                    />
                  </label>
                )}

                <label className="dsh_wb_fieldCol">
                  <span>{t('wb.skills.submitNote')}</span>
                  <input
                    type="text"
                    className="dsh_wb_input"
                    value={note}
                    disabled={submitting}
                    placeholder={t('wb.skills.submitNotePlaceholder')}
                    onChange={(event) => { setNote(event.target.value) }}
                  />
                </label>
                </div>
              </div>
              <div className="dsh_wb_modalActions">
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={submitting}
                  onClick={() => {
                    closeSubmitModal()
                  }}
                >
                  {t('wb.password.cancelBtn')}
                </button>
                <button type="submit" className="dsh_wb_btn is-primary" disabled={submitting || blockedByPkg}>
                  {submitting ? t('wb.skills.submitting') : t('wb.skills.submitSend')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="dsh_wb_empty">
          {skills.length === 0 ? t('wb.skills.empty') : t('wb.skills.noMatch')}
        </div>
      ) : (
        <div className="dsh_wb_grid">
          {filtered.map((skill) => {
            const busy = busyId === skill.id
            return (
              <section key={skill.id} className="dsh_wb_card">
                <div className="dsh_wb_cardHead">
                  <h3 className="dsh_wb_cardTitle">{skill.title}</h3>
                  <span className="dsh_wb_badge">v{skill.version}</span>
                </div>
                {skill.description !== undefined && skill.description !== '' && (
                  <p className="dsh_wb_cardDesc">{skill.description}</p>
                )}
                {skill.sourceProfiles !== undefined && skill.sourceProfiles.length > 0 && (
                  <p className="dsh_wb_cardDesc">
                    {t('wb.skills.fromProfile', { names: skill.sourceProfiles.join(' / ') })}
                  </p>
                )}
                <div className="dsh_wb_cardFoot">
                  {skill.distribution === 'profile' ? (
                    <span className="dsh_wb_badge is-ok">{t('wb.skills.profileBadge')}</span>
                  ) : skill.distribution === 'everyone' || readOnly ? (
                    <span className="dsh_wb_badge is-ok">{t('wb.skills.everyoneBadge')}</span>
                  ) : (
                    <>
                      {skill.installed ? (
                        <span className="dsh_wb_badge is-ok">{t('wb.skills.installedBadge')}</span>
                      ) : (
                        <span className="dsh_wb_badge">{t('wb.filter.optional')}</span>
                      )}
                      <button
                        type="button"
                        className={`dsh_wb_btn ${skill.installed ? 'is-danger' : ''}`}
                        disabled={busy || busyId !== null}
                        onClick={() => { void handleToggle(skill, !skill.installed) }}
                      >
                        {skill.installed ? t('wb.skills.remove') : t('wb.skills.install')}
                      </button>
                    </>
                  )}
                </div>
              </section>
            )
          })}
        </div>
      )}

      {!readOnly && submissions.length > 0 && (
        <section className="dsh_wb_card">
          <div className="dsh_wb_cardHead">
            <h3 className="dsh_wb_cardTitle">{t('wb.skills.mySubmissions')}</h3>
            <span className="dsh_wb_badge">{submissions.length}</span>
          </div>
          <div className="dsh_wb_subList">
            {submissions.map((sub) => {
              const badgeCls = sub.status === 'approved' ? 'is-ok' : sub.status === 'rejected' ? 'is-err' : ''
              const badgeLabel = sub.status === 'approved'
                ? t('wb.skills.subApproved')
                : sub.status === 'rejected'
                  ? t('wb.skills.subRejected')
                  : t('wb.skills.subPending')
              return (
                <div key={sub.id} className="dsh_wb_subRow">
                  <div className="dsh_wb_subRowMain">
                    <div className="dsh_wb_subRowTitle">
                      <span>{sub.title}</span>
                      <span className="dsh_wb_mono">({sub.skillId})</span>
                    </div>
                    {sub.reviewNote !== undefined && sub.reviewNote !== '' && (
                      <div className="dsh_wb_cardDesc">{t('wb.skills.reviewNote', { note: sub.reviewNote })}</div>
                    )}
                  </div>
                  <div className="dsh_wb_subBadges">
                    {sub.fileCount !== undefined && (
                      <span className="dsh_wb_badge">{t('wb.skills.pkgFileBadge', { files: sub.fileCount })}</span>
                    )}
                    {sub.scriptCount !== undefined && sub.scriptCount > 0 && (
                      <span className="dsh_wb_badge">{t('wb.skills.pkgScriptBadge', { scripts: sub.scriptCount })}</span>
                    )}
                    <span className={`dsh_wb_badge ${badgeCls}`}>{badgeLabel}</span>
                    {sub.status === 'pending' && onWithdrawSkillSubmission !== undefined && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={withdrawingId !== null}
                        onClick={() => { void handleWithdrawSubmission(sub.id) }}
                      >
                        {t('wb.skills.withdrawBtn')}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
