import { t, tf } from '../i18n.ts'
import { api, errorMessage, guardDownload, isApiError, verifiedDownload } from '../api.ts'
import { bytes } from '../format.ts'
import { openFloatingMenu, type FloatingMenuItem } from '../org-tree.ts'
import {
  badge, busy, button, confirmAction, empty, field, h, icon, openDialog, panel, searchBox, select,
  setFieldError, table, timeCell, toast, type Child,
} from '../ui.ts'
import {
  buildDirectoryTree,
  directoryBreadcrumbs,
  fileNameOf,
  fileTypeIconName,
  IGNORED_UPLOAD_NAMES,
  MAX_INLINE_TREE_FILES,
  normalizeFolderPath,
  validateConsoleMultiSegmentFolderPath,
} from './helpers.ts'
import { openMoveTargetDialog } from './move-dialog.ts'
import {
  collectDroppedFiles,
  openDocumentMetaDialog,
  openFolderRenameDialog,
  openPreviewDrawer,
  openVersionsDrawer,
  uploadBatchFiles,
} from './preview-and-dialogs.ts'
import type {
  DirectoryTreeNode,
  DocBrowserEntry,
  DroppedFileItem,
  KbDocumentSummary,
  KbSpaceDetail,
  KbSpaceSummary,
  KnowledgeRouteContext,
} from './types.ts'

export interface DocumentsTabParams {
  ctx: KnowledgeRouteContext
  space: KbSpaceDetail
  docs: KbDocumentSummary[]
  allSpaces: KbSpaceSummary[]
  writable: boolean
  maxFileBytes?: number
}

export function renderDocumentsTab(params: DocumentsTabParams): Child {
  const { ctx, space, docs, allSpaces, writable, maxFileBytes } = params
    let selectedFolder = ''
    let searchText = ''
    let treeQuery = ''
    let listScope: 'current' | 'all' = 'current'
    const DOCS_PAGE_SIZE = 100
    let docsPage = 0
    const docsPagerHost = h('div', { class: 'toolbar hidden' })
    let treeSearchTimer: ReturnType<typeof setTimeout> | null = null
    let docSearchTimer: ReturnType<typeof setTimeout> | null = null
    if (ctx.signal) {
      ctx.signal.addEventListener('abort', () => {
        if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
        if (docSearchTimer !== null) clearTimeout(docSearchTimer)
        uploadController?.abort()
      }, { once: true })
    }
    const extraFolders: string[] = Array.isArray(space.folders) ? [...space.folders] : []
    let treeData = buildDirectoryTree(docs, extraFolders, space.permissions)
    const expanded = new Set<string>([''])
    if (treeData.nodesByPath.size <= 30) {
      for (const child of treeData.root.children) expanded.add(child.path)
    }

    const rebuildTree = () => {
      treeData = buildDirectoryTree(docs, extraFolders, space.permissions)
    }
    const expandAncestors = (folderPath: string) => {
      expanded.add('')
      for (const anc of treeData.ancestorPaths(folderPath)) expanded.add(anc)
    }
    const hasNestedFolders = () => treeData.allFolderPaths.some(p => p.includes('/'))
    const allNestedExpanded = () => {
      const expandable = [...treeData.nodesByPath.values()].filter(n => n.path !== '' && (n.children.length > 0 || n.directDocs.length > 0))
      return expandable.length > 0 && expandable.every(n => expanded.has(n.path))
    }

    const fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden' })
    const dirInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden' })
    dirInput.setAttribute('webkitdirectory', '')
    const uploadStatus = h('span', { class: 'muted kb-upload-status' })
    let uploadController: AbortController | null = null
    const cancelUploadBtn = button(t('取消上传'), {
      kind: 'small ghost hidden',
      onclick: () => {
        uploadController?.abort()
      },
    })
    let uploadTargetOverride: string | null = null

    const expandAllBtn = button('', {
      kind: 'ghost icon-only small' + (hasNestedFolders() ? '' : ' hidden'),
      iconName: 'chevronsDown',
      title: t('展开全部'),
      onclick: () => {
        if (allNestedExpanded()) {
          expanded.clear()
          expanded.add('')
        } else {
          for (const node of treeData.nodesByPath.values()) expanded.add(node.path)
        }
        drawTree()
      },
    })

    const updateExpandAllBtn = () => {
      const nested = hasNestedFolders()
      expandAllBtn.classList.toggle('hidden', !nested)
      if (!nested) return
      const isAllOpen = allNestedExpanded()
      const label = isAllOpen ? t('收起全部') : t('展开全部')
      expandAllBtn.setAttribute('data-tooltip', label)
      expandAllBtn.setAttribute('aria-label', label)
      expandAllBtn.replaceChildren(icon(isAllOpen ? 'chevronsUp' : 'chevronsDown'))
    }

    const openCreateFolderDialog = (basePrefix = selectedFolder) => {
      const cleanBase = normalizeFolderPath(basePrefix)
      const folderErr = h('div', { class: 'error', role: 'alert' })
      let createBtnRef: HTMLButtonElement | null = null
      const input = h('input', {
        type: 'text',
        placeholder: t('输入新文件夹名称'),
        'data-modal-autofocus': '',
        oninput: () => { setFieldError(input, folderErr, '') },
        onkeydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault()
            createBtnRef?.click()
          }
        },
      })
      void openDialog<boolean>({
        title: t('新建文件夹'),
        compact: true,
        isDirty: () => input.value.trim() !== '',
        build: (close) => {
          const createBtn = button(t('创建'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const validated = validateConsoleMultiSegmentFolderPath(input.value, cleanBase)
              if (!validated.ok) {
                setFieldError(
                  input,
                  folderErr,
                  validated.reason === 'empty'
                    ? t('名称不能为空')
                    : t('路径不能包含反斜杠、空段、特殊控制字符、系统保留名或以句点结尾，且总长不超过 240 字符'),
                )
                input.focus()
                return
              }
              const fullPath = validated.fullPath
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const created = await api<{ path: string; created?: boolean }>('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/folders', { path: fullPath })
                const createdPath = normalizeFolderPath(created.path || fullPath)
                if (createdPath !== '' && !extraFolders.some(f => f.toLowerCase() === createdPath.toLowerCase())) {
                  extraFolders.push(createdPath)
                }
                rebuildTree()
                selectedFolder = createdPath
                expandAncestors(createdPath)
                if (createdPath !== '') expanded.add(createdPath)
                listScope = 'current'
                docsPage = 0
                drawAll()
                toast(
                  created.created === false
                    ? tf('文件夹已存在，已定位：{path}', { path: createdPath })
                    : tf('已创建文件夹：{path}', { path: createdPath }),
                )
                close(true)
              })
            },
          })
          createBtnRef = createBtn
          return {
            body: [
              h('div', { class: 'kb-move-readonly' },
                h('span', { class: 'kb-move-label' }, t('所在目录')),
                h('span', { class: 'kb-move-space-name mono' }, cleanBase || t('根目录'))),
              field(t('文件夹名称'), input, t('将在当前目录下创建文件夹，支持用 / 创建多级目录'), folderErr),
            ],
            actions: [
              button(t('取消'), { onclick: () => { close() } }),
              createBtn,
            ],
          }
        },
      })
    }

    const openDocPreview = (doc: KbDocumentSummary) => {
      openPreviewDrawer({
        title: doc.title,
        relPath: doc.relPath,
        sizeBytes: doc.sizeBytes,
        mimeType: doc.mimeType,
        previewUrl: '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/preview',
        downloadUrl: '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/download',
      })
    }

    const selectFolder = (folderPath: string, shouldExpand = false) => {
      selectedFolder = normalizeFolderPath(folderPath)
      expandAncestors(selectedFolder)
      if (shouldExpand && selectedFolder !== '') expanded.add(selectedFolder)
      listScope = 'current'
      docsPage = 0
      drawAll()
    }

    const customPermLowerSet = new Set(
      (space.permissions ?? [])
        .map(rule => normalizeFolderPath(rule.pathPrefix ?? '').toLowerCase())
        .filter(Boolean),
    )

    const managedSpaceSet = new Set(ctx.me.capabilities?.managedSpaceIds ?? [])
    const writableTargetSpaces = allSpaces.filter(s => s.archivedAt === null && (ctx.canManageKbGlobal() || managedSpaceSet.has(s.id)))

    const openDocMenu = (anchor: HTMLElement, doc: KbDocumentSummary) => {
      const downloadUrl = '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/download'
      const items: FloatingMenuItem[] = [
        {
          label: t('下载'),
          iconName: 'download',
          onclick: () => {
            void guardDownload(anchor, () => verifiedDownload(downloadUrl, fileNameOf(doc.relPath))).catch((error: unknown) => {
              if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
            })
          },
        },
        {
          label: t('版本历史'),
          iconName: 'history',
          onclick: () => {
            void openVersionsDrawer(space.id, doc, writable, () => { void ctx.refresh() }).catch((error: unknown) => toast(errorMessage(error) || t('加载失败'), 'bad'))
          },
        },
      ]
      if (writable) {
        items.push(
          {
            label: t('移动到…'),
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'doc', doc, fromPath: doc.relPath, name: fileNameOf(doc.relPath) },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          },
          {
            label: t('重命名 / 编辑信息'),
            iconName: 'edit',
            onclick: () => openDocumentMetaDialog(space.id, doc, () => { void ctx.refresh() }),
          },
          'divider',
          {
            label: t('删除'),
            iconName: 'xCircle',
            danger: true,
            onclick: () => {
              void (async () => {
                if (!await confirmAction({ title: tf('删除「{name}」？', { name: doc.title }), text: t('文档将进入软删除保留期，客户端下次同步时自动移除'), confirmLabel: t('删除') })) return
                try {
                  const params = new URLSearchParams({
                    expectedSpaceId: doc.spaceId ?? space.id,
                    expectedVersion: String(doc.currentVersion),
                  })
                  if (doc.docRevision !== undefined) params.set('expectedRevision', String(doc.docRevision))
                  await api('DELETE', '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '?' + params.toString(), undefined)
                  toast(t('已删除文档'))
                  void ctx.refresh()
                } catch (error) {
                  toast(errorMessage(error) || t('删除失败'), 'bad')
                  if (isApiError(error) && error.status === 409) void ctx.refresh()
                }
              })()
            },
          },
        )
      }
      openFloatingMenu(anchor, items)
    }

    const openFolderMenu = (anchor: HTMLElement, node: DirectoryTreeNode<KbDocumentSummary>) => {
      const items: FloatingMenuItem[] = []
      if (writable) {
        items.push(
          {
            label: t('新建子目录'),
            iconName: 'plus',
            onclick: () => openCreateFolderDialog(node.path),
          },
          {
            label: t('上传到此目录'),
            iconName: 'upload',
            onclick: () => {
              if (uploading || collectingDrop) return
              selectFolder(node.path, true)
              uploadTargetOverride = node.path
              fileInput.click()
            },
          },
          {
            label: t('上传文件夹到此目录'),
            iconName: 'folder',
            onclick: () => {
              if (uploading || collectingDrop) return
              selectFolder(node.path, true)
              uploadTargetOverride = node.path
              dirInput.click()
            },
          },
        )
      }
      if (writable) {
        items.push('divider',
          {
            label: t('移动到…'),
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'folder', prefix: node.path, fromPath: node.path, name: node.name },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          },
          {
            label: t('重命名目录'),
            iconName: 'edit',
            onclick: () => openFolderRenameDialog(space, node.path, () => { void ctx.refresh() }),
          })
      }
      if (items.length === 0) return
      openFloatingMenu(anchor, items)
    }

    const treeHost = h('div', {
      class: 'kb-tree',
      role: 'tree',
      'aria-label': t('目录结构'),
      onkeydown: (event: KeyboardEvent) => {
        if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
        const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
        const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[role="treeitem"]') : null
        if (current === null) return
        const index = items.indexOf(current)
        if (index < 0) return
        event.preventDefault()
        if (event.key === 'ArrowDown' && index < items.length - 1) items[index + 1]?.focus()
        else if (event.key === 'ArrowUp' && index > 0) items[index - 1]?.focus()
        else if (event.key === 'ArrowRight') {
          if (current.getAttribute('aria-expanded') === 'false') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
          else if (index < items.length - 1) items[index + 1]?.focus()
        } else if (event.key === 'ArrowLeft') {
          if (current.getAttribute('aria-expanded') === 'true') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
        }
      },
    })
    const contextBarHost = h('div')
    const scopeHost = h('div')
    const dropBanner = h('div', { class: 'kb-drop-banner' })
    const docTableHost = h('div')

    const makeGuides = (depth: number) => {
      if (depth <= 0) return null
      return h('span', { class: 'kb-tree-guides', 'aria-hidden': 'true' },
        Array.from({ length: depth }, () => h('span', { class: 'kb-tree-guide' })))
    }

    const makeToggle = (nodePath: string, hasChildren: boolean, isExpanded: boolean) => {
      if (!hasChildren) return h('span', { class: 'kb-tree-toggle-gap' })
      return h('button', {
        type: 'button',
        class: 'kb-tree-toggle' + (isExpanded ? ' expanded' : ''),
        'aria-label': isExpanded ? t('收起') : t('展开'),
        onclick: (event: MouseEvent) => {
          event.stopPropagation()
          if (expanded.has(nodePath)) expanded.delete(nodePath)
          else expanded.add(nodePath)
          drawTree()
        },
      }, icon('chevron'))
    }

    const buildTreeFilter = (q: string) => {
      if (q === '') return null
      const visibleDirs = new Set<string>()
      const visibleDocs = new Set<string>()
      const expandForMatch = new Set<string>([''])
      const visit = (node: DirectoryTreeNode<KbDocumentSummary>): boolean => {
        const selfMatch = node.path !== '' && (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q))
        let childMatch = false
        for (const child of node.children) {
          if (visit(child)) childMatch = true
        }
        let docMatch = false
        for (const doc of node.directDocs) {
          const fileName = fileNameOf(doc.relPath).toLowerCase()
          if (doc.title.toLowerCase().includes(q) || doc.relPath.toLowerCase().includes(q) || fileName.includes(q)) {
            visibleDocs.add(doc.id)
            docMatch = true
          }
        }
        if (selfMatch || childMatch || docMatch) {
          visibleDirs.add(node.path)
          if (childMatch || docMatch) expandForMatch.add(node.path)
          for (const anc of treeData.ancestorPaths(node.path)) {
            visibleDirs.add(anc)
            expandForMatch.add(anc)
          }
          return true
        }
        return false
      }
      visit(treeData.root)
      return { visibleDirs, visibleDocs, expandForMatch }
    }

    const drawTree = () => {
      let restoreFocus: { folderPath: string | null; docId: string | null; subSelector: string | null } | null = null
      const activeEl = document.activeElement
      if (activeEl instanceof HTMLElement && treeHost.contains(activeEl)) {
        const activeRow = activeEl.closest('[role="treeitem"]')
        if (activeRow) {
          const folderPath = activeRow.getAttribute('data-folder-path')
          const docId = activeRow.getAttribute('data-doc-id')
          const subSelector = activeEl.classList.contains('kb-tree-toggle')
            ? '.kb-tree-toggle'
            : activeEl.classList.contains('kb-tree-more')
              ? '.kb-tree-more'
              : null
          if (folderPath !== null || docId !== null) {
            restoreFocus = { folderPath, docId, subSelector }
          }
        }
      }

      const q = treeQuery.trim().toLowerCase()
      const filter = buildTreeFilter(q)
      const activeExpanded = filter ? filter.expandForMatch : expanded
      const rows: HTMLElement[] = []

      const renderNode = (node: DirectoryTreeNode<KbDocumentSummary>) => {
        if (filter && node.path !== '' && !filter.visibleDirs.has(node.path)) return
        const childDirs = node.children.filter(child => !filter || filter.visibleDirs.has(child.path))
        const directDocs = node.directDocs.filter(doc => !filter || filter.visibleDocs.has(doc.id))
        const hasChildren = childDirs.length > 0 || directDocs.length > 0
        const isExpanded = activeExpanded.has(node.path)
        const isActive = selectedFolder === node.path
        const canMenu = writable && node.path !== ''
        const label = node.path === '' ? t('根目录') : node.name

        rows.push(h('div', {
          class: 'kb-tree-row' + (isActive ? ' active' : '') + (canMenu ? ' has-actions' : '') + (node.isVirtual ? ' is-virtual' : ''),
          role: 'treeitem',
          'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : null,
          'aria-selected': isActive ? 'true' : 'false',
          'data-folder-path': node.path,
          tabindex: '0',
          onclick: () => selectFolder(node.path, false),
          onkeydown: (event: KeyboardEvent) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              selectFolder(node.path, false)
            }
          },
        },
        makeGuides(node.depth),
        makeToggle(node.path, hasChildren, isExpanded),
        icon(hasChildren && isExpanded ? 'folderOpen' : 'folder'),
        h('span', { class: 'kb-tree-label', 'data-tooltip': node.path || label }, label),
        node.hasCustomPermission && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置目录专项权限'), 'data-tooltip': t('已配置目录专项权限') }, icon('shield')),
        h('span', { class: 'kb-tree-end' },
          h('span', { class: 'kb-tree-count num' }, String(node.totalDocCount)),
          canMenu && button('', {
            kind: 'ghost icon-only small kb-tree-more',
            iconName: 'more',
            title: tf('「{name}」操作', { name: node.name }),
            onclick: (event: MouseEvent) => {
              event.stopPropagation()
              if (event.currentTarget instanceof HTMLElement) openFolderMenu(event.currentTarget, node)
            },
          }))))

        if (hasChildren && isExpanded) {
          for (const child of childDirs) renderNode(child)
          const visibleLeafs = directDocs.slice(0, MAX_INLINE_TREE_FILES)
          for (const doc of visibleLeafs) {
            rows.push(h('div', {
              class: 'kb-tree-row kb-tree-leaf',
              role: 'treeitem',
              'data-doc-id': doc.id,
              tabindex: '0',
              'data-tooltip': doc.relPath,
              onclick: () => {
                if (selectedFolder !== node.path) {
                  selectedFolder = node.path
                  listScope = 'current'
                  docsPage = 0
                  drawAll()
                }
                openDocPreview(doc)
              },
              onkeydown: (event: KeyboardEvent) => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  openDocPreview(doc)
                }
              },
            },
            makeGuides(node.depth + 1),
            h('span', { class: 'kb-tree-toggle-gap' }),
            icon(fileTypeIconName(doc.relPath)),
            h('span', { class: 'kb-tree-label' }, doc.title)))
          }
          if (directDocs.length > MAX_INLINE_TREE_FILES) {
            rows.push(h('div', { class: 'kb-tree-more-hint' },
              makeGuides(node.depth + 1),
              h('span', { class: 'kb-tree-toggle-gap' }),
              tf('其余 {n} 个文件请在右侧查看', { n: directDocs.length - MAX_INLINE_TREE_FILES })))
          }
        }
      }

      renderNode(treeData.root)
      if (filter && rows.length === 1 && treeData.root.children.every(c => !filter.visibleDirs.has(c.path)) && treeData.root.directDocs.every(d => !filter.visibleDocs.has(d.id))) {
        treeHost.replaceChildren(h('div', { class: 'kb-tree-empty' }, t('没有匹配的目录或文件')))
      } else {
        treeHost.replaceChildren(...rows)
      }
      if (restoreFocus !== null) {
        const savedFocus = restoreFocus
        const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
        const matchedRow = items.find(el => savedFocus.folderPath !== null
          ? el.getAttribute('data-folder-path') === savedFocus.folderPath
          : el.getAttribute('data-doc-id') === savedFocus.docId)
        if (matchedRow) {
          const target = savedFocus.subSelector ? matchedRow.querySelector<HTMLElement>(savedFocus.subSelector) : null
          ;(target ?? matchedRow).focus()
        }
      }
      updateExpandAllBtn()
    }

    const drawContextBar = () => {
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const crumbs = directoryBreadcrumbs(selectedFolder)
      const crumbNodes = crumbs.flatMap((crumb, idx) => {
        const isLast = idx === crumbs.length - 1
        const label = crumb.path === '' ? t('根目录') : crumb.name
        return [
          idx > 0 && h('span', { class: 'kb-crumb-sep', 'aria-hidden': 'true' }, '/'),
          isLast
            ? h('span', { class: 'kb-crumb-current', 'aria-current': 'location' }, label)
            : h('button', {
              type: 'button',
              class: 'kb-crumb-link',
              onclick: () => selectFolder(crumb.path, false),
            }, label),
        ]
      })

      contextBarHost.replaceChildren(h('div', { class: 'kb-context-bar' },
        h('div', { class: 'kb-context-info' },
          h('nav', { class: 'kb-breadcrumbs', 'aria-label': t('当前目录') }, crumbNodes),
          node.hasCustomPermission && badge(t('已配置文件夹分享人'), 'accent plain'),
          node.isVirtual && badge(t('空目录 · 待上传'), 'plain')),
        writable && selectedFolder !== '' && h('div', { class: 'kb-context-actions' },
          button(t('移动到…'), {
            kind: 'small',
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'folder', prefix: selectedFolder, fromPath: selectedFolder, name: node.name },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          }),
          button(t('重命名'), { kind: 'small', iconName: 'edit', onclick: () => openFolderRenameDialog(space, selectedFolder, () => { void ctx.refresh() }) }),
          button(t('新建子目录'), { kind: 'small', iconName: 'plus', onclick: () => openCreateFolderDialog(selectedFolder) }))))
    }

    const drawScopeSwitch = () => {
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const q = searchText.trim()
      if (q !== '' || node.children.length === 0) {
        scopeHost.replaceChildren()
        return
      }
      scopeHost.replaceChildren(h('div', { class: 'segmented small', role: 'group', 'aria-label': t('列表范围') },
        h('button', {
          type: 'button',
          class: listScope === 'current' ? 'active' : null,
          'aria-pressed': listScope === 'current' ? 'true' : 'false',
          onclick: () => { if (listScope !== 'current') { listScope = 'current'; drawDocs(true) } },
        }, t('当前目录')),
        h('button', {
          type: 'button',
          class: listScope === 'all' ? 'active' : null,
          'aria-pressed': listScope === 'all' ? 'true' : 'false',
          onclick: () => { if (listScope !== 'all') { listScope = 'all'; drawDocs(true) } },
        }, t('全部子文件'))))
    }

    const drawDocs = (resetPage = false) => {
      if (resetPage) docsPage = 0
      drawScopeSwitch()
      dropBanner.textContent = tf('松开鼠标上传至「{target}」', { target: selectedFolder || t('根目录') })
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const q = searchText.trim().toLowerCase()
      const entries: DocBrowserEntry[] = []

      if (q === '' && listScope === 'current') {
        for (const child of node.children) {
          entries.push({ kind: 'folder', node: child })
        }
        for (const doc of node.directDocs) {
          entries.push({ kind: 'doc', doc })
        }
      } else {
        const filtered = docs.filter((doc) => {
          if (selectedFolder !== '' && doc.relPath !== selectedFolder && !doc.relPath.startsWith(selectedFolder + '/')) return false
          if (q !== '' && !doc.relPath.toLowerCase().includes(q) && !doc.title.toLowerCase().includes(q)) return false
          return true
        })
        filtered.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh'))
        for (const doc of filtered) entries.push({ kind: 'doc', doc })
      }
      const totalPages = Math.max(1, Math.ceil(entries.length / DOCS_PAGE_SIZE))
      if (docsPage >= totalPages) docsPage = totalPages - 1
      const pageEntries = entries.slice(docsPage * DOCS_PAGE_SIZE, (docsPage + 1) * DOCS_PAGE_SIZE)

      docTableHost.replaceChildren(table([
        { label: t('名称'), cell: (entry) => {
          if (entry.kind === 'folder') {
            const folderNode = entry.node
            return h('div', { class: 'kb-entry-cell' },
              h('span', { class: 'kb-entry-icon is-folder' }, icon('folder')),
              h('div', { class: 'kb-entry-meta' },
                h('div', { class: 'cell-title kb-entry-title' },
                  folderNode.name,
                  folderNode.hasCustomPermission && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置目录专项权限'), 'data-tooltip': t('已配置目录专项权限') }, icon('shield')),
                  folderNode.isVirtual && [' ', badge(t('空目录'), 'plain')]),
                h('div', { class: 'cell-sub mono' }, folderNode.path)))
          }
          const doc = entry.doc
          const fileName = fileNameOf(doc.relPath)
          const showSubPath = q !== '' || listScope === 'all' || doc.title !== fileName
          const tags = Array.isArray(doc.tags) ? doc.tags.filter(Boolean) : []
          return h('div', { class: 'kb-entry-cell' },
            h('span', { class: 'kb-entry-icon' }, icon(fileTypeIconName(doc.relPath))),
            h('div', { class: 'kb-entry-meta' },
              h('div', { class: 'cell-title kb-entry-title' },
                doc.title,
                customPermLowerSet.has(doc.relPath.toLowerCase()) && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置单文件专项权限'), 'data-tooltip': t('已配置单文件专项权限') }, icon('shield'))),
              (showSubPath || tags.length > 0) && h('div', { class: 'cell-sub kb-entry-sub' },
                showSubPath && h('span', { class: 'mono' }, q !== '' || listScope === 'all' ? doc.relPath : fileName),
                tags.slice(0, 3).map(tag => badge(tag, 'plain')))))
        } },
        { label: t('版本'), cell: (entry) => entry.kind === 'folder' ? h('span', { class: 'faint' }, '—') : badge('v' + String(entry.doc.currentVersion), 'plain') },
        { label: t('大小'), className: 'right num', cell: (entry) => entry.kind === 'folder'
          ? h('span', { class: 'muted' }, tf('{n} 个文件', { n: entry.node.totalDocCount }))
          : bytes(entry.doc.sizeBytes) },
        { label: t('更新时间'), cell: (entry) => entry.kind === 'folder' ? h('span', { class: 'faint' }, '—') : timeCell(entry.doc.updatedAt) },
        { label: '', className: 'right kb-actions-col', cell: (entry) => {
          if (entry.kind === 'folder') {
            const folderNode = entry.node
            return h('div', { class: 'kb-row-actions' },
              writable && button('', {
                kind: 'small ghost icon-only',
                iconName: 'more',
                title: tf('「{name}」操作', { name: folderNode.name }),
                onclick: (event: MouseEvent) => {
                  event.stopPropagation()
                  if (event.currentTarget instanceof HTMLElement) openFolderMenu(event.currentTarget, folderNode)
                },
              }),
              h('span', { class: 'row-chevron' }, icon('chevron')))
          }
          const doc = entry.doc
          return h('div', { class: 'kb-row-actions' },
            button(t('预览'), { kind: 'small ghost', onclick: () => openDocPreview(doc) }),
            button('', {
              kind: 'small ghost icon-only',
              iconName: 'more',
              title: tf('「{name}」操作', { name: doc.title }),
              onclick: (event: MouseEvent) => {
                event.stopPropagation()
                if (event.currentTarget instanceof HTMLElement) openDocMenu(event.currentTarget, doc)
              },
            }))
        } },
      ], pageEntries, {
        onRow: (entry) => {
          if (entry.kind === 'folder') selectFolder(entry.node.path, true)
          else openDocPreview(entry.doc)
        },
        emptyState: empty({
          iconName: q !== '' ? 'search' : 'book',
          title: q !== '' ? t('没有匹配的文档') : t('当前目录暂无文档'),
          text: q !== ''
            ? t('调整搜索关键词或切换目录后再试')
            : (writable ? t('拖入文件或点击上方「上传文档」添加到此知识库') : t('该目录暂无文档')),
        }),
      }) as Node)
      if (totalPages > 1) {
        docsPagerHost.replaceChildren(
          h('span', { class: 'muted' }, tf('第 {page} / {total} 页（共 {n} 项）', { page: docsPage + 1, total: totalPages, n: entries.length })),
          h('span', { class: 'spacer' }),
          button(t('上一页'), { kind: 'small', disabled: docsPage <= 0, onclick: () => { docsPage -= 1; drawDocs() } }),
          button(t('下一页'), { kind: 'small', disabled: docsPage + 1 >= totalPages, onclick: () => { docsPage += 1; drawDocs() } }),
        )
        docsPagerHost.classList.remove('hidden')
      } else {
        docsPagerHost.replaceChildren()
        docsPagerHost.classList.add('hidden')
      }
    }

    const drawAll = () => {
      drawTree()
      drawContextBar()
      drawDocs()
    }

    let uploading = false
    let collectingDrop = false
    const uploadFolderBtn = writable
      ? button(t('上传文件夹'), {
        kind: 'small',
        iconName: 'folder',
        onclick: () => {
          if (uploading || collectingDrop) return
          uploadTargetOverride = null
          dirInput.click()
        },
      })
      : null
    const uploadFileBtn = writable
      ? button(t('上传文档'), {
        kind: 'small primary',
        iconName: 'upload',
        onclick: () => {
          if (uploading || collectingDrop) return
          uploadTargetOverride = null
          fileInput.click()
        },
      })
      : null
    const syncUploadButtons = () => {
      const disabled = uploading || collectingDrop
      if (uploadFolderBtn) uploadFolderBtn.disabled = disabled
      if (uploadFileBtn) uploadFileBtn.disabled = disabled
    }
    const triggerUpload = async (fileItems: readonly DroppedFileItem[], explicitPrefix?: string) => {
      if (!writable || uploading || ctx.signal?.aborted === true) return
      const targetPrefix = explicitPrefix ?? selectedFolder
      const valid = fileItems.filter(item => !IGNORED_UPLOAD_NAMES.has(item.file.name.toLowerCase()))
      if (valid.length === 0) {
        toast(t('没有可上传的文件'), 'bad')
        return
      }
      uploading = true
      syncUploadButtons()
      uploadController = new AbortController()
      cancelUploadBtn.classList.remove('hidden')
      try {
        await uploadBatchFiles(
          space.id,
          valid,
          targetPrefix,
          (done, total) => {
            uploadStatus.textContent = done < total ? tf('正在上传 {done}/{total}…', { done: done + 1, total }) : ''
          },
          () => { void ctx.refresh() },
          maxFileBytes,
          {
            signal: uploadController.signal,
            onFileProgress: ({ index, total, loaded, size }) => {
              const pct = size > 0 ? Math.min(100, Math.round((loaded / size) * 100)) : 0
              uploadStatus.textContent = tf('正在上传 {done}/{total}（{pct}%）…', { done: index + 1, total, pct })
            },
          },
        )
      } catch (error) {
        toast(errorMessage(error) || t('上传失败'), 'bad')
      } finally {
        uploading = false
        syncUploadButtons()
        uploadController = null
        cancelUploadBtn.classList.add('hidden')
        uploadStatus.textContent = ''
      }
    }
    fileInput.addEventListener('cancel', () => { uploadTargetOverride = null })
    dirInput.addEventListener('cancel', () => { uploadTargetOverride = null })
    fileInput.addEventListener('change', () => {
      const items = [...(fileInput.files ?? [])].map(file => ({ file, rel: file.name }))
      const explicit = uploadTargetOverride
      uploadTargetOverride = null
      fileInput.value = ''
      void triggerUpload(items, explicit ?? selectedFolder)
    })
    dirInput.addEventListener('change', () => {
      const items = [...(dirInput.files ?? [])].map(file => ({ file, rel: file.webkitRelativePath || file.name }))
      const explicit = uploadTargetOverride
      uploadTargetOverride = null
      dirInput.value = ''
      void triggerUpload(items, explicit ?? selectedFolder)
    })

    let dragDepth = 0
    const dropZone = h('div', {
      class: 'kb-dropzone',
      ondragenter: (event: DragEvent) => {
        if (!writable || uploading || collectingDrop) return
        event.preventDefault()
        dragDepth += 1
        dropZone.classList.add('dragover')
      },
      ondragover: (event: DragEvent) => {
        if (!writable || uploading || collectingDrop) return
        event.preventDefault()
      },
      ondragleave: () => {
        if (!writable) return
        dragDepth = Math.max(0, dragDepth - 1)
        if (dragDepth === 0) dropZone.classList.remove('dragover')
      },
      ondrop: (event: DragEvent) => {
        event.preventDefault()
        dragDepth = 0
        dropZone.classList.remove('dragover')
        if (!writable || uploading || collectingDrop || ctx.signal?.aborted === true) return
        const dropTarget = selectedFolder
        collectingDrop = true
        syncUploadButtons()
        void collectDroppedFiles(event.dataTransfer, maxFileBytes, ctx.signal).then((items) => {
          collectingDrop = false
          syncUploadButtons()
          if (ctx.signal?.aborted === true || uploading) return
          return triggerUpload(items, dropTarget)
        }, () => {
          collectingDrop = false
          syncUploadButtons()
        })
      },
    }, dropBanner, docTableHost)

    drawAll()

    const spaceSelect = allSpaces.length > 1
      ? select(
        allSpaces.map((item): [string, string] => [item.id, item.archivedAt !== null ? `${item.name} (${t('已归档')})` : item.name]),
        space.id,
        (nextId) => {
          if (nextId && nextId !== space.id) location.hash = '#/knowledge/' + encodeURIComponent(nextId) + '/documents'
        },
        t('切换知识库'),
      )
      : null
    if (spaceSelect) spaceSelect.classList.add('small', 'kb-space-select')

    const sidebar = h('aside', { class: 'kb-tree-sidebar' },
      h('div', { class: 'kb-tree-head' },
        spaceSelect
          ? spaceSelect
          : [icon('folder'), h('span', { class: 'kb-tree-head-title' }, t('目录结构'))],
        h('div', { class: 'kb-tree-head-actions' },
          expandAllBtn,
          writable && button('', {
            kind: 'ghost icon-only small',
            iconName: 'plus',
            title: t('新建文件夹'),
            onclick: () => openCreateFolderDialog(selectedFolder),
          }))),
      (treeData.allFolderPaths.length + docs.length > 8) && h('div', { class: 'kb-tree-search' },
        searchBox(t('筛选目录或文件'), (val) => {
          if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
          treeSearchTimer = setTimeout(() => { treeSearchTimer = null; treeQuery = val; drawTree() }, 200)
        })),
      treeHost)

    const mainPane = h('div', { class: 'kb-main' },
      contextBarHost,
      h('div', { class: 'toolbar kb-toolbar' },
        searchBox(t('搜索文件名或路径'), (val) => {
          if (docSearchTimer !== null) clearTimeout(docSearchTimer)
          docSearchTimer = setTimeout(() => { docSearchTimer = null; searchText = val; drawDocs(true) }, 200)
        }),
        scopeHost,
        writable && maxFileBytes !== undefined && h('span', { class: 'muted kb-upload-status' }, tf('单文件上限 {size}', { size: bytes(maxFileBytes) })),
        uploadStatus,
        cancelUploadBtn,
        h('span', { class: 'spacer' }),
        uploadFolderBtn,
        uploadFileBtn),
      dropZone,
      docsPagerHost)

    return panel({
      flush: true,
      body: [
        fileInput,
        dirInput,
        h('div', { class: 'kb-browser' }, sidebar, mainPane),
      ],
    })
}
