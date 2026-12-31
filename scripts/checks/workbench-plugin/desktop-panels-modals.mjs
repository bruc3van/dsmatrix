import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { APP_DIR, clientBundle, tempDir } from './harness.mjs'

export async function runDesktopPanelsModalsPhase(ctx) {
  const { enterpriseStatus, helpers, mainProps, mainReg, renderDeep, statusListener, useEnterpriseWorkbench } = ctx
  // Verify Stage 3 in-page ConfirmModal component & modal.* zh/en locale parity.
  assert.ok(clientBundle.includes('dsh_wb_modalBackdrop') && clientBundle.includes('sign-out-confirmed') && clientBundle.includes('previewJoinOrganisation') && clientBundle.includes('confirmInPage'), 'client bundle includes in-page ConfirmModal and Stage 3 flows')

  const localesOut = join(tempDir, 'locales.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'locales.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: localesOut,
    logLevel: 'silent',
  })
  const localeDictionaries = await import(pathToFileURL(localesOut).href)
  const zhModalKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('modal.')).sort()
  const enModalKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('modal.')).sort()
  assert.ok(zhModalKeys.length >= 16, 'modal.* translations populated')
  assert.deepEqual(zhModalKeys, enModalKeys, 'modal.* zh and en dictionary keys match')

  const confirmModalOut = join(tempDir, 'confirm-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ConfirmModal.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom'],
    plugins: [{
      name: 'stub-react',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime|-dom)?$/ }, args => ({ path: args.path, namespace: 'stub-react' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node, container) => ({ __portal: true, node, container });'
              : 'export const useEffect = (fn) => { const c = fn(); if (typeof c === "function") (globalThis.__modalCleanups ??= []).push(c); }; export const useRef = (v) => ({ current: v });',
          loader: 'js',
        }))
      },
    }],
    outfile: confirmModalOut,
    logLevel: 'silent',
  })
  const confirmModalMod = await import(pathToFileURL(confirmModalOut).href)
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const keyListeners = new Map()
  let restoredFocusCount = 0
  let modalFocusCount = 0
  globalThis.__modalCleanups = []
  globalThis.window = {
    addEventListener: (type, fn) => { keyListeners.set(type, fn) },
    removeEventListener: (type, fn) => { if (keyListeners.get(type) === fn) keyListeners.delete(type) },
  }
  globalThis.document = {
    activeElement: { focus: () => { restoredFocusCount += 1 } },
  }
  try {
    const closedModal = confirmModalMod.ConfirmModal({
      open: false,
      title: 'Join?',
      detail: 'Detail',
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      onConfirm: () => {},
      onCancel: () => {},
    })
    assert.equal(closedModal, null, 'ConfirmModal returns null when closed')
    let modalConfirmed = 0
    let modalCancelled = 0
    const openTree = confirmModalMod.ConfirmModal({
      open: true,
      tone: 'danger',
      eyebrow: 'Leave',
      title: 'Leave Acme?',
      badge: 'https://dsh.acme.example',
      detail: 'All org config will be removed.',
      confirmLabel: 'Leave Organisation',
      cancelLabel: 'Cancel',
      onConfirm: () => { modalConfirmed += 1 },
      onCancel: () => { modalCancelled += 1 },
    })
    const openJson = JSON.stringify(openTree)
    assert.ok(openJson.includes('"role":"dialog"') && openJson.includes('"aria-modal":"true"'))
    assert.ok(openJson.includes('Leave Acme?') && openJson.includes('https://dsh.acme.example'))
    const dialogProps = openTree.props.children.props
    assert.ok(typeof dialogProps['aria-labelledby'] === 'string' && dialogProps['aria-labelledby'].length > 0, 'ConfirmModal must set unique aria-labelledby')
    assert.ok(typeof dialogProps['aria-describedby'] === 'string' && dialogProps['aria-describedby'].length > 0, 'ConfirmModal must set aria-describedby when detail is non-empty')
    assert.ok(openJson.includes(`"id":"${dialogProps['aria-describedby']}"`), 'ConfirmModal detail element must match aria-describedby')
    const fakeBackdrop = {}
    const fakeInner = {}
    // Drag-out from inside dialog onto backdrop must NOT close modal.
    openTree.props.onPointerDown({ target: fakeInner, currentTarget: fakeBackdrop })
    openTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 0, 'ConfirmModal drag-out onto backdrop must not invoke onCancel')
    // Direct pointerdown + click on backdrop invokes onCancel.
    openTree.props.onPointerDown({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    openTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 1, 'ConfirmModal direct backdrop click must invoke onCancel')
    const collectButtons = (node, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) { for (const child of node) collectButtons(child, out); return out }
      if (node.type === 'button') out.push(node)
      if (node.props?.children !== undefined) collectButtons(node.props.children, out)
      return out
    }
    const buttons = collectButtons(openTree)
    assert.equal(buttons.length, 2)
    assert.equal(buttons[1].props.className, 'dsh_wb_btn is-dangerSolid', 'danger ConfirmModal must render solid danger confirm button')
    assert.equal(openTree.props.children.props.tabIndex, -1, 'ConfirmModal dialog container must support programmatic focus')
    buttons[0].props.ref.current = { focus: () => { modalFocusCount += 1 } }
    buttons[0].props.onClick()
    buttons[1].props.onClick()
    assert.equal(modalCancelled, 2)
    assert.equal(modalConfirmed, 1)

    // Verify radio-group filtering and Tab / Shift+Tab focus trap cycling.
    let radio2Focused = 0
    let confirmFocused = 0
    const radio1 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: false, focus: () => { throw new Error('unchecked radio1 should not receive Tab wrap focus') } }
    const radio2 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: true, focus: () => { radio2Focused += 1 } }
    const radio3 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: false, focus: () => { throw new Error('unchecked radio3 should not receive Tab wrap focus') } }
    const confirmEl = { tagName: 'BUTTON', focus: () => { confirmFocused += 1 } }
    assert.deepEqual(
      confirmModalMod.filterTabbableElements([radio1, radio2, radio3, confirmEl]),
      [radio2, confirmEl],
      'radio group must keep only the checked radio in Tab cycle',
    )
    openTree.props.children.props.ref.current = {
      focus: () => {},
      querySelectorAll: () => [radio1, radio2, radio3, confirmEl],
    }
    let shiftPrevented = false
    globalThis.document.activeElement = radio2
    keyListeners.get('keydown')?.({ key: 'Tab', shiftKey: true, preventDefault: () => { shiftPrevented = true } })
    assert.equal(shiftPrevented, true, 'Shift+Tab on checked non-first radio must trap focus')
    assert.equal(confirmFocused, 1, 'Shift+Tab from active radio wraps to last button')

    let forwardPrevented = false
    globalThis.document.activeElement = confirmEl
    keyListeners.get('keydown')?.({ key: 'Tab', shiftKey: false, preventDefault: () => { forwardPrevented = true } })
    assert.equal(forwardPrevented, true, 'Tab on last button must wrap to checked radio')
    assert.equal(radio2Focused, 1, 'Tab wrap focuses the checked radio, not unchecked radio1')

    // Verify Escape closes when busy=false, and both Escape & backdrop are ignored when busy=true.
    keyListeners.get('keydown')?.({ key: 'Escape' })
    assert.equal(modalCancelled, 3, 'Escape invokes onCancel when not busy')
    for (const cleanup of globalThis.__modalCleanups.splice(0)) cleanup()
    assert.equal(restoredFocusCount, 1, 'ConfirmModal restores previous focus on close')

    const busyTree = confirmModalMod.ConfirmModal({
      open: true,
      title: 'Busy',
      detail: 'Working',
      confirmLabel: 'OK',
      cancelLabel: 'Cancel',
      busy: true,
      onConfirm: () => {},
      onCancel: () => { modalCancelled += 1 },
    })
    let busyContainerFocused = 0
    let busyTabPrevented = false
    busyTree.props.children.props.ref.current = {
      focus: () => { busyContainerFocused += 1 },
      querySelectorAll: () => [],
    }
    keyListeners.get('keydown')?.({ key: 'Tab', preventDefault: () => { busyTabPrevented = true } })
    assert.equal(busyTabPrevented, true, 'Tab while busy=true with zero focusables must preventDefault')
    assert.equal(busyContainerFocused, 1, 'Tab while busy=true keeps focus inside modal container')
    keyListeners.get('keydown')?.({ key: 'Escape' })
    busyTree.props.onPointerDown({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    busyTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 3, 'Escape and backdrop click do nothing while busy=true')
    for (const cleanup of globalThis.__modalCleanups.splice(0)) cleanup()
    const { CSS: stylesSource } = await import('../../../src/workbench-plugin/client/styles.ts')
    assert.ok(stylesSource.length > 0, 'workbench styles.ts must export non-empty CSS')
    assert.match(
      stylesSource,
      /\.dsh_wb_btn\.is-dangerSolid:active:not\(:disabled\)\s*\{[^}]*background:\s*var\(--dsw-alias-state-error-primary\)/,
      'is-dangerSolid active state must re-declare solid error background to prevent generic :active override',
    )
  } finally {
    delete globalThis.__modalCleanups
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
  assert.equal(modalFocusCount, 0) // useEffect ran synchronously during render before ref assignment, cleanup/listener verified above

  // Verify real buildAgentRuntimeDiagnosticsView + buildDeviceAgentRuntimeReport + describeAgentRuntime consistency on Linux (bundled Python without offline office libs).
  const agentRuntimeOut = join(tempDir, 'agent-runtime.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'pro', 'agent-runtime', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: agentRuntimeOut,
    logLevel: 'silent',
  })
  const agentRuntimeMod = await import(pathToFileURL(agentRuntimeOut).href)
  const linuxBundledState = {
    primaryRuntimeDir: '/opt/DSMatrix/runtime/primary-runtime',
    effectivePrimaryRuntime: '/opt/DSMatrix/runtime/primary-runtime',
    pythonExecutable: '/opt/DSMatrix/runtime/primary-runtime/dependencies/python/bin/python3',
    bundledReady: true,
    pythonVersion: '3.12.14',
    mode: 'bundled',
    packages: {},
    legacyCleanup: { legacyDir: '/tmp/legacy', present: false },
  }
  const linuxReport = agentRuntimeMod.buildDeviceAgentRuntimeReport(linuxBundledState, undefined, undefined, 'linux', 'x64')
  const linuxView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: linuxBundledState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    platform: 'linux',
    arch: 'x64',
  })
  assert.equal(linuxView.supportedPlatform, true)
  assert.equal(linuxView.bundledHasOfficeLibraries, false)
  assert.equal(linuxView.trust, 'official-signed')
  assert.equal(linuxReport.trust, 'official-signed', 'device report and diagnostics view report official-signed on Linux x64')
  assert.equal(linuxReport.officeLibraries, linuxView.officeLibraries)
  const linuxBundledModel = helpers.describeAgentRuntime(linuxView, true)
  assert.equal(linuxBundledModel.sourceLocked, false, 'Linux bundled Python keeps source toggle unlocked')
  assert.equal(linuxBundledModel.trustLabel, '官方内置', 'Linux bundled Python reports official-signed badge')
  assert.equal(linuxBundledModel.sourceNote.includes('暂不提供'), false, 'Linux bundled Python does not say platform unsupported')
  assert.equal(linuxBundledModel.heroSummary.includes('完整 Word'), false, 'Linux bundled Python without office libs does not claim full office suite')

  // Linux auto mode with local Python missing office libs must NOT offer a contradictory switch-to-builtin loop.
  const linuxAutoLocalView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: { ...linuxBundledState, mode: 'local-first' },
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: { kind: 'found', version: '3.12.3', path: '/usr/bin/python3' },
    localOfficeReady: false,
    platform: 'linux',
    arch: 'x64',
  })
  const linuxAutoModel = helpers.describeAgentRuntime(linuxAutoLocalView, true)
  assert.equal(linuxAutoModel.primaryCta, 'none', 'Linux without bundled office libs does not offer enable-builtin CTA')

  // Local Python with officeLibraries=ready but missing PDF & Data must warn and offer switch/guidance when bundled has office libs.
  const partialLocalBase = {
    platform: 'win-x64',
    supportedPlatform: true,
    hasBuiltinPack: true,
    bundledHasOfficeLibraries: true,
    managedByUnifiedRuntime: true,
    mode: 'local-first',
    enterpriseEnforced: false,
    autoImportDisabled: false,
    python: { kind: 'local', version: '3.13.5', path: 'C:\\Python313\\python.exe' },
    officeLibraries: 'ready',
    capabilities: { word: true, excel: true, ppt: true, pdf: false, data: false },
    bundledVersion: '3.12.14',
    integrity: 'ok',
    repairing: false,
  }
  const partialPersonal = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }, true)
  assert.equal(partialPersonal.heroTone, 'warn')
  assert.equal(partialPersonal.officeTone, 'warn')
  assert.equal(partialPersonal.officeLabel, '部分就绪')
  assert.equal(partialPersonal.attention, true)
  assert.equal(partialPersonal.primaryCta, 'enable-builtin')
  assert.ok(partialPersonal.heroSummary.includes('PDF') && partialPersonal.heroSummary.includes('数据分析'))

  const partialPersonalEn = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }, false)
  assert.equal(partialPersonalEn.officeTone, 'warn')
  assert.equal(partialPersonalEn.officeLabel, 'Partial')

  const legacyLocalView = { ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }
  delete legacyLocalView.capabilities
  const legacyLocalModel = helpers.describeAgentRuntime(legacyLocalView, true)
  assert.equal(legacyLocalModel.heroTone, 'ok')
  assert.equal(legacyLocalModel.officeTone, 'ok')
  assert.equal(legacyLocalModel.attention, false)
  assert.equal(legacyLocalModel.primaryCta, 'none')

  const partialEnterpriseUnlocked = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: true, enterpriseEnforced: false, personalPythonSource: 'auto' }, true)
  assert.equal(partialEnterpriseUnlocked.heroTone, 'warn')
  assert.equal(partialEnterpriseUnlocked.officeTone, 'warn')
  assert.equal(partialEnterpriseUnlocked.attention, true)
  assert.equal(partialEnterpriseUnlocked.sourceLocked, false, 'enterprise local-first mode keeps Python source unlocked for local opt-in to built-in')
  assert.equal(partialEnterpriseUnlocked.primaryCta, 'enable-builtin')

  const partialEnterpriseLocked = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: true, enterpriseEnforced: true, personalPythonSource: 'auto' }, true)
  assert.equal(partialEnterpriseLocked.heroTone, 'warn')
  assert.equal(partialEnterpriseLocked.officeTone, 'warn')
  assert.equal(partialEnterpriseLocked.attention, true)
  assert.equal(partialEnterpriseLocked.sourceLocked, true)
  assert.equal(partialEnterpriseLocked.primaryCta, 'none')
  assert.ok(partialEnterpriseLocked.heroSummary.includes('IT'))

  // Option A: local Python for terminal + bundled runtime for office/data tasks is healthy without warning dot.
  for (const enterpriseFlag of [true, false]) {
    const optionAModel = helpers.describeAgentRuntime({
      ...partialLocalBase,
      enterpriseActive: enterpriseFlag,
      enterpriseEnforced: false,
      personalPythonSource: 'auto',
      officeSource: 'bundled',
      officeLibraries: 'ready',
      capabilities: { word: true, excel: true, ppt: true, pdf: true, data: true },
    }, true)
    assert.equal(optionAModel.heroTone, 'ok')
    assert.equal(optionAModel.pythonTone, 'ok')
    assert.equal(optionAModel.officeTone, 'ok')
    assert.equal(optionAModel.attention, false)
    assert.equal(optionAModel.sourceLocked, false)
    assert.equal(optionAModel.primaryCta, 'none')
    assert.ok(optionAModel.officeLabel.includes('内置 3.12.14'))
  }

  // PEP 668 externally-managed local Python without bundled office libs names missing packages and explains managed restriction without recommending built-in runtime.
  const pep668MissingData = helpers.describeAgentRuntime({
    ...partialLocalBase,
    bundledHasOfficeLibraries: false,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    officeSource: 'local',
    officeLibraries: 'partial',
    capabilities: { word: true, excel: true, ppt: true, pdf: true, data: false },
    localExternallyManaged: true,
  }, true)
  assert.equal(pep668MissingData.heroTone, 'warn')
  assert.equal(pep668MissingData.officeLabel, '部分就绪')
  assert.ok(pep668MissingData.heroSummary.includes('pandas'))
  assert.ok(pep668MissingData.heroSummary.includes('Homebrew'))
  assert.ok(pep668MissingData.heroSummary.includes('虚拟环境'))
  assert.equal(pep668MissingData.heroSummary.includes('内置运行时'), false, 'must not suggest switching to built-in when bundledHasOfficeLibraries is false')

  // B2: Partial bundled runtime surfaces warn + partial status; local + officeSource=bundled with partial officeLibraries must not show green ready.
  const partialBundledUi = helpers.describeAgentRuntime({
    ...partialLocalBase,
    mode: 'bundled',
    enterpriseActive: true,
    enterpriseEnforced: true,
    personalPythonSource: 'bundled',
    python: { kind: 'bundled', version: '3.12.14', dir: '/opt/runtime' },
    officeSource: 'bundled',
    officeLibraries: 'partial',
    capabilities: { word: true, excel: true, ppt: true, pdf: false, data: true },
  }, true)
  assert.equal(partialBundledUi.heroTone, 'warn')
  assert.equal(partialBundledUi.officeTone, 'warn')
  assert.equal(partialBundledUi.officeLabel, '部分就绪')
  assert.equal(partialBundledUi.attention, true)
  assert.ok(partialBundledUi.heroSummary.includes('pdfplumber'))

  const localPartialNotReady = helpers.describeAgentRuntime({
    ...partialLocalBase,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    officeSource: 'bundled',
    officeLibraries: 'partial',
    capabilities: { word: true, excel: true, ppt: true, pdf: false, data: true },
  }, true)
  assert.equal(localPartialNotReady.heroTone, 'warn')
  assert.equal(localPartialNotReady.attention, true)

  // S3: unavailable + locked enterprise with bundled office libs advises contacting IT.
  const unavailableLocked = helpers.describeAgentRuntime({
    ...partialLocalBase,
    enterpriseActive: true,
    enterpriseEnforced: true,
    personalPythonSource: 'auto',
    officeSource: 'local',
    officeLibraries: 'unavailable',
    capabilities: { word: false, excel: false, ppt: false, pdf: false, data: false },
  }, true)
  assert.equal(unavailableLocked.heroTone, 'warn')
  assert.equal(unavailableLocked.primaryCta, 'none')
  assert.ok(unavailableLocked.heroSummary.includes('IT'))

  const fullLocal = helpers.describeAgentRuntime({
    ...partialLocalBase,
    enterpriseActive: false,
    personalPythonSource: 'auto',
    capabilities: { word: true, excel: true, ppt: true, pdf: true, data: true },
  }, true)
  assert.equal(fullLocal.heroTone, 'ok')
  assert.equal(fullLocal.officeTone, 'ok')
  assert.equal(fullLocal.attention, false)
  assert.equal(fullLocal.primaryCta, 'none')

  // Enterprise-locked Linux bundled runtime must not suggest switching back to Auto.
  const linuxEntView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: linuxBundledState,
    enterpriseActive: true,
    enterpriseEnforced: true,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    platform: 'linux',
    arch: 'x64',
  })
  const linuxEntModel = helpers.describeAgentRuntime(linuxEntView, true)
  assert.equal(linuxEntModel.sourceLocked, true)
  assert.equal(linuxEntModel.heroSummary.includes('切回「自动」'), false, 'enterprise-locked Linux bundled runtime does not suggest switching to Auto')

  // Windows with bundledHasOfficeLibraries=true must mention offline office libraries in sourceNote even when running local Python without them.
  const winBundledPreferredView = {
    platform: 'win-x64',
    supportedPlatform: true,
    hasBuiltinPack: true,
    bundledHasOfficeLibraries: true,
    managedByUnifiedRuntime: true,
    mode: 'local-first',
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    python: { kind: 'local', version: '3.12.3', path: 'C:\\Python312\\python.exe' },
    officeLibraries: 'unavailable',
    bundledVersion: '3.12.14',
    integrity: 'ok',
    repairing: false,
  }
  const winBundledModel = helpers.describeAgentRuntime(winBundledPreferredView, true)
  assert.equal(winBundledModel.sourceNote.includes('完整办公库'), true, 'Windows bundled source note mentions offline office libraries while restart is pending')
  assert.equal(linuxBundledModel.sourceNote.includes('完整办公库'), false, 'Linux bundled source note omits offline office libraries')

  // Verify stableProblemToastKey normalizes random operation-* log directories and PluginsTab renders/triggers callbacks.
  const chromeOut = join(tempDir, 'enterprise-chrome.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'EnterpriseChrome.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-chrome',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-chrome' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-chrome' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
          loader: 'js',
        }))
      },
    }],
    outfile: chromeOut,
    logLevel: 'silent',
  })
  const chromeMod = await import(pathToFileURL(chromeOut).href)
  const k1 = chromeMod.stableProblemToastKey('在配置的镜像源中未找到组织要求的插件（dsh-compact-manager@1.0.6）。（diagnostics: C:\\logs\\operation-3YAjlU\\pnpm.log）')
  const k2 = chromeMod.stableProblemToastKey('在配置的镜像源中未找到组织要求的插件（dsh-compact-manager@1.0.6）。（diagnostics: C:\\logs\\operation-9xKqP2\\pnpm.log）')
  assert.equal(k1, k2, 'stableProblemToastKey deduplicates random operation-* log directories')

  const pluginsTabOut = join(tempDir, 'plugins-tab.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'PluginsTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-pt',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-pt' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-pt' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useMemo = (fn) => fn(); export const useCallback = (fn) => fn; export const useState = (v) => [typeof v === "function" ? v() : v, (next) => { if (Array.isArray(globalThis.__ptSetStateCalls)) globalThis.__ptSetStateCalls.push(next) }];',
          loader: 'js',
        }))
      },
    }],
    outfile: pluginsTabOut,
    logLevel: 'silent',
  })
  const pluginsTabMod = await import(pathToFileURL(pluginsTabOut).href)
  const installedCalls = []
  let installAllCalls = 0
  const ptTree = pluginsTabMod.PluginsTab({
    mode: 'server',
    plugins: [
      {
        name: 'dsh-compact-manager',
        title: 'Compact Manager',
        version: '1.0.6',
        spec: 'dsh-compact-manager@1.0.6',
        distribution: 'seed',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        canUninstall: true,
        lastError: '404 Not Found',
        retryable: false,
      },
    ],
    loading: false,
    error: null,
    t: (k) => k,
    onRefresh: async () => {},
    onInstallPlugin: async (p) => { installedCalls.push(p.name); return { installed: true } },
    onRemovePlugin: async () => ({ removed: true }),
    onInstallAllPending: async () => { installAllCalls += 1; return { attempted: 1, succeeded: 1, failed: 0, errors: [] } },
  })
  const ptButtons = []
  const collectPtButtons = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const c of node) collectPtButtons(c); return }
    if (node.type === 'button') ptButtons.push(node)
    if (node.props?.children !== undefined) collectPtButtons(node.props.children)
  }
  collectPtButtons(ptTree)
  const installAllBtn = ptButtons.find(b => String(b.props?.children) === 'wb.plugins.installAllBtn')
  const retryBtn = ptButtons.find(b => String(b.props?.children) === 'wb.plugins.retryBtn')
  assert.ok(installAllBtn && retryBtn, 'PluginsTab renders batch install and retry buttons')
  await installAllBtn.props.onClick()
  await retryBtn.props.onClick()
  assert.equal(installAllCalls, 1)
  assert.deepEqual(installedCalls, ['dsh-compact-manager'])

  const passiveTree = pluginsTabMod.PluginsTab({
    mode: 'server',
    plugins: [
      {
        name: 'dsh-manual-only',
        title: 'Manual Only',
        version: '1.0.0',
        spec: 'dsh-manual-only@1.0.0',
        distribution: 'manual',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        actionRequired: false,
        canUninstall: true,
      },
      {
        name: 'dsh-seed-uninstalled',
        title: 'Seed Uninstalled',
        version: '1.0.0',
        spec: 'dsh-seed-uninstalled@1.0.0',
        distribution: 'seed',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        actionRequired: false,
        canUninstall: true,
      },
    ],
    loading: false,
    error: null,
    t: (k) => k,
    onRefresh: async () => {},
    onInstallPlugin: async () => ({ installed: true }),
    onRemovePlugin: async () => ({ removed: true }),
    onInstallAllPending: async () => ({ attempted: 0, succeeded: 0, failed: 0, errors: [] }),
  })
  const passiveButtons = []
  const collectPassiveButtons = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const c of node) collectPassiveButtons(c); return }
    if (node.type === 'button') passiveButtons.push(node)
    if (node.props?.children !== undefined) collectPassiveButtons(node.props.children)
  }
  collectPassiveButtons(passiveTree)
  assert.equal(
    passiveButtons.some(b => String(b.props?.children) === 'wb.plugins.installAllBtn'),
    false,
    'PluginsTab hides batch install button when only manual or uninstalled seed plugins remain',
  )

  // Verify handleInstallAll shows error feedback when ok === false and failed === 0.
  globalThis.__ptSetStateCalls = []
  try {
    const errStubReact = pluginsTabMod.PluginsTab({
      mode: 'server',
      plugins: [
        {
          name: 'dsh-compact-manager',
          title: 'Compact Manager',
          version: '1.0.6',
          spec: 'dsh-compact-manager@1.0.6',
          distribution: 'seed',
          sourceType: 'npm',
          installed: false,
          satisfied: false,
          actionRequired: true,
          canUninstall: true,
        },
      ],
      loading: false,
      error: null,
      t: (k) => k,
      onRefresh: async () => {},
      onInstallPlugin: async () => ({ installed: true }),
      onRemovePlugin: async () => ({ removed: true }),
      onInstallAllPending: async () => ({ ok: false, attempted: 0, succeeded: 0, failed: 0, errors: ['boom-precheck'] }),
    })
    const errButtons = []
    const collectErrButtons = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { for (const c of node) collectErrButtons(c); return }
      if (node.type === 'button') errButtons.push(node)
      if (node.props?.children !== undefined) collectErrButtons(node.props.children)
    }
    collectErrButtons(errStubReact)
    const errInstallAllBtn = errButtons.find(b => String(b.props?.children) === 'wb.plugins.installAllBtn')
    assert.ok(errInstallAllBtn)
    globalThis.__ptSetStateCalls.length = 0
    await errInstallAllBtn.props.onClick()
    assert.ok(globalThis.__ptSetStateCalls.some(v => v && v.text === 'boom-precheck' && v.isError === true))
  } finally {
    delete globalThis.__ptSetStateCalls
  }

  const zhPluginKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('wb.plugins.') || k.startsWith('wb.kpi.plugins') || k === 'wb.tab.plugins' || k === 'wb.filter.pending').sort()
  const enPluginKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('wb.plugins.') || k.startsWith('wb.kpi.plugins') || k === 'wb.tab.plugins' || k === 'wb.filter.pending').sort()
  assert.ok(zhPluginKeys.length >= 20)
  assert.deepEqual(zhPluginKeys, enPluginKeys, 'plugin workbench zh and en dictionary keys match')

  const zhKbKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('wb.kb.') || k.startsWith('wb.kpi.knowledge') || k === 'wb.tab.knowledge').sort()
  const enKbKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('wb.kb.') || k.startsWith('wb.kpi.knowledge') || k === 'wb.tab.knowledge').sort()
  assert.ok(zhKbKeys.length >= 25, 'expected full knowledge workbench dictionary keys')
  assert.deepEqual(zhKbKeys, enKbKeys, 'knowledge workbench zh and en dictionary keys match')

  assert.ok(!/require\(["'](?:node:|electron)/.test(clientBundle), 'built workbench client has no node:* or electron requires')

  // Verify Enterprise workbench renders Knowledge tab & refactored Overview status summary
  statusListener(enterpriseStatus)
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  mainProps.hooks.workbench.patch({ activeTab: 'overview' })
  const overviewWithKb = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(overviewWithKb.includes('wb.tab.knowledge') && overviewWithKb.includes('wb.tab.capabilities'), 'enterprise header renders streamlined Capabilities and Knowledge tabs')
  assert.ok(overviewWithKb.includes('set.nav.runtime') && overviewWithKb.includes('set.nav.account'), 'overview renders runtime and account quick-jump status cards')
  mainProps.hooks.workbench.patch({ activeTab: 'knowledge' })
  const kbTabJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(kbTabJson.includes('Engineering Docs') && !kbTabJson.includes('wb.kb.viewOnly'), 'knowledge tab renders space without view-only badge')
  assert.ok(kbTabJson.includes('dsh_wb_input has-icon'), 'knowledge search input includes has-icon class')

  // Real non-empty KnowledgeTab assertions (row + preview modal with download button)
  const kbTabOut = join(tempDir, 'knowledge-tab.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-kb',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb' }, args => ({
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
    outfile: kbTabOut,
    logLevel: 'silent',
  })
  const kbTabMod = await import(pathToFileURL(kbTabOut).href)
  const sampleDocs = [{
    id: 'kbd_1', spaceId: 'kbs_1', slug: 'docs', relPath: 'secret.md', name: 'secret.md',
    title: 'Secret Guide', sizeBytes: 42, version: 1, mimeType: 'text/markdown',
    sha256: 'a'.repeat(64), updatedAt: '2026-12-20T00:00:00Z', tags: [],
  }]
  const renderKbWithState = (previewOpen) => {
    globalThis.__kbStateIdx = 0
    globalThis.__kbStatePresets = {
      1: sampleDocs,
      13: previewOpen,
      16: previewOpen ? { kind: 'markdown', fileName: 'secret.md', relPath: 'secret.md', mimeType: 'text/markdown', sizeBytes: 42, text: '# Hi' } : null,
      17: previewOpen ? 'kbs_1' : null,
    }
    try {
      return JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
        available: true,
        syncing: false,
        authError: null,
        spaces: [{
          id: 'kbs_1', slug: 'docs', name: 'Docs', permission: 'read', syncPolicy: 'auto',
          subscribed: true, status: 'synced', fileCount: 1, totalBytes: 42, syncedFiles: 1,
        }],
        actions: mainProps.knowledgeActions,
        t: (k) => k,
      })))
    } finally {
      delete globalThis.__kbStateIdx
      delete globalThis.__kbStatePresets
    }
  }
  const listJson = renderKbWithState(false)
  assert.ok(listJson.includes('Secret Guide') && listJson.includes('"wb.kb.download"'), 'non-empty row renders doc and download button')
  const modalJson = renderKbWithState(true)
  assert.ok(modalJson.includes('role":"dialog"') && modalJson.includes('"wb.kb.download"'), 'preview modal renders dialog role and download button')

  // Verify manager project space renders tree-node sharers button and current-folder toolbar sharers button
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = {
    1: [{
      id: 'kbd_g1', spaceId: 'kbs_proj', slug: 'proj-x', relPath: 'guides/intro.md', name: 'intro.md',
      title: 'Intro', sizeBytes: 128, version: 1, mimeType: 'text/markdown',
      sha256: 'b'.repeat(64), updatedAt: '2026-12-24T00:00:00Z', tags: [],
    }],
    4: 'guides',
    5: new Set(['', 'guides']),
    23: [{ id: 'kbp_1', pathPrefix: 'guides', targetType: 'user', targetId: 'u_1', permission: 'maintain' }],
  }
  let managerKbJson = ''
  try {
    managerKbJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [{
        id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
        permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
        fileCount: 1, totalBytes: 128, syncedFiles: 1, folders: ['guides'],
      }],
      actions: mainProps.knowledgeActions,
      t: (k, p) => (p && 'n' in p ? `${k}:${p.n}` : k),
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(managerKbJson.includes('wb.kb.spaceType.project') && managerKbJson.includes('wb.kb.role.manager'), 'workbench renders project space and space manager role badges')
  assert.ok(managerKbJson.includes('dsh_wb_tooltipAnchor') && managerKbJson.includes('dsh_wb_kb_treeAction has-count'), 'workbench directory tree renders folder sharers shortcut wrapped in Tooltip with count')
  assert.ok(managerKbJson.includes('"wb.kb.sharersCount:1"'), 'workbench current-folder toolbar renders folder sharers button with count')

  // Verify Protocol v17 self-service entry visibility: empty state create button, project manager shows Members + Settings, department manager shows Settings only.
  const slugMod = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'kb-slug.ts')).href)
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('客户交付方案'), 'customer-jf-solution')
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('objects'), 'objects-space')
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('Demo', ['demo']), 'demo-2')

  const selfServiceActions = {
    ...mainProps.knowledgeActions,
    getOrgPicker: async () => ({ ok: true, data: { departments: [], users: [], crossDeptAllowed: false } }),
    createSpace: async () => ({ ok: true }),
    updateSpace: async () => ({ ok: true }),
    archiveSpace: async () => ({ ok: true }),
    updateSpaceMembers: async () => ({ ok: true, members: [] }),
  }
  const emptyCanCreateJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [],
    creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.ok(emptyCanCreateJson.includes('"wb.kb.createSpace"'), 'empty KnowledgeTab shows create project space button when creationPolicy.enabled is true')
  const emptyCannotCreateJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [],
    creationPolicy: { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.equal(emptyCannotCreateJson.includes('"wb.kb.createSpace"'), false, 'empty KnowledgeTab hides create button when creationPolicy.enabled is false')

  const projMgrToolbarJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [{
      id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
      permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
      fileCount: 0, totalBytes: 0, syncedFiles: 0,
    }],
    creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 1 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.ok(projMgrToolbarJson.includes('"wb.kb.spaceMembers"') && projMgrToolbarJson.includes('"wb.kb.spaceSettings"'), 'project space manager sees Members and Settings buttons')

  const deptMgrToolbarJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [{
      id: 'kbs_dept', slug: 'dept-x', name: 'Dept X', spaceType: 'department', isManager: true,
      permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
      fileCount: 0, totalBytes: 0, syncedFiles: 0,
    }],
    creationPolicy: { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.equal(deptMgrToolbarJson.includes('"wb.kb.spaceMembers"'), false, 'department space manager must not see client Members button')
  assert.ok(deptMgrToolbarJson.includes('"wb.kb.spaceSettings"'), 'department space manager still sees Space Settings button')

  // Verify Hook invocation order stays identical when KnowledgeTab switches from available=false to available=true (Issue 1 regression).
  globalThis.__kbStateIdx = 0
  let hooksCountUnavailable = 0
  try {
    kbTabMod.KnowledgeTab({
      available: false,
      syncing: false,
      authError: null,
      spaces: [],
      creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
      actions: selfServiceActions,
      t: (k) => k,
    })
    hooksCountUnavailable = globalThis.__kbStateIdx
  } finally {
    delete globalThis.__kbStateIdx
  }
  globalThis.__kbStateIdx = 0
  let hooksCountAvailable = 0
  try {
    kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [],
      creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
      actions: selfServiceActions,
      t: (k) => k,
    })
    hooksCountAvailable = globalThis.__kbStateIdx
  } finally {
    delete globalThis.__kbStateIdx
  }
  assert.equal(hooksCountUnavailable, hooksCountAvailable, 'KnowledgeTab useState count must stay identical across available=false -> true')

  // Also test real KnowledgeTab + KnowledgeSpaceModals with deterministic Hook call-sequence tracker (catches useCallback/useMemo/useEffect ordering drift across available=false -> true).
  const kbHooksSeqOut = join(tempDir, 'kb-tab-hooks-seq.mjs')

  Object.assign(ctx, { kbHooksSeqOut, kbTabMod, localeDictionaries, prevWindow, selfServiceActions })
}
