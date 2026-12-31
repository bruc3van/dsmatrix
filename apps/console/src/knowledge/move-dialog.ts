import { t, tf } from '../i18n.ts'
import { api, errorMessage, isAbortError, isApiError } from '../api.ts'
import { busy, button, field, h, icon, openDialog, searchBox, select, setFieldError, skeletonList, toast } from '../ui.ts'
import {
  buildDirectoryTree,
  normalizeFolderPath,
  parentDirOfPath,
  singleSegmentNameErrorText,
  validateConsoleSingleSegmentName,
} from './helpers.ts'
import type { DirectoryTreeNode, KbDocumentSummary, KbSpaceDetail, KbSpaceSummary } from './types.ts'

export type ConsoleMoveTarget =
  | { kind: 'doc'; doc: KbDocumentSummary; fromPath: string; name: string }
  | { kind: 'folder'; prefix: string; fromPath: string; name: string }

export function openMoveTargetDialog(options: {
  target: ConsoleMoveTarget
  sourceSpace: KbSpaceDetail
  sourceDocs: readonly KbDocumentSummary[]
  sourceFolders: readonly string[]
  writableSpaces: readonly KbSpaceSummary[]
  onDone: () => void
}): void {
  const { target, sourceSpace, sourceDocs, sourceFolders, writableSpaces, onDone } = options
  const sourceSpaceId = sourceSpace.id
  const spacesPool: KbSpaceSummary[] = writableSpaces.some(s => s.id === sourceSpaceId)
    ? [...writableSpaces]
    : [sourceSpace, ...writableSpaces]
  const initialParent = parentDirOfPath(target.fromPath)
  let targetSpaceId = sourceSpaceId
  let selectedFolder = initialParent
  let creatingFolder = false
  let dialogClosed = false
  let moved = false
  let loadAbort: AbortController | null = null
  let createdInSourceSpace = false
  const newFolderInput = h('input', { placeholder: t('在当前选中目录下新建子文件夹名') })

  void openDialog<boolean>({
    title: target.kind === 'folder' ? t('移动文件夹') : t('移动文档'),
    isDirty: () => (creatingFolder && newFolderInput.value.trim() !== '')
      || targetSpaceId !== sourceSpaceId
      || selectedFolder !== initialParent,
    build: (close) => {
      let filterQuery = ''
      let loading = false
      let loadErr: string | null = null
      let loadSeq = 0
      const expanded = new Set<string>([''])
      if (initialParent !== '') {
        const parts = initialParent.split('/')
        for (let i = 0; i < parts.length; i += 1) expanded.add(parts.slice(0, i + 1).join('/'))
      }
      const cache = new Map<string, { docs: KbDocumentSummary[]; folders: string[] }>([
        [sourceSpace.id, { docs: [...sourceDocs], folders: [...sourceFolders] }],
      ])

      const treeHost = h('div', {
        class: 'kb-tree kb-move-tree',
        role: 'tree',
        'aria-label': t('目标文件夹'),
        onkeydown: (event: KeyboardEvent) => {
          if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
          const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]:not([aria-disabled="true"])')]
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
      const previewPathEl = h('span', { class: 'mono' })
      const crossSpaceHint = h('div', { class: 'muted kb-move-note hidden' }, t('跨知识库移动后将继承目标知识库及目标目录的访问与维护权限'))
      const statusHint = h('div', { class: 'kb-move-status hidden' })
      const createRow = h('div', { class: 'kb-move-create-row hidden' })
      const newFolderErr = h('div', { class: 'error', role: 'alert' })

      const isSameOrChild = (candidateLower: string, folderLower: string): boolean => (
        folderLower === '' || candidateLower === folderLower || candidateLower.startsWith(folderLower + '/')
      )

      const currentSpaceName = (): string => (
        spacesPool.find(s => s.id === targetSpaceId)?.name ?? sourceSpace.name
      )

      const currentTreeState = () => cache.get(targetSpaceId) ?? { docs: [], folders: [] }

      const evaluate = (): { destinationPath: string; crossSpace: boolean; canSubmit: boolean; blockText: string | null } => {
        const cleanFolder = normalizeFolderPath(selectedFolder)
        const destinationPath = cleanFolder === '' ? target.name : cleanFolder + '/' + target.name
        const crossSpace = targetSpaceId !== sourceSpace.id
        const destLower = destinationPath.toLowerCase()
        const fromLower = target.fromPath.toLowerCase()
        if (!crossSpace && target.kind === 'folder' && isSameOrChild(cleanFolder.toLowerCase(), fromLower)) {
          return { destinationPath, crossSpace, canSubmit: false, blockText: t('不能将文件夹移动到自身或其子目录下') }
        }
        if (!crossSpace && destLower === fromLower) {
          return { destinationPath, crossSpace, canSubmit: false, blockText: t('已在当前位置，请选择其他目标目录或知识库') }
        }
        const state = currentTreeState()
        const folderLowers = new Set<string>()
        for (const folder of state.folders) {
          const clean = normalizeFolderPath(folder).toLowerCase()
          if (clean === '') continue
          const parts = clean.split('/')
          for (let i = 0; i < parts.length; i += 1) folderLowers.add(parts.slice(0, i + 1).join('/'))
        }
        for (const doc of state.docs) {
          const clean = normalizeFolderPath(doc.relPath).toLowerCase()
          const parts = clean.split('/')
          for (let i = 0; i < parts.length - 1; i += 1) folderLowers.add(parts.slice(0, i + 1).join('/'))
        }
        for (const doc of state.docs) {
          if (!crossSpace && target.kind === 'doc' && doc.id === target.doc.id) continue
          const docLower = normalizeFolderPath(doc.relPath).toLowerCase()
          if (!crossSpace && target.kind === 'folder' && isSameOrChild(docLower, fromLower)) continue
          if (docLower === destLower || docLower.startsWith(destLower + '/') || destLower.startsWith(docLower + '/')) {
            return { destinationPath, crossSpace, canSubmit: false, blockText: t('目标目录中已存在同名文件或文件夹') }
          }
        }
        for (const folderLower of folderLowers) {
          if (!crossSpace && target.kind === 'folder' && isSameOrChild(folderLower, fromLower)) continue
          if (folderLower === destLower || folderLower.startsWith(destLower + '/')) {
            return { destinationPath, crossSpace, canSubmit: false, blockText: t('目标目录中已存在同名文件或文件夹') }
          }
        }
        return { destinationPath, crossSpace, canSubmit: true, blockText: null }
      }

      const submitBtn = button(t('移动到此处'), {
        kind: 'primary',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (loading || loadErr !== null) return
            const evalRes = evaluate()
            if (!evalRes.canSubmit) return
            const nextTargetSpaceId = evalRes.crossSpace ? targetSpaceId : undefined
            if (target.kind === 'doc') {
              try {
                await api('PATCH', '/admin/api/kb/documents/' + encodeURIComponent(target.doc.id), {
                  relPath: evalRes.destinationPath,
                  expectedSpaceId: target.doc.spaceId ?? sourceSpaceId,
                  expectedVersion: target.doc.currentVersion,
                  ...(target.doc.docRevision !== undefined ? { expectedRevision: target.doc.docRevision } : {}),
                  ...(nextTargetSpaceId !== undefined ? { targetSpaceId: nextTargetSpaceId } : {}),
                })
              } catch (error) {
                if (isApiError(error) && error.status === 409 && error.code === 'kb_version_conflict') {
                  moved = true
                  if (!dialogClosed) close(false)
                  onDone()
                }
                throw error
              }
              toast(evalRes.crossSpace
                ? tf('已移动到「{space}」：{path}', { space: currentSpaceName(), path: evalRes.destinationPath })
                : t('已移动文档'))
            } else {
              await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(sourceSpaceId) + '/folders/rename', {
                fromPrefix: target.prefix,
                toPrefix: evalRes.destinationPath,
                ...(nextTargetSpaceId !== undefined ? { targetSpaceId: nextTargetSpaceId } : {}),
              }, { timeoutMs: 120_000 })
              toast(evalRes.crossSpace
                ? tf('已移动到「{space}」：{path}', { space: currentSpaceName(), path: evalRes.destinationPath })
                : t('已移动文件夹'))
            }
            moved = true
            if (!dialogClosed) close(true)
            onDone()
          }).finally(() => {
            if (!dialogClosed) updateFooterState()
          })
        },
      })

      let syncCreateFolderButtons = () => {}

      const updateFooterState = () => {
        const evalRes = evaluate()
        previewPathEl.textContent = currentSpaceName() + ' / ' + evalRes.destinationPath
        crossSpaceHint.classList.toggle('hidden', !evalRes.crossSpace)
        if (evalRes.blockText !== null) {
          statusHint.textContent = evalRes.blockText
          statusHint.classList.remove('hidden')
        } else {
          statusHint.textContent = ''
          statusHint.classList.add('hidden')
        }
        submitBtn.disabled = loading || loadErr !== null || !evalRes.canSubmit
        syncCreateFolderButtons()
      }

      const makeGuides = (depth: number) => {
        if (depth <= 0) return null
        return h('span', { class: 'kb-tree-guides', 'aria-hidden': 'true' },
          Array.from({ length: depth }, () => h('span', { class: 'kb-tree-guide' })))
      }

      const drawTree = () => {
        let savedFocus: { folderPath: string; isToggle: boolean } | null = null
        const activeEl = document.activeElement
        if (activeEl instanceof HTMLElement && treeHost.contains(activeEl)) {
          const activeRow = activeEl.closest('[role="treeitem"]')
          const fp = activeRow?.getAttribute('data-folder-path')
          if (fp !== null && fp !== undefined) {
            savedFocus = { folderPath: fp, isToggle: activeEl.classList.contains('kb-tree-toggle') }
          }
        }
        if (loading) {
          treeHost.replaceChildren(skeletonList(4))
          updateFooterState()
          return
        }
        if (loadErr !== null) {
          treeHost.replaceChildren(h('div', { class: 'kb-move-error' },
            h('span', {}, loadErr),
            button(t('重试'), { kind: 'small', onclick: () => { void loadSpace(targetSpaceId, true) } })))
          updateFooterState()
          return
        }
        const state = currentTreeState()
        const treeData = buildDirectoryTree(state.docs, state.folders, [])
        const q = filterQuery.trim().toLowerCase()
        const visibleDirs = new Set<string>([''])
        if (q !== '') {
          const visit = (node: DirectoryTreeNode<KbDocumentSummary>): boolean => {
            const selfHit = node.path !== '' && (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q))
            let childHit = false
            for (const child of node.children) {
              if (visit(child)) childHit = true
            }
            if (selfHit || childHit) {
              visibleDirs.add(node.path)
              return true
            }
            return false
          }
          visit(treeData.root)
        }
        const crossSpace = targetSpaceId !== sourceSpace.id
        const fromLower = target.fromPath.toLowerCase()
        const rows: HTMLElement[] = []
        const renderNode = (node: DirectoryTreeNode<KbDocumentSummary>) => {
          if (q !== '' && !visibleDirs.has(node.path)) return
          const childDirs = q === '' ? node.children : node.children.filter(c => visibleDirs.has(c.path))
          const hasChildren = childDirs.length > 0
          const isExpanded = node.path === '' || q !== '' || expanded.has(node.path)
          const isSelected = selectedFolder === node.path
          const disabledSelf = !crossSpace && target.kind === 'folder' && isSameOrChild(node.path.toLowerCase(), fromLower)
          const label = node.path === '' ? t('根目录') : node.name
          const toggle = hasChildren
            ? h('button', {
              type: 'button',
              class: 'kb-tree-toggle' + (isExpanded ? ' expanded' : ''),
              'aria-label': isExpanded ? t('收起') : t('展开'),
              onclick: (event: MouseEvent) => {
                event.stopPropagation()
                if (expanded.has(node.path)) expanded.delete(node.path)
                else expanded.add(node.path)
                drawTree()
              },
            }, icon('chevron'))
            : h('span', { class: 'kb-tree-toggle-gap' })
          rows.push(h('div', {
            class: 'kb-tree-row' + (isSelected ? ' active' : '') + (disabledSelf ? ' disabled' : ''),
            role: 'treeitem',
            'data-folder-path': node.path,
            'aria-selected': isSelected ? 'true' : 'false',
            'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : undefined,
            'aria-disabled': disabledSelf ? 'true' : undefined,
            tabindex: disabledSelf ? '-1' : '0',
            onclick: () => {
              if (disabledSelf) return
              selectedFolder = node.path
              if (hasChildren && !expanded.has(node.path)) expanded.add(node.path)
              drawTree()
            },
            onkeydown: (event: KeyboardEvent) => {
              if (event.target !== event.currentTarget) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                if (!disabledSelf) {
                  selectedFolder = node.path
                  drawTree()
                }
              }
            },
          },
          makeGuides(node.depth),
          toggle,
          icon(node.path === '' ? 'folderOpen' : 'folder'),
          h('span', { class: 'kb-tree-label' }, label),
          disabledSelf && h('span', { class: 'muted kb-move-tag' }, t('当前项'))))
          if (hasChildren && isExpanded) {
            for (const child of childDirs) renderNode(child)
          }
        }
        renderNode(treeData.root)
        treeHost.replaceChildren(...rows)
        if (savedFocus !== null) {
          const matchedRow = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
            .find(el => el.getAttribute('data-folder-path') === savedFocus.folderPath)
          if (matchedRow) {
            const targetEl = savedFocus.isToggle ? matchedRow.querySelector<HTMLElement>('.kb-tree-toggle') : null
            ;(targetEl ?? matchedRow).focus()
          }
        }
        updateFooterState()
      }

      const loadSpace = async (spaceId: string, force = false) => {
        loadAbort?.abort()
        loadAbort = null
        if (!force && cache.has(spaceId)) {
          loadSeq += 1
          loading = false
          loadErr = null
          drawTree()
          return
        }
        const seq = ++loadSeq
        const controller = new AbortController()
        loadAbort = controller
        loading = true
        loadErr = null
        drawTree()
        try {
          const [detail, spaceDocs] = await Promise.all([
            api<KbSpaceDetail>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId), undefined, { signal: controller.signal }),
            api<KbDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents', undefined, { signal: controller.signal }),
          ])
          if (dialogClosed || seq !== loadSeq || targetSpaceId !== spaceId) return
          cache.set(spaceId, {
            docs: Array.isArray(spaceDocs) ? spaceDocs : [],
            folders: Array.isArray(detail.folders) ? detail.folders : [],
          })
          loading = false
          drawTree()
        } catch (error) {
          if (dialogClosed || seq !== loadSeq || targetSpaceId !== spaceId || isAbortError(error)) return
          loading = false
          loadErr = errorMessage(error) || t('加载目标知识库目录失败')
          drawTree()
        } finally {
          if (loadAbort === controller) loadAbort = null
        }
      }

      const createFolderConfirmBtn = button(t('新建'), {
        kind: 'small',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (loading || loadErr !== null) return
            const err = validateConsoleSingleSegmentName(newFolderInput.value)
            if (err !== null) {
              setFieldError(newFolderInput, newFolderErr, singleSegmentNameErrorText(err))
              return
            }
            const seg = newFolderInput.value.trim()
            const fullPath = selectedFolder === '' ? seg : selectedFolder + '/' + seg
            if (fullPath.length > 240) {
              setFieldError(newFolderInput, newFolderErr, t('文件夹完整路径不能超过 240 个字符'))
              return
            }
            const spaceIdAtSubmit = targetSpaceId
            const created = await api<{ path: string; created?: boolean }>('POST', '/admin/api/kb/spaces/' + encodeURIComponent(spaceIdAtSubmit) + '/folders', { path: fullPath })
            const createdPath = created.path || fullPath
            if (spaceIdAtSubmit === sourceSpaceId) createdInSourceSpace = true
            if (dialogClosed) return
            if (spaceIdAtSubmit === targetSpaceId) {
              const cur = currentTreeState()
              if (!cur.folders.some(f => f.toLowerCase() === createdPath.toLowerCase())) cur.folders.push(createdPath)
              cache.set(spaceIdAtSubmit, cur)
              const parts = createdPath.split('/')
              for (let i = 0; i < parts.length; i += 1) expanded.add(parts.slice(0, i + 1).join('/'))
              selectedFolder = createdPath
              creatingFolder = false
              newFolderInput.value = ''
              setFieldError(newFolderInput, newFolderErr, '')
              createRow.classList.add('hidden')
              toast(tf('已创建文件夹：{path}', { path: createdPath }))
              drawTree()
            } else {
              const cached = cache.get(spaceIdAtSubmit)
              if (cached !== undefined && !cached.folders.some(f => f.toLowerCase() === createdPath.toLowerCase())) {
                cached.folders.push(createdPath)
              }
              toast(tf('已创建文件夹：{path}', { path: createdPath }))
            }
          }).finally(() => {
            if (!dialogClosed) updateFooterState()
          })
        },
      })
      const resetInlineCreate = () => {
        creatingFolder = false
        newFolderInput.value = ''
        setFieldError(newFolderInput, newFolderErr, '')
        createRow.classList.add('hidden')
        syncCreateFolderButtons()
      }

      newFolderInput.addEventListener('input', () => {
        const err = validateConsoleSingleSegmentName(newFolderInput.value)
        if (err === 'invalid') {
          setFieldError(newFolderInput, newFolderErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(newFolderInput, newFolderErr, '')
        }
        syncCreateFolderButtons()
      })
      newFolderInput.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Enter') {
          if (!createFolderConfirmBtn.disabled) {
            event.preventDefault()
            createFolderConfirmBtn.click()
          }
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          resetInlineCreate()
        }
      })
      createRow.replaceChildren(
        newFolderInput,
        createFolderConfirmBtn,
        button(t('取消'), {
          kind: 'small',
          onclick: () => {
            resetInlineCreate()
          },
        }),
      )

      const filterBox = searchBox(t('筛选目标文件夹…'), (value) => {
        filterQuery = value
        drawTree()
      })

      const spaceControl = spacesPool.length > 1
        ? field(t('目标知识库'), select(
          spacesPool.map(sp => [sp.id, `${sp.name} (${sp.spaceType === 'project' ? t('项目知识库') : t('部门知识库')})`]),
          targetSpaceId,
          (nextId) => {
            if (nextId === targetSpaceId) return
            targetSpaceId = nextId
            selectedFolder = ''
            expanded.clear()
            expanded.add('')
            filterQuery = ''
            const filterInput = filterBox.querySelector<HTMLInputElement>('input')
            if (filterInput !== null && filterInput.value !== '') {
              filterInput.value = ''
              filterInput.dispatchEvent(new Event('input', { bubbles: true }))
            }
            resetInlineCreate()
            void loadSpace(nextId, false)
          },
          t('目标知识库'),
        ))
        : h('div', { class: 'kb-move-readonly' },
          h('span', { class: 'kb-move-label' }, t('目标知识库')),
          h('span', { class: 'kb-move-space-name' }, sourceSpace.name))

      const newFolderToggle = button(t('新建文件夹'), {
        kind: 'small',
        iconName: 'plus',
        onclick: () => {
          if (loading || loadErr !== null) return
          if (creatingFolder) {
            resetInlineCreate()
          } else {
            creatingFolder = true
            createRow.classList.remove('hidden')
            syncCreateFolderButtons()
            newFolderInput.focus()
          }
        },
      })

      syncCreateFolderButtons = () => {
        const unavailable = loading || loadErr !== null
        newFolderToggle.disabled = unavailable
        createFolderConfirmBtn.disabled = unavailable || validateConsoleSingleSegmentName(newFolderInput.value) !== null
      }

      drawTree()

      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('当前目录')),
            h('span', { class: 'mono' }, sourceSpace.name + ' / ' + target.fromPath)),
          spaceControl,
          h('div', { class: 'kb-move-tools' }, filterBox, newFolderToggle),
          createRow,
          newFolderErr,
          h('div', { class: 'kb-move-tree-box' }, treeHost),
          h('div', { class: 'kb-move-preview' },
            h('span', { class: 'kb-move-label' }, t('目标位置')),
            previewPathEl),
          crossSpaceHint,
          statusHint,
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          submitBtn,
        ],
      }
    },
  }).finally(() => {
    dialogClosed = true
    loadAbort?.abort()
    loadAbort = null
    if (!moved && createdInSourceSpace) onDone()
  })
}
