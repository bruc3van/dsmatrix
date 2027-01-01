import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { APP_DIR, tempDir } from './harness.mjs'

export async function runDesktopPanelsTabsPhase(ctx) {
  const { enterpriseStatus, kbHooksSeqOut, kbTabMod, localeDictionaries, mainProps, mainReg, renderDeep, selfServiceActions, statusListener, useEnterpriseWorkbench } = ctx
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'seq-track-react-kb',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'seq-react-kb' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'seq-react-kb' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              const rec = (k) => { if (globalThis.__kbHookLog) globalThis.__kbHookLog.push(k); };
              export const useEffect = () => { rec('useEffect'); };
              export const useRef = (v) => { rec('useRef'); return { current: v }; };
              export const useMemo = (fn) => { rec('useMemo'); return fn(); };
              export const useCallback = (fn) => { rec('useCallback'); return fn; };
              export const useState = (v) => {
                rec('useState');
                const idx = globalThis.__kbStateIdx++;
                const preset = globalThis.__kbStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: kbHooksSeqOut,
    logLevel: 'silent',
  })
  const kbHooksSeqMod = await import(pathToFileURL(kbHooksSeqOut).href)
  const captureHookSequence = (available) => {
    globalThis.__kbHookLog = []
    globalThis.__kbStateIdx = 0
    try {
      kbHooksSeqMod.KnowledgeTab({
        available,
        syncing: false,
        authError: null,
        spaces: [],
        creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
        actions: selfServiceActions,
        t: (k) => k,
      })
      return [...globalThis.__kbHookLog]
    } finally {
      delete globalThis.__kbHookLog
      delete globalThis.__kbStateIdx
    }
  }
  assert.deepEqual(
    captureHookSequence(false),
    captureHookSequence(true),
    'KnowledgeTab full Hook sequence (useState/useRef/useMemo/useCallback/useEffect) must match across available=false and available=true',
  )

  // Verify KnowledgeSpaceModals keeps Save disabled when members are not loaded (Issue 2) and guards backdrop click via onPointerDown (Issue 7).
  const kbModalsOut = join(tempDir, 'kb-space-modals.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeSpaceModals.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-kb-modals',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-modals' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-modals' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              export const useEffect = () => {};
              export const useRef = (v) => ({ current: v });
              export const useMemo = (fn) => fn();
              export const useCallback = (fn) => fn;
              export const useState = (v) => {
                const idx = globalThis.__kbStateIdx++;
                const preset = globalThis.__kbStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: kbModalsOut,
    logLevel: 'silent',
  })
  const kbModalsMod = await import(pathToFileURL(kbModalsOut).href)
  const findButtons = (node, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const item of node) findButtons(item, out)
      return out
    }
    if (node.type === 'button') out.push(node)
    if (node.props?.children !== undefined) findButtons(node.props.children, out)
    return out
  }
  globalThis.__kbStateIdx = 0
  let membersModalTree
  try {
    membersModalTree = kbModalsMod.KnowledgeSpaceModals({
      modal: {
        kind: 'members',
        space: {
          id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
          permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
          fileCount: 0, totalBytes: 0, syncedFiles: 0,
        },
      },
      spaces: [],
      actions: selfServiceActions,
      t: (k) => k,
      onClose: () => {},
      onOpenArchive: () => {},
      onCreated: () => {},
      onUpdated: () => {},
      onArchived: () => {},
      onMembersSaved: () => {},
    })
  } finally {
    delete globalThis.__kbStateIdx
  }
  assert.equal(typeof membersModalTree?.props?.onPointerDown, 'function', 'KnowledgeSpaceModals backdrop must attach onPointerDown drag-out guard')
  const saveButtons = findButtons(membersModalTree).filter(btn => btn.props?.children === 'wb.kb.save')
  assert.equal(saveButtons.length, 1)
  assert.equal(saveButtons[0].props.disabled, true, 'KnowledgeSpaceModals Save button must be disabled before members are successfully loaded')

  // Verify create-space modal uses accessible button[aria-expanded] instead of controlled <details>
  globalThis.__kbStateIdx = 0
  let createModalTree
  try {
    createModalTree = kbModalsMod.KnowledgeSpaceModals({
      modal: { kind: 'create' },
      spaces: [],
      actions: selfServiceActions,
      t: (k) => k,
      onClose: () => {},
      onOpenArchive: () => {},
      onCreated: () => {},
      onUpdated: () => {},
      onArchived: () => {},
      onMembersSaved: () => {},
    })
  } finally {
    delete globalThis.__kbStateIdx
  }
  const advToggleBtns = findButtons(createModalTree).filter(btn => btn.props?.className === 'dsh_wb_kb_advancedSummary')
  assert.equal(advToggleBtns.length, 1, 'create-space modal must render button-based advanced section toggle')
  assert.equal(advToggleBtns[0].props['aria-expanded'], false, 'create-space advanced section starts collapsed')
  const kbModalsSrc = [
    readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeSpaceModals.tsx'), 'utf8'),
    readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-space-modal-views.tsx'), 'utf8'),
  ].join('\n')
  assert.equal(/<details\b/u.test(kbModalsSrc), false, 'KnowledgeSpaceModals must not use controlled <details> toggle loop')
  assert.ok(kbModalsSrc.includes("res.errorCode === 'kb_slug_exists'"), 'KnowledgeSpaceModals must inspect structured errorCode for slug collision')

  // Verify authError renders localized wb.kb.authError copy and docsError includes retry button
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = { 3: 'wb.kb.connectionError' }
  let errJson = ''
  try {
    errJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: 'HTTP 401',
      spaces: [{
        id: 'kbs_1', slug: 'docs', name: 'Docs', permission: 'read', syncPolicy: 'auto',
        subscribed: true, status: 'auth_error', fileCount: 0, totalBytes: 0, syncedFiles: 0,
      }],
      actions: mainProps.knowledgeActions,
      t: (k) => k,
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(errJson.includes('"wb.kb.authError"') && !errJson.includes('"HTTP 401"'), 'KnowledgeTab renders localized auth error copy instead of raw HTTP 401')
  assert.ok(errJson.includes('"wb.kb.retry"'), 'KnowledgeTab renders retry button alongside docsError')

  // Verify KnowledgeTab renders sync error banner (lastError) and separate rename + move buttons, plus KnowledgeMoveModal tree/conflict logic
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = {
    1: [{
      id: 'kbd_err_1', spaceId: 'kbs_err', slug: 'erp', relPath: 'PMC/pmc-state.json', name: 'pmc-state.json',
      title: 'pmc-state.json', sizeBytes: 64, version: 1, mimeType: 'application/json',
      sha256: 'c'.repeat(64), updatedAt: '2026-12-29T00:00:00Z', tags: [],
    }],
    4: 'PMC',
    5: new Set(['', 'PMC']),
  }
  let syncErrKbJson = ''
  try {
    syncErrKbJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [{
        id: 'kbs_err', slug: 'erp', name: 'ERP', permission: 'maintain', isManager: true,
        syncPolicy: 'auto', subscribed: true, status: 'error', lastError: 'knowledge space parent path is not a directory',
        fileCount: 1, totalBytes: 64, syncedFiles: 0, folders: ['PMC'],
      }],
      actions: { ...mainProps.knowledgeActions, moveDocument: async () => ({ ok: true }), renameFolder: async () => ({ ok: true }) },
      t: (k, p) => (p && 'detail' in p ? `${k}:${p.detail}` : k),
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(syncErrKbJson.includes('wb.kb.syncErrorBanner:knowledge space parent path is not a directory'), 'KnowledgeTab must render space lastError banner when status=error')
  assert.ok(syncErrKbJson.includes('"wb.kb.rename"') && syncErrKbJson.includes('"wb.kb.move"'), 'KnowledgeTab must expose separate rename and move actions for maintainable documents')

  const kbMoveOut = join(tempDir, 'kb-move-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-kb-move',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-move' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-move' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
          loader: 'js',
        }))
      },
    }],
    outfile: kbMoveOut,
    logLevel: 'silent',
  })
  const kbMoveMod = await import(pathToFileURL(kbMoveOut).href)
  assert.equal(kbMoveMod.validateSingleSegmentName('pmc-state.json'), null)
  assert.equal(kbMoveMod.validateSingleSegmentName('dir/pmc-state.json'), 'invalid')
  assert.equal(kbMoveMod.validateSingleSegmentName('..'), 'invalid')
  assert.equal(kbMoveMod.validateSingleSegmentName('   '), 'empty')
  const spA = { id: 'sp_a', slug: 'a', name: 'Space A', permission: 'maintain', isManager: true, syncPolicy: 'auto', subscribed: true, status: 'synced', fileCount: 1, totalBytes: 10, syncedFiles: 1, folders: ['docs', 'empty'] }
  const spB = { id: 'sp_b', slug: 'b', name: 'Space B', permission: 'maintain', maintainPrefixes: ['allowed'], syncPolicy: 'auto', subscribed: true, status: 'synced', fileCount: 0, totalBytes: 0, syncedFiles: 0, folders: ['allowed', 'readonly'] }
  const docInA = { id: 'd1', spaceId: 'sp_a', slug: 'a', relPath: 'docs/report.md', name: 'report.md', title: 'report.md', sizeBytes: 10, version: 1, mimeType: 'text/markdown', sha256: 'a'.repeat(64), updatedAt: '2026-12-29T00:00:00Z', tags: [] }
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: 'docs', targetDocs: [docInA], targetFolders: ['docs'] }).reason, 'same_location')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'folder', fromPath: 'docs', name: 'docs' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: 'docs/sub', targetDocs: [docInA], targetFolders: ['docs/sub'] }).reason, 'self_subtree')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spB, targetFolder: 'readonly', targetDocs: [], targetFolders: ['allowed', 'readonly'] }).reason, 'not_writable')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/empty', name: 'empty' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: '', targetDocs: [docInA], targetFolders: ['empty'] }).reason, 'name_conflict')
  const validCross = kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spB, targetFolder: 'allowed', targetDocs: [], targetFolders: ['allowed'] })
  assert.equal(validCross.canSubmit, true)
  assert.equal(validCross.crossSpace, true)
  assert.equal(validCross.destinationPath, 'allowed/report.md')
  const moveModalJson = JSON.stringify(renderDeep(kbMoveMod.KnowledgeMoveModal({
    target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' },
    sourceSpace: spA,
    sourceDocs: [docInA],
    spaces: [spA, spB],
    actions: mainProps.knowledgeActions,
    t: (k) => k,
    onClose: () => {},
    onMoved: () => {},
  })))
  assert.ok(
    moveModalJson.includes('dsh-wb-kb-move-title')
      && moveModalJson.includes('"role":"tree"')
      && moveModalJson.includes('"role":"combobox"')
      && moveModalJson.includes('"aria-haspopup":"listbox"')
      && moveModalJson.includes('Space A'),
    'KnowledgeMoveModal renders dialog title, directory tree, and SelectMenu multi-space combobox',
  )
  const kbMoveSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx'), 'utf8')
  assert.equal(/\btitle=/.test(kbMoveSrc), false, 'KnowledgeMoveModal must not use native title attribute')
  assert.equal(/<select\b/.test(kbMoveSrc), false, 'KnowledgeMoveModal must use SelectMenu instead of native <select>')

  // Verify SelectMenu closed combobox & open listbox portal options + onChange callback.
  const selectMenuOut = join(tempDir, 'select-menu.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SelectMenu.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-select-menu',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-select-menu' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-select-menu' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : 'export const useState = (v) => { const idx = (globalThis.__selStateIdx ?? 0); globalThis.__selStateIdx = idx + 1; const init = (globalThis.__selStatePresets && idx in globalThis.__selStatePresets) ? globalThis.__selStatePresets[idx] : (typeof v === "function" ? v() : v); return [init, () => {}]; }; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
          loader: 'js',
        }))
      },
    }],
    outfile: selectMenuOut,
    logLevel: 'silent',
  })
  const selectMenuMod = await import(pathToFileURL(selectMenuOut).href)
  const prevDoc = globalThis.document
  let chosenValue = null
  try {
    globalThis.document = { body: {} }
    globalThis.__selStateIdx = 0
    globalThis.__selStatePresets = { 0: true, 2: 1 }
    const openTree = renderDeep(selectMenuMod.SelectMenu({
      id: 'test-sel',
      value: 'sp_a',
      options: [
        { value: 'sp_a', label: 'Space A' },
        { value: 'sp_b', label: 'Space B' },
      ],
      onChange: (v) => { chosenValue = v },
    }))
    const openJson = JSON.stringify(openTree)
    assert.ok(openJson.includes('"role":"combobox"') && openJson.includes('"role":"listbox"') && openJson.includes('"role":"option"') && openJson.includes('Space B'), 'SelectMenu renders combobox trigger and listbox options when open')
    const findOptionButton = (node, label) => {
      if (node === null || typeof node !== 'object') return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findOptionButton(item, label)
          if (hit !== null) return hit
        }
        return null
      }
      if (node.props?.role === 'option' && JSON.stringify(node.props.children).includes(label)) return node
      return findOptionButton(node.props?.children, label)
    }
    const optB = findOptionButton(openTree, 'Space B')
    assert.ok(optB !== null && typeof optB.props?.onClick === 'function', 'SelectMenu option button exposes onClick handler')
    optB.props.onClick()
    assert.equal(chosenValue, 'sp_b', 'SelectMenu option click commits selected value')
  } finally {
    delete globalThis.__selStateIdx
    delete globalThis.__selStatePresets
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }

  // Verify SkillsTab in server mode renders AI chat submit button and multi-mode submission tabs.
  mainProps.hooks.workbench.patch({ activeTab: 'skills', skillsLoaded: true, skills: [] })
  const skillsTabJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(skillsTabJson.includes('wb.skills.chatSubmitBtn'), 'enterprise server skills tab must render AI chat submit button')
  assert.ok(skillsTabJson.includes('wb.skills.submitBtn'), 'enterprise server skills tab must render manual submit button')

  // Verify stageCompanySkillPrompt matches real upstream sessions.list / workspaces.list snapshot contracts
  // and preserves `this` receiver binding on class-prototype service methods (e.g. UiWorkspaceService.openWorkspace).
  const chatHandoffMod = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'chat-handoff.ts')).href)
  let openedWs = null
  let stagedPrompt = null
  class PrototypeUiWorkspace {
    constructor(sessionId) {
      this.sessionId = sessionId
    }
    async openWorkspace(wsId, onSession) {
      return this.openWorkspaceSession(wsId, onSession)
    }
    async openWorkspaceSession(wsId, onSession) {
      openedWs = wsId
      onSession?.(this.sessionId)
    }
  }
  class PrototypeSessions {
    constructor(byId) {
      this.list = { getSnapshot: () => ({ phase: 'ready', byId }) }
      this.tag = 'retained'
    }
    binding(sid) {
      assert.equal(this.tag, 'retained')
      return { sessionId: sid }
    }
  }
  class PrototypeInput {
    constructor() {
      this.tag = 'input'
    }
    requestDraftInitialization(_binding, opts) {
      assert.equal(this.tag, 'input')
      stagedPrompt = opts.prompt
      return 'applied'
    }
  }
  class PrototypeWorkspaces {
    constructor(items, onInitializeDefault) {
      this.list = { getSnapshot: () => ({ phase: 'ready', items }) }
      this.onInitializeDefault = onInitializeDefault
    }
    async initializeDefault() {
      return this.onInitializeDefault?.()
    }
  }
  const upstreamShapedServices = {
    sessions: new PrototypeSessions({ s1: { id: 's1', updatedAt: 1000, retainedBy: { mainView: 1 } } }),
    workspaces: new PrototypeWorkspaces([{ workspaceId: 'ws-main', sessionIds: ['s1'] }]),
    uiWorkspace: new PrototypeUiWorkspace('s1'),
    conversation: {
      input: new PrototypeInput(),
    },
  }
  const handoffOk = await chatHandoffMod.stageCompanySkillPrompt(upstreamShapedServices, '/company-skill demo')
  assert.deepEqual(handoffOk, { ok: true })
  assert.equal(openedWs, 'ws-main')
  assert.equal(stagedPrompt, '/company-skill demo')

  // Verify initializeDefault fallback when workspaces.list snapshot is empty.
  let initializedDefault = false
  const emptyWsServices = {
    sessions: new PrototypeSessions({}),
    workspaces: new PrototypeWorkspaces([], async () => {
      initializedDefault = true
      return { workspaceId: 'ws-default' }
    }),
    uiWorkspace: new PrototypeUiWorkspace('s-new'),
    conversation: {
      input: new PrototypeInput(),
    },
  }
  const handoffDefault = await chatHandoffMod.stageCompanySkillPrompt(emptyWsServices, '/company-skill default')
  assert.deepEqual(handoffDefault, { ok: true })
  assert.equal(initializedDefault, true)
  assert.equal(openedWs, 'ws-default')

  const zhDiagKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('set.diag.')).sort()
  const enDiagKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('set.diag.')).sort()
  assert.ok(zhDiagKeys.length >= 15, 'expected full diagnostics dictionary keys')
  assert.deepEqual(zhDiagKeys, enDiagKeys, 'diagnostics zh and en dictionary keys match')

  const diagOut = join(tempDir, 'diagnostics-section.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DiagnosticsSection.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-diag',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-diag' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-diag' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
          loader: 'js',
        }))
      },
    }],
    outfile: diagOut,
    logLevel: 'silent',
  })
  const diagMod = await import(pathToFileURL(diagOut).href)
  const diagBridgeStub = {
    platform: 'darwin',
    versions: { electron: '44.7.0', chrome: '132', node: '24' },
    connection: { enterpriseAction: async () => ({ ok: true }), restart: async () => ({ started: true }) },
    diagnostics: {
      preview: async () => ({ ok: true, summary: '# ok', privacyLevel: 'anonymous', redaction: { privacyLevel: 'anonymous', totalRedactions: 1, counts: { secret: 1, path: 0, identity: 0, privateHost: 0, urlParam: 0, truncated: 0 }, excludedDataNotice: [] }, probeSummary: { total: 1, ok: 1, failed: 0, skipped: 0 } }),
      copySummary: async () => ({ ok: true, text: '# ok', redactionCount: 1 }),
      exportBundle: async () => ({ ok: true, sizeBytes: 1024, redactionCount: 1 }),
    },
    update: {},
  }
  const personalDiagJson = JSON.stringify(renderDeep(diagMod.DiagnosticsSection({ mode: 'local', t: (k) => k, bridge: diagBridgeStub })))
  assert.ok(personalDiagJson.includes('set.diag.anonOnlyNote') && !personalDiagJson.includes('set.diag.privacyIt'), 'personal mode enforces anonymous-only diagnostics UI')
  assert.ok(personalDiagJson.includes('role":"switch"') && personalDiagJson.includes('set.diag.copyBtn') && personalDiagJson.includes('set.diag.exportBtn') && personalDiagJson.includes('set.diag.previewBtn'))
  const enterpriseDiagJson = JSON.stringify(renderDeep(diagMod.DiagnosticsSection({ mode: 'enterprise', t: (k) => k, bridge: diagBridgeStub })))
  assert.ok(enterpriseDiagJson.includes('set.diag.privacyAnon') && enterpriseDiagJson.includes('set.diag.privacyIt') && enterpriseDiagJson.includes('role":"radiogroup"'), 'enterprise mode exposes privacy level segmented control')

  const zhSecKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('sec.')).sort()
  const enSecKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('sec.')).sort()
  assert.ok(zhSecKeys.length >= 30, 'expected full security guardrails dictionary keys')
  assert.deepEqual(zhSecKeys, enSecKeys, 'security guardrails zh and en dictionary keys match')

  const secOut = join(tempDir, 'security-section.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SecurityGuardrailsSection.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-sec',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-sec' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-sec' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useCallback = (fn) => fn;',
          loader: 'js',
        }))
      },
    }],
    outfile: secOut,
    logLevel: 'silent',
  })
  const secMod = await import(pathToFileURL(secOut).href)
  const secBridgeStub = {
    platform: 'darwin',
    versions: { electron: '44.7.0', chrome: '132', node: '24' },
    connection: { enterpriseAction: async () => ({ ok: true }), restart: async () => ({ started: true }) },
    security: {
      getState: async () => ({
        enterprise: false,
        locked: false,
        localGuardrails: {
          protectSensitiveRead: true,
          protectEnvFiles: true,
          blockDangerousCommands: true,
          preventSecretLeakage: true,
          promptRemotePlaintextHttp: false,
        },
        effectivePolicy: { profile: 'standard' },
        gatewayDlpSummary: null,
        recentEvents: [],
      }),
      updateLocal: async () => ({ ok: false }),
      clearLocalAudit: async () => ({ ok: true, removed: 0 }),
    },
    update: {},
  }
  const personalSecJson = JSON.stringify(renderDeep(secMod.SecurityGuardrailsSection({ mode: 'personal', chinese: true, t: (k) => k, bridge: secBridgeStub, restartRequired: false })))
  assert.ok(personalSecJson.includes('sec.personalDesc') && !personalSecJson.includes('sec.sourcePersonalSoft'), 'personal mode renders clean heading without redundant source badge')
  assert.ok(personalSecJson.includes('sec.sw.protectSensitiveRead') && personalSecJson.includes('sec.sw.protectEnvFiles') && personalSecJson.includes('sec.sw.blockDangerousCommands') && personalSecJson.includes('sec.sw.preventSecretLeakage') && personalSecJson.includes('sec.sw.promptRemotePlaintextHttp'), 'personal mode renders all 5 guardrail switches')
  assert.equal(personalSecJson.includes('sec.restartRequired'), false, 'personal mode must hide restart banner when restartRequired=false')
  const personalSecRestartJson = JSON.stringify(renderDeep(secMod.SecurityGuardrailsSection({ mode: 'personal', chinese: true, t: (k) => k, bridge: secBridgeStub, restartRequired: true })))
  assert.ok(personalSecRestartJson.includes('sec.restartRequired') && personalSecRestartJson.includes('set.restartNow'), 'personal mode must render restart banner and restart button when restartRequired=true')
  const enterpriseSecJson = JSON.stringify(renderDeep(secMod.SecurityGuardrailsSection({ mode: 'enterprise', chinese: true, t: (k) => k, bridge: secBridgeStub, restartRequired: true })))
  assert.ok(enterpriseSecJson.includes('sec.enterpriseDesc') && !enterpriseSecJson.includes('sec.sourceGatewayHard') && !enterpriseSecJson.includes('sec.sourceEnterpriseSoft'), 'enterprise mode omits redundant header badges already shown in policy facts')
  assert.ok(enterpriseSecJson.includes('sec.clearLocalAuditEnterpriseNote') && !enterpriseSecJson.includes('role":"switch"'), 'enterprise mode is read-only and clarifies local log clearing does not affect server audit')
  assert.equal(enterpriseSecJson.includes('sec.restartRequired'), false, 'enterprise mode must not render personal sandbox restart banner')
  assert.ok(typeof localeDictionaries.zh['sec.restartRequired'] === 'string' && typeof localeDictionaries.en['sec.restartRequired'] === 'string')
  assert.ok(typeof localeDictionaries.zh['sec.restartFailed'] === 'string' && typeof localeDictionaries.en['sec.restartFailed'] === 'string')
  assert.equal('sec.savedRestart' in localeDictionaries.zh, false, 'unused sec.savedRestart key must be removed from zh locale')
  assert.equal('sec.savedRestart' in localeDictionaries.en, false, 'unused sec.savedRestart key must be removed from en locale')

  // M5-9: Enterprise file protection status must remain active when boundary, protectEnvFiles, or custom rules are active even if protectSensitiveRead=false
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'workspace' } }),
    true,
    'workspace boundary keeps enterprise file protection active when protectSensitiveRead=false',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'host' }, rules: [{ id: 'r1' }] }),
    true,
    'custom file rules keep enterprise file protection active',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: true, boundary: { mode: 'host' } }),
    true,
    'protectEnvFiles keeps enterprise file protection active',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'host' } }),
    false,
    'file protection is off only when all file guardrails are disabled',
  )

  // M5-5 & M5-10: KnowledgeTab PDF dataUrlToBlobUrl fail-closed MIME enforcement, modal aria-labelledby, and zero native title on tree labels
  {
    const kbPdfTabOut = join(tempDir, 'knowledge-tab-pdf.mjs')
    await build({
      entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      plugins: [{
        name: 'stub-react-kb-tab',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-tab' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-tab' }, args => ({
            contents: args.path === 'react/jsx-runtime'
              ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
              : args.path === 'react-dom'
                ? 'export const createPortal = (node) => node;'
                : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
            loader: 'js',
          }))
        },
      }],
      outfile: kbPdfTabOut,
      logLevel: 'silent',
    })
    const kbPdfTabMod = await import(pathToFileURL(kbPdfTabOut).href)
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4='), null, 'PDF preview helper must reject text/html data URL')
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null, 'PDF preview helper must reject image/svg+xml data URL')
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:application/pdf,raw-not-base64'), null, 'PDF preview helper must reject non-base64 PDF data URL')
    const validPdfBlobUrl = kbPdfTabMod.dataUrlToBlobUrl('data:application/pdf;base64,JVBERi0xLjQ=')
    assert.ok(typeof validPdfBlobUrl === 'string' && validPdfBlobUrl.startsWith('blob:'), 'PDF preview helper accepts strict application/pdf base64 data URL')
    URL.revokeObjectURL(validPdfBlobUrl)
    const kbTabSrc = [
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-helpers.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-views.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-modals.tsx'), 'utf8'),
    ].join('\n')
    for (const titleId of [
      'dsh-wb-kb-new-folder-title',
      'dsh-wb-kb-rename-title',
      'dsh-wb-kb-delete-title',
      'dsh-wb-kb-sharers-title',
    ]) {
      assert.ok(kbTabSrc.includes(`aria-labelledby="${titleId}"`), `KnowledgeTab management dialog must set aria-labelledby="${titleId}"`)
    }
    assert.equal(kbTabSrc.includes('className="dsh_wb_kb_treeLabel" title='), false, 'KnowledgeTab tree label must not use native title attribute')
  }

  // M5-8: DesktopSettingsTab updateActionText & hasUpdateAttention cover restartRequired (mac-permission / linux)
  {
    const desktopSettingsOut = join(tempDir, 'desktop-settings-tab.mjs')
    await build({
      entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DesktopSettingsTab.tsx')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      plugins: [{
        name: 'stub-react-ds-tab',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-ds-tab' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-ds-tab' }, args => ({
            contents: args.path === 'react/jsx-runtime'
              ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
              : args.path === 'react-dom'
                ? 'export const createPortal = (node) => node;'
                : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
            loader: 'js',
          }))
        },
      }],
      outfile: desktopSettingsOut,
      logLevel: 'silent',
    })
    const dsTabMod = await import(pathToFileURL(desktopSettingsOut).href)
    const identityT = (k) => k
    assert.equal(dsTabMod.updateActionText({ phase: 'restartRequired', manualInstallReason: 'mac-permission' }, identityT), 'set.update.revealDmg')
    assert.equal(dsTabMod.updateActionText({ phase: 'restartRequired', manualInstallReason: 'linux' }, identityT), 'set.update.revealInstaller')
    assert.equal(dsTabMod.updateActionText({ phase: 'downloaded' }, identityT), 'set.update.restartInstall')
    assert.equal(dsTabMod.updateActionText({ phase: 'error', failure: 'install' }, identityT), 'set.update.retryInstall')
    assert.equal(dsTabMod.updateActionText({ phase: 'available', mandatory: true }, identityT), 'set.update.install')
    assert.equal(dsTabMod.updateActionText({ phase: 'available', mandatory: false }, identityT), 'set.update.download')
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'restartRequired', manualInstallReason: 'mac-permission' }), true, 'restartRequired must raise update nav attention badge')
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'available' }), true)
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'downloaded' }), true)
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'idle' }), false)
  }

  // Verify complete zh/en locale parity across all workbench keys.
  assert.deepEqual(
    Object.keys(localeDictionaries.zh).sort(),
    Object.keys(localeDictionaries.en).sort(),
    'all workbench zh and en locale keys must match',
  )

  // Verify backward-compatible setActiveTab routing and quotaHighlightEpoch lifecycle in both enterprise and personal modes.
  statusListener(enterpriseStatus)
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  mainProps.onSelectTab('skills')
  assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'capabilities')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'skills')
  mainProps.onSelectTab('mcps')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'mcps')
  mainProps.onSelectTab('plugins')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'plugins')
  mainProps.onSelectTab('quotas')
  assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'overview')
  assert.ok(mainProps.hooks.workbench.getSnapshot().quotaHighlightEpoch > 0, 'quotas navigation increments quotaHighlightEpoch')
  mainProps.onSelectTab('overview')
  assert.equal(mainProps.hooks.workbench.getSnapshot().quotaHighlightEpoch, 0, 'regular overview navigation clears quotaHighlightEpoch')
  for (const [legacyTab, expectedSection] of [
    ['connection', 'general'],
    ['general', 'general'],
    ['security', 'security'],
    ['runtime', 'runtime'],
    ['enterprise', 'account'],
    ['account', 'account'],
    ['diagnostics', 'diagnostics'],
    ['updates', 'updates'],
  ]) {
    mainProps.onSelectTab(legacyTab)
    assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'client')
    assert.equal(mainProps.hooks.workbench.getSnapshot().settingsSection, expectedSection)
  }

  // Verify CapabilitiesTab all-view, pending banner, search aria-label, and AccountOrgSection enterprise rendering.
  mainProps.hooks.workbench.patch({
    activeTab: 'capabilities',
    capabilitiesSubTab: 'all',
    skillsLoaded: true,
    skills: [{ id: 's1', title: 'Skill One', version: 1, distribution: 'optional', installed: false, updatedAt: '' }],
    mcpsLoaded: true,
    mcps: [{ id: 'm1', title: 'MCP One', version: 1, transport: 'stdio', distribution: 'everyone', installed: true, updatedAt: '' }],
    pluginsLoaded: true,
    plugins: [{ name: 'p1', title: 'Plugin One', version: '1.0.0', spec: 'p1@1.0.0', distribution: 'exact', sourceType: 'npm', installed: false, satisfied: false, actionRequired: true, canUninstall: false }],
  })
  const capAllJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(capAllJson.includes('wb.cap.searchPlaceholder') && capAllJson.includes('wb.cap.pendingPluginsBanner'), 'CapabilitiesTab renders unified search and pending plugin banner')
  assert.ok(capAllJson.includes('Skill One') && capAllJson.includes('MCP One') && capAllJson.includes('Plugin One'), 'CapabilitiesTab all-view aggregates skills, mcps, and plugins')
  assert.ok(capAllJson.includes('"role":"tabpanel"') && capAllJson.includes('dsh-wb-cap-panel-all'), 'CapabilitiesTab links sub-tabs with tabpanel')

  mainProps.hooks.workbench.patch({
    activeTab: 'client',
    settingsSection: 'account',
    account: {
      user: { id: 'u1', name: 'Ada', email: 'ada@acme.example', hasPassword: true },
      passwordLoginMode: 'all',
      profiles: [{ id: 'p1', name: 'Engineering', version: 1 }],
      deviceLimit: { max: 5, policy: 'reject' },
      currentDeviceId: 'd1',
      devices: [
        { id: 'd1', hostname: 'ADA-LAPTOP', platform: 'win32', arch: 'x64', clientVersion: '2.1.1', createdAt: '', lastSeenAt: new Date().toISOString(), current: true },
        { id: 'd2', hostname: 'ADA-MAC', platform: 'darwin', arch: 'arm64', clientVersion: '2.1.0', createdAt: '', lastSeenAt: new Date().toISOString(), current: false },
      ],
    },
  })
  const entAccountJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entAccountJson.includes('ADA-LAPTOP') && entAccountJson.includes('wb.overview.deviceRevoke') && entAccountJson.includes('wb.password.changeBtn'), 'AccountOrgSection renders devices, revoke action, and password management')
  assert.ok(entAccountJson.includes('"role":"tabpanel"') && entAccountJson.includes('dsh-wb-settings-panel-account'), 'SettingsShell exposes linked tabpanel semantics')

  // Verify SkillsTab modal renders submitError inside dialog body rather than outside the backdrop.
  const skillsModalOut = join(tempDir, 'skills-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SkillsTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-skills-modal',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-skills-modal' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-skills-modal' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              export const useEffect = () => {};
              export const useRef = (v) => ({ current: v });
              export const useMemo = (fn) => fn();
              export const useCallback = (fn) => fn;
              export const useState = (v) => {
                const idx = globalThis.__skStateIdx++;
                const preset = globalThis.__skStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: skillsModalOut,
    logLevel: 'silent',
  })
  const skillsModalMod = await import(pathToFileURL(skillsModalOut).href)
  globalThis.__skStateIdx = 0
  globalThis.__skStatePresets = {
    5: true,
    13: 'INVALID_SKILL_ID_ERR',
  }
  try {
    const modalTree = renderDeep(skillsModalMod.SkillsTab({
      mode: 'server',
      skills: [],
      submissions: [],
      loading: false,
      error: null,
      t: (k) => k,
      onRefresh: async () => {},
      onToggleSkill: async () => ({ saved: true }),
      onSubmitSkill: async () => ({ ok: false, error: 'boom' }),
    }))
    const findDialog = (node) => {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findDialog(child)
          if (hit !== null) return hit
        }
        return null
      }
      if (node.props?.role === 'dialog') return node
      return findDialog(node.props?.children)
    }
    const dialogNode = findDialog(modalTree)
    assert.ok(dialogNode !== null, 'SkillsTab renders role=dialog modal when submitOpen is true')
    assert.equal(dialogNode.props.tabIndex, -1, 'SkillsTab modal container supports programmatic focus')
    assert.ok(JSON.stringify(dialogNode).includes('INVALID_SKILL_ID_ERR'), 'SkillsTab renders submitError inside dialog body')
  } finally {
    delete globalThis.__skStateIdx
    delete globalThis.__skStatePresets
  }

  // Verify copyright & license attribution in both Enterprise Overview footer and Updates & About section.
  mainProps.hooks.workbench.patch({ activeTab: 'overview' })
  const entOverviewFooterJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entOverviewFooterJson.includes('dsh_wb_pageFooter') && entOverviewFooterJson.includes('set.about.copyrightText') && entOverviewFooterJson.includes('set.about.footerLicense'), 'Enterprise workbench renders copyright and license footer')
  mainProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'updates' })
  const entAboutJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entAboutJson.includes('set.about.copyrightTitle') && entAboutJson.includes('set.about.copyrightText') && entAboutJson.includes('set.about.licenseLink'), 'Enterprise AboutProSection renders copyright row and license button')

  // Phase 2: Non-Electron browser runtime mounts workbench via ctx.remote.$mount + ctx.remote.workbench,
  // hides desktop-only settings and webManaged sign-out/personal switch, and renders cross-device sessions.

  // Verify scoped folder maintainer UI indicators, jump banner, and folder boundary button gating
  const scopedSpace = {
    id: 'kbs_scoped',
    slug: 'product-materials',
    name: '产品材料',
    spaceType: 'department',
    isManager: false,
    permission: 'maintain',
    maintainPrefixes: ['国标'],
    syncPolicy: 'auto',
    subscribed: true,
    allowContributions: true,
    status: 'synced',
    fileCount: 1,
    totalBytes: 64,
    syncedFiles: 1,
    folders: ['国标', '国标/2026', '公开资料'],
  }
  const fullMaintainSpace = { ...scopedSpace, maintainPrefixes: undefined }
  assert.equal(kbTabMod.isScopedWorkbenchFolderMaintainer(scopedSpace), true)
  assert.equal(kbTabMod.isScopedWorkbenchFolderMaintainer(fullMaintainSpace), false)
  assert.equal(kbTabMod.canManageWorkbenchFolderEntry(scopedSpace, '国标'), false, 'grant-root folder must not allow rename/move/delete')
  assert.equal(kbTabMod.canManageWorkbenchFolderEntry(scopedSpace, '国标/2026'), true, 'subfolder inside grant-root must allow rename/move/delete')
  assert.equal(kbTabMod.canManageWorkbenchFolderEntry(scopedSpace, '公开资料'), false)
  assert.equal(kbTabMod.canManageWorkbenchFolderEntry(fullMaintainSpace, '国标'), true, 'full-space maintainer can manage top-level folders')

  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = {
    1: [{
      id: 'kbd_gb_1', spaceId: 'kbs_scoped', slug: 'product-materials', relPath: '国标/spec.md', name: 'spec.md',
      title: 'spec.md', sizeBytes: 64, version: 1, mimeType: 'text/markdown',
      sha256: 'd'.repeat(64), updatedAt: '2026-12-30T00:00:00Z', tags: [],
    }],
  }
  let scopedRootTreeJson = ''
  try {
    scopedRootTreeJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [scopedSpace],
      actions: {
        ...mainProps.knowledgeActions,
        createFolder: async () => ({ ok: true, path: '国标/new' }),
        renameFolder: async () => ({ ok: true }),
        deleteFolder: async () => ({ ok: true }),
        moveDocument: async () => ({ ok: true }),
        deleteDocument: async () => ({ ok: true }),
      },
      t: (k) => k,
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(scopedRootTreeJson.includes('"wb.kb.role.scopedMaintain"'), 'scoped folder maintainer space card must render wb.kb.role.scopedMaintain badge')
  assert.ok(!scopedRootTreeJson.includes('"wb.kb.role.maintain"'), 'scoped folder maintainer space card must not render ambiguous wb.kb.role.maintain badge')
  assert.ok(scopedRootTreeJson.includes('"wb.kb.scopedMaintainDirHint"'), 'read-only root must render scoped folder maintainer guidance banner')
  assert.ok(scopedRootTreeJson.includes('"wb.kb.scopedMaintainBadge"'), 'grant-root folder row must render writable folder badge')
  assert.ok(!scopedRootTreeJson.includes('"wb.kb.rename"'), 'grant-root folder row must not render Rename button')
  assert.ok(!scopedRootTreeJson.includes('"wb.kb.move"'), 'grant-root folder row must not render Move button')
  assert.ok(!scopedRootTreeJson.includes('"wb.kb.delete"'), 'grant-root folder row must not render Delete button')

  Object.assign(ctx, { kbMoveSrc })
}
