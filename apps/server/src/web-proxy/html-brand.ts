import { logoToSafeImageUrl, rewriteBrandTitle, type EnterpriseBranding } from '@dsmatrix/protocol'
import { escapeHtml } from '../http.ts'

const HEAD_FALLBACK_SCAN_BYTES = 16_384
const TITLE_OPEN_TAG_RE = /<title(?:\s[^<>]*)?>/iu
const TITLE_CLOSE_TAG_RE = /<\/title\s*>/iu
const LINK_TAG_RE = /<link\b[^<>]*>/giu
const HTML_ATTR_RE = /\b([a-z][a-z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu
const UPSTREAM_FAVICON_HREF_RE = /^(?:\.?\/)?favicon(?:-dark)?\.svg(?:[?#].*)?$/iu
const BASIC_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|mdash|#39|#x27|#8212|#x2014);/giu

const BASIC_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&#x27;': "'",
  '&mdash;': '—',
  '&#8212;': '—',
  '&#x2014;': '—',
}

function decodeBasicHtmlEntities(raw: string): string {
  return raw.replace(BASIC_ENTITY_RE, (token) => BASIC_ENTITIES[token.toLowerCase()] ?? token)
}

function parseLinkAttributes(tag: string): { readonly rel: string; readonly href: string } {
  let rel = ''
  let href = ''
  HTML_ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HTML_ATTR_RE.exec(tag)) !== null) {
    const name = (match[1] ?? '').toLowerCase()
    const val = match[2] ?? match[3] ?? match[4] ?? ''
    if (name === 'rel') rel = val
    else if (name === 'href') href = val
  }
  return { rel, href }
}

function isUpstreamFaviconLink(tag: string): boolean {
  const { rel, href } = parseLinkAttributes(tag)
  if (rel === '' || href === '') return false
  const relTokens = rel.toLowerCase().split(/\s+/u)
  if (!relTokens.includes('icon')) return false
  return UPSTREAM_FAVICON_HREF_RE.test(href.trim())
}

function rewriteHeadTitle(headPart: string, targetTitle: string): { html: string; matched: boolean } {
  const openMatch = TITLE_OPEN_TAG_RE.exec(headPart)
  if (openMatch === null) return { html: headPart, matched: false }
  const contentStart = openMatch.index + openMatch[0].length
  const afterOpen = headPart.slice(contentStart)
  const closeMatch = TITLE_CLOSE_TAG_RE.exec(afterOpen)
  if (closeMatch === null) return { html: headPart, matched: false }
  const rawInner = afterOpen.slice(0, closeMatch.index)
  const decoded = decodeBasicHtmlEntities(rawInner).trim()
  const rewritten = rewriteBrandTitle(decoded, targetTitle)
  if (!rewritten.matched) return { html: headPart, matched: false }
  const closeEnd = contentStart + closeMatch.index + closeMatch[0].length
  return {
    html: `${headPart.slice(0, contentStart)}${escapeHtml(rewritten.title)}${closeMatch[0]}${headPart.slice(closeEnd)}`,
    matched: true,
  }
}

const DEFAULT_ORGANIZATION_NAME = 'My Organisation'

export function resolveWorkspaceBrandTitle(branding?: EnterpriseBranding, organization?: string): string {
  const appName = branding?.appName?.trim()
  if (appName) return appName
  const orgName = organization?.trim()
  if (orgName && orgName !== DEFAULT_ORGANIZATION_NAME) return orgName
  return 'DSMatrix'
}

export function rewriteWorkspaceHtmlBranding(
  html: string,
  branding?: EnterpriseBranding,
  organization?: string,
  revision?: number,
): string {
  const headEndIdx = html.search(/<\/head>/iu)
  const splitIdx = headEndIdx >= 0 ? headEndIdx : Math.min(html.length, HEAD_FALLBACK_SCAN_BYTES)
  const headPart = html.slice(0, splitIdx)
  const restPart = html.slice(splitIdx)

  const targetTitle = resolveWorkspaceBrandTitle(branding, organization)
  const customFavicon = branding?.logoSvg ? logoToSafeImageUrl(branding.logoSvg) : null
  const faviconHref = customFavicon ?? '/console/logo.svg'
  const isSvgFavicon = faviconHref === '/console/logo.svg' || faviconHref.startsWith('data:image/svg+xml')
  const replacementIconTag = `<link rel="icon" href="${escapeHtml(faviconHref)}"${isSvgFavicon ? ' type="image/svg+xml"' : ''} data-dsmatrix-favicon="1" />`

  const titleResult = rewriteHeadTitle(headPart, targetTitle)
  let nextHead = titleResult.html

  let insertedFavicon = false
  LINK_TAG_RE.lastIndex = 0
  nextHead = nextHead.replace(LINK_TAG_RE, (tag) => {
    if (!isUpstreamFaviconLink(tag)) return tag
    if (insertedFavicon) return ''
    insertedFavicon = true
    return replacementIconTag
  })

  if (nextHead === headPart) return html
  if (titleResult.matched && headEndIdx >= 0) {
    const revMeta = typeof revision === 'number' && Number.isFinite(revision)
      ? `<meta name="dsmatrix-brand-revision" content="${String(revision)}" />`
      : ''
    nextHead = `${nextHead}<meta name="dsmatrix-brand-name" content="${escapeHtml(targetTitle)}" />${revMeta}`
  }
  return `${nextHead}${restPart}`
}
