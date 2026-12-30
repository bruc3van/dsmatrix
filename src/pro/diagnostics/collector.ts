import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  statfsSync,
  statSync,
} from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { cpus, freemem, homedir, hostname, release, tmpdir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { readLinuxSandboxFallbackStatus } from './linux-sandbox.ts'
import { runConnectivityProbes, type ConnectivityProbeTarget } from './probes.ts'
import { createRedactor, type Redactor } from './redactor.ts'
import type { DiagnosticsLogHealth, DiagnosticsRecorder } from './ring-buffer.ts'
import { collectSecurityAuditLogs, formatSecurityAuditMarkdownLine } from './security-audit.ts'
import { readTailUtf8Safe } from './tail-read.ts'
import type {
  DiagnosticsCrashSummary,
  DiagnosticsEvent,
  DiagnosticsKnowledgeSpaceSummary,
  DiagnosticsKnowledgeSummary,
  DiagnosticsPerformanceSnapshot,
  DiagnosticsPluginOpItem,
  DiagnosticsPluginOpsSummary,
  DiagnosticsPrivacyLevel,
  DiagnosticsProbeSummary,
  DiagnosticsProcessMetric,
  DiagnosticsSnapshot,
  DiagnosticsSyncRecord,
} from './types.ts'
import { createDeflatedZip, type ZipEntry } from './zip.ts'

export interface CollectDiagnosticsInput {
  readonly privacyLevel: DiagnosticsPrivacyLevel
  readonly includeProbes: boolean
  readonly desktopVersion: string
  readonly dshVersion: string | null
  readonly electronVersion?: string
  readonly chromeVersion?: string
  readonly packaged: boolean
  readonly locale: string
  readonly mode: 'personal' | 'enterprise'
  readonly clientHome: string
  readonly dshHome: string
  readonly dshHomeOverridden: boolean
  readonly managedDir?: string
  readonly userHome?: string
  readonly tmpDir?: string
  readonly osHostname?: string
  readonly enterpriseServerOrigin?: string
  readonly knownUserStrings?: readonly string[]
  readonly hostPid?: number
  readonly hostUrl?: string
  readonly enterpriseDiagnostics?: Record<string, unknown> | null
  readonly agentRuntime?: Record<string, unknown> | null
  readonly permissions?: Record<string, string> | null
  readonly network: {
    readonly proxyMode: string
    readonly proxyUrl?: string
    readonly resolvedSystemProxy?: string
    readonly proxyRestartRequired: boolean
    readonly pluginRegistryMode: string
    readonly pluginRegistryUrl?: string
    readonly pluginRegistryRestartRequired: boolean
    readonly tlsCaConfigured: boolean
    readonly tlsCaSource?: string
  }
  readonly updater: {
    readonly phase: string
    readonly availableVersion?: string
    readonly failure?: string
    readonly error?: string
    readonly mandatory?: boolean
  }
  readonly probeTargets?: readonly ConnectivityProbeTarget[]
  readonly fetchImpl?: typeof fetch
  readonly resolveProxy?: (url: string) => Promise<string | undefined>
  readonly probeTimeoutMs?: number
  readonly getAppMetrics?: () => DiagnosticsProcessMetric[]
  readonly crashLogsDir?: string
  readonly pluginOperationsDir?: string
  readonly recorder: DiagnosticsRecorder
  readonly env?: NodeJS.ProcessEnv
  readonly salt?: string
}

export interface CollectedDiagnosticsBundle {
  readonly snapshot: DiagnosticsSnapshot
  readonly summaryMarkdown: string
  readonly probeSummary: DiagnosticsProbeSummary
  readonly crashLogs: Array<{ readonly name: string; readonly content: string }>
  readonly pluginOpsLog: string | null
  readonly recorderLogContents: Array<{ readonly name: string; readonly content: string }>
  readonly securityAuditLogs: Array<{ readonly name: string; readonly content: string }>
}

const MAX_DIR_SCAN_ENTRIES = 5_000
const MAX_TAIL_BYTES = 64 * 1024
const MAX_CRASH_FILES = 3
const MAX_PLUGIN_OPS = 25
const TRACKED_SUBDIRS = ['knowledge', 'plugins', 'profiles', 'logs'] as const

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

function readTailUtf8(filePath: string, maxBytes = MAX_TAIL_BYTES): string {
  return readTailUtf8Safe(filePath, maxBytes)
}

function isDirWritable(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

const YIELD_EVERY_ENTRIES = 128

async function yieldEventLoop(): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

async function scanDirectoryBytes(
  rootDir: string,
  maxEntries = MAX_DIR_SCAN_ENTRIES,
  skipDir?: string,
): Promise<number> {
  if (!existsSync(rootDir)) return 0
  let total = 0
  let visited = 0
  const stack: string[] = [rootDir]
  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()
    if (current === undefined) break
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (visited >= maxEntries) break
      visited += 1
      if (visited % YIELD_EVERY_ENTRIES === 0) {
        await yieldEventLoop()
      }
      const fullPath = join(current, entry.name)
      if (skipDir !== undefined && fullPath === skipDir) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        try {
          total += (await stat(fullPath)).size
        } catch {
          // Ignore transient files removed during scan.
        }
      }
    }
  }
  return total
}

export async function scanKnowledgeDirBytes(
  kbDir: string,
  maxEntries = MAX_DIR_SCAN_ENTRIES,
): Promise<{ totalBytes: number; objectsBytes: number }> {
  if (!existsSync(kbDir)) return { totalBytes: 0, objectsBytes: 0 }
  const objectsRoot = join(kbDir, '.objects')
  const objectsBytes = await scanDirectoryBytes(objectsRoot, maxEntries)
  const otherBytes = await scanDirectoryBytes(kbDir, maxEntries, objectsRoot)
  return { totalBytes: objectsBytes + otherBytes, objectsBytes }
}

async function readDiskStats(
  dshHome: string,
  precomputedKnowledgeBytes?: number,
): Promise<DiagnosticsPerformanceSnapshot['disk']> {
  let probeDir = dshHome
  while (!existsSync(probeDir)) {
    const parent = dirname(probeDir)
    if (parent === probeDir) break
    probeDir = parent
  }

  let dataDirFreeMb: number | undefined
  let dataDirTotalMb: number | undefined
  try {
    const fsInfo = statfsSync(probeDir)
    dataDirFreeMb = bytesToMb(fsInfo.bavail * fsInfo.bsize)
    dataDirTotalMb = bytesToMb(fsInfo.blocks * fsInfo.bsize)
  } catch {
    dataDirFreeMb = undefined
    dataDirTotalMb = undefined
  }

  const subdirsMb: Record<string, number> = {}
  for (const name of TRACKED_SUBDIRS) {
    if (name === 'knowledge' && precomputedKnowledgeBytes !== undefined) {
      subdirsMb[name] = bytesToMb(precomputedKnowledgeBytes)
      continue
    }
    const dir = join(dshHome, name)
    if (existsSync(dir)) {
      subdirsMb[name] = bytesToMb(await scanDirectoryBytes(dir))
    }
  }

  return {
    ...(dataDirFreeMb !== undefined ? { dataDirFreeMb } : {}),
    ...(dataDirTotalMb !== undefined ? { dataDirTotalMb } : {}),
    dataDirWritable: isDirWritable(probeDir),
    subdirsMb,
  }
}

async function collectKnowledgeSummary(
  dshHome: string,
  redactor: Redactor,
): Promise<{ summary: DiagnosticsKnowledgeSummary; dirTotalBytes?: number }> {
  const kbDir = join(dshHome, 'knowledge')
  const wipePending = existsSync(join(dshHome, '.knowledge-wipe-pending'))
  const dirPresent = existsSync(kbDir)
  if (!dirPresent) {
    return {
      summary: {
        enabled: false,
        wipePending,
        dirPresent: false,
        desiredSpaceCount: 0,
        ledgerSpaceCount: 0,
        totalFiles: 0,
        totalBytes: 0,
        objectsBytes: 0,
        pendingDeleteCount: 0,
        spaces: [],
      },
    }
  }

  let desiredSpaceCount = 0
  try {
    const desiredPath = join(kbDir, '.desired-spaces.json')
    if (existsSync(desiredPath)) {
      const parsed = JSON.parse(readFileSync(desiredPath, 'utf8')) as { spaces?: unknown }
      if (Array.isArray(parsed.spaces)) desiredSpaceCount = parsed.spaces.length
    }
  } catch {
    desiredSpaceCount = 0
  }

  const spaces: DiagnosticsKnowledgeSpaceSummary[] = []
  let totalFiles = 0
  let totalBytes = 0
  let pendingDeleteCount = 0

  try {
    const ledgerPath = join(kbDir, '.ledger.json')
    if (existsSync(ledgerPath)) {
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
        spaces?: Record<string, {
          id?: unknown
          manifestRevision?: unknown
          files?: Record<string, { sizeBytes?: unknown }>
          pendingDeletes?: unknown
        }>
      }
      if (parsed.spaces !== undefined && parsed.spaces !== null && typeof parsed.spaces === 'object') {
        for (const [key, entry] of Object.entries(parsed.spaces)) {
          const rawId = typeof entry.id === 'string' && entry.id !== '' ? entry.id : key
          const filesObj = entry.files !== undefined && entry.files !== null && typeof entry.files === 'object'
            ? Object.values(entry.files)
            : []
          let spaceBytes = 0
          for (const file of filesObj) {
            if (typeof file?.sizeBytes === 'number' && Number.isFinite(file.sizeBytes) && file.sizeBytes >= 0) {
              spaceBytes += file.sizeBytes
            }
          }
          const deletes = Array.isArray(entry.pendingDeletes) ? entry.pendingDeletes.length : 0
          totalFiles += filesObj.length
          totalBytes += spaceBytes
          pendingDeleteCount += deletes
          spaces.push({
            idHash: redactor.hashTag('space', rawId),
            manifestRevision: typeof entry.manifestRevision === 'number' ? entry.manifestRevision : 0,
            fileCount: filesObj.length,
            totalBytes: spaceBytes,
            pendingDeletes: deletes,
          })
        }
      }
    }
  } catch {
    // Keep partial statistics if ledger is corrupt or mid-write.
  }

  const scanned = await scanKnowledgeDirBytes(kbDir)
  return {
    summary: {
      enabled: desiredSpaceCount > 0 || spaces.length > 0,
      wipePending,
      dirPresent: true,
      dirWritable: isDirWritable(kbDir),
      desiredSpaceCount,
      ledgerSpaceCount: spaces.length,
      totalFiles,
      totalBytes,
      objectsBytes: scanned.objectsBytes,
      pendingDeleteCount,
      spaces,
    },
    dirTotalBytes: scanned.totalBytes,
  }
}

function collectDenialsSummary(dshHome: string): Record<string, number> {
  const file = join(dshHome, '.dsmatrix-denials.jsonl')
  if (!existsSync(file)) return {}
  const counts: Record<string, number> = {}
  const text = readTailUtf8(file, 64 * 1024)
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as { tool?: unknown }
      if (typeof parsed.tool === 'string' && parsed.tool !== '') {
        const key = parsed.tool.slice(0, 80)
        counts[key] = (counts[key] ?? 0) + 1
      }
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return counts
}

function collectCrashLogs(
  crashLogsDir: string | undefined,
  redactor: Redactor,
): { summary: DiagnosticsCrashSummary; logs: Array<{ name: string; content: string }> } {
  if (crashLogsDir === undefined || !existsSync(crashLogsDir)) {
    return { summary: { count: 0, files: [] }, logs: [] }
  }
  let matched: Array<{ name: string; fullPath: string; bytes: number; mtimeMs: number; mtimeIso: string }> = []
  try {
    matched = readdirSync(crashLogsDir)
      .filter(name => /^crash-.+\.log$/u.test(name))
      .map(name => {
        const fullPath = join(crashLogsDir, name)
        const info = statSync(fullPath)
        return { name, fullPath, bytes: info.size, mtimeMs: info.mtimeMs, mtimeIso: new Date(info.mtimeMs).toISOString() }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return { summary: { count: 0, files: [] }, logs: [] }
  }

  const recent = matched.slice(0, MAX_CRASH_FILES)
  const logs: Array<{ name: string; content: string }> = []
  let latestSource: string | undefined
  let latestHeadline: string | undefined

  for (let index = 0; index < recent.length; index += 1) {
    const item = recent[index]
    if (item === undefined) continue
    const rawTail = readTailUtf8(item.fullPath, MAX_TAIL_BYTES)
    const redacted = redactor.redactString(rawTail, MAX_TAIL_BYTES)
    logs.push({ name: item.name, content: redacted })
    if (index === 0) {
      const sourceMatch = /^source:\s*(\S+)/mu.exec(redacted)
      if (sourceMatch?.[1] !== undefined) latestSource = sourceMatch[1]
      const errorLine = redacted.split('\n').find(line => /(?:Error|Exception|FATAL)/u.test(line))
      if (errorLine !== undefined) latestHeadline = redactor.redactString(errorLine.trim(), 200)
    }
  }

  return {
    summary: {
      count: matched.length,
      ...(recent[0] !== undefined ? { latestAt: recent[0].mtimeIso } : {}),
      ...(latestSource !== undefined ? { latestSource } : {}),
      ...(latestHeadline !== undefined ? { latestHeadline } : {}),
      files: recent.map(({ name, bytes, mtimeIso }) => ({ name, bytes, mtimeIso })),
    },
    logs,
  }
}

function collectPluginOperations(
  pluginOperationsDir: string | undefined,
  redactor: Redactor,
): { summary: DiagnosticsPluginOpsSummary; jsonl: string | null } {
  if (pluginOperationsDir === undefined || !existsSync(pluginOperationsDir)) {
    return { summary: { count: 0, failedCount: 0, recent: [] }, jsonl: null }
  }
  let candidateFiles: string[] = []
  try {
    candidateFiles = readdirSync(pluginOperationsDir)
      .filter(name => /\.(?:jsonl|log)$/u.test(name))
      .map(name => ({ name, mtimeMs: statSync(join(pluginOperationsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 2)
      .map(item => join(pluginOperationsDir, item.name))
  } catch {
    return { summary: { count: 0, failedCount: 0, recent: [] }, jsonl: null }
  }

  const parsedItems: DiagnosticsPluginOpItem[] = []
  for (const filePath of candidateFiles) {
    const tail = readTailUtf8(filePath, MAX_TAIL_BYTES)
    for (const line of tail.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const record = JSON.parse(trimmed) as Record<string, unknown>
        const at = typeof record.at === 'string' ? record.at : typeof record.time === 'string' ? record.time : undefined
        const action = typeof record.action === 'string' ? record.action : typeof record.operation === 'string' ? record.operation : undefined
        const target = typeof record.target === 'string'
          ? redactor.redactString(record.target, 120)
          : typeof record.name === 'string'
            ? redactor.redactString(record.name, 120)
            : typeof record.spec === 'string'
              ? redactor.redactString(record.spec, 120)
              : undefined
        const ok = typeof record.ok === 'boolean'
          ? record.ok
          : typeof record.status === 'string'
            ? record.status === 'ok' || record.status === 'succeeded' || record.status === 'success'
            : undefined
        const durationMs = typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
          ? Math.round(record.durationMs)
          : undefined
        const errorCode = typeof record.errorCode === 'string'
          ? redactor.redactString(record.errorCode, 80)
          : typeof record.code === 'string'
            ? redactor.redactString(record.code, 80)
            : undefined
        parsedItems.push({
          ...(at !== undefined ? { at } : {}),
          ...(action !== undefined ? { action: action.slice(0, 40) } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(ok !== undefined ? { ok } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
        })
      } catch {
        // Ignore unparseable history lines.
      }
    }
  }

  const recent = parsedItems.slice(-MAX_PLUGIN_OPS)
  const failedCount = recent.filter(item => item.ok === false).length
  const jsonl = recent.length > 0 ? `${recent.map(item => JSON.stringify(item)).join('\n')}\n` : null
  return {
    summary: { count: recent.length, failedCount, recent },
    jsonl,
  }
}

function sanitizeEnterpriseDiagnostics(
  raw: Record<string, unknown> | null | undefined,
  privacyLevel: DiagnosticsPrivacyLevel,
  redactor: Redactor,
): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null
  const out: Record<string, unknown> = {}
  const copyKeys = ['mode', 'revision', 'receivedAt', 'lastCheckedAt', 'offline', 'signed', 'credentialProtection', 'personalAllowed', 'joinable', 'joined']
  for (const key of copyKeys) {
    if (raw[key] !== undefined) out[key] = raw[key]
  }
  if (typeof raw.organization === 'string') {
    out.organization = privacyLevel === 'enterprise-it' ? redactor.redactString(raw.organization, 120) : '<ORG>'
  }
  if (typeof raw.user === 'string') {
    out.user = redactor.hashTag('user', raw.user)
  }
  if (typeof raw.deviceId === 'string') {
    out.deviceId = privacyLevel === 'enterprise-it' ? raw.deviceId.slice(0, 12) : redactor.hashTag('device', raw.deviceId)
  }
  if (typeof raw.server === 'string') {
    out.server = redactor.redactUrlHost(raw.server)
  }
  if (typeof raw.managedDir === 'string') {
    out.managedDir = redactor.redactString(raw.managedDir)
  }
  if (typeof raw.dshHome === 'string') {
    out.dshHome = redactor.redactString(raw.dshHome)
  }
  if (Array.isArray(raw.problems)) {
    out.problems = raw.problems.slice(0, 50).map(p => redactor.redactString(String(p), 500))
  }
  if (raw.tlsCa !== undefined) out.tlsCa = redactor.redactRecord(raw.tlsCa)
  if (raw.knowledge !== undefined) out.knowledge = redactor.redactRecord(raw.knowledge)
  if (raw.policy !== undefined) out.policy = redactor.redactRecord(raw.policy)
  if (raw.updates !== undefined) out.updates = redactor.redactRecord(raw.updates)
  if (raw.document !== undefined) out.document = redactor.redactRecord(raw.document)
  return out
}

function summarizeProbes(probes: DiagnosticsSnapshot['network']['probes']): DiagnosticsProbeSummary {
  let ok = 0
  let failed = 0
  let skipped = 0
  for (const probe of probes) {
    if (probe.skipped === true) skipped += 1
    else if (probe.ok) ok += 1
    else failed += 1
  }
  return { total: probes.length, ok, failed, skipped }
}

function evaluateHealth(
  enterprise: Record<string, unknown> | null,
  probes: DiagnosticsSnapshot['network']['probes'],
  crashes: DiagnosticsCrashSummary,
  disk: DiagnosticsPerformanceSnapshot['disk'],
  updaterPhase: string,
  knowledge: DiagnosticsKnowledgeSummary,
  logHealth: DiagnosticsLogHealth,
  chinese: boolean,
): DiagnosticsSnapshot['health'] {
  const highlights: string[] = []
  let level: 'ok' | 'warn' | 'error' = 'ok'
  const escalate = (next: 'warn' | 'error', msg: string): void => {
    if (next === 'error' || level === 'ok') level = next
    highlights.push(msg)
  }

  if (enterprise !== null) {
    if (enterprise.offline === true) {
      escalate('warn', chinese ? '企业配置处于离线状态' : 'Organisation config is offline')
    }
    const problems = Array.isArray(enterprise.problems) ? enterprise.problems : []
    if (problems.length > 0) {
      escalate('error', chinese
        ? `企业同步存在 ${String(problems.length)} 项异常`
        : `Organisation sync has ${String(problems.length)} problem(s)`)
    }
  }
  const failedProbes = probes.filter(p => !p.skipped && !p.ok)
  if (failedProbes.length > 0) {
    const detail = failedProbes.map(p => `${p.target}(${p.errorCode ?? String(p.httpStatus ?? 'err')})`).join(', ')
    escalate('error', chinese ? `网络探测失败: ${detail}` : `Connectivity probes failed: ${detail}`)
  }
  if (!disk.dataDirWritable) {
    escalate('error', chinese ? '数据目录不可写' : 'Data directory is not writable')
  }
  if (disk.dataDirFreeMb !== undefined && disk.dataDirFreeMb < 512) {
    escalate('warn', chinese
      ? `数据目录所在磁盘可用空间偏低 (${String(disk.dataDirFreeMb)} MB)`
      : `Low free disk space for data directory (${String(disk.dataDirFreeMb)} MB)`)
  }
  if (updaterPhase === 'error') {
    escalate('warn', chinese ? '客户端更新检查或安装异常' : 'Client update check or install failed')
  }
  if (crashes.count > 0) {
    escalate('warn', chinese
      ? `检测到 ${String(crashes.count)} 份历史崩溃报告`
      : `Found ${String(crashes.count)} historical crash report(s)`)
  }
  if (knowledge.pendingDeleteCount > 0) {
    escalate('warn', chinese
      ? `知识库存在 ${String(knowledge.pendingDeleteCount)} 个待删除文件`
      : `Knowledge base has ${String(knowledge.pendingDeleteCount)} pending deletion(s)`)
  }
  if (knowledge.dirPresent && knowledge.dirWritable === false) {
    escalate('error', chinese ? '知识库目录不可写' : 'Knowledge base directory is not writable')
  }
  if (logHealth.lastWriteError !== undefined) {
    escalate('warn', chinese
      ? `诊断日志写入失败（待重试 ${String(logHealth.pendingLines)} 条）`
      : `Diagnostics log write failed (${String(logHealth.pendingLines)} line(s) pending retry)`)
  }
  if (logHealth.droppedLines > 0) {
    escalate('warn', chinese
      ? `诊断日志队列溢出，已丢弃 ${String(logHealth.droppedLines)} 条`
      : `Diagnostics log queue overflowed; dropped ${String(logHealth.droppedLines)} line(s)`)
  }

  return { overall: level, highlights }
}

function readRecorderLogs(
  recorder: DiagnosticsRecorder,
  redactor: Redactor,
  stripRequestId: boolean,
): Array<{ name: string; content: string }> {
  const paths = recorder.getLogFilePaths()
  return paths.map((filePath, idx) => {
    const raw = readTailUtf8(filePath, 192 * 1024)
    const redactedLines = raw
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (stripRequestId && parsed !== null && typeof parsed === 'object') {
            Reflect.deleteProperty(parsed, 'requestId')
          }
          return JSON.stringify(redactor.redactRecord(parsed, 4))
        } catch {
          return redactor.redactString(line, 1_500)
        }
      })
      .join('\n')
    const name = idx < paths.length - 1 ? 'diagnostics.prev.jsonl' : 'diagnostics.jsonl'
    return { name, content: redactedLines === '' ? '' : `${redactedLines}\n` }
  }).filter(item => item.content !== '')
}

export async function collectDiagnostics(input: CollectDiagnosticsInput): Promise<CollectedDiagnosticsBundle> {
  const env = input.env ?? process.env
  const userHome = input.userHome ?? homedir()
  const tmpDir = input.tmpDir ?? tmpdir()
  const osHost = input.osHostname ?? hostname()
  const chinese = input.locale.toLowerCase().startsWith('zh')
  const includeRequestId = input.privacyLevel === 'enterprise-it'
  const redactor = createRedactor({
    privacyLevel: input.privacyLevel,
    chinese,
    userHome,
    clientHome: input.clientHome,
    dshHome: input.dshHome,
    managedDir: input.managedDir,
    tmpDir,
    hostname: osHost,
    enterpriseServerOrigin: input.enterpriseServerOrigin,
    knownUserStrings: input.knownUserStrings,
    salt: input.salt,
  })

  const rawEnvHttpProxy = env.HTTP_PROXY ?? env.http_proxy
  const rawEnvHttpsProxy = env.HTTPS_PROXY ?? env.https_proxy
  const envFlags = {
    ...(rawEnvHttpProxy !== undefined && rawEnvHttpProxy.trim() !== '' ? { httpProxy: redactor.redactUrlHost(rawEnvHttpProxy) } : {}),
    ...(rawEnvHttpsProxy !== undefined && rawEnvHttpsProxy.trim() !== '' ? { httpsProxy: redactor.redactUrlHost(rawEnvHttpsProxy) } : {}),
    noProxySet: Boolean((env.NO_PROXY ?? env.no_proxy)?.trim()),
    nodeExtraCaCertsSet: Boolean(env.NODE_EXTRA_CA_CERTS?.trim()),
    dshHomeSet: Boolean(env.DSH_HOME?.trim()),
  }

  const probes = input.includeProbes && (input.probeTargets?.length ?? 0) > 0
    ? await runConnectivityProbes({
      targets: input.probeTargets ?? [],
      fetchImpl: input.fetchImpl,
      resolveProxy: input.resolveProxy,
      timeoutMs: input.probeTimeoutMs,
      includeRequestId,
      redactor,
    })
    : []

  const enterprise = sanitizeEnterpriseDiagnostics(input.enterpriseDiagnostics, input.privacyLevel, redactor)
  const { summary: knowledge, dirTotalBytes: knowledgeDirTotalBytes } = await collectKnowledgeSummary(input.dshHome, redactor)
  const denialsSummary = collectDenialsSummary(input.dshHome)
  const { summary: securityAudit, logs: securityAuditLogs } = collectSecurityAuditLogs(input.clientHome, redactor)
  const { summary: crashes, logs: crashLogs } = collectCrashLogs(input.crashLogsDir, redactor)
  const { summary: pluginOperations, jsonl: pluginOpsLog } = collectPluginOperations(input.pluginOperationsDir, redactor)
  await input.recorder.flush()
  const recorderLogContents = readRecorderLogs(input.recorder, redactor, !includeRequestId)

  const mem = process.memoryUsage()
  const rawProcesses = input.getAppMetrics?.() ?? []
  const processes: DiagnosticsProcessMetric[] = rawProcesses.map(proc => ({
    type: proc.type,
    pid: proc.pid,
    ...(input.hostPid !== undefined && proc.pid === input.hostPid ? { isHostChild: true } : {}),
    ...(proc.workingSetKb !== undefined ? { workingSetKb: Math.round(proc.workingSetKb) } : {}),
    ...(proc.privateKb !== undefined ? { privateKb: Math.round(proc.privateKb) } : {}),
    ...(proc.cpuPercent !== undefined ? { cpuPercent: Math.round(proc.cpuPercent * 100) / 100 } : {}),
    ...(proc.creationTimeMs !== undefined ? { creationTimeMs: Math.round(proc.creationTimeMs) } : {}),
  }))

  const eventLoopDelayMs = input.recorder.getEventLoopDelayMs()
  const hostUptimeSeconds = input.recorder.getHostUptimeSeconds()
  const performance: DiagnosticsPerformanceSnapshot = {
    collectedAt: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    ...(hostUptimeSeconds !== undefined ? { hostUptimeSeconds } : {}),
    ...(eventLoopDelayMs !== undefined ? { eventLoopDelayMs } : {}),
    mainProcessMemoryMb: {
      rss: bytesToMb(mem.rss),
      heapUsed: bytesToMb(mem.heapUsed),
      heapTotal: bytesToMb(mem.heapTotal),
      external: bytesToMb(mem.external),
    },
    osMemoryMb: {
      total: bytesToMb(totalmem()),
      free: bytesToMb(freemem()),
    },
    cpuCount: cpus().length,
    processes,
    slowOperations: input.recorder.getSlowOperations(),
    disk: await readDiskStats(input.dshHome, knowledgeDirTotalBytes),
  }

  const recentEvents: DiagnosticsEvent[] = input.recorder.getEvents().map(ev => {
    const base: DiagnosticsEvent = {
      at: ev.at,
      seq: ev.seq,
      category: ev.category,
      level: ev.level,
      code: ev.code,
      message: redactor.redactString(ev.message, 500),
      ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
      ...(ev.httpStatus !== undefined ? { httpStatus: ev.httpStatus } : {}),
      ...(includeRequestId && ev.requestId !== undefined ? { requestId: ev.requestId } : {}),
      ...(ev.meta !== undefined ? { meta: redactor.redactRecord(ev.meta, 2) as DiagnosticsEvent['meta'] } : {}),
    }
    return base
  })

  const syncHistory: DiagnosticsSyncRecord[] = input.recorder.getSyncRecords().map(item => {
    const base: DiagnosticsSyncRecord = {
      at: item.at,
      trigger: item.trigger,
      outcome: item.outcome,
      durationMs: item.durationMs,
      ...(item.revision !== undefined ? { revision: item.revision } : {}),
      ...(item.httpStatus !== undefined ? { httpStatus: item.httpStatus } : {}),
      ...(item.errorCode !== undefined ? { errorCode: redactor.redactString(item.errorCode, 120) } : {}),
      ...(includeRequestId && item.requestId !== undefined ? { requestId: item.requestId } : {}),
      ...(item.problemCount !== undefined ? { problemCount: item.problemCount } : {}),
    }
    return base
  })

  const agentRuntime = input.agentRuntime !== null && input.agentRuntime !== undefined
    ? redactor.redactRecord(input.agentRuntime, 6) as Record<string, unknown>
    : null

  const permissions = input.permissions !== null && input.permissions !== undefined
    ? redactor.redactRecord(input.permissions, 2) as Record<string, string>
    : null

  const network: DiagnosticsSnapshot['network'] = {
    proxyMode: input.network.proxyMode,
    ...(input.network.proxyUrl !== undefined && input.network.proxyUrl !== '' ? { proxyUrl: redactor.redactUrlHost(input.network.proxyUrl) } : {}),
    ...(input.network.resolvedSystemProxy !== undefined && input.network.resolvedSystemProxy !== '' ? { resolvedSystemProxy: redactor.redactString(input.network.resolvedSystemProxy, 120) } : {}),
    proxyRestartRequired: input.network.proxyRestartRequired,
    pluginRegistryMode: input.network.pluginRegistryMode,
    ...(input.network.pluginRegistryUrl !== undefined && input.network.pluginRegistryUrl !== '' ? { pluginRegistryUrl: redactor.redactUrlHost(input.network.pluginRegistryUrl) } : {}),
    pluginRegistryRestartRequired: input.network.pluginRegistryRestartRequired,
    tlsCa: {
      configured: input.network.tlsCaConfigured,
      ...(input.network.tlsCaSource !== undefined ? { source: input.network.tlsCaSource } : {}),
    },
    updater: {
      phase: input.updater.phase,
      ...(input.updater.availableVersion !== undefined ? { availableVersion: input.updater.availableVersion } : {}),
      ...(input.updater.failure !== undefined ? { failure: input.updater.failure } : {}),
      ...(input.updater.error !== undefined ? { error: redactor.redactString(input.updater.error, 300) } : {}),
      ...(input.updater.mandatory !== undefined ? { mandatory: input.updater.mandatory } : {}),
    },
    probesIncluded: input.includeProbes,
    probes,
  }

  const lastHostExit = input.recorder.getLastHostExit()
  const linuxSandboxFallback = readLinuxSandboxFallbackStatus(env)
  const environment: DiagnosticsSnapshot['environment'] = {
    desktopVersion: input.desktopVersion,
    dshVersion: input.dshVersion,
    ...(input.electronVersion !== undefined ? { electronVersion: input.electronVersion } : {}),
    ...(input.chromeVersion !== undefined ? { chromeVersion: input.chromeVersion } : {}),
    nodeVersion: process.versions.node,
    platform: process.platform,
    osRelease: release(),
    osArch: process.arch,
    packaged: input.packaged,
    locale: input.locale,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    mode: input.mode,
    dshHomeOverridden: input.dshHomeOverridden,
    ...(linuxSandboxFallback !== undefined ? { linuxSandboxFallback } : {}),
    envFlags,
    lifecycle: {
      startedAt: input.recorder.startedAtIso,
      hostSpawnCount: input.recorder.getHostSpawnCount(),
      ...(input.hostPid !== undefined ? { hostPid: input.hostPid } : {}),
      ...(lastHostExit !== undefined ? { lastHostExit } : {}),
      milestonesMs: input.recorder.getMilestones(),
    },
  }

  const health = evaluateHealth(enterprise, probes, crashes, performance.disk, network.updater.phase, knowledge, input.recorder.getLogHealth(), chinese)
  if (linuxSandboxFallback === 'appimage-userns') {
    health.highlights.push(chinese
      ? 'Linux AppImage 检测到内核启用了 apparmor_restrict_unprivileged_userns=1，已回退 --no-sandbox 启动图形界面（Agent bwrap/landlock 沙箱不受影响；管理员可在 /etc/apparmor.d/dsmatrix-appimage 配置宿主机 AppArmor 豁免规则并运行 apparmor_parser -r 加载生效）'
      : 'Linux AppImage detected kernel.apparmor_restrict_unprivileged_userns=1 and launched UI with --no-sandbox fallback (Agent bwrap/landlock sandboxes are unaffected; admins may configure /etc/apparmor.d/dsmatrix-appimage and load it via apparmor_parser -r)')
  }
  const lastRequestId = includeRequestId ? input.recorder.getLastRequestId() : undefined
  const snapshot: DiagnosticsSnapshot = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    privacyLevel: input.privacyLevel,
    health,
    environment,
    network,
    enterprise,
    syncHistory,
    knowledge,
    agentRuntime,
    denialsSummary,
    securityAudit,
    permissions,
    performance,
    crashes,
    pluginOperations,
    recentEvents,
    ...(lastRequestId !== undefined ? { lastRequestId } : {}),
    redaction: redactor.report(),
  }

  return {
    snapshot,
    summaryMarkdown: renderDiagnosticsSummaryMarkdown(snapshot, chinese),
    probeSummary: summarizeProbes(probes),
    crashLogs,
    pluginOpsLog,
    recorderLogContents,
    securityAuditLogs,
  }
}

export function renderDiagnosticsSummaryMarkdown(snapshot: DiagnosticsSnapshot, chineseOverride?: boolean): string {
  const chinese = chineseOverride ?? snapshot.environment.locale.toLowerCase().startsWith('zh')
  const zh = (zhText: string, enText: string): string => (chinese ? zhText : enText)
  const sep = chinese ? '；' : '; '
  const lines: string[] = []
  const env = snapshot.environment
  const net = snapshot.network
  const perf = snapshot.performance

  lines.push(`# ${zh('DSMatrix 诊断摘要', 'DSMatrix Diagnostics Summary')} (${snapshot.privacyLevel})`)
  lines.push(`- ${zh('生成时间', 'Generated')}: ${snapshot.generatedAt} | ${zh('状态', 'Health')}: ${snapshot.health.overall}`)
  if (snapshot.health.highlights.length > 0) {
    lines.push(`- ${zh('异常摘要', 'Highlights')}: ${snapshot.health.highlights.join(sep)}`)
  }
  lines.push('')

  lines.push(`## ${zh('环境与生命周期', 'Environment & Lifecycle')}`)
  lines.push(`- ${zh('版本', 'Versions')}: DSMatrix ${env.desktopVersion} | DSH ${env.dshVersion ?? 'unknown'} | Electron ${env.electronVersion ?? '-'} | Node ${env.nodeVersion}`)
  lines.push(`- ${zh('系统', 'System')}: ${env.platform} ${env.osRelease} (${env.osArch}) | ${zh('打包', 'Packaged')}: ${String(env.packaged)} | ${zh('语言/时区', 'Locale/TZ')}: ${env.locale} / ${env.timezone}`)
  lines.push(`- ${zh('模式', 'Mode')}: ${env.mode} | ${zh('DSH_HOME 覆盖', 'DSH_HOME override')}: ${String(env.dshHomeOverridden)} | ${zh('Host 启动次数', 'Host spawns')}: ${String(env.lifecycle.hostSpawnCount)}`)
  const milestones = Object.entries(env.lifecycle.milestonesMs)
  if (milestones.length > 0) {
    lines.push(`- ${zh('启动耗时', 'Startup milestones')}: ${milestones.map(([k, v]) => `${k}=${String(v)}ms`).join(', ')}`)
  }
  if (env.lifecycle.lastHostExit !== undefined) {
    lines.push(`- ${zh('最近 Host 退出', 'Last host exit')}: ${env.lifecycle.lastHostExit.at} code=${String(env.lifecycle.lastHostExit.code ?? 'null')} signal=${String(env.lifecycle.lastHostExit.signal ?? 'null')}`)
  }
  lines.push('')

  lines.push(`## ${zh('网络与探测', 'Network & Connectivity')}`)
  lines.push(`- ${zh('代理', 'Proxy')}: mode=${net.proxyMode} url=${net.proxyUrl ?? '-'} sys=${net.resolvedSystemProxy ?? '-'} restartRequired=${String(net.proxyRestartRequired)}`)
  lines.push(`- ${zh('插件源', 'Registry')}: mode=${net.pluginRegistryMode} url=${net.pluginRegistryUrl ?? '-'} restartRequired=${String(net.pluginRegistryRestartRequired)}`)
  lines.push(`- TLS CA: configured=${String(net.tlsCa.configured)} source=${net.tlsCa.source ?? '-'} | ${zh('更新', 'Updater')}: phase=${net.updater.phase}${net.updater.failure ? ` failure=${net.updater.failure}` : ''}`)
  if (net.probes.length > 0) {
    const showReqCol = snapshot.privacyLevel === 'enterprise-it'
    lines.push(showReqCol
      ? `| ${zh('目标', 'Target')} | ${zh('状态', 'Status')} | ${zh('HTTP/错误码', 'HTTP/Error')} | ${zh('延迟', 'Latency')} | ${zh('代理', 'Proxy')} | Request-Id |`
      : `| ${zh('目标', 'Target')} | ${zh('状态', 'Status')} | ${zh('HTTP/错误码', 'HTTP/Error')} | ${zh('延迟', 'Latency')} | ${zh('代理', 'Proxy')} |`)
    lines.push(showReqCol ? '| :--- | :--- | :--- | :--- | :--- | :--- |' : '| :--- | :--- | :--- | :--- | :--- |')
    for (const p of net.probes) {
      const state = p.skipped ? `SKIP(${p.reason ?? '-'})` : p.ok ? 'OK' : 'FAIL'
      const code = p.httpStatus !== undefined ? String(p.httpStatus) : (p.errorCode ?? '-')
      const dnsPart = p.dnsErrorCode !== undefined
        ? `dns err:${p.dnsErrorCode} / `
        : p.dnsMs !== undefined
          ? `dns ${String(p.dnsMs)}ms / `
          : ''
      const latency = `${dnsPart}${dnsPart !== '' ? 'total ' : ''}${String(p.totalMs)}ms`
      lines.push(showReqCol
        ? `| ${p.target} | ${state} | ${code} | ${latency} | ${p.proxyResolved ?? '-'} | ${p.requestId ?? '-'} |`
        : `| ${p.target} | ${state} | ${code} | ${latency} | ${p.proxyResolved ?? '-'} |`)
    }
  } else {
    lines.push(`- ${zh('连通性探测: 未执行', 'Connectivity probes: skipped')}`)
  }
  lines.push('')

  lines.push(`## ${zh('同步与知识库', 'Sync & Knowledge Base')}`)
  if (snapshot.enterprise !== null) {
    const ent = snapshot.enterprise
    lines.push(`- ${zh('企业配置', 'Organisation')}: mode=${String(ent.mode ?? '-')} rev=${String(ent.revision ?? '-')} offline=${String(ent.offline ?? false)} cred=${String(ent.credentialProtection ?? '-')}`)
    if (ent.server !== undefined) lines.push(`- ${zh('服务端', 'Server')}: ${String(ent.server)} | ${zh('设备', 'Device')}: ${String(ent.deviceId ?? '-')}`)
    const problems = Array.isArray(ent.problems) ? ent.problems : []
    if (problems.length > 0) {
      lines.push(`- ${zh(`当前问题 (${String(problems.length)})`, `Current problems (${String(problems.length)})`)}:`)
      for (const prob of problems.slice(0, 8)) {
        lines.push(`  - ${String(prob)}`)
      }
    }
  } else {
    lines.push(`- ${zh('企业配置: 未启用（个人模式）', 'Organisation: disabled (personal mode)')}`)
  }
  if (snapshot.syncHistory.length > 0) {
    const shown = Math.min(snapshot.syncHistory.length, 5)
    lines.push(`- ${zh(`最近同步 (${String(shown)} 条)`, `Recent sync (${String(shown)})`)}:`)
    for (const rec of snapshot.syncHistory.slice(-5)) {
      lines.push(`  - ${rec.at} [${rec.trigger}] ${rec.outcome} rev=${String(rec.revision ?? '-')} ${String(rec.durationMs)}ms${rec.httpStatus ? ` http=${String(rec.httpStatus)}` : ''}${rec.errorCode ? ` err=${rec.errorCode}` : ''}${rec.requestId ? ` req=${rec.requestId}` : ''}`)
    }
  }
  const kb = snapshot.knowledge
  lines.push(`- ${zh('知识库', 'Knowledge')}: enabled=${String(kb.enabled)} spaces=${String(kb.desiredSpaceCount)}/${String(kb.ledgerSpaceCount)} files=${String(kb.totalFiles)} objects=${String(bytesToMb(kb.objectsBytes))}MB pendingDeletes=${String(kb.pendingDeleteCount)} writable=${String(kb.dirWritable ?? '-')}`)
  lines.push('')

  lines.push(`## ${zh('性能与磁盘', 'Performance & Disk')}`)
  lines.push(`- ${zh('进程内存', 'Memory')}: RSS ${String(perf.mainProcessMemoryMb.rss)}MB | Heap ${String(perf.mainProcessMemoryMb.heapUsed)}/${String(perf.mainProcessMemoryMb.heapTotal)}MB | ${zh('OS 空闲', 'OS Free')} ${String(perf.osMemoryMb.free)}/${String(perf.osMemoryMb.total)}MB | CPU ${String(perf.cpuCount)}${zh('核', ' cores')}`)
  if (perf.eventLoopDelayMs !== undefined) {
    lines.push(`- ${zh('事件循环延迟', 'Event loop delay')}: p50=${String(perf.eventLoopDelayMs.p50)}ms p95=${String(perf.eventLoopDelayMs.p95)}ms max=${String(perf.eventLoopDelayMs.max)}ms`)
  }
  lines.push(`- ${zh('磁盘', 'Disk')}: ${zh('可写', 'writable')}=${String(perf.disk.dataDirWritable)} ${zh('可用', 'free')}=${String(perf.disk.dataDirFreeMb ?? '-')}MB/${String(perf.disk.dataDirTotalMb ?? '-')}MB | ${zh('子目录', 'subdirs')}: ${Object.entries(perf.disk.subdirsMb).map(([k, v]) => `${k}=${String(v)}MB`).join(', ') || '-'}`)
  if (perf.processes.length > 0) {
    const topProcs = [...perf.processes]
      .sort((a, b) => (b.workingSetKb ?? 0) - (a.workingSetKb ?? 0))
      .slice(0, 4)
      .map(p => `${p.type}${p.isHostChild ? '(host)' : ''}:${String(Math.round((p.workingSetKb ?? 0) / 1024))}MB`)
      .join(', ')
    lines.push(`- ${zh('进程数', 'Processes')}: ${String(perf.processes.length)} | Top WS: ${topProcs}`)
  }
  if (perf.slowOperations.length > 0) {
    lines.push(`- ${zh('慢操作', 'Slow operations')}: ${perf.slowOperations.slice(0, 5).map(op => `${op.name}=${String(op.durationMs)}ms`).join(', ')}`)
  }
  lines.push('')

  lines.push(`## ${zh('运行时与异常记录', 'Runtime & Errors')}`)
  if (snapshot.agentRuntime !== null) {
    const rt = snapshot.agentRuntime
    const python = (rt.python !== null && typeof rt.python === 'object') ? (rt.python as Record<string, unknown>) : {}
    lines.push(`- ${zh('Agent 运行时', 'Agent runtime')}: python=${String(python.kind ?? '-')} version=${String(python.version ?? '-')} office=${String(rt.officeLibraries ?? '-')} restartRequired=${String(rt.restartRequired ?? false)}`)
  }
  lines.push(`- ${zh('崩溃报告', 'Crash reports')}: ${String(snapshot.crashes.count)}${snapshot.crashes.latestAt ? ` (${zh('最新', 'latest')} ${snapshot.crashes.latestAt} ${snapshot.crashes.latestSource ?? ''})` : ''}`)
  if (snapshot.crashes.latestHeadline !== undefined) {
    lines.push(`  - ${zh('最新错误', 'Latest error')}: ${snapshot.crashes.latestHeadline}`)
  }
  lines.push(`- ${zh('插件操作历史', 'Plugin operations')}: ${String(snapshot.pluginOperations.count)} (${zh('失败', 'failed')} ${String(snapshot.pluginOperations.failedCount)})`)
  const secAuditLine = formatSecurityAuditMarkdownLine(snapshot.securityAudit, zh)
  if (secAuditLine !== undefined) lines.push(secAuditLine)
  const eventsTail = snapshot.recentEvents.slice(-15)
  if (eventsTail.length > 0) {
    lines.push(`- ${zh('最近事件', 'Recent events')}:`)
    for (const ev of eventsTail) {
      lines.push(`  - [${ev.at}] ${ev.level.toUpperCase()} ${ev.category}/${ev.code}: ${ev.message}${ev.durationMs !== undefined ? ` (${String(ev.durationMs)}ms)` : ''}${ev.requestId ? ` req=${ev.requestId}` : ''}`)
    }
  }
  lines.push('')

  const red = snapshot.redaction
  lines.push(`## ${zh('隐私脱敏说明', 'Redaction Summary')}`)
  lines.push(`- ${zh('档位', 'Level')}: ${red.privacyLevel} | ${zh('自动脱敏', 'Redactions')}: ${String(red.totalRedactions)} (secret=${String(red.counts.secret)}, path=${String(red.counts.path)}, identity=${String(red.counts.identity)}, privateHost=${String(red.counts.privateHost)}, urlParam=${String(red.counts.urlParam)}, truncated=${String(red.counts.truncated)})`)
  lines.push(`- ${zh('已排除', 'Excluded')}: ${red.excludedDataNotice.join(sep)}`)

  return `${lines.join('\n')}\n`
}

export function buildDiagnosticsZipBundle(bundle: CollectedDiagnosticsBundle, maxTotalBytes = 5 * 1024 * 1024): Buffer {
  const entries: ZipEntry[] = [
    { name: 'summary.md', data: bundle.summaryMarkdown },
    { name: 'snapshot.json', data: `${JSON.stringify(bundle.snapshot, null, 2)}\n` },
    {
      name: 'timeline.jsonl',
      data: bundle.snapshot.recentEvents.length > 0
        ? `${bundle.snapshot.recentEvents.map(ev => JSON.stringify(ev)).join('\n')}\n`
        : '',
    },
    { name: 'connectivity.json', data: `${JSON.stringify(bundle.snapshot.network, null, 2)}\n` },
    { name: 'redaction-report.json', data: `${JSON.stringify(bundle.snapshot.redaction, null, 2)}\n` },
  ]
  for (const log of bundle.recorderLogContents) {
    entries.push({ name: `logs/${log.name}`, data: log.content })
  }
  if (bundle.pluginOpsLog !== null) {
    entries.push({ name: 'logs/plugin-operations.jsonl', data: bundle.pluginOpsLog })
  }
  for (const crash of bundle.crashLogs) {
    entries.push({ name: `logs/${crash.name}`, data: crash.content })
  }
  for (const secLog of bundle.securityAuditLogs) {
    entries.push({ name: `logs/security-audit/${secLog.name}`, data: secLog.content })
  }
  return createDeflatedZip(entries, { maxTotalBytes })
}
