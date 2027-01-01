import { logoToSafeImageUrl } from '../../../../packages/protocol/src/svg-sanitize.ts'
import { PRO_BRAND_MARK_DOTS, PRO_BRAND_WHALE_PATH } from '../../../pro/brand-mark.ts'
import type { ConnectionStatus } from '../types.ts'
import { rewriteBrandTitle } from './brand-title.ts'

const MANAGED_FAVICON_ATTR = 'data-dsmatrix-favicon'
const DEFAULT_BRAND_NAME = 'DSMatrix'

let cachedDefaultFaviconDataUrl: string | undefined

export function resolveDocumentBrandName(status: ConnectionStatus | null): string {
  const enterprise = status?.enterprise
  const isEnterprise = enterprise !== undefined && enterprise.mode !== 'personal'
  const customName = isEnterprise && typeof enterprise.branding?.appName === 'string'
    ? enterprise.branding.appName.trim()
    : ''
  return customName !== '' ? customName : DEFAULT_BRAND_NAME
}

export function createDefaultBrandFaviconDataUrl(): string {
  if (cachedDefaultFaviconDataUrl !== undefined) return cachedDefaultFaviconDataUrl
  // Keep geometry aligned with apps/console/logo.svg (rounded dark badge + 3x3 matrix plume + whale).
  const dots = PRO_BRAND_MARK_DOTS.map((dot) => {
    const x = 12 + dot.x * 0.8
    const y = 11.5 + dot.y * 0.8
    const size = dot.size * 0.8
    const rx = Number((dot.rx * 0.8).toFixed(2))
    const opacityAttr = dot.opacity < 1 ? ` fill-opacity="${String(dot.opacity)}"` : ''
    return `<rect x="${String(x)}" y="${String(y)}" width="${String(size)}" height="${String(size)}" rx="${String(rx)}" fill="#fff"${opacityAttr}/>`
  }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#1c1c1c"/>${dots}<path transform="translate(12 11.5) scale(.8)" fill="#fff" fill-rule="nonzero" d="${PRO_BRAND_WHALE_PATH}"/></svg>`
  cachedDefaultFaviconDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  return cachedDefaultFaviconDataUrl
}

export function resolveDocumentFaviconUrl(status: ConnectionStatus | null): string {
  const enterprise = status?.enterprise
  const isEnterprise = enterprise !== undefined && enterprise.mode !== 'personal'
  const rawLogo = isEnterprise && typeof enterprise.branding?.logoSvg === 'string'
    ? enterprise.branding.logoSvg.trim()
    : ''
  if (rawLogo !== '') {
    const safeUrl = logoToSafeImageUrl(rawLogo)
    if (safeUrl !== null) return safeUrl
  }
  return createDefaultBrandFaviconDataUrl()
}

export interface DocumentBrandSyncHandle {
  update(status: ConnectionStatus | null): void
  dispose(): void
}

function isElementWithTag(node: unknown, expectedTag: string): boolean {
  if (node === null || typeof node !== 'object') return false
  const tagName = (node as { tagName?: unknown }).tagName
  return typeof tagName === 'string' && tagName.toLowerCase() === expectedTag
}

function isLinkElement(node: Element): node is HTMLLinkElement {
  return node.tagName.toLowerCase() === 'link'
}

export function installDocumentBrandSync(
  doc: Document,
  initialStatus: ConnectionStatus | null = null,
): DocumentBrandSyncHandle {
  let currentStatus: ConnectionStatus | null = initialStatus
  let targetBrandName = resolveDocumentBrandName(initialStatus)
  let lastAppliedBrandName: string | undefined
  let lastAppliedFaviconHref: string | undefined
  let syncingTitle = false
  let syncingFavicon = false
  let disposed = false
  let managedIcon: HTMLLinkElement | null = null
  let adoptedFromServer = false
  let originalServerHref: string | null = null
  let originalServerType: string | null = null
  const removedIcons: HTMLLinkElement[] = []

  const canManageFavicon = (): boolean =>
    doc.head !== null
    && typeof doc.head.querySelectorAll === 'function'
    && typeof doc.head.appendChild === 'function'
    && typeof doc.createElement === 'function'

  const applyTitle = (): void => {
    if (disposed || syncingTitle) return
    const rawTitle = typeof doc.title === 'string' ? doc.title : ''
    let nextTitle = rawTitle
    let matched = false
    if (rawTitle.trim() === '') {
      nextTitle = targetBrandName
      matched = true
    } else {
      const rewritten = rewriteBrandTitle(rawTitle, targetBrandName, lastAppliedBrandName)
      nextTitle = rewritten.title
      matched = rewritten.matched
    }
    if (matched) lastAppliedBrandName = targetBrandName
    if (nextTitle === rawTitle) return
    syncingTitle = true
    try {
      doc.title = nextTitle
    } finally {
      syncingTitle = false
    }
  }

  const applyFavicon = (): void => {
    if (disposed || syncingFavicon || !canManageFavicon() || doc.head === null) return
    syncingFavicon = true
    try {
      const existingIcons = Array.from(doc.head.querySelectorAll('link[rel~="icon"]'))
      for (const el of existingIcons) {
        if (!isLinkElement(el)) continue
        if (el.getAttribute(MANAGED_FAVICON_ATTR) === '1') {
          if (managedIcon === null) {
            managedIcon = el
            const preHref = el.getAttribute('href')
            if (preHref !== null && preHref.trim() !== '') {
              adoptedFromServer = true
              originalServerHref = preHref
              originalServerType = el.getAttribute('type')
            }
          } else if (el !== managedIcon) {
            el.remove()
          }
          continue
        }
        el.remove()
        removedIcons.push(el)
      }

      // Keep server-injected tenant favicon untouched until live workbench status resolves, avoiding first-paint flicker.
      if (currentStatus === null && adoptedFromServer && managedIcon !== null && managedIcon.parentNode === doc.head) {
        lastAppliedFaviconHref = managedIcon.getAttribute('href') ?? undefined
        return
      }

      const nextHref = resolveDocumentFaviconUrl(currentStatus)
      if (managedIcon === null || managedIcon.parentNode !== doc.head) {
        adoptedFromServer = false
        originalServerHref = null
        originalServerType = null
        managedIcon = doc.createElement('link')
        managedIcon.setAttribute('rel', 'icon')
        managedIcon.setAttribute(MANAGED_FAVICON_ATTR, '1')
        doc.head.appendChild(managedIcon)
      }
      if (lastAppliedFaviconHref !== nextHref || managedIcon.getAttribute('href') !== nextHref) {
        managedIcon.setAttribute('href', nextHref)
        if (nextHref.startsWith('data:image/svg+xml')) {
          managedIcon.setAttribute('type', 'image/svg+xml')
        } else {
          managedIcon.removeAttribute('type')
        }
        lastAppliedFaviconHref = nextHref
      }
    } finally {
      syncingFavicon = false
    }
  }

  applyTitle()
  applyFavicon()

  let headObserver: MutationObserver | undefined
  let titleObserver: MutationObserver | undefined
  let observedTitleEl: Element | null = null

  const bindTitleObserver = (): void => {
    if (disposed || typeof MutationObserver !== 'function' || doc.head === null) return
    if (typeof doc.head.querySelector !== 'function') return
    const titleEl = doc.head.querySelector('title')
    if (titleEl === observedTitleEl) return
    titleObserver?.disconnect()
    titleObserver = undefined
    observedTitleEl = titleEl
    if (titleEl !== null) {
      titleObserver = new MutationObserver(() => {
        if (!disposed) applyTitle()
      })
      titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true })
    }
  }

  if (typeof MutationObserver === 'function' && doc.head !== null) {
    bindTitleObserver()
    headObserver = new MutationObserver((records) => {
      if (disposed) return
      let sawTitleChange = records.length === 0
      let sawLinkChange = records.length === 0
      for (const rec of records) {
        if (isElementWithTag(rec.target, 'title')) sawTitleChange = true
        for (const node of Array.from(rec.addedNodes ?? [])) {
          if (isElementWithTag(node, 'title')) sawTitleChange = true
          if (isElementWithTag(node, 'link')) sawLinkChange = true
        }
        for (const node of Array.from(rec.removedNodes ?? [])) {
          if (isElementWithTag(node, 'title')) sawTitleChange = true
          if (isElementWithTag(node, 'link')) sawLinkChange = true
        }
      }
      if (sawTitleChange) {
        bindTitleObserver()
        applyTitle()
      }
      if (sawLinkChange && !syncingFavicon && canManageFavicon() && doc.head !== null) {
        const hasUnmanagedIcon = Array.from(doc.head.querySelectorAll('link[rel~="icon"]'))
          .some((el) => el.getAttribute(MANAGED_FAVICON_ATTR) !== '1')
        if (hasUnmanagedIcon || managedIcon === null || managedIcon.parentNode !== doc.head) {
          applyFavicon()
        }
      }
    })
    headObserver.observe(doc.head, { childList: true })
  }

  return {
    update(status: ConnectionStatus | null): void {
      if (disposed) return
      currentStatus = status
      targetBrandName = resolveDocumentBrandName(status)
      applyTitle()
      applyFavicon()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      headObserver?.disconnect()
      headObserver = undefined
      titleObserver?.disconnect()
      titleObserver = undefined
      observedTitleEl = null
      if (managedIcon !== null) {
        if (adoptedFromServer && originalServerHref !== null) {
          managedIcon.setAttribute('href', originalServerHref)
          if (originalServerType !== null) managedIcon.setAttribute('type', originalServerType)
          else managedIcon.removeAttribute('type')
        } else if (managedIcon.parentNode !== null) {
          managedIcon.remove()
        }
      }
      managedIcon = null
      adoptedFromServer = false
      if (doc.head !== null && typeof doc.head.appendChild === 'function') {
        for (const icon of removedIcons) {
          if (icon.parentNode === null) doc.head.appendChild(icon)
        }
      }
      removedIcons.length = 0
    },
  }
}
