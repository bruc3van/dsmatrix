import { lang, t } from './i18n.ts'
import { api } from './api.ts'
import { busy, button, callout, field, h, icon, orgDisplayName, pageHead, panel, setFieldError, toast } from './ui.ts'
import type { Child } from './ui.ts'
import type { EnterpriseBranding } from './types.ts'

interface BrandingOrganization {
  id?: string
  name: string
  branding?: EnterpriseBranding | null
  revision?: number
}

interface BrandingPageContext {
  me: {
    organization?: BrandingOrganization | null
  }
  canWrite: () => boolean
  setDirty: (flag: boolean, scope?: string) => void
  refresh: () => Promise<void>
  render: (crumbs: readonly { label: string; href?: string }[], content: Child) => void
}

interface UpdatedOrganizationResponse {
  name: string
  branding?: EnterpriseBranding | null
  revision?: number
}

const LICENSE_URL = (): string => 'https://github.com/bruc3van/dsmatrix/blob/main/' + (lang === 'zh' ? 'LICENSE.zh.md' : 'LICENSE')

const SAFE_RASTER_DATA_URL = /^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/]+=*$/
const MAX_LOGO_DATA_URL_LENGTH = 65_536
const SVG_NS = 'http://www.w3.org/2000/svg'
export const MAX_SVG_DEPTH = 32
export const ALLOWED_SVG_ELEMENTS: Set<string> = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask',
])
export const ALLOWED_SVG_ATTRS: Set<string> = new Set([
  'id', 'class', 'viewbox', 'width', 'height', 'preserveaspectratio',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
  'stroke-opacity', 'opacity', 'transform', 'color', 'vector-effect', 'shape-rendering',
  'd', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'points',
  'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform',
  'spreadmethod', 'fx', 'fy', 'fr', 'clip-path', 'clip-rule', 'clippathunits',
  'mask', 'maskunits', 'maskcontentunits', 'aria-hidden', 'focusable', 'role',
])
const SAFE_FRAGMENT_URL = /^url\(\s*#[A-Za-z_][\w-]*\s*\)$/
const UNSAFE_ATTR_VALUE = /&#|&(?!(?:amp|lt|gt|quot|apos);)|(?:javascript|vbscript|data|https?)\s*:|\/\/|@import\b|\bexpression\s*\(|[<>]/i

function hasOnlyWhitelistedSvgNodes(root: Element): boolean {
  if (root.tagName.toLowerCase() !== 'svg') return false
  const walk = (el: Element, depth: number): boolean => {
    if (depth > MAX_SVG_DEPTH) return false
    const tag = el.tagName.toLowerCase()
    if (!ALLOWED_SVG_ELEMENTS.has(tag)) return false
    for (const attr of el.attributes) {
      const name = attr.name.toLowerCase()
      if (name === 'xmlns') {
        if (tag !== 'svg' || attr.value !== SVG_NS) return false
        continue
      }
      if (!ALLOWED_SVG_ATTRS.has(name) || UNSAFE_ATTR_VALUE.test(attr.value)) return false
      if (/\burl\s*\(/i.test(attr.value) && !SAFE_FRAGMENT_URL.test(attr.value.trim())) return false
    }
    for (const child of el.childNodes) {
      if (child.nodeType === 1) {
        if (!walk(child as Element, depth + 1)) return false
      } else if (child.nodeType === 3) {
        if ((child.textContent ?? '').trim() !== '') return false
      } else {
        return false
      }
    }
    return true
  }
  return walk(root, 1)
}

function svgToSafeDataUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!/^<svg(?:\s|>)/i.test(trimmed) || !/<\/svg>$/i.test(trimmed) || trimmed.includes('<!') || trimmed.includes('<?')) {
    return null
  }
  const parser = new DOMParser()
  const parsed = parser.parseFromString(trimmed, 'image/svg+xml')
  const svg = parsed.documentElement
  if (parsed.querySelector('parsererror') !== null || !hasOnlyWhitelistedSvgNodes(svg)) {
    return null
  }
  const openEnd = trimmed.indexOf('>')
  const openTag = openEnd === -1 ? trimmed : trimmed.slice(0, openEnd)
  const withNs = /\bxmlns\s*=/i.test(openTag)
    ? trimmed
    : trimmed.replace(/^<svg/i, `<svg xmlns="${SVG_NS}"`)
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(withNs)
}

function renderLogoGraphic(raw: string | null | undefined, size: number): HTMLImageElement | null {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return null
  if (SAFE_RASTER_DATA_URL.test(trimmed)) {
    return h('img', { src: trimmed, width: size, height: size, alt: '' })
  }
  const safeSvgUrl = svgToSafeDataUrl(trimmed)
  return safeSvgUrl === null ? null : h('img', { src: safeSvgUrl, width: size, height: size, alt: '' })
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error(t('读取图片文件失败')))
    reader.readAsDataURL(file)
  })
}

async function rasterizeSquareLogo(dataUrl: string): Promise<string> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(t('无法解析所选图片，请使用 PNG、JPG、WebP 或 SVG 图标')))
    img.src = dataUrl
  })
  const w = image.naturalWidth || image.width || 128
  const hPx = image.naturalHeight || image.height || 128
  const side = Math.max(1, Math.min(w, hPx))
  const sx = Math.floor((w - side) / 2)
  const sy = Math.floor((hPx - side) / 2)
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const ctx2d = canvas.getContext('2d')
  if (ctx2d === null) throw new Error(t('浏览器不支持画布处理'))
  ctx2d.clearRect(0, 0, 128, 128)
  ctx2d.drawImage(image, sx, sy, side, side, 0, 0, 128, 128)
  const formats: readonly (readonly [string, number | undefined])[] = [
    ['image/png', undefined],
    ['image/webp', 0.9],
    ['image/webp', 0.78],
  ]
  for (const [mime, quality] of formats) {
    const out = quality === undefined ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality)
    if (out.length <= MAX_LOGO_DATA_URL_LENGTH && SAFE_RASTER_DATA_URL.test(out)) return out
  }
  throw new Error(t('图标压缩后仍超过 64 KB，请换用更简洁的方形图片'))
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

async function processLogoFile(file: File): Promise<string> {
  const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)
  if (isSvg) {
    const text = (await file.text()).trim()
    if (text.length <= 16_384 && svgToSafeDataUrl(text) !== null) {
      return text
    }
    const encoded = 'data:image/svg+xml;base64,' + encodeUtf8Base64(text)
    return await rasterizeSquareLogo(encoded)
  }
  const dataUrl = await readFileAsDataUrl(file)
  return await rasterizeSquareLogo(dataUrl)
}

export async function render(ctx: BrandingPageContext): Promise<void> {
  const writable = ctx.canWrite()
  const currentOrgName = orgDisplayName(ctx.me.organization?.name)
  const currentBranding: EnterpriseBranding = ctx.me.organization?.branding ?? {}
  const initial = {
    name: currentOrgName,
    appName: currentBranding.appName ?? '',
    workbenchTitle: currentBranding.workbenchTitle ?? '',
    logoSvg: currentBranding.logoSvg ?? '',
  }
  let currentLogo = initial.logoSvg

  const nameError = h('div', { class: 'error', role: 'alert' })
  const logoError = h('div', { class: 'error', role: 'alert' })

  const nameInput = h('input', {
    value: initial.name,
    maxLength: 120,
    autocomplete: 'off',
    disabled: !writable,
    placeholder: t('例如：迪思矩阵科技有限公司'),
    oninput: () => {
      setFieldError(nameInput, nameError, '')
      updateState()
    },
  })

  const appNameInput = h('input', {
    value: initial.appName,
    maxLength: 60,
    autocomplete: 'off',
    disabled: !writable,
    placeholder: t('留空则显示默认「DSMatrix」'),
    oninput: () => { updateState() },
  })

  const workbenchTitleInput = h('input', {
    value: initial.workbenchTitle,
    maxLength: 40,
    autocomplete: 'off',
    disabled: !writable,
    placeholder: t('留空则显示「企业工作台」'),
    oninput: () => { updateState() },
  })

  const fileInput = h('input', {
    type: 'file',
    accept: '.png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml',
    class: 'brand-svg-file',
    hidden: true,
    onchange: () => {
      const file = fileInput.files?.[0]
      fileInput.value = ''
      if (file) void handlePickedFile(file)
    },
  })

  const logoTile = h('button', {
    type: 'button',
    class: 'brand-logo-tile',
    disabled: !writable,
    'aria-label': t('点击或拖拽方形图标文件到此处'),
    'data-tooltip': t('点击或拖拽方形图标文件到此处'),
    onclick: () => { if (writable) fileInput.click() },
    ondragover: (event: DragEvent) => {
      if (!writable) return
      event.preventDefault()
      logoTile.classList.add('is-dragover')
    },
    ondragleave: () => { logoTile.classList.remove('is-dragover') },
    ondrop: (event: DragEvent) => {
      if (!writable) return
      event.preventDefault()
      logoTile.classList.remove('is-dragover')
      const file = event.dataTransfer?.files?.[0]
      if (file) void handlePickedFile(file)
    },
  })

  let logoPickSeq = 0
  const resetLogoBtn = writable
    ? button(t('恢复默认'), {
        onclick: () => {
          logoPickSeq += 1
          currentLogo = ''
          setFieldError(logoTile, logoError, '')
          updateState()
        },
      })
    : null

  const mockMark = h('div', { class: 'branding-mock-mark' })
  const mockBrandName = h('div', { class: 'branding-mock-name' })
  const mockWorkbenchLabel = h('span', {})

  async function handlePickedFile(file: File): Promise<void> {
    const seq = ++logoPickSeq
    setFieldError(logoTile, logoError, '')
    if (file.size > 5 * 1024 * 1024) {
      setFieldError(logoTile, logoError, t('图片文件不能超过 5 MB'))
      return
    }
    try {
      const processed = await processLogoFile(file)
      if (seq !== logoPickSeq) return
      currentLogo = processed
      updateState()
    } catch (err) {
      if (seq !== logoPickSeq) return
      setFieldError(logoTile, logoError, err instanceof Error ? err.message : String(err))
    }
  }

  function updatePreview(): void {
    logoTile.replaceChildren()
    const tileNode = renderLogoGraphic(currentLogo, 44)
    if (tileNode !== null) {
      logoTile.classList.add('has-logo')
      logoTile.append(tileNode)
    } else {
      logoTile.classList.remove('has-logo')
      logoTile.append(icon('upload'))
    }
    if (resetLogoBtn) resetLogoBtn.disabled = currentLogo === ''

    const nextAppName = appNameInput.value.trim() || 'DSMatrix'
    const nextWorkbench = workbenchTitleInput.value.trim() || t('企业工作台')
    mockBrandName.textContent = nextAppName
    mockWorkbenchLabel.textContent = nextWorkbench

    mockMark.replaceChildren()
    const isRaster = SAFE_RASTER_DATA_URL.test(currentLogo)
    const mockNode = renderLogoGraphic(currentLogo, 20)
    if (mockNode !== null) {
      mockMark.className = isRaster ? 'branding-mock-mark is-raster' : 'branding-mock-mark has-svg'
      mockMark.append(mockNode)
    } else if (appNameInput.value.trim() !== '') {
      mockMark.className = 'branding-mock-mark is-mono'
      mockMark.textContent = appNameInput.value.trim().slice(0, 1).toUpperCase()
    } else {
      mockMark.className = 'branding-mock-mark'
      mockMark.append(h('img', { src: '/console/logo.svg', alt: '' }))
    }
  }

  function updateState(): void {
    updatePreview()
    const isDirty = (
      nameInput.value.trim() !== initial.name
      || appNameInput.value.trim() !== initial.appName
      || workbenchTitleInput.value.trim() !== initial.workbenchTitle
      || currentLogo !== initial.logoSvg
    )
    ctx.setDirty(writable && isDirty, '#/branding')
  }

  updatePreview()

  const saveAction = writable
    ? button(t('保存品牌设置'), {
        kind: 'primary',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            const nextName = nameInput.value.trim()
            if (nextName === '' || nextName.length > 120) {
              setFieldError(nameInput, nameError, t('请填写 1–120 个字符的组织名称'))
              nameInput.focus()
              return
            }
            try {
              const updated = await api<UpdatedOrganizationResponse>('PATCH', '/admin/api/organization', {
                name: nextName,
                branding: {
                  appName: appNameInput.value.trim() || null,
                  workbenchTitle: workbenchTitleInput.value.trim() || null,
                  logoSvg: currentLogo || null,
                },
              })
              if (ctx.me.organization) {
                ctx.me.organization.name = updated.name
                ctx.me.organization.branding = updated.branding ?? undefined
                ctx.me.organization.revision = updated.revision
              }
              ctx.setDirty(false)
              toast(t('已保存组织与品牌设置，在线设备将自动同步'))
              await ctx.refresh()
            } catch (err) {
              toast(err instanceof Error ? err.message : String(err), 'bad')
            }
          })
        },
      })
    : null

  const orgPanel = panel({
    title: t('组织基本信息'),
    description: t('统一维护企业组织名称，更改后将同步至控制台、员工登录页与企业工作台'),
    body: [
      field(t('组织名称'), nameInput, t('将显示在控制台、员工登录页和客户端设置中'), nameError),
    ],
  })

  const brandingPanel = panel({
    title: t('客户端品牌白标'),
    description: t('自定义客户端侧边栏品牌名称、Logo 与企业工作台入口名称；保存后在线设备将自动同步'),
    body: [
      callout('info', [
        t('上方「组织名称」免费开放商用；下方应用品牌名称、工作台导航名称与品牌 Logo 替换可在短期内部评估与汇报演示中预览体验，正式上线或面向员工分发使用品牌白标须先取得商业授权。'),
        ' ',
        h('a', { href: LICENSE_URL(), target: '_blank', rel: 'noreferrer' }, t('查看许可证')),
        ' · ',
        t('授权咨询：'),
        h('a', { href: 'mailto:brucevan@foxmail.com' }, 'brucevan@foxmail.com'),
      ]),
      field(t('应用品牌名称'), appNameInput, t('替换客户端左上角侧边栏及窗口标题中的品牌名称（最多 60 个字符）')),
      field(t('工作台导航名称'), workbenchTitleInput, t('客户端左侧工作台导航入口的名称（最多 40 个字符）')),
      field(
        t('品牌 Logo'),
        h('div', { class: 'brand-logo-uploader' },
          logoTile,
          h('div', { class: 'brand-logo-controls' },
            writable && h('div', { class: 'brand-logo-buttons' },
              button(t('上传方形 Logo'), { iconName: 'upload', onclick: () => { fileInput.click() } }),
              resetLogoBtn),
            h('div', { class: 'help' }, t('支持 PNG、JPG、WebP、SVG 方形图标，自动居中裁剪并缩放为 128×128 高清图标')),
            fileInput)),
        '',
        logoError,
      ),
    ],
  })

  const previewAside = h('aside', { class: 'branding-aside' },
    panel({
      title: t('客户端效果预览'),
      description: t('实时预览企业模式下客户端左侧边栏的品牌与入口样式'),
      body: [
        h('div', { class: 'branding-mock-sidebar' },
          h('div', { class: 'branding-mock-head' }, mockMark, mockBrandName),
          h('div', { class: 'branding-mock-nav' },
            h('div', { class: 'branding-mock-item' }, icon('overview'), h('span', {}, t('插件'))),
            h('div', { class: 'branding-mock-item active' }, icon('building'), mockWorkbenchLabel),
            h('div', { class: 'branding-mock-item' }, icon('layers'), h('span', {}, t('上下文洞察'))))),
        h('p', { class: 'help branding-preview-note' }, t('保存后，所有已接入的客户端无需重启即可自动更新侧边栏品牌与窗口标题。')),
      ],
    }))

  ctx.render([{ label: t('品牌与个性化') }], [
    pageHead({
      title: t('品牌与个性化'),
      actions: saveAction ? [saveAction] : [],
    }),
    h('div', { class: 'branding-layout' },
      h('div', { class: 'branding-main' }, orgPanel, brandingPanel),
      previewAside),
  ])
}
