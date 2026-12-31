/**
 * Pure Agent runtime status, onboarding guidance, and copy formatter shared by
 * the Workbench plugin, standalone fallback settings page, and preload card.
 *
 * Keep `formatAgentRuntimeError` and `describeAgentRuntime` self-contained:
 * the standalone settings page serializes them with `.toString()`.
 */

export type AgentRuntimeInstallPhase = 'verifying' | 'downloading' | 'extracting' | 'finalizing'

export type AgentRuntimePythonStatusView =
  | { kind: 'bundled'; version: string; dir?: string }
  | { kind: 'local'; version: string; path?: string }
  | { kind: 'placeholder' }
  | {
    kind: 'installing'
    progress?: number
    phase?: AgentRuntimeInstallPhase
    doneFiles?: number
    totalFiles?: number
    etaSeconds?: number
  }
  | { kind: 'missing'; enforced?: boolean }
  | { kind: 'unsupported' }

export interface AgentRuntimeCapabilitiesView {
  word: boolean
  excel: boolean
  ppt: boolean
  pdf: boolean
  data: boolean
}

export interface AgentRuntimeDiagnosticsView {
  platform?: 'win-x64' | 'mac-arm64'
  supportedPlatform: boolean
  hasBuiltinPack?: boolean
  bundledHasOfficeLibraries?: boolean
  managedByUnifiedRuntime?: boolean
  mode: 'bundled' | 'local-first'
  enterpriseActive: boolean
  enterpriseEnforced: boolean
  personalPythonSource: 'auto' | 'bundled'
  autoImportDisabled: boolean
  python: AgentRuntimePythonStatusView
  officeLibraries: 'ready' | 'partial' | 'unavailable' | 'unknown'
  officeSource?: 'bundled' | 'local'
  capabilities?: AgentRuntimeCapabilitiesView
  localExternallyManaged?: boolean
  bundledVersion?: string
  installedVersion?: string
  installedPythonVersion?: string
  pinnedVersion?: string
  pinnedSha256?: string
  minAllowedVersion?: string
  trust?: 'official-signed' | 'org-pinned'
  belowMinAllowed?: boolean
  hardened?: boolean
  integrity: 'ok' | 'checking' | 'corrupted' | 'none'
  corruptReason?: string
  repairing: boolean
  lastError?: string
  currentDir?: string
  nodePath?: string
  restartRequired?: boolean
}

export type AgentRuntimeTone = 'neutral' | 'ok' | 'warn' | 'bad'

export interface AgentRuntimeCapabilityPill {
  key: 'word' | 'excel' | 'ppt' | 'pdf' | 'data'
  label: string
  ready: boolean
}

export interface AgentRuntimeUiModel {
  pythonLabel: string
  pythonTone: AgentRuntimeTone
  pythonDetail: string
  attention: boolean
  progressActive: boolean
  progressPercent: number
  progressText: string
  officeLabel: string
  officeTone: AgentRuntimeTone
  versionDetail: string
  trustLabel: string
  badgeText: string
  effectiveSource: 'auto' | 'bundled'
  sourceLocked: boolean
  sourceNote: string
  canImport: boolean
  showInstallBuiltin: boolean
  installBuiltinLabel: string
  showRepair: boolean
  showRemove: boolean
  heroTone: AgentRuntimeTone
  heroTitle: string
  heroSummary: string
  primaryCta: 'none' | 'install-builtin' | 'enable-builtin' | 'repair'
  primaryCtaLabel: string
  friendlyLastError: string
  capabilityItems: AgentRuntimeCapabilityPill[]
}

export function formatAgentRuntimeError(raw: string | undefined, chinese: boolean): string {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const lower = raw.toLowerCase()
  if (lower.includes('missing runtime.json') || lower.includes('invalid runtime.json')) {
    return chinese
      ? '该文件不是有效的 Agent 运行时包（缺少 runtime.json 清单），请选择官方发布的运行时 .zip 文件。'
      : 'This file is not a valid Agent runtime pack (missing runtime.json). Choose an official runtime .zip file.'
  }
  if (lower.includes('signature') || lower.includes('unsigned')) {
    return chinese
      ? '运行时包签名校验未通过，仅接受带官方签名的离线运行时包。'
      : 'Runtime pack signature verification failed. Only officially signed runtime packs are accepted.'
  }
  if (lower.includes('platform') && (lower.includes('does not match') || lower.includes('mismatch') || lower.includes('unsupported'))) {
    return chinese
      ? '该运行时包与当前操作系统或芯片架构不匹配（请区分 Windows x64 与 macOS Apple Silicon）。'
      : 'This runtime pack does not match your operating system or CPU architecture.'
  }
  if (
    lower.includes('crc or size mismatch')
    || lower.includes('entry type mismatch')
    || lower.includes('entry size mismatch')
    || lower.includes('symlink metadata mismatch')
  ) {
    return chinese
      ? '运行时压缩包结构或内容已损坏，请重新下载或重新导入完整的官方运行时包。'
      : 'The runtime archive is corrupted (invalid entry metadata or CRC). Re-download or re-import an intact runtime pack.'
  }
  if (lower.includes('sha256') || lower.includes('hash') || lower.includes('integrity mismatch')) {
    return chinese
      ? '运行时包完整性校验失败（哈希不匹配），文件可能已损坏或与组织要求版本不一致。'
      : 'Runtime pack integrity check failed (hash mismatch). The archive may be corrupted or not match the required version.'
  }
  if (lower.includes('below minimum allowed')) {
    return chinese
      ? '该运行时包版本过低，低于客户端最低安全版本要求，请使用更新版本的运行时包。'
      : 'This runtime pack version is below the minimum allowed security version.'
  }
  if (lower.includes('disk space') || lower.includes('enospc')) {
    return chinese
      ? '可用磁盘空间不足，请至少预留约 500 MB 空间后点击重试。'
      : 'Not enough free disk space. Free at least ~500 MB and try again.'
  }
  if (lower.includes('organisation-pinned package')) {
    return chinese
      ? '未在本机找到组织指定的运行时包，且策略未提供内网下载地址，请联系 IT 管理员。'
      : 'The organisation-pinned runtime pack was not found locally and no download URL is configured. Contact IT.'
  }
  if (lower.includes('no valid runtime archive')) {
    return chinese
      ? '当前安装包未附带离线运行时文件，可点击下方「手动导入离线包 (.zip)」选择官方运行时包。'
      : 'No built-in runtime archive is bundled in this build. Use "Import runtime pack (.zip)" below instead.'
  }
  return raw
}

export function describeAgentRuntime(a: AgentRuntimeDiagnosticsView, chinese: boolean): AgentRuntimeUiModel {
  const py = a.python ?? { kind: 'missing' as const }
  let pythonLabel = ''
  let pythonTone: AgentRuntimeTone = 'neutral'
  let pythonDetail = ''
  let attention = false

  const officeBackedByBuiltin = py.kind === 'local' && a.officeSource === 'bundled' && a.officeLibraries === 'ready'

  if (a.integrity === 'corrupted') {
    pythonTone = 'bad'
    pythonLabel = a.repairing
      ? (chinese ? '已损坏，正在修复' : 'Corrupted, repairing')
      : (chinese ? '已损坏' : 'Corrupted')
    pythonDetail = a.corruptReason ?? ''
    attention = true
  } else if (py.kind === 'bundled') {
    pythonTone = 'ok'
    pythonLabel = (chinese ? '内置 ' : 'Built-in ') + py.version
    pythonDetail = py.dir ?? ''
  } else if (py.kind === 'local') {
    if (officeBackedByBuiltin) {
      pythonTone = 'ok'
      pythonLabel = (chinese ? '本机 ' : 'Local ') + py.version
      pythonDetail = py.path ?? ''
    } else {
      const localCaps = a.capabilities
      const missingAnyCap = localCaps !== undefined
        ? (!localCaps.word || !localCaps.excel || !localCaps.ppt || !localCaps.pdf || !localCaps.data)
        : false
      const missingOffice = a.officeLibraries !== 'ready' || missingAnyCap
      pythonTone = missingOffice ? 'warn' : 'ok'
      pythonLabel = (chinese ? '本机 ' : 'Local ') + py.version
      pythonDetail = py.path ?? ''
      if (missingOffice) attention = true
    }
  } else if (py.kind === 'installing') {
    pythonTone = 'warn'
    pythonLabel = (chinese ? '安装中' : 'Installing') + (py.progress ? ' ' + String(py.progress) + '%' : '')
    pythonDetail = a.bundledVersion ?? ''
  } else if (py.kind === 'placeholder') {
    pythonTone = 'warn'
    pythonLabel = chinese ? '未安装可用 Python' : 'No usable Python'
    pythonDetail = chinese
      ? '当前系统的 python 命令仅指向应用商店引导，建议使用内置环境'
      : 'The system python command is only a store shortcut; use the built-in runtime'
    attention = true
  } else if (py.kind === 'unsupported') {
    pythonTone = 'neutral'
    pythonLabel = chinese ? '本平台暂不提供内置运行时' : 'No built-in runtime on this platform'
    pythonDetail = chinese ? '未检测到可用的本机 Python 3.10+' : 'No local Python 3.10+ found'
  } else if (py.kind === 'missing' && py.enforced === true) {
    pythonTone = 'warn'
    pythonLabel = chinese ? '组织要求内置但还没准备好' : 'Built-in required, not ready'
    pythonDetail = a.lastError ?? ''
    attention = true
  } else {
    pythonTone = 'neutral'
    pythonLabel = chinese ? '未安装' : 'Not installed'
    pythonDetail = a.lastError ?? ''
  }

  const progressActive = py.kind === 'installing' || a.repairing === true
  const progressPercent = py.kind === 'installing' ? (py.progress ?? 0) : 0
  let progressText = ''
  if (progressActive) {
    const phase = py.kind === 'installing' ? py.phase : undefined
    let baseText: string
    if (a.repairing) {
      baseText = chinese ? '正在校验并重装运行时…' : 'Verifying and reinstalling runtime…'
    } else if (phase === 'verifying') {
      baseText = chinese ? '正在校验运行时签名与清单…' : 'Verifying runtime signature & manifest…'
    } else if (phase === 'downloading') {
      baseText = chinese ? '正在下载组织指定的运行时包…' : 'Downloading organisation runtime pack…'
    } else if (phase === 'finalizing') {
      baseText = chinese ? '正在应用只读保护并启用运行时…' : 'Applying read-only protection & activating…'
    } else {
      baseText = chinese ? '正在解压并校验内置 Python 与办公库…' : 'Extracting & verifying built-in Python and office libraries…'
    }
    const parts: string[] = [baseText + (progressPercent > 0 ? ' ' + String(progressPercent) + '%' : '')]
    if (py.kind === 'installing' && typeof py.totalFiles === 'number' && py.totalFiles > 0) {
      parts.push(`(${String(py.doneFiles ?? 0)} / ${String(py.totalFiles)})`)
    }
    if (py.kind === 'installing' && typeof py.etaSeconds === 'number' && py.etaSeconds > 0) {
      const eta = py.etaSeconds >= 60
        ? (chinese
          ? `约还需 ${String(Math.ceil(py.etaSeconds / 60))} 分钟`
          : `~${String(Math.ceil(py.etaSeconds / 60))}m left`)
        : (chinese
          ? `约还需 ${String(py.etaSeconds)} 秒`
          : `~${String(py.etaSeconds)}s left`)
      parts.push(eta)
    }
    progressText = parts.join(' · ')
  }

  let officeLabel: string
  let officeTone: AgentRuntimeTone
  if (officeBackedByBuiltin) {
    officeTone = 'ok'
    officeLabel = chinese
      ? ('已就绪（内置' + (a.bundledVersion ? ' ' + a.bundledVersion : '') + '）')
      : ('Ready (Built-in' + (a.bundledVersion ? ' ' + a.bundledVersion : '') + ')')
  } else if (a.officeLibraries === 'ready') {
    officeTone = 'ok'
    officeLabel = chinese ? '已就绪' : 'Ready'
  } else if (a.officeLibraries === 'partial') {
    officeTone = 'warn'
    officeLabel = chinese ? '部分就绪' : 'Partial'
  } else if (a.officeLibraries === 'unavailable') {
    officeTone = 'warn'
    officeLabel = chinese ? '不可用' : 'Unavailable'
  } else {
    officeTone = 'neutral'
    officeLabel = chinese ? '未知' : 'Unknown'
  }

  const versionParts: string[] = []
  if (a.bundledVersion) {
    versionParts.push((chinese ? '客户端内置：' : 'Built-in: ') + a.bundledVersion)
  }
  if (a.installedVersion) {
    versionParts.push((chinese ? '已安装：' : 'Installed: ') + a.installedVersion)
  }
  if (a.pinnedSha256) {
    versionParts.push((chinese ? '企业指定哈希：' : 'Org pinned: ') + a.pinnedSha256.slice(0, 12) + '…')
  }
  if (a.belowMinAllowed === true) {
    versionParts.push(
      (chinese ? '警告：低于客户端最低允许版本 ' : 'Warning: below minimum allowed version ')
      + (a.minAllowedVersion ?? ''),
    )
  }
  const versionDetail = versionParts.length > 0
    ? versionParts.join(' · ')
    : (chinese ? '暂无内置版本信息' : 'No built-in pack metadata')

  const trustParts: string[] = []
  if (a.trust === 'official-signed') trustParts.push(chinese ? '官方内置' : 'Official built-in')
  else if (a.trust === 'org-pinned') trustParts.push(chinese ? '公司指定' : 'Company specified')
  if (a.hardened === true) trustParts.push(chinese ? '由管理员锁定' : 'Locked by admin')
  const trustLabel = trustParts.join(' · ')

  const badgeText = a.enterpriseActive ? (chinese ? '由组织管理' : 'Managed') : ''
  const effectiveBundled = a.enterpriseActive ? a.mode === 'bundled' : a.personalPythonSource === 'bundled'
  const effectiveSource: 'auto' | 'bundled' = effectiveBundled ? 'bundled' : 'auto'
  const sourceLocked = a.enterpriseEnforced || !a.supportedPlatform

  const canUseBuiltinSource = a.supportedPlatform && a.hardened !== true && (a.hasBuiltinPack !== false || a.enterpriseActive)
  const builtinHasOfficeLibs = a.bundledHasOfficeLibraries ?? (a.platform !== undefined)
  const canOfferBuiltinForOffice = canUseBuiltinSource && builtinHasOfficeLibs

  let sourceNote: string
  if (a.enterpriseActive && a.enterpriseEnforced) {
    sourceNote = chinese
      ? '由组织管理：当前策略为 内置运行时优先（环境一致，不回退本机 Python）'
      : 'Managed by your organisation: Built-in runtime enforced (consistent environment)'
  } else if (a.enterpriseActive) {
    sourceNote = a.mode === 'bundled'
      ? (chinese
        ? '已按本机偏好切换为「内置优先」（组织策略允许自动模式，可随时切回「自动」）。'
        : 'Switched to Prefer built-in on this device (your organisation allows Auto; you can switch back any time).')
      : (chinese
        ? '组织策略允许自动模式：终端优先使用本机 Python 3.10+，办公与数据分析任务自动使用内置运行时；你也可在本机切换为「内置优先」。'
        : 'Organisation policy allows Auto: terminal uses local Python 3.10+, office and data tasks use the built-in runtime; you can also switch to Prefer built-in on this device.')
  } else if (!a.supportedPlatform) {
    sourceNote = chinese
      ? '本平台暂不提供内置运行时，使用本机 Python 3.10+'
      : 'No built-in runtime on this platform; using local Python 3.10+'
  } else if (a.personalPythonSource === 'bundled') {
    sourceNote = builtinHasOfficeLibs
      ? (chinese
        ? '始终使用内置离线 Python 3.12 与完整办公库，不受电脑本机环境影响。'
        : 'Always use the built-in offline Python 3.12 and office libraries, independent of local Python.')
      : (chinese
        ? '始终使用客户端内置 Python 运行脚本，不受电脑本机环境影响。'
        : 'Always use the client\'s built-in Python without relying on local Python.')
  } else {
    sourceNote = a.managedByUnifiedRuntime === true && builtinHasOfficeLibs
      ? (chinese
        ? '终端优先使用电脑已安装的 Python 3.10+，办公与数据分析任务自动使用内置离线运行时。'
        : 'Terminal uses local Python 3.10+ when available; office and data tasks use the built-in offline runtime.')
      : a.managedByUnifiedRuntime === true
        ? (chinese
          ? '优先使用电脑已安装的 Python 3.10+，未安装时自动使用内置环境。'
          : 'Uses local Python 3.10+ when available, otherwise falls back to the built-in runtime.')
        : (chinese
          ? '优先使用电脑已安装的 Python 3.10+，未安装时自动准备内置环境。'
          : 'Uses local Python 3.10+ when available, otherwise prepares the built-in runtime.')
  }
  const caps = a.capabilities ?? (
    (py.kind === 'bundled' || officeBackedByBuiltin) && a.officeLibraries === 'ready'
      ? { word: true, excel: true, ppt: true, pdf: true, data: true }
      : a.officeLibraries === 'ready'
        ? { word: true, excel: true, ppt: true, pdf: false, data: false }
        : { word: false, excel: false, ppt: false, pdf: false, data: false }
  )
  const capabilityItems: AgentRuntimeCapabilityPill[] = [
    { key: 'word', label: 'Word', ready: caps.word },
    { key: 'excel', label: 'Excel', ready: caps.excel },
    { key: 'ppt', label: 'PPT', ready: caps.ppt },
    { key: 'pdf', label: 'PDF', ready: caps.pdf },
    { key: 'data', label: chinese ? '数据分析' : 'Data & Charts', ready: caps.data },
  ]

  let heroTone: AgentRuntimeTone = 'ok'
  let heroTitle = ''
  let heroSummary = ''
  let primaryCta: AgentRuntimeUiModel['primaryCta'] = 'none'
  let primaryCtaLabel = ''

  if (a.integrity === 'corrupted') {
    heroTone = 'bad'
    heroTitle = a.repairing
      ? (chinese ? '正在自动修复内置运行时…' : 'Repairing built-in runtime…')
      : (chinese ? '内置运行时完整性异常' : 'Built-in runtime integrity check failed')
    heroSummary = a.hardened === true
      ? (chinese ? '当前为管理员只读加固部署，客户端无法自行修复，请联系 IT 处理。' : 'Hardened read-only system deployment cannot be repaired by the client. Contact IT.')
      : (chinese ? '检测到运行时文件被改动或缺失，已临时停用以保障安全。可一键重新安装恢复。' : 'Runtime files were altered or missing and have been disabled for safety. Reinstall to restore.')
    if (!a.repairing && a.hardened !== true) {
      primaryCta = 'repair'
      primaryCtaLabel = chinese ? '一键修复重装' : 'Repair & Reinstall'
    }
  } else if (progressActive) {
    heroTone = 'warn'
    heroTitle = chinese ? '正在初始化离线 Python 与办公库…' : 'Setting up offline Python & office libraries…'
    heroSummary = chinese
      ? '首次解压校验在后台静默进行，耗时取决于磁盘性能与安全软件扫描，期间可正常浏览或聊天，完成后无需重启即可生效。'
      : 'First-time extraction runs quietly in the background (duration depends on disk speed and antivirus scanning). You can browse or chat normally; it activates automatically with no restart needed.'
  } else if (py.kind === 'bundled') {
    const pkgByCapBundled: Record<AgentRuntimeCapabilityPill['key'], string> = {
      word: 'python-docx',
      excel: 'openpyxl',
      ppt: 'python-pptx',
      pdf: 'pdfplumber',
      data: 'pandas / numpy / matplotlib',
    }
    if (a.officeLibraries === 'ready') {
      heroTone = 'ok'
      heroTitle = chinese ? '环境已就绪，可直接运行 Python 与办公文档任务' : 'Ready for Python scripts and office documents'
      heroSummary = chinese
        ? '已启用离线签名 Python 与完整 Word / Excel / PPT / PDF / 数据分析库，无需联网或手动配置环境。'
        : 'Signed offline Python and full Word / Excel / PPT / PDF / data libraries are active.'
    } else if (a.officeLibraries === 'partial') {
      const missingCaps = capabilityItems.filter(item => !item.ready)
      const missingNames = missingCaps.length > 0
        ? missingCaps.map(item => item.label).join(chinese ? '、' : ', ')
        : (chinese ? '办公与数据分析' : 'office & data')
      const missingPkgs = missingCaps.map(item => pkgByCapBundled[item.key]).join(', ')
      const pkgSuffix = missingPkgs !== '' ? (chinese ? `（${missingPkgs}）` : ` (${missingPkgs})`) : ''
      heroTone = 'warn'
      officeTone = 'warn'
      officeLabel = chinese ? '部分就绪' : 'Partial'
      attention = true
      heroTitle = chinese ? '内置 Python 缺少部分办公与数据分析依赖' : 'Built-in Python is missing some office & data libraries'
      heroSummary = sourceLocked
        ? (chinese
          ? `当前内置 Python 运行时缺少 ${missingNames} 依赖${pkgSuffix}。请联系 IT 更新或替换完整的运行时包。`
          : `The bundled Python runtime is missing ${missingNames}${pkgSuffix}. Contact IT to publish a complete runtime pack.`)
        : (chinese
          ? `当前内置 Python 运行时缺少 ${missingNames} 依赖${pkgSuffix}，运行对应任务时可能会失败。`
          : `The bundled Python runtime is missing ${missingNames}${pkgSuffix}, so related tasks may fail.`)
    } else {
      heroTone = 'ok'
      heroTitle = chinese ? '内置 Python 已就绪（未包含离线办公文档库）' : 'Built-in Python is ready (without offline office libraries)'
      heroSummary = sourceLocked
        ? (chinese
          ? '当前由组织策略强制使用客户端内置 Python 运行脚本，不含离线 Word / Excel / PPT / PDF 处理库。'
          : 'Your organisation policy requires the client\'s built-in Python without offline Word / Excel / PPT / PDF libraries.')
        : (chinese
          ? '当前正在使用客户端内置 Python 运行脚本，不含离线 Word / Excel / PPT / PDF 处理库；如需处理办公文档，可切回「自动」并在本机 Python 中安装对应库。'
          : 'Using the client\'s built-in Python without offline Word / Excel / PPT / PDF libraries. Switch to Auto and install them in local Python if needed.')
    }
  } else if (officeBackedByBuiltin) {
    heroTone = 'ok'
    heroTitle = chinese
      ? '环境已就绪：终端使用本机 Python，办公任务由内置运行时提供'
      : 'Ready: local Python for terminal, built-in runtime for office tasks'
    heroSummary = chinese
      ? '当前终端命令行使用本机 Python，Word / Excel / PPT / PDF 与数据分析任务由客户端内置离线运行时提供，互不干扰。如需连终端命令也统一使用内置环境，可在下方切换为「内置优先」。'
      : 'Terminal commands use your local Python while Word / Excel / PPT / PDF and data tasks run with the bundled offline runtime. Switch to Prefer built-in below if you want terminal commands unified as well.'
  } else if (
    py.kind === 'local'
    && (a.officeLibraries === 'partial' || (a.officeLibraries === 'ready' && a.capabilities !== undefined && capabilityItems.some(item => !item.ready)))
  ) {
    const missingCaps = a.capabilities !== undefined ? capabilityItems.filter(item => !item.ready) : []
    const pkgByCap: Record<AgentRuntimeCapabilityPill['key'], string> = {
      word: 'python-docx',
      excel: 'openpyxl',
      ppt: 'python-pptx',
      pdf: 'pdfplumber',
      data: 'pandas / numpy / matplotlib',
    }
    const missingNames = missingCaps.length > 0
      ? missingCaps.map(item => item.label).join(chinese ? '、' : ', ')
      : (chinese ? '办公与数据分析' : 'office & data')
    const missingPkgs = missingCaps.map(item => pkgByCap[item.key]).join(', ')
    const pkgSuffix = missingPkgs !== '' ? (chinese ? `（${missingPkgs}）` : ` (${missingPkgs})`) : ''
    const extManagedNote = a.localExternallyManaged === true
      ? (chinese
        ? '当前本机 Python 受系统或包管理器（如 Homebrew）托管，不支持直接全局 pip install，建议在虚拟环境中安装所需依赖。'
        : 'This local Python is externally managed (e.g. Homebrew or OS package manager, PEP 668) and blocks global pip install. Install the required packages in a virtual environment.')
      : ''
    heroTone = 'warn'
    pythonTone = 'warn'
    officeTone = 'warn'
    officeLabel = chinese ? '部分就绪' : 'Partial'
    attention = true
    heroTitle = chinese ? '本机 Python 缺少部分办公与数据分析依赖' : 'Local Python is missing some office & data libraries'
    if (canOfferBuiltinForOffice && !sourceLocked) {
      heroSummary = chinese
        ? `本机 Python 缺少 ${missingNames} 依赖${pkgSuffix}，而内置离线运行时已预装全部五项能力。点击下方按钮即可一键切换。`
        : `Local Python is missing ${missingNames}${pkgSuffix}, while the built-in offline runtime includes all five. Switch in one click below.`
      primaryCta = 'enable-builtin'
      primaryCtaLabel = chinese ? '一键启用内置运行时' : 'Enable Built-in Runtime'
    } else if (canOfferBuiltinForOffice && sourceLocked) {
      heroSummary = chinese
        ? `当前组织策略已锁定，本机 Python 缺少 ${missingNames} 依赖${pkgSuffix}。请联系 IT 切换为「内置运行时」，或在虚拟环境中补齐对应依赖。`
        : `Under your locked organisation policy, local Python is missing ${missingNames}${pkgSuffix}. Contact IT to switch to the built-in runtime or install the missing packages in a virtual environment.`
    } else {
      heroSummary = (chinese
        ? `当前本机 Python 缺少 ${missingNames} 依赖${pkgSuffix}，运行相关任务时可能会失败。`
        : `Local Python is missing ${missingNames}${pkgSuffix}, so related tasks may fail.`)
        + (extManagedNote !== '' ? (chinese ? '' : ' ') + extManagedNote : '')
    }
  } else if (py.kind === 'local' && a.officeLibraries === 'ready') {
    heroTone = 'ok'
    heroTitle = chinese ? '本机 Python 与办公库均已就绪' : 'Local Python and office libraries are ready'
    heroSummary = canOfferBuiltinForOffice
      ? (chinese
        ? '当前正在使用本机 Python 运行脚本。如需与官方完全一致的离线环境，也可随时切换为「内置优先」。'
        : 'Using your local Python environment. You can switch to Prefer built-in any time for an isolated offline environment.')
      : (chinese
        ? '当前正在使用本机 Python 运行脚本与办公文档任务。'
        : 'Using your local Python environment for scripts and office documents.')
  } else if (py.kind === 'local') {
    const extManagedNote = a.localExternallyManaged === true
      ? (chinese
        ? '当前本机 Python 受系统或包管理器（如 Homebrew）托管，不支持直接全局 pip install，建议在虚拟环境中安装所需依赖。'
        : 'This local Python is externally managed (e.g. Homebrew or OS package manager, PEP 668) and blocks global pip install. Install the required packages in a virtual environment.')
      : ''
    heroTone = 'warn'
    heroTitle = chinese ? '本机 Python 缺少办公文档处理库' : 'Local Python is missing office document libraries'
    if (canOfferBuiltinForOffice && !sourceLocked) {
      heroSummary = chinese
        ? '本机已检测到 Python，但未安装 Word / Excel / PPT / PDF 与数据分析处理库。点击下方按钮一键启用内置离线运行时，免装包、免配置。'
        : 'Local Python was found without office & data libraries. Switch to the built-in offline runtime in one click — no pip install needed.'
      primaryCta = 'enable-builtin'
      primaryCtaLabel = chinese ? '一键启用内置运行时' : 'Enable Built-in Runtime'
    } else if (canOfferBuiltinForOffice && sourceLocked) {
      heroSummary = chinese
        ? '当前组织策略已锁定，本机 Python 未安装 python-docx / openpyxl / python-pptx / pdfplumber / pandas。请联系 IT 切换为「内置运行时」，或在虚拟环境中补齐对应依赖。'
        : 'Under your locked organisation policy, python-docx / openpyxl / python-pptx / pdfplumber / pandas are missing from your local Python. Contact IT to switch to the built-in runtime or install them in a virtual environment.'
    } else {
      heroSummary = (chinese
        ? '当前本机 Python 未安装 python-docx / openpyxl / python-pptx / pdfplumber / pandas，Agent 处理办公与数据分析任务时可能会失败。'
        : 'python-docx / openpyxl / python-pptx / pdfplumber / pandas are missing from your local Python.')
        + (extManagedNote !== '' ? (chinese ? '' : ' ') + extManagedNote : '')
    }
  } else if (py.kind === 'placeholder') {
    heroTone = 'warn'
    heroTitle = chinese ? '本机未安装可用的 Python' : 'No usable Python found on this computer'
    heroSummary = canUseBuiltinSource && !a.enterpriseActive
      ? (chinese
        ? '无需手动安装 Python 或命令行工具，客户端自带离线 Python 与办公组件，点击即可启用。'
        : 'No need to install Python manually. Enable the built-in offline Python and office libraries below.')
      : (chinese
        ? '当前系统的 python 命令仅指向应用商店引导，无法运行脚本。请联系 IT 提供安装包，或在本机安装 Python 3.10+。'
        : 'The system python command is only a store shortcut and cannot run scripts. Contact IT or install Python 3.10+ locally.')
    if (canUseBuiltinSource && !a.enterpriseActive) {
      primaryCta = 'install-builtin'
      primaryCtaLabel = chinese ? '一键安装内置运行时' : 'Install Built-in Runtime'
    }
  } else if (py.kind === 'unsupported') {
    heroTone = 'neutral'
    heroTitle = chinese ? '当前平台暂不提供内置离线运行时' : 'No built-in runtime for this platform'
    heroSummary = chinese
      ? '请在本机安装 Python 3.10+ 后点击「重新检测」即可使用。'
      : 'Install Python 3.10+ locally and click Re-check.'
  } else if (py.kind === 'missing' && py.enforced === true) {
    heroTone = 'warn'
    heroTitle = chinese ? '等待组织要求的内置运行时就绪' : 'Waiting for required built-in runtime'
    heroSummary = chinese
      ? '企业策略要求使用内置 Python 运行时。可点击下方按钮立即重试安装，或复制诊断信息联系 IT。'
      : 'Organisation policy requires the built-in Python runtime. Retry installation below or copy diagnostics for IT.'
    if (a.hardened !== true) {
      primaryCta = 'repair'
      primaryCtaLabel = chinese ? '立即安装 / 重试' : 'Install / Retry Now'
    }
  } else {
    heroTone = 'neutral'
    heroTitle = a.autoImportDisabled
      ? (chinese ? '内置离线运行时已移除' : 'Built-in runtime has been removed')
      : (chinese ? '尚未准备好 Python 运行环境' : 'Python runtime is not set up yet')
    heroSummary = canUseBuiltinSource && !a.enterpriseActive
      ? (chinese
        ? '点击下方按钮即可一键重新安装客户端自带的离线 Python 3.12 与办公库，无需联网或管理员权限。'
        : 'Click below to install the bundled offline Python 3.12 and office libraries — no internet or admin rights required.')
      : (chinese
        ? '可手动导入官方签名的运行时 .zip 包，或在本机安装 Python 3.10+ 后点击「重新检测」。'
        : 'Import a signed runtime .zip pack or install Python 3.10+ locally and click Re-check.')
    if (canUseBuiltinSource && !a.enterpriseActive) {
      primaryCta = 'install-builtin'
      primaryCtaLabel = chinese ? '一键安装内置运行时' : 'Install Built-in Runtime'
    }
  }

  const unified = a.managedByUnifiedRuntime === true
  const resolvedPrimaryCta: AgentRuntimeUiModel['primaryCta'] = unified && (primaryCta === 'install-builtin' || primaryCta === 'repair')
    ? 'none'
    : primaryCta

  return {
    pythonLabel,
    pythonTone,
    pythonDetail,
    attention,
    progressActive,
    progressPercent,
    progressText,
    officeLabel,
    officeTone,
    versionDetail,
    trustLabel,
    badgeText,
    effectiveSource,
    sourceLocked,
    sourceNote,
    canImport: !unified && a.supportedPlatform && a.hardened !== true,
    showInstallBuiltin: !unified && canUseBuiltinSource && !a.enterpriseActive && !a.installedVersion,
    installBuiltinLabel: a.installedVersion
      ? (chinese ? '重新安装内置运行时' : 'Reinstall built-in runtime')
      : (chinese ? '一键安装内置运行时' : 'Install built-in runtime'),
    showRepair: !unified && a.hardened !== true && (Boolean(a.installedVersion) || a.integrity === 'corrupted'),
    showRemove: !unified && !a.enterpriseActive && Boolean(a.installedVersion) && a.hardened !== true,
    heroTone,
    heroTitle,
    heroSummary,
    primaryCta: resolvedPrimaryCta,
    primaryCtaLabel: resolvedPrimaryCta === 'none' ? '' : primaryCtaLabel,
    friendlyLastError: formatAgentRuntimeError(a.lastError, chinese),
    capabilityItems,
  }
}
