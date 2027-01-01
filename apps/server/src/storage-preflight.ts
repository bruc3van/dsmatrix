/**
 * Startup filesystem permission preflight for persistent server data directories.
 * Surfaces actionable `chown -R -P -h 10001:10001` remediation logs when upgrading
 * legacy `<= 2.3.0-rc.7` volumes (UID `100:101`) without an init reconciler.
 * @module @dsmatrix/server/storage-preflight
 */

import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ServerConfig } from './config.ts'

export interface StoragePreflightIssue {
  readonly path: string
  readonly code: string
  readonly message: string
  readonly uid?: number
  readonly gid?: number
  readonly mode?: string
}

export function collectPersistentStorageDirs(config: ServerConfig): string[] {
  const dirs = new Set<string>()
  const add = (dir: string | undefined): void => {
    if (dir === undefined || dir.trim() === '') return
    dirs.add(resolve(dir))
  }
  add(config.knowledgeDir)
  add(join(config.knowledgeDir, config.tenant.id))
  add(config.runtimePacksDir)
  add(config.clientReleasesDir)
  add(config.artifactsDir)
  if (config.databaseUrl.startsWith('sqlite:')) {
    const rawPath = config.databaseUrl.slice('sqlite:'.length)
    if (rawPath !== '' && rawPath !== ':memory:') {
      add(dirname(rawPath))
    }
  }
  return [...dirs]
}

function readStatMeta(targetPath: string): { uid?: number; gid?: number; mode?: string } {
  try {
    const st = statSync(targetPath)
    return {
      uid: st.uid,
      gid: st.gid,
      mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
    }
  } catch (_statErr) {
    // Directory may not be stat-able when an ancestor lacks execute permission.
    return {}
  }
}

function findNearestExistingAncestor(targetPath: string): string | undefined {
  let current = resolve(targetPath)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return current
}

function probeDirectory(dirPath: string, verifyList: boolean): StoragePreflightIssue | undefined {
  try {
    accessSync(dirPath, constants.R_OK | constants.W_OK | constants.X_OK)
    if (verifyList) {
      readdirSync(dirPath)
    }
    return undefined
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException | null
    const code = typeof nodeErr?.code === 'string' && nodeErr.code !== '' ? nodeErr.code : 'EACCES'
    const message = err instanceof Error ? err.message : String(err)
    return {
      path: dirPath,
      code,
      message,
      ...readStatMeta(dirPath),
    }
  }
}

const MAX_PROBE_DEPTH = 3
const MAX_PROBED_DIRS_PER_ROOT = 256

export function checkStoragePermissions(config: ServerConfig): StoragePreflightIssue[] {
  const issues: StoragePreflightIssue[] = []
  const seenIssuePaths = new Set<string>()
  const visitedDirs = new Set<string>()

  const recordIssue = (issue: StoragePreflightIssue | undefined): void => {
    if (issue === undefined || seenIssuePaths.has(issue.path)) return
    seenIssuePaths.add(issue.path)
    issues.push(issue)
  }

  const probeTreeBounded = (rootDir: string): void => {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
    let probedCount = 0
    while (queue.length > 0 && probedCount < MAX_PROBED_DIRS_PER_ROOT) {
      const current = queue.shift()
      if (current === undefined || visitedDirs.has(current.dir)) continue
      visitedDirs.add(current.dir)
      probedCount += 1
      const issue = probeDirectory(current.dir, true)
      if (issue !== undefined) {
        recordIssue(issue)
        continue
      }
      if (current.depth >= MAX_PROBE_DEPTH) continue
      let entries: import('node:fs').Dirent[] = []
      try {
        entries = readdirSync(current.dir, { withFileTypes: true })
      } catch (err) {
        const nodeErr = err as NodeJS.ErrnoException | null
        recordIssue({
          path: current.dir,
          code: typeof nodeErr?.code === 'string' && nodeErr.code !== '' ? nodeErr.code : 'EACCES',
          message: err instanceof Error ? err.message : String(err),
          ...readStatMeta(current.dir),
        })
        continue
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
      }
    }
  }

  for (const dir of collectPersistentStorageDirs(config)) {
    if (existsSync(dir)) {
      probeTreeBounded(dir)
      continue
    }
    const ancestor = findNearestExistingAncestor(dir)
    if (ancestor !== undefined) {
      recordIssue(probeDirectory(ancestor, false))
    }
  }

  return issues
}

export function formatStoragePreflightWarning(issues: readonly StoragePreflightIssue[]): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown'
  const gid = typeof process.getgid === 'function' ? process.getgid() : 'unknown'
  const lines = [
    `[server:storage-preflight] 检测到 ${String(issues.length)} 个持久存储路径权限异常（当前进程 uid:gid = ${String(uid)}:${String(gid)}，容器默认运行用户为 10001:10001）：`,
  ]
  for (const issue of issues) {
    const owner = issue.uid !== undefined && issue.gid !== undefined
      ? ` owner=${String(issue.uid)}:${String(issue.gid)}`
      : ''
    const mode = issue.mode !== undefined ? ` mode=${issue.mode}` : ''
    lines.push(`  - ${issue.path} [${issue.code}${owner}${mode}]: ${issue.message}`)
  }
  lines.push(
    '[server:storage-preflight] 若从 <= 2.3.0-rc.7 原地升级（旧镜像 Alpine 运行用户为 100:101），请同步官方 deploy/docker-compose.yml（通过 server-data-init 自动迁移）或执行以下一次性修复命令后重启服务：',
    "  - Docker Compose: docker compose run --rm --user 0:0 --entrypoint sh server -c 'chown -R -P -h 10001:10001 /data'",
    "  - 独立容器 / 持久卷: docker run --rm --user 0:0 -v <volume>:/data --entrypoint sh <server-image> -c 'chown -R -P -h 10001:10001 /data'",
    '  - 宿主机绑定目录: chown -R -P -h 10001:10001 <data-dir>',
  )
  return lines.join('\n')
}
