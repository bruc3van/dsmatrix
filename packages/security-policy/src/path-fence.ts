import { lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path'

export type PathPlatform = NodeJS.Platform

const EMBEDDED_DRIVE_RE = /(?:^|[\\/])[A-Za-z]:[\\/]/u

function stripWindowsExtendedPrefix(raw: string): string {
  if (/^\\\\\?\\UNC\\/iu.test(raw)) return '\\\\' + raw.slice('\\\\?\\UNC\\'.length)
  if (/^\\\\\?\\[A-Za-z]:[\\/]/u.test(raw)) return raw.slice('\\\\?\\'.length)
  return raw
}

function isUnmappableWindowsVolumePath(raw: string): boolean {
  return /^\\\\[?.]\\Volume\{/iu.test(raw) || /^\/\/[?.]\/Volume\{/iu.test(raw)
}

function hasWindowsInvalidColon(raw: string): boolean {
  const trimmed = raw.trim()
  const unwrapped = stripWindowsExtendedPrefix(trimmed)
  // Drive-relative path like `C:foo` (missing slash after drive letter) or NTFS ADS (`file::$DATA`, `file:stream`).
  if (/^[A-Za-z]:(?![\\/])/u.test(unwrapped)) return true
  const afterDrive = /^[A-Za-z]:[\\/]/u.test(unwrapped) ? unwrapped.slice(2) : unwrapped
  return afterDrive.includes(':')
}

export function normalizePathForCompare(rawPath: string, platform: PathPlatform = process.platform): string {
  const unwrapped = platform === 'win32' ? stripWindowsExtendedPrefix(rawPath) : rawPath
  let normalized = unwrapped.replace(/\\/gu, '/').replace(/\/+/gu, '/')
  if (platform === 'win32') {
    // Strip Windows trailing dots/spaces per path segment (e.g. `id_rsa.` or `id_rsa `).
    const parts = normalized.split('/')
    normalized = parts.map((seg, idx) => {
      if (idx === 0 && /^[A-Za-z]:$/u.test(seg)) return seg
      if (seg === '.' || seg === '..' || seg === '') return seg
      return seg.replace(/[. ]+$/u, '')
    }).join('/')
  }
  if (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/u.test(normalized)) {
    normalized = normalized.slice(0, -1)
  }
  if (platform === 'darwin') {
    if (normalized === '/private/var' || normalized.startsWith('/private/var/')) {
      normalized = normalized.slice('/private'.length)
    } else if (normalized === '/private/tmp' || normalized.startsWith('/private/tmp/')) {
      normalized = normalized.slice('/private'.length)
    }
  }
  if (platform === 'win32' || platform === 'darwin') {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

export interface ResolvedSafePath {
  ok: true
  resolved: string
  normalizedForCompare: string
  crossedSymlink: boolean
}

export interface InvalidSafePath {
  ok: false
  reason: 'empty' | 'null_byte' | 'embedded_drive' | 'invalid_path'
}

export type SafePathResult = ResolvedSafePath | InvalidSafePath

function realpathNative(target: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target)
}

function hasEmbeddedDriveLetter(raw: string): boolean {
  const trimmed = raw.trim()
  const afterLeadingDrive = /^[A-Za-z]:[\\/]/u.test(trimmed) ? trimmed.slice(3) : trimmed
  return EMBEDDED_DRIVE_RE.test(afterLeadingDrive)
}

export function resolvePathWithNonExistentTail(
  targetPath: string,
  baseDir: string,
  options: { platform?: PathPlatform; homeDir?: string; clientHome?: string } = {},
): SafePathResult {
  const platform = options.platform ?? process.platform
  const trimmed = targetPath.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  if (trimmed.includes('\0')) return { ok: false, reason: 'null_byte' }
  if (platform === 'win32' && (isUnmappableWindowsVolumePath(trimmed) || hasWindowsInvalidColon(trimmed))) {
    return { ok: false, reason: 'invalid_path' }
  }
  if (hasEmbeddedDriveLetter(trimmed)) return { ok: false, reason: 'embedded_drive' }

  let expanded = platform === 'win32' ? stripWindowsExtendedPrefix(trimmed) : trimmed
  if (options.homeDir !== undefined) {
    if (
      expanded === '~'
      || expanded === '$HOME'
      || expanded === '${HOME}'
      || /^%USERPROFILE%$/iu.test(expanded)
    ) {
      expanded = options.homeDir
    } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
      expanded = join(options.homeDir, expanded.slice(2))
    } else if (expanded.startsWith('$HOME/') || expanded.startsWith('$HOME\\')) {
      expanded = join(options.homeDir, expanded.slice('$HOME/'.length))
    } else if (expanded.startsWith('${HOME}/') || expanded.startsWith('${HOME}\\')) {
      expanded = join(options.homeDir, expanded.slice('${HOME}/'.length))
    } else if (/^%USERPROFILE%[\\/]/iu.test(expanded)) {
      expanded = join(options.homeDir, expanded.slice('%USERPROFILE%/'.length))
    }
  }
  if (expanded.startsWith('<clientHome>/') && options.clientHome !== undefined) {
    expanded = join(options.clientHome, expanded.slice('<clientHome>/'.length))
  }

  const hasExplicitRoot = isAbsolute(expanded) || /^[A-Za-z]:[\\/]/u.test(expanded)
  const splitTarget = (raw: string): { root: string; segments: string[] } => {
    const parsed = parse(raw)
    const rest = raw.slice(parsed.root.length)
    return {
      root: parsed.root,
      segments: rest.split(/[\\/]+/u).filter(Boolean),
    }
  }
  const splitRelative = (raw: string): string[] => raw.split(/[\\/]+/u).filter(Boolean)

  let crossedSymlink = false
  let symlinkHops = 0
  const MAX_SYMLINK_HOPS = 40
  let current = ''
  let currentRoot = ''
  let queue: string[] = []
  const missingTail: string[] = []

  const initFromBase = (): void => {
    if (hasExplicitRoot) {
      const { root, segments } = splitTarget(expanded)
      current = root
      currentRoot = root
      queue = segments
      return
    }
    const baseClean = platform === 'win32' ? stripWindowsExtendedPrefix(baseDir) : baseDir
    const baseResolved = resolve(baseClean)
    const { root, segments } = splitTarget(baseResolved)
    current = root
    currentRoot = root
    queue = [...segments, ...splitRelative(expanded)]
  }
  initFromBase()

  const parentOf = (dir: string, root: string): string => {
    if (dir === root || dir === '') return root
    const parent = dirname(dir)
    if (parent === dir) return root
    return parent
  }

  while (queue.length > 0) {
    const seg = queue.shift() as string
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (missingTail.length > 0) {
        missingTail.pop()
      } else {
        current = parentOf(current, currentRoot)
      }
      continue
    }
    if (missingTail.length > 0) {
      missingTail.push(seg)
      continue
    }
    const candidate = current === currentRoot ? `${currentRoot}${seg}` : join(current, seg)
    try {
      const stat = lstatSync(candidate)
      if (stat.isSymbolicLink()) {
        try {
          const realTarget = realpathNative(candidate)
          if (platform === 'win32' && isUnmappableWindowsVolumePath(realTarget)) {
            return { ok: false, reason: 'invalid_path' }
          }
          const cleanReal = platform === 'win32' ? stripWindowsExtendedPrefix(realTarget) : realTarget
          if (normalizePathForCompare(cleanReal, platform) !== normalizePathForCompare(candidate, platform)) {
            crossedSymlink = true
          }
          current = cleanReal
          currentRoot = parse(cleanReal).root
          continue
        } catch (symErr) {
          crossedSymlink = true
          const symCode = (symErr as NodeJS.ErrnoException).code
          if (symCode !== 'ENOENT' && symCode !== 'ENOTDIR') {
            return { ok: false, reason: 'invalid_path' }
          }
          symlinkHops += 1
          if (symlinkHops > MAX_SYMLINK_HOPS) {
            return { ok: false, reason: 'invalid_path' }
          }
          let linkTarget: string
          try {
            linkTarget = readlinkSync(candidate)
          } catch {
            return { ok: false, reason: 'invalid_path' }
          }
          if (linkTarget === '' || linkTarget.includes('\0') || hasEmbeddedDriveLetter(linkTarget)) {
            return { ok: false, reason: 'invalid_path' }
          }
          if (platform === 'win32' && (isUnmappableWindowsVolumePath(linkTarget) || hasWindowsInvalidColon(linkTarget))) {
            return { ok: false, reason: 'invalid_path' }
          }
          const cleanLinkTarget = platform === 'win32' ? stripWindowsExtendedPrefix(linkTarget) : linkTarget
          if (isAbsolute(cleanLinkTarget) || /^[A-Za-z]:[\\/]/u.test(cleanLinkTarget)) {
            const parsedLink = splitTarget(cleanLinkTarget)
            current = parsedLink.root
            currentRoot = parsedLink.root
            queue = [...parsedLink.segments, ...queue]
          } else {
            queue = [...splitRelative(cleanLinkTarget), ...queue]
          }
          continue
        }
      }
      const realCurrent = realpathNative(candidate)
      if (platform === 'win32' && isUnmappableWindowsVolumePath(realCurrent)) {
        return { ok: false, reason: 'invalid_path' }
      }
      const cleanRealCurrent = platform === 'win32' ? stripWindowsExtendedPrefix(realCurrent) : realCurrent
      if (normalizePathForCompare(cleanRealCurrent, platform) !== normalizePathForCompare(candidate, platform)) {
        crossedSymlink = true
      }
      current = cleanRealCurrent
      currentRoot = parse(cleanRealCurrent).root
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // Fail closed on ELOOP, EACCES, EPERM, EINVAL, ENAMETOOLONG, etc.
        return { ok: false, reason: 'invalid_path' }
      }
      missingTail.push(seg)
    }
  }

  const reconstructed = missingTail.length === 0
    ? (current === '' ? currentRoot : current)
    : join(current === '' ? currentRoot : current, ...missingTail)
  return {
    ok: true,
    resolved: reconstructed,
    normalizedForCompare: normalizePathForCompare(reconstructed, platform),
    crossedSymlink,
  }
}

export function canonicalizeDirForCompare(dir: string, platform: PathPlatform = process.platform): string {
  try {
    return realpathNative(dir)
  } catch (_missingDir) {
    const resolved = resolvePathWithNonExistentTail(dir, dir, { platform })
    return resolved.ok ? resolved.resolved : dir
  }
}

export function isPathInsideRoot(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform)
  const check = (rootPath: string): boolean => {
    const normRoot = normalizePathForCompare(rootPath, platform)
    if (normCandidate === normRoot) return true
    const rootWithSlash = normRoot.endsWith('/') ? normRoot : `${normRoot}/`
    return normCandidate.startsWith(rootWithSlash)
  }
  if (check(root)) return true
  const canonicalRoot = canonicalizeDirForCompare(root, platform)
  if (canonicalRoot !== root && check(canonicalRoot)) return true
  return false
}

export function relativeNormalizedPath(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
): string | undefined {
  if (!isPathInsideRoot(root, candidate, platform)) return undefined
  const rel = relative(root, candidate)
  if (rel === '' || rel === '.') return ''
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return undefined
  return rel.replace(/\\/gu, '/')
}

function normalizePosixAbsolutePath(input: string): string | undefined {
  if (input === '' || input.includes('\0') || !input.startsWith('/')) return undefined
  const normalized = posix.normalize(input).replace(/\/+$/u, '')
  return normalized === '' ? '/' : normalized
}

export function remapLegacyManagedHomePath(
  rawPath: string,
  legacyHomeDir: string,
  userHomeDir: string,
): string | undefined {
  if (userHomeDir === '' || userHomeDir.includes('\0')) return undefined
  const normLegacy = normalizePosixAbsolutePath(legacyHomeDir)
  if (normLegacy === undefined || normLegacy === '/') return undefined
  const normRaw = normalizePosixAbsolutePath(rawPath)
  if (normRaw === undefined) return undefined

  let rel: string
  if (normRaw === normLegacy) {
    rel = ''
  } else if (normRaw.startsWith(`${normLegacy}/`)) {
    rel = normRaw.slice(normLegacy.length + 1)
  } else {
    return undefined
  }

  const segments = rel === '' ? [] : rel.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return undefined
  }

  if (userHomeDir.startsWith('/') && !userHomeDir.includes('\\')) {
    const normUser = normalizePosixAbsolutePath(userHomeDir)
    if (normUser === undefined || normUser === '/' || normUser === normLegacy) return undefined
    const target = segments.length === 0 ? normUser : posix.join(normUser, ...segments)
    if (target !== normUser && !target.startsWith(`${normUser}/`)) return undefined
    return target
  }

  if (!isAbsolute(userHomeDir)) return undefined
  const normUser = resolve(userHomeDir)
  const target = segments.length === 0 ? normUser : join(normUser, ...segments)
  const resolvedTarget = resolve(target)
  if (resolvedTarget !== normUser && !resolvedTarget.startsWith(`${normUser}${sep}`)) return undefined
  return target
}

function hasNoNonDirectoryCollision(canonicalRoot: string, resolvedTarget: string): boolean {
  const rel = relative(canonicalRoot, resolvedTarget)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return false
  const steps: string[] = [canonicalRoot]
  if (rel !== '' && rel !== '.') {
    let acc = canonicalRoot
    for (const seg of rel.split(/[\\/]+/u)) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') return false
      acc = join(acc, seg)
      steps.push(acc)
    }
  }
  for (const step of steps) {
    try {
      const st = lstatSync(step)
      if (!st.isDirectory()) return false
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return true
      return false
    }
  }
  return true
}

export function resolveFencedManagedHomeDir(
  rawPath: string,
  legacyHomeDir: string,
  userHomeDir: string,
  options: { create?: boolean } = {},
): string | undefined {
  const candidate = remapLegacyManagedHomePath(rawPath, legacyHomeDir, userHomeDir)
  if (candidate === undefined) return undefined

  const canonicalRoot = canonicalizeDirForCompare(userHomeDir)
  const safe = resolvePathWithNonExistentTail(candidate, userHomeDir)
  if (!safe.ok || !isPathInsideRoot(canonicalRoot, safe.resolved)) return undefined
  if (!hasNoNonDirectoryCollision(canonicalRoot, safe.resolved)) return undefined

  if (options.create === true) {
    try {
      mkdirSync(safe.resolved, { recursive: true, mode: 0o700 })
      const realRoot = realpathNative(userHomeDir)
      const realFinal = realpathNative(safe.resolved)
      if (!statSync(realFinal).isDirectory()) return undefined
      if (!isPathInsideRoot(realRoot, realFinal)) return undefined
      return realFinal
    } catch (_fsErr) {
      // Fail-closed on permission, file collision, or symlink race errors.
      return undefined
    }
  }

  try {
    if (!statSync(safe.resolved).isDirectory()) return undefined
    const realRoot = realpathNative(userHomeDir)
    const realFinal = realpathNative(safe.resolved)
    if (!isPathInsideRoot(realRoot, realFinal)) return undefined
    return realFinal
  } catch (_missingErr) {
    return undefined
  }
}
