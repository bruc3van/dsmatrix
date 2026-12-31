import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { sessionFileAddress, type KnowledgeAttachmentRef } from '../../shared/types.ts'
import { formatUnknownError } from '../format.ts'
import { BookIcon, CloseIcon, FileIcon, FolderIcon, SlidersIcon } from '../icons.tsx'
import { attachmentKey, normalizeRelPath } from '../selection.ts'
import {
  detachAttachmentFromSession,
  resolveSessionWorkspace,
  safeGetClientService,
  type KnowledgeClientStore,
} from '../store.ts'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { Tooltip } from './Tooltip.tsx'

export interface SessionKnowledgeSectionProps {
  sessionId: string
  ctx: KnowledgeClientContext
  store: KnowledgeClientStore
  t: TranslateFn
  presentation?: 'docked' | 'overlay'
  dismissOverlay?: () => void
}

export interface SessionKnowledgeSectionActionsProps {
  sessionId: string
  ctx: KnowledgeClientContext
  store: KnowledgeClientStore
  t: TranslateFn
}

interface AttachmentScopeState {
  effective: KnowledgeAttachmentRef[]
  workspaceKeys: Set<string>
  sessionKeys: Set<string>
}

const EMPTY_STATE: AttachmentScopeState = {
  effective: [],
  workspaceKeys: new Set(),
  sessionKeys: new Set(),
}

export function SessionKnowledgeSection({
  sessionId,
  ctx,
  store,
  t,
  presentation,
  dismissOverlay,
}: SessionKnowledgeSectionProps) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const attachVersion = useSyncExternalStore(store.subscribe, store.getAttachmentsVersion)
  const [state, setState] = useState<AttachmentScopeState>(EMPTY_STATE)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const spaceNameById = useMemo(
    () => new Map(snap.spaces.map(space => [space.id, space.name])),
    [snap.spaces],
  )
  const syncedSpacesKey = useMemo(
    () => snap.spaces.filter(s => s.syncPolicy === 'auto' || s.subscribed).map(s => s.id).sort().join('\0'),
    [snap.spaces],
  )

  useEffect(() => {
    const remote = ctx.remote.knowledge
    if (remote === undefined) {
      setState(EMPTY_STATE)
      store.setEffectiveCount(sessionId, 0)
      return
    }
    let alive = true
    const ws = resolveSessionWorkspace(ctx, sessionId)
    void remote.getAttachments(sessionId, ws).then((res) => {
      if (!alive || !res.ok) return
      store.setEffectiveCount(sessionId, res.value.effective.length)
      setState({
        effective: res.value.effective,
        workspaceKeys: new Set(res.value.workspace.map(item => attachmentKey(item))),
        sessionKeys: new Set(res.value.session.map(item => attachmentKey(item))),
      })
    }).catch(() => undefined)
    return () => { alive = false }
  }, [attachVersion, ctx, sessionId, store, syncedSpacesKey])

  if (state.effective.length === 0) return null

  const openItem = (item: KnowledgeAttachmentRef, triggerEl?: { focus?: () => void; isConnected?: boolean } | null) => {
    if (item.kind === 'file') {
      const sidebarRight = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
      if (sidebarRight !== undefined && sidebarRight.mounted.getSnapshot() === sessionId && snap.knowledgeDir !== '') {
        const rel = normalizeRelPath(item.relPath)
        const abs = `${snap.knowledgeDir.replaceAll('\\', '/').replace(/\/+$/, '')}/${item.slug}/${rel}`
        sidebarRight.openResource(sessionFileAddress(sessionId, abs))
        if (presentation === 'overlay') dismissOverlay?.()
        return
      }
    }
    store.openAttachModal(sessionId, triggerEl)
    if (presentation === 'overlay') dismissOverlay?.()
  }

  const removeItem = async (item: KnowledgeAttachmentRef) => {
    setErrorMsg(null)
    try {
      const ok = await detachAttachmentFromSession(ctx, store, sessionId, item)
      if (!ok) setErrorMsg(t('browse.saveFail'))
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.saveFail'), t))
    }
  }

  const hasSynced = snap.spaces.some(space => space.syncPolicy === 'auto' || space.subscribed)

  return (
    <div className="dsh_kb_sessionSection" data-kb-session-list="">
      {errorMsg !== null && (
        <div className="dsh_kb_panelAlert is-err" role="alert">
          <span className="dsh_kb_inlineErrorText">{errorMsg}</span>
          <button
            type="button"
            className="dsh_kb_alertClose"
            aria-label={t('panel.dismiss')}
            onClick={() => setErrorMsg(null)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {state.effective.map((item) => {
        const key = attachmentKey(item)
        const normalizedRel = normalizeRelPath(item.relPath)
        const spaceLabel = spaceNameById.get(item.spaceId) ?? item.slug
        const fullPath = normalizedRel !== '' ? `${spaceLabel}/${normalizedRel}` : spaceLabel
        const primaryLabel = item.kind === 'space'
          ? spaceLabel
          : item.kind === 'directory'
            ? `${normalizedRel.split('/').at(-1) ?? normalizedRel}/`
            : (normalizedRel.split('/').at(-1) ?? normalizedRel)
        const parentRel = item.kind === 'space'
          ? ''
          : normalizedRel.split('/').slice(0, -1).join('/')
        const locationLabel = parentRel !== '' ? `${spaceLabel} / ${parentRel}` : spaceLabel
        const scopeLabels: string[] = []
        if (state.workspaceKeys.has(key)) scopeLabels.push(t('section.scopeWorkspace'))
        if (state.sessionKeys.has(key)) scopeLabels.push(t('section.scopeSession'))
        const detailText = item.kind === 'space'
          ? (scopeLabels.length > 0 ? `${item.slug} · ${scopeLabels.join(' / ')}` : item.slug)
          : (scopeLabels.length > 0 ? `${locationLabel} · ${scopeLabels.join(' / ')}` : locationLabel)
        return (
          <div key={key} data-session-panel-row="" data-kb-panel-row={key}>
            <button
              type="button"
              data-row-part="body"
              onClick={(e) => openItem(item, e.currentTarget as unknown as { focus?: () => void; isConnected?: boolean })}
            >
              <span data-row-part="icon" aria-hidden="true">
                {item.kind === 'space' ? <BookIcon size={16} /> : item.kind === 'directory' ? <FolderIcon size={16} /> : <FileIcon size={16} />}
              </span>
              <Tooltip label={fullPath} side="top" className="is-flex">
                <span data-row-part="lines">
                  <span data-row-part="content">{primaryLabel}</span>
                  <span data-row-part="detail">{detailText}</span>
                </span>
              </Tooltip>
            </button>
            <span data-row-part="menu">
              <Tooltip label={t('attach.remove')} side="top">
                <button
                  type="button"
                  aria-label={`${t('attach.remove')}: ${fullPath}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    void removeItem(item)
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </Tooltip>
            </span>
          </div>
        )
      })}
      {hasSynced && (
        <div data-session-panel-row="" data-kb-panel-manage="" className="dsh_kb_panelManageRow">
          <button
            type="button"
            data-row-part="body"
            onClick={(e) => {
              e.stopPropagation()
              store.openAttachModal(sessionId, e.currentTarget as unknown as { focus?: () => void; isConnected?: boolean })
              if (presentation === 'overlay') dismissOverlay?.()
            }}
          >
            <span data-row-part="icon" aria-hidden="true">
              <SlidersIcon size={14} />
            </span>
            <span data-row-part="content">{t('section.manageRow')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

export function SessionKnowledgeSectionActions({
  sessionId,
  store,
}: SessionKnowledgeSectionActionsProps) {
  const getCount = useCallback(() => store.getEffectiveCount(sessionId), [sessionId, store])
  const count = useSyncExternalStore(store.subscribe, getCount)
  if (count <= 0) return null
  return (
    <span className="dsh_kb_sectionCount" data-kb-section-count={count}>
      {count}
    </span>
  )
}
