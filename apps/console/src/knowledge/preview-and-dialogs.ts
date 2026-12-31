import { t, tf } from '../i18n.ts'
import { api, errorMessage, guardDownload, handleUnauthorized, isAbortError, isApiError, mapApiError, verifiedDownload } from '../api.ts'
import { bytes } from '../format.ts'
import { renderMarkdown } from '../markdown.ts'
import { uploadConsoleKnowledgeFile } from './chunked-upload.ts'
import {
  busy, button, callout, field, h, icon, openDialog, select, setFieldError, skeletonList, table, timeCell, toast,
  type Child,
} from '../ui.ts'
import {
  CSV_MAX_CELLS,
  CSV_MAX_COLS,
  CSV_MAX_ROWS,
  RESERVED_SLUGS,
  SLUG_RE,
  extractErrorCode,
  fileExt,
  fileNameOf,
  IGNORED_UPLOAD_NAMES,
  IMAGE_EXTS,
  normalizeFolderPath,
  parentDirOfPath,
  parseCsvRows,
  renderCodeWithLines,
  singleSegmentNameErrorText,
  suggestSpaceSlug,
  TEXT_EXTS,
  validateConsoleSingleSegmentName,
} from './helpers.ts'
import type {
  DroppedFileItem,
  KbDocumentDetail,
  KbDocumentSummary,
  KbQuotaInfo,
  KbSpaceDetail,
  KbSpaceSummary,
  KbSpaceType,
  KbSubmissionRecord,
  PreviewTarget,
  WebkitDirectoryEntry,
  WebkitFileEntry,
} from './types.ts'

function loadPreviewInto(
  contentHost: HTMLElement,
  { title, relPath, sizeBytes, mimeType, previewUrl }: PreviewTarget,
  controller: AbortController,
): void {
  const ext = fileExt(relPath)
  const showFallback = (msg: string) => {
    contentHost.replaceChildren(callout('warn', msg))
  }
  void (async () => {
    if (ext === '.pdf') {
      try {
        const headRes = await fetch(previewUrl, { method: 'HEAD', credentials: 'same-origin', signal: controller.signal })
        if (!headRes.ok) {
          const data = headRes.status === 401 ? { error: 'unauthorized' } : { error: 'kb_preview_unsupported' }
          if (headRes.status === 401) handleUnauthorized(previewUrl, 'unauthorized')
          throw mapApiError(data, headRes.status)
        }
        if (controller.signal.aborted) return
        contentHost.replaceChildren(h('iframe', { class: 'kb-pdf-frame', src: previewUrl, title }))
      } catch (error) {
        if (isAbortError(error)) return
        showFallback(errorMessage(error) || t('预览加载失败，请下载查看'))
      }
      return
    }
    if (IMAGE_EXTS.has(ext)) {
      const img = h('img', { class: 'kb-image-preview', src: previewUrl, alt: title })
      img.addEventListener('error', () => {
        showFallback(t('预览加载失败，请下载查看'))
      })
      contentHost.replaceChildren(h('div', { class: 'kb-image-wrap' }, img))
      return
    }
    if (TEXT_EXTS.has(ext) || ext === '') {
      try {
        const response = await fetch(previewUrl, { credentials: 'same-origin', signal: controller.signal })
        if (!response.ok) {
          const data: unknown = await response.json().catch(() => null)
          if (response.status === 401) handleUnauthorized(previewUrl, extractErrorCode(data))
          throw mapApiError(data, response.status)
        }
        const previewTruncated = response.headers.get('x-kb-preview-truncated') === '1'
        const totalHeader = Number(response.headers.get('x-kb-total-bytes') ?? String(sizeBytes ?? 0))
        const text = await response.text()
        if (controller.signal.aborted) return
        const prefixNodes: HTMLElement[] = previewTruncated
          ? [callout('info', tf('文件较大（{size}），当前仅预览前 1 MB，完整内容请下载查看', { size: bytes(Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : (sizeBytes ?? 0)) }))]
          : []
        if (ext === '.md' || ext === '.markdown') {
          contentHost.replaceChildren(...prefixNodes, renderMarkdown(text, { className: 'md-content kb-markdown', headingOffset: 1 }))
        } else if (ext === '.csv' || ext === '.tsv') {
          const { rows, colsTruncated } = parseCsvRows(text, ext === '.tsv' ? '\t' : ',')
          const header = rows[0] ?? []
          const rawBodyRows = rows.slice(1, CSV_MAX_ROWS + 1)
          const colCount = Math.min(CSV_MAX_COLS, Math.max(header.length, ...rawBodyRows.map(r => r.length), 0))
          const maxBodyRows = colCount > 0 ? Math.max(1, Math.floor(CSV_MAX_CELLS / colCount)) : CSV_MAX_ROWS
          const bodyRows = rawBodyRows.slice(0, maxBodyRows)
          const colIndices = Array.from({ length: colCount }, (_, i) => i)
          const truncatedColsOrCells = colsTruncated || rawBodyRows.length > maxBodyRows
          const children: HTMLElement[] = [
            ...prefixNodes,
            h('div', { class: 'kb-csv-wrap' },
              h('table', { class: 'data' },
                h('thead', {}, h('tr', {}, colIndices.map(i => h('th', {}, header[i] ?? '')))),
                h('tbody', {}, bodyRows.map(r => h('tr', {}, colIndices.map(i => h('td', {}, r[i] ?? ''))))))),
          ]
          if (truncatedColsOrCells) {
            children.push(h('p', { class: 'muted' }, tf('已截断预览（最多 {cols} 列 / {cells} 个单元格），完整内容请下载查看', { cols: CSV_MAX_COLS, cells: CSV_MAX_CELLS })))
          } else if (rows.length > CSV_MAX_ROWS + 1) {
            children.push(h('p', { class: 'muted' }, tf('仅展示前 {n} 行，完整内容请下载查看', { n: CSV_MAX_ROWS })))
          }
          contentHost.replaceChildren(...children)
        } else {
          contentHost.replaceChildren(...prefixNodes, renderCodeWithLines(text))
        }
      } catch (error) {
        if (isAbortError(error)) return
        showFallback(errorMessage(error) || t('该文件暂不支持在线预览，请下载查看'))
      }
      return
    }
    contentHost.replaceChildren(
      callout('info', t('Office 文档与二进制文件不在控制台直接渲染，请下载查看或在客户端右侧栏打开预览')),
      h('dl', { class: 'props' },
        h('dt', {}, t('相对路径')), h('dd', { class: 'mono' }, relPath),
        h('dt', {}, t('MIME 类型')), h('dd', { class: 'mono' }, mimeType || 'application/octet-stream'),
        h('dt', {}, t('文件大小')), h('dd', {}, bytes(sizeBytes ?? 0))),
    )
  })()
}

export function openPreviewDrawer({ title, relPath, sizeBytes, mimeType, previewUrl, downloadUrl }: PreviewTarget): void {
  const contentHost = h('div', { class: 'kb-preview-body' }, skeletonList(3))
  const controller = new AbortController()
  void openDialog({
    title,
    wide: true,
    drawer: true,
    build: (close) => {
      const closeDrawer = () => {
        controller.abort()
        close()
      }
      const actions: Child[] = [button(t('关闭'), { onclick: closeDrawer })]
      if (downloadUrl) {
        actions.unshift(h('a', {
          class: 'btn primary',
          href: downloadUrl,
          download: fileNameOf(relPath),
          onclick: (event: MouseEvent) => {
            event.preventDefault()
            const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
            void guardDownload(trigger, () => verifiedDownload(downloadUrl, fileNameOf(relPath))).catch((error: unknown) => {
              if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
            })
          },
        }, icon('download'), t('下载')))
      }
      loadPreviewInto(contentHost, { title, relPath, sizeBytes, mimeType, previewUrl }, controller)
      return {
        body: [
          h('div', { class: 'kb-preview-meta muted mono' }, relPath, ' · ', bytes(sizeBytes ?? 0)),
          contentHost,
        ],
        actions,
      }
    },
  }).finally(() => {
    controller.abort()
  })
}

export function openCreateSpaceDialog(onCreated: (created: KbSpaceSummary) => void, existingSlugs: readonly string[] = []): void {
  let dirty = false
  void openDialog<boolean>({
    title: t('新建知识库'),
    isDirty: () => dirty,
    build: (close) => {
      let slugTouched = false
      const nameErr = h('div', { class: 'error', role: 'alert' })
      const slugErr = h('div', { class: 'error', role: 'alert' })
      const nameInput = h('input', {
        maxlength: 120,
        placeholder: t('例如：研发工程规范'),
        oninput: () => {
          dirty = true
          setFieldError(nameInput, nameErr, '')
          if (!slugTouched) {
            slugInput.value = suggestSpaceSlug(nameInput.value, existingSlugs)
            setFieldError(slugInput, slugErr, '')
          }
        },
      })
      const slugInput = h('input', {
        maxlength: 64,
        class: 'mono',
        placeholder: 'engineering-specs',
        oninput: () => {
          dirty = true
          setFieldError(slugInput, slugErr, '')
          slugTouched = slugInput.value.trim() !== ''
        },
      })
      let spaceType: KbSpaceType = 'department'
      const spaceTypeHelp = h('div', { class: 'help' }, t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发'))
      const deptTypeBtn = h('button', {
        type: 'button',
        class: 'active',
        'aria-pressed': 'true',
        onclick: () => setSpaceType('department'),
      }, t('部门知识库'))
      const projectTypeBtn = h('button', {
        type: 'button',
        'aria-pressed': 'false',
        onclick: () => setSpaceType('project'),
      }, t('项目知识库'))
      const setSpaceType = (next: KbSpaceType) => {
        spaceType = next
        deptTypeBtn.classList.toggle('active', next === 'department')
        deptTypeBtn.setAttribute('aria-pressed', next === 'department' ? 'true' : 'false')
        projectTypeBtn.classList.toggle('active', next === 'project')
        projectTypeBtn.setAttribute('aria-pressed', next === 'project' ? 'true' : 'false')
        spaceTypeHelp.textContent = next === 'project'
          ? t('按显式项目成员池授权，不随部门组织变更扩张，不参与场景包关联')
          : t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发')
      }
      const spaceTypeControl = h('div', {},
        h('div', { class: 'segmented small', role: 'group', 'aria-label': t('知识库类型') }, deptTypeBtn, projectTypeBtn),
        spaceTypeHelp)
      const descInput = h('textarea', { rows: 2, maxlength: 500, placeholder: t('说明该知识库存放哪类企业文档（选填）') })
      const syncSel = select([
        ['auto', t('自动同步（获授权成员自动下载到本地）')],
        ['optional', t('员工自选（员工按需开启本地同步）')],
      ], 'auto', () => {}, t('同步策略'))
      const contribCheck = h('input', {
        type: 'checkbox',
        checked: true,
        onchange: (event: Event) => {
          const target = event.target as HTMLInputElement
          target.closest('.check')?.classList.toggle('on', target.checked)
        },
      })
      const quotaMbInput = h('input', { type: 'number', min: 1, max: 1000000, placeholder: t('留空表示不限制（受租户总配额约束）') })
      const retentionDaysInput = h('input', { type: 'number', min: 1, max: 3650, placeholder: t('留空表示永久保留（例如 90 天）') })
      return {
        body: [
          field(t('知识库类型'), spaceTypeControl, t('创建后不可更改知识库类型')),
          field(t('知识库名称'), nameInput, null, nameErr),
          field(t('知识库标识'), slugInput, t('根据知识库名称自动生成，可手动修改；仅支持小写字母、数字和连字符，创建后不可修改'), slugErr),
          field(t('简介'), descInput),
          field(t('默认同步策略'), syncSel),
          field(t('单库容量上限（MB，选填）'), quotaMbInput, t('限制本知识库活跃文档逻辑总大小，留空不限')),
          field(t('文档自动过期天数（选填）'), retentionDaysInput, t('超过指定天数未更新的文档将自动软删除清理')),
          h('label', { class: 'check on' }, contribCheck, h('div', {}, h('div', { class: 'check-title' }, t('允许获授权成员提交文档共享审核')))),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('创建'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const name = nameInput.value.trim()
                const slug = slugInput.value.trim().toLowerCase()
                const slugValid = SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug)
                setFieldError(nameInput, nameErr, name === '' ? t('请填写知识库名称') : '')
                setFieldError(slugInput, slugErr, !slugValid ? t('知识库标识格式不合法或使用了保留名称') : '')
                if (name === '' || !slugValid) return
                const quotaMbRaw = quotaMbInput.value.trim()
                const quotaBytes = quotaMbRaw === '' ? null : Math.round(Number(quotaMbRaw)) * 1024 * 1024
                if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024)) {
                  toast(t('单库容量上限至少为 1 MB'), 'bad')
                  return
                }
                const retRaw = retentionDaysInput.value.trim()
                const retentionDays = retRaw === '' ? null : Math.round(Number(retRaw))
                if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
                  toast(t('文档自动过期天数须在 1–3650 之间'), 'bad')
                  return
                }
                const created = await api<KbSpaceSummary>('POST', '/admin/api/kb/spaces', {
                  name,
                  slug,
                  spaceType,
                  description: descInput.value.trim(),
                  syncPolicy: syncSel.value,
                  allowContributions: contribCheck.checked,
                  quotaBytes,
                  retentionDays,
                })
                toast(t('已创建知识库'))
                close(true)
                onCreated(created)
              })
            },
          }),
        ],
      }
    },
  })
}

export function openQuotaDialog(quota: KbQuotaInfo, onSaved: () => void): void {
  void openDialog<boolean>({
    title: t('存储配额设置'),
    compact: true,
    build: (close) => {
      const quotaGb = h('input', { type: 'number', min: 1, max: 10000, step: 1, value: String(Math.max(1, Math.round(quota.quotaBytes / (1024 ** 3)))) })
      const maxFileMb = h('input', { type: 'number', min: 1, max: 500, step: 1, value: String(Math.max(1, Math.round(quota.maxFileBytes / (1024 ** 2)))) })
      const autoSyncMb = h('input', { type: 'number', min: 1, max: 500, step: 1, value: String(Math.max(1, Math.round((quota.autoSyncMaxFileBytes ?? quota.maxFileBytes) / (1024 ** 2)))) })
      return {
        body: [
          field(t('租户存储配额上限（GB）'), quotaGb, tf('当前物理去重占用 {used}', { used: bytes(quota.physicalUsedBytes) })),
          field(t('单文件大小上限（MB）'), maxFileMb, t('允许范围 1–500 MB')),
          field(t('自动同步单文件上限（MB）'), autoSyncMb, t('超过此阈值的文件在自动同步知识库中改为按需拉取，不影响上传与读取')),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const qRaw = quotaGb.value.trim()
                const fRaw = maxFileMb.value.trim()
                const aRaw = autoSyncMb.value.trim()
                const qVal = qRaw === '' ? Number.NaN : Number(qRaw)
                const fVal = fRaw === '' ? Number.NaN : Number(fRaw)
                const aVal = aRaw === '' ? Number.NaN : Number(aRaw)
                if (!Number.isInteger(qVal) || qVal < 1 || qVal > 10000) {
                  toast(!Number.isFinite(qVal) || qVal < 1 ? t('存储配额至少为 1 GB') : t('存储配额超出允许范围'), 'bad')
                  return
                }
                if (!Number.isInteger(fVal) || fVal < 1 || fVal > 500) {
                  toast(t('单文件上限须在 1–500 MB 之间'), 'bad')
                  return
                }
                if (!Number.isInteger(aVal) || aVal < 1 || aVal > 500) {
                  toast(t('自动同步单文件上限须在 1–500 MB 之间'), 'bad')
                  return
                }
                if (aVal > fVal) {
                  toast(
                    tf('超过单文件上限（当前 {actual}，上限 {limit}）', {
                      actual: bytes(aVal * 1024 * 1024),
                      limit: bytes(fVal * 1024 * 1024),
                    }),
                    'bad',
                  )
                  return
                }
                await api('PATCH', '/admin/api/kb/quota', {
                  quotaBytes: qVal * 1024 * 1024 * 1024,
                  maxFileBytes: fVal * 1024 * 1024,
                  autoSyncMaxFileBytes: aVal * 1024 * 1024,
                })
                toast(t('已更新存储配额'))
                close(true)
                onSaved()
              })
            },
          }),
        ],
      }
    },
  })
}

export function openFolderRenameDialog(space: KbSpaceDetail, prefix: string, onDone: () => void): void {
  const cleanPrefix = normalizeFolderPath(prefix)
  const parentPath = parentDirOfPath(cleanPrefix)
  const currentName = cleanPrefix.split('/').at(-1) ?? cleanPrefix
  const input = h('input', { value: currentName, 'data-modal-autofocus': true })
  void openDialog<boolean>({
    title: t('重命名文件夹'),
    compact: true,
    isDirty: () => input.value.trim() !== currentName,
    build: (close) => {
      const nameErr = h('div', { class: 'error', role: 'alert' })
      const saveBtn = button(t('保存'), {
        kind: 'primary',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            const err = validateConsoleSingleSegmentName(input.value)
            if (err !== null) {
              setFieldError(input, nameErr, singleSegmentNameErrorText(err))
              return
            }
            const nextName = input.value.trim()
            if (nextName === currentName) return
            const toPrefix = parentPath === '' ? nextName : parentPath + '/' + nextName
            await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/folders/rename', { fromPrefix: cleanPrefix, toPrefix }, { timeoutMs: 120_000 })
            toast(t('已重命名文件夹'))
            close(true)
            onDone()
          })
        },
      })
      const syncState = () => {
        const trimmed = input.value.trim()
        const err = validateConsoleSingleSegmentName(input.value)
        if (err === 'invalid') {
          setFieldError(input, nameErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(input, nameErr, '')
        }
        saveBtn.disabled = err !== null || trimmed === currentName
      }
      input.addEventListener('input', syncState)
      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('所在目录')),
            h('span', { class: 'mono' }, parentPath === '' ? t('根目录') : parentPath)),
          field(t('文件夹名称'), input, t('目录下的文档、目录授权和场景包引用会一起更新'), nameErr),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          saveBtn,
        ],
      }
    },
  })
}

export function openReviewDialog(sub: KbSubmissionRecord, onDone: () => void): void {
  const previewUrl = '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/preview'
  const downloadUrl = '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/download'
  const controller = new AbortController()
  const noteInput = h('textarea', { rows: 3, maxlength: 1000, placeholder: t('审核意见（驳回时建议填写原因）') })
  void openDialog<boolean>({
    title: tf('审核投稿：{title}', { title: sub.title }),
    drawer: true,
    wide: true,
    isDirty: () => noteInput.value.trim() !== '',
    build: (close) => {
      let submitting = false
      const previewHost = h('div', { class: 'kb-preview-body' }, skeletonList(3))
      loadPreviewInto(previewHost, {
        title: sub.title,
        relPath: sub.relPath,
        sizeBytes: sub.sizeBytes,
        mimeType: sub.mimeType,
        previewUrl,
      }, controller)
      const rejectBtn: HTMLButtonElement = button(t('驳回'), {
        kind: 'danger-outline',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (submitting) return
            submitting = true
            approveBtn.disabled = true
            try {
              await api('POST', '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/review', {
                decision: 'reject',
                reviewNote: noteInput.value.trim(),
              })
              toast(t('已驳回投稿'))
              close(true)
              onDone()
            } finally {
              submitting = false
              approveBtn.disabled = false
            }
          })
        },
      })
      const approveBtn: HTMLButtonElement = button(t('审核通过'), {
        kind: 'primary',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (submitting) return
            submitting = true
            rejectBtn.disabled = true
            try {
              await api('POST', '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/review', {
                decision: 'approve',
                reviewNote: noteInput.value.trim(),
              })
              toast(t('已通过并入库，在线设备将自动同步'))
              close(true)
              onDone()
            } finally {
              submitting = false
              rejectBtn.disabled = false
            }
          })
        },
      })
      return {
        body: [
          h('dl', { class: 'props' },
            h('dt', {}, t('提交人')), h('dd', {}, sub.userName ?? sub.userId),
            h('dt', {}, t('目标知识库')), h('dd', {}, sub.spaceName ?? sub.spaceId),
            h('dt', {}, t('目标路径')), h('dd', { class: 'mono' }, sub.relPath),
            h('dt', {}, t('文件大小')), h('dd', {}, bytes(sub.sizeBytes)),
            sub.note && h('dt', {}, t('投稿说明')), sub.note && h('dd', {}, sub.note)),
          h('div', { class: 'subsection' },
            h('div', { class: 'subsection-head' },
              h('div', { class: 'section-title' }, t('文档预览')),
              button(t('下载原文件'), {
                kind: 'small ghost',
                iconName: 'download',
                onclick: (event: MouseEvent) => {
                  const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
                  void guardDownload(trigger, () => verifiedDownload(downloadUrl, fileNameOf(sub.relPath))).catch((error: unknown) => {
                    if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
                  })
                },
              })),
            previewHost),
          h('div', { class: 'subsection' }, field(t('审核意见'), noteInput)),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          rejectBtn,
          approveBtn,
        ],
      }
    },
  }).finally(() => {
    controller.abort()
  })
}

export function openSubmissionDetailDialog(sub: KbSubmissionRecord): void {
  void openDialog({
    title: sub.title,
    drawer: true,
    build: (close) => ({
      body: [
        h('dl', { class: 'props' },
          h('dt', {}, t('提交人')), h('dd', {}, sub.userName ?? sub.userId),
          h('dt', {}, t('目标知识库')), h('dd', {}, sub.spaceName ?? sub.spaceId),
          h('dt', {}, t('目标路径')), h('dd', { class: 'mono' }, sub.relPath),
          h('dt', {}, t('文件大小')), h('dd', {}, bytes(sub.sizeBytes)),
          sub.note && h('dt', {}, t('投稿说明')), sub.note && h('dd', {}, sub.note),
          sub.reviewNote && h('dt', {}, t('审核意见')), sub.reviewNote && h('dd', {}, sub.reviewNote),
          sub.reviewedAt && h('dt', {}, t('审核时间')), sub.reviewedAt && h('dd', {}, timeCell(Date.parse(sub.reviewedAt)))),
      ],
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

export async function collectDroppedFiles(
  dataTransfer: DataTransfer | null,
  maxFileBytes?: number,
  signal?: AbortSignal,
): Promise<DroppedFileItem[]> {
  const isAborted = (): boolean => signal?.aborted === true
  if (isAborted()) return []
  const out: DroppedFileItem[] = []
  const items = [...(dataTransfer?.items ?? [])]
  const MAX_DROP_FILES = 500
  const MAX_DROP_DEPTH = 16
  const MAX_DROP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
  let totalBytes = 0
  let truncated = false
  const pushFile = (file: File, rel: string): boolean => {
    if (out.length >= MAX_DROP_FILES || totalBytes + file.size > MAX_DROP_TOTAL_BYTES) {
      truncated = true
      return false
    }
    if (!IGNORED_UPLOAD_NAMES.has(file.name.toLowerCase())) {
      out.push({ file, rel })
      totalBytes += file.size
    }
    return true
  }
  const readEntry = async (entry: FileSystemEntry | null, prefix: string, depth: number): Promise<void> => {
    if (!entry || truncated || isAborted()) return
    if (depth > MAX_DROP_DEPTH) {
      truncated = true
      return
    }
    if (entry.isFile) {
      const fileEntry = entry as WebkitFileEntry
      if (typeof fileEntry.file === 'function') {
        const getFile = fileEntry.file.bind(fileEntry)
        await new Promise<void>((resolve) => {
          getFile((file) => {
            if (!isAborted()) {
              pushFile(file, prefix ? prefix + '/' + file.name : file.name)
            }
            resolve()
          }, () => resolve())
        })
      }
      return
    }
    if (entry.isDirectory) {
      const dirEntry = entry as WebkitDirectoryEntry
      if (typeof dirEntry.createReader === 'function') {
        const reader = dirEntry.createReader()
        const children: FileSystemEntry[] = []
        for (;;) {
          if (isAborted()) return
          const batch = await new Promise<FileSystemEntry[]>((resolve) => {
            reader.readEntries((entries) => resolve(entries), () => resolve([]))
          })
          if (isAborted()) return
          if (batch.length === 0) break
          children.push(...batch)
          if (children.length > MAX_DROP_FILES * 2) {
            truncated = true
            break
          }
        }
        const nextPrefix = prefix ? prefix + '/' + entry.name : entry.name
        for (const child of children) {
          if (truncated || isAborted()) break
          await readEntry(child, nextPrefix, depth + 1)
        }
      }
    }
  }
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter((entry): entry is FileSystemEntry => entry !== null)
  const dropLimitMsg = () => maxFileBytes !== undefined
    ? tf('拖拽文件超过上限（单文件上限 {maxFile}，单次最多 {n} 个文件 / {depth} 层目录 / 总计 2 GB），超出部分已忽略', { maxFile: bytes(maxFileBytes), n: MAX_DROP_FILES, depth: MAX_DROP_DEPTH })
    : tf('拖拽文件超过上限（最多 {n} 个文件 / {depth} 层目录 / 2 GB），超出部分已忽略', { n: MAX_DROP_FILES, depth: MAX_DROP_DEPTH })
  if (entries.length > 0) {
    for (const entry of entries) {
      if (truncated || isAborted()) break
      await readEntry(entry, '', 0)
    }
    if (isAborted()) return []
    if (truncated) toast(dropLimitMsg(), 'warn')
    return out
  }
  for (const file of [...(dataTransfer?.files ?? [])]) {
    if (isAborted()) return []
    if (!pushFile(file, file.webkitRelativePath || file.name)) break
  }
  if (isAborted()) return []
  if (truncated) toast(dropLimitMsg(), 'warn')
  return out
}

export async function uploadBatchFiles(
  spaceId: string,
  fileItems: readonly DroppedFileItem[],
  targetPrefix: string,
  onProgress: ((done: number, total: number) => void) | undefined,
  onDone: () => void,
  maxFileBytes?: number,
  options?: {
    signal?: AbortSignal
    onFileProgress?: (info: { index: number; total: number; fileName: string; loaded: number; size: number }) => void
  },
): Promise<void> {
  const cleanPrefix = targetPrefix.trim().replace(/^\/+|\/+$/g, '')
  const isAborted = (): boolean => options?.signal?.aborted === true
  let uploaded = 0
  let cancelled = false
  const failures: string[] = []
  let needsCommit = false
  let commitFailed = false
  try {
    for (let i = 0; i < fileItems.length; i += 1) {
      if (isAborted()) {
        cancelled = true
        break
      }
      const item = fileItems[i]
      if (item === undefined) continue
      const { file, rel } = item
      onProgress?.(i, fileItems.length)
      options?.onFileProgress?.({ index: i, total: fileItems.length, fileName: file.name, loaded: 0, size: file.size })
      if (maxFileBytes !== undefined && file.size > maxFileBytes) {
        failures.push(`${rel}: ${tf('超过单文件上限（当前 {actual}，上限 {limit}）', { actual: bytes(file.size), limit: bytes(maxFileBytes) })}`)
        continue
      }
      const relPath = cleanPrefix ? cleanPrefix + '/' + rel : rel
      try {
        await uploadConsoleKnowledgeFile({
          spaceId,
          relPath,
          file,
          batchCommit: false,
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
          onProgress: (loaded, size) => {
            options?.onFileProgress?.({ index: i, total: fileItems.length, fileName: file.name, loaded, size })
          },
        })
        uploaded += 1
        needsCommit = true
      } catch (error) {
        if (isAbortError(error) || isAborted()) {
          cancelled = true
          break
        }
        failures.push(`${rel}: ${errorMessage(error) || t('上传失败')}`)
      }
    }
  } finally {
    if (needsCommit) {
      try {
        await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/commit', {})
      } catch (commitError) {
        commitFailed = true
        toast(tf('文档已上传，但同步版本发布失败：{detail}', { detail: errorMessage(commitError) }), 'bad')
      }
    }
    onProgress?.(fileItems.length, fileItems.length)
    if (uploaded > 0) onDone()
  }
  if (cancelled) {
    if (uploaded > 0) {
      toast(tf('已上传 {ok} 个，其余已取消', { ok: uploaded }), 'warn')
    } else {
      toast(t('已取消上传'), 'warn')
    }
  } else if (failures.length > 0) {
    toast(tf('已上传 {ok} 个，失败 {fail} 个：{detail}', { ok: uploaded, fail: failures.length, detail: failures.slice(0, 3).join('; ') }), 'bad')
  } else if (!commitFailed) {
    toast(tf('已上传 {n} 个文档', { n: uploaded }))
  }
}

export function openDocumentMetaDialog(spaceId: string, doc: KbDocumentSummary, onDone: () => void): void {
  const parentPath = parentDirOfPath(doc.relPath)
  const currentFileName = fileNameOf(doc.relPath)
  const initialTags = (doc.tags ?? []).join(', ')
  const fileNameInput = h('input', { value: currentFileName, class: 'mono', 'data-modal-autofocus': true })
  const titleInput = h('input', { value: doc.title })
  const tagsInput = h('input', { value: initialTags, placeholder: t('多个标签以逗号分隔') })
  void openDialog<boolean>({
    title: t('重命名 / 编辑信息'),
    isDirty: () => fileNameInput.value.trim() !== currentFileName
      || titleInput.value.trim() !== doc.title
      || tagsInput.value.trim() !== initialTags,
    build: (close) => {
      const fileErr = h('div', { class: 'error', role: 'alert' })
      const saveBtn = button(t('保存'), {
        kind: 'primary',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            const err = validateConsoleSingleSegmentName(fileNameInput.value)
            if (err !== null) {
              setFieldError(fileNameInput, fileErr, singleSegmentNameErrorText(err))
              return
            }
            const nextFileName = fileNameInput.value.trim()
            const nextRelPath = parentPath === '' ? nextFileName : parentPath + '/' + nextFileName
            try {
              await api('PATCH', '/admin/api/kb/documents/' + encodeURIComponent(doc.id), {
                relPath: nextRelPath,
                title: titleInput.value.trim(),
                tags: tagsInput.value.split(',').map(s => s.trim()).filter(Boolean),
                expectedSpaceId: doc.spaceId ?? spaceId,
                expectedVersion: doc.currentVersion,
                ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
              })
              toast(t('已更新文档信息'))
              close(true)
              onDone()
            } catch (error) {
              if (isApiError(error) && error.status === 409 && error.code === 'kb_version_conflict') {
                close(false)
                onDone()
              }
              throw error
            }
          })
        },
      })
      fileNameInput.addEventListener('input', () => {
        const err = validateConsoleSingleSegmentName(fileNameInput.value)
        if (err === 'invalid') {
          setFieldError(fileNameInput, fileErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(fileNameInput, fileErr, '')
        }
        saveBtn.disabled = err !== null
      })
      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('所在目录')),
            h('span', { class: 'mono' }, parentPath === '' ? t('根目录') : parentPath)),
          field(t('文件名'), fileNameInput, null, fileErr),
          field(t('显示标题'), titleInput),
          field(t('标签'), tagsInput),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          saveBtn,
        ],
      }
    },
  })
}

export async function openVersionsDrawer(spaceId: string, doc: KbDocumentSummary, writable: boolean, onDone: () => void): Promise<void> {
  const detail = await api<KbDocumentDetail>('GET', '/admin/api/kb/documents/' + encodeURIComponent(doc.id))
  void openDialog<boolean>({
    title: tf('版本历史：{title}', { title: doc.title }),
    wide: true,
    drawer: true,
    build: (close) => ({
      body: [
        h('div', { class: 'kb-preview-meta muted mono' }, detail.relPath),
        table([
          { label: t('版本'), cell: (v) => h('span', { class: 'mono' }, 'v' + String(v.version) + (v.version === detail.currentVersion ? ' · ' + t('当前') : '')) },
          { label: t('大小'), cell: (v) => bytes(v.sizeBytes) },
          { label: t('变更说明'), cell: (v) => v.changeNote || '—' },
          { label: t('时间'), cell: (v) => timeCell(v.createdAt) },
          { label: '', className: 'right', cell: (v) => writable && v.version !== detail.currentVersion && button(t('回滚到此版本'), {
            kind: 'small ghost',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                try {
                  await api('POST', '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/rollback', {
                    version: v.version,
                    expectedSpaceId: detail.spaceId ?? doc.spaceId ?? spaceId,
                    expectedVersion: detail.currentVersion,
                    ...(detail.docRevision !== undefined ? { expectedRevision: detail.docRevision } : {}),
                  })
                  toast(tf('已回滚至 v{n}', { n: v.version }))
                  close(true)
                  onDone()
                } catch (error) {
                  if (isApiError(error) && error.status === 409) {
                    close(false)
                    onDone()
                  }
                  throw error
                }
              })
            },
          }) },
        ], detail.versions ?? []),
      ],
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}
