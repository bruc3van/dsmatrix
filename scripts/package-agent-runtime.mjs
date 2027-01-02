/**
 * Package an extended desktop `primary-runtime` (or custom Python/Node runtime)
 * directory into a server-uploadable `.zip` archive with a compliant
 * `dsmatrix/agent-runtime-manifest` `runtime.json` (optionally Ed25519-signed).
 *
 * Streams one file at a time into an atomic temporary ZIP file, writes
 * `runtime.json` at the end of the archive once all `entries` digests are
 * collected, and self-verifies the finished archive before renaming into place.
 *
 * Usage:
 *   node scripts/package-agent-runtime.mjs [options]
 *
 * @module desktop/scripts/package-agent-runtime
 */

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  AGENT_RUNTIME_PLATFORMS,
  AGENT_RUNTIME_PUBLIC_KEYS,
  publicKeyFromPrivatePem,
  publicKeyRecord,
  signDocument,
} from '../packages/protocol/src/index.ts'
import { readRuntimeManifestFromZip } from '../apps/server/src/runtime-packs.ts'
import { assertSafeArchiveMetadata, inspectZipArchiveMetadata } from '../src/pro/agent-runtime/custom-install.ts'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DESKTOP_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop')
const RUNTIME_VERSION_RE = /^\d+\.\d+\.\d+-r\d+$/u
const PYTHON_VERSION_RE = /^\d+\.\d+\.\d+$/u

function printUsage() {
  console.log(`Usage:
  node scripts/package-agent-runtime.mjs [options]

Options:
  --runtime-dir <dir>       Source primary-runtime directory (default: .desktop-build/targets/<platform>/runtime/primary-runtime)
  --platform <key>          Target platform: ${AGENT_RUNTIME_PLATFORMS.join(', ')} (auto-inferred from runtime.json if omitted)
  --runtime-version <ver>   Runtime package version X.Y.Z-rN (default: <package.json version>-r1)
  --python-version <ver>    Python version X.Y.Z (default: read from source runtime.json)
  --out <file.zip>          Explicit output zip path (writes sibling <file.zip>.sha256)
  --out-dir <dir>           Output directory (default: dist/runtime-packs)
  --signing-key-file <pem>  Optional Ed25519 private key PEM to sign runtime.json
  --key-id <id>             Optional expected ed25519:... keyId guard for --signing-key-file
  --verify-official-keys    Assert signing key belongs to AGENT_RUNTIME_PUBLIC_KEYS
  -h, --help                Show this help message
`)
}

function parseArgs(argv) {
  const parsed = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? ''
    if (token === '--') continue
    if (token === '-h' || token === '--help') {
      parsed.help = true
      continue
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`)
    }
    const eqIdx = token.indexOf('=')
    if (eqIdx > 2) {
      parsed[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
      continue
    }
    const key = token.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for option --${key}`)
    }
    parsed[key] = value
    i += 1
  }
  return parsed
}

function inferPlatformFromManifest(sourceMeta) {
  const rawPlatform = typeof sourceMeta?.platform === 'string' ? sourceMeta.platform.trim() : ''
  const rawArch = typeof sourceMeta?.arch === 'string' ? sourceMeta.arch.trim() : ''
  if (AGENT_RUNTIME_PLATFORMS.includes(rawPlatform)) return rawPlatform
  if (rawPlatform === 'win32' && rawArch === 'x64') return 'win-x64'
  if (rawPlatform === 'darwin' && rawArch === 'arm64') return 'mac-arm64'
  if (rawPlatform === 'darwin' && rawArch === 'x64') return 'mac-x64'
  if (rawPlatform === 'linux' && rawArch === 'x64') return 'linux-x64'
  return undefined
}

function expectedPythonRelPath(platform) {
  return platform === 'win-x64'
    ? 'dependencies/python/python.exe'
    : 'dependencies/python/bin/python3'
}

export function isOutsideRuntimeRoot(relPath) {
  return relPath === '..'
    || relPath.startsWith('..' + sep)
    || relPath.startsWith('../')
    || relPath.startsWith('..\\')
    || isAbsolute(relPath)
}

export function collectRuntimeFiles(runtimeDir) {
  const realRoot = realpathSync(runtimeDir)
  const files = []
  const seenRelPaths = new Set()

  function walk(absDir, relPrefix, activeRealDirs) {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = join(absDir, entry.name)
      const relPosix = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
      if (relPosix === '' || relPosix.toLowerCase() === 'runtime.json') continue
      if (relPosix.split('/').includes('..')) {
        throw new Error(`Refusing to package escaping path: ${relPosix}`)
      }
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        const targetReal = realpathSync(fullPath)
        const targetRel = relative(realRoot, targetReal)
        if (isOutsideRuntimeRoot(targetRel)) {
          throw new Error(`Refusing to package symlink escaping runtime root: ${relPosix}`)
        }
        const targetStat = lstatSync(targetReal)
        if (targetStat.isDirectory()) {
          if (activeRealDirs.has(targetReal)) {
            throw new Error(`Refusing to package cyclic directory symlink: ${relPosix}`)
          }
          const nextActive = new Set(activeRealDirs)
          nextActive.add(targetReal)
          walk(targetReal, relPosix, nextActive)
        } else if (targetStat.isFile()) {
          if (!seenRelPaths.has(relPosix)) {
            seenRelPaths.add(relPosix)
            files.push({ relPosix, fullPath: targetReal, mode: targetStat.mode })
          }
        }
        continue
      }
      if (st.isDirectory()) {
        const dirReal = realpathSync(fullPath)
        const nextActive = new Set(activeRealDirs)
        nextActive.add(dirReal)
        walk(fullPath, relPosix, nextActive)
      } else if (st.isFile()) {
        if (!seenRelPaths.has(relPosix)) {
          seenRelPaths.add(relPosix)
          files.push({ relPosix, fullPath, mode: st.mode })
        }
      }
    }
  }

  walk(realRoot, '', new Set([realRoot]))
  files.sort((a, b) => a.relPosix.localeCompare(b.relPosix))
  return files
}

function createStreamingZipWriter(tmpPath) {
  mkdirSync(dirname(tmpPath), { recursive: true })
  const stream = createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 })
  const zipHash = createHash('sha256')
  const centralRecords = []
  let offset = 0
  let streamError = null

  const onFatalError = (err) => {
    if (streamError === null) streamError = err
  }
  stream.on('error', onFatalError)

  function writeChunk(buf) {
    if (streamError !== null) return Promise.reject(streamError)
    zipHash.update(buf)
    if (stream.write(buf)) {
      return streamError !== null ? Promise.reject(streamError) : Promise.resolve()
    }
    return new Promise((resolveWrite, rejectWrite) => {
      const cleanup = () => {
        stream.off('drain', onDrain)
        stream.off('error', onErr)
        stream.off('close', onClose)
      }
      const onDrain = () => {
        cleanup()
        if (streamError !== null) rejectWrite(streamError)
        else resolveWrite()
      }
      const onErr = (err) => {
        cleanup()
        rejectWrite(err)
      }
      const onClose = () => {
        cleanup()
        rejectWrite(streamError ?? new Error('ZIP output stream closed before drain'))
      }
      stream.once('drain', onDrain)
      stream.once('error', onErr)
      stream.once('close', onClose)
    })
  }

  async function addEntry(name, dataBuf, executable) {
    const nameBuf = Buffer.from(name, 'utf8')
    const compBuf = deflateRawSync(dataBuf, { level: 6 })
    const useDeflate = compBuf.length < dataBuf.length
    const payloadBuf = useDeflate ? compBuf : dataBuf
    const method = useDeflate ? 8 : 0
    const checksum = crc32(dataBuf) >>> 0
    const localHeaderOffset = offset
    if (localHeaderOffset > 0xffffffff || dataBuf.length > 0xffffffff || payloadBuf.length > 0xffffffff) {
      throw new Error(`Archive exceeds 32-bit ZIP offset/size limit at entry ${name}`)
    }

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(checksum, 14)
    lfh.writeUInt32LE(payloadBuf.length, 18)
    lfh.writeUInt32LE(dataBuf.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    await writeChunk(lfh)
    await writeChunk(nameBuf)
    await writeChunk(payloadBuf)
    offset += lfh.length + nameBuf.length + payloadBuf.length

    const unixPerm = (executable ? 0o100755 : 0o100644) >>> 0
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE((3 << 8) | 20, 4) // Unix (3) + ZIP 2.0
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(checksum, 16)
    cd.writeUInt32LE(payloadBuf.length, 20)
    cd.writeUInt32LE(dataBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE((unixPerm << 16) >>> 0, 38)
    cd.writeUInt32LE(localHeaderOffset, 42)
    centralRecords.push(Buffer.concat([cd, nameBuf]))
  }

  async function finalize() {
    const cdOffset = offset
    const cdSize = centralRecords.reduce((sum, rec) => sum + rec.length, 0)
    if (cdOffset > 0xffffffff || cdSize > 0xffffffff || centralRecords.length > 0xffff) {
      throw new Error('Archive exceeds 32-bit ZIP central directory limits')
    }
    for (const rec of centralRecords) {
      await writeChunk(rec)
    }

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(centralRecords.length, 8)
    eocd.writeUInt16LE(centralRecords.length, 10)
    eocd.writeUInt32LE(cdSize, 12)
    eocd.writeUInt32LE(cdOffset, 16)
    eocd.writeUInt16LE(0, 20)
    await writeChunk(eocd)

    await new Promise((resolveEnd, rejectEnd) => {
      if (streamError !== null) {
        rejectEnd(streamError)
        return
      }
      const cleanup = () => {
        stream.off('error', onErr)
        stream.off('finish', onFinish)
      }
      const onErr = (err) => {
        cleanup()
        rejectEnd(err)
      }
      const onFinish = () => {
        cleanup()
        if (streamError !== null) rejectEnd(streamError)
        else resolveEnd()
      }
      stream.once('error', onErr)
      stream.once('finish', onFinish)
      stream.end()
    })
    stream.off('error', onFatalError)
    return { sha256: zipHash.digest('hex'), sizeBytes: cdOffset + cdSize + eocd.length }
  }

  function abort() {
    stream.off('error', onFatalError)
    stream.on('error', (_err) => {
      // Ignore ERR_STREAM_DESTROYED emitted by in-flight writes after abort().
    })
    stream.destroy()
  }

  return { addEntry, finalize, abort }
}

export async function packageAgentRuntime(options) {
  const pkgJson = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
  const requestedPlatform = options.platform?.trim() || undefined
  const runtimeDir = resolve(
    options.runtimeDir
      ?? join(UPSTREAM_DESKTOP_DIR, '.desktop-build', 'targets', requestedPlatform ?? 'mac-arm64', 'runtime', 'primary-runtime'),
  )
  if (!existsSync(runtimeDir)) {
    throw new Error(`Runtime directory not found: ${runtimeDir}`)
  }

  let sourceMeta = {}
  const existingManifestPath = join(runtimeDir, 'runtime.json')
  if (existsSync(existingManifestPath)) {
    const parsed = JSON.parse(readFileSync(existingManifestPath, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      sourceMeta = parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : parsed
    }
  }

  const platform = requestedPlatform ?? inferPlatformFromManifest(sourceMeta)
  if (!platform || !AGENT_RUNTIME_PLATFORMS.includes(platform)) {
    throw new Error(`Invalid or missing --platform (expected one of: ${AGENT_RUNTIME_PLATFORMS.join(', ')})`)
  }

  const defaultRuntimeVersion = `${String(pkgJson.version).split('-', 1)[0]}-r1`
  const runtimeVersion = (options.runtimeVersion ?? defaultRuntimeVersion).trim()
  if (!RUNTIME_VERSION_RE.test(runtimeVersion)) {
    throw new Error(`Invalid --runtime-version: ${runtimeVersion} (expected X.Y.Z-rN)`)
  }

  const pythonVersion = (
    options.pythonVersion
    ?? (typeof sourceMeta.python === 'string' ? sourceMeta.python : undefined)
    ?? (typeof sourceMeta.pythonVersion === 'string' ? sourceMeta.pythonVersion : undefined)
    ?? ''
  ).trim()
  if (!PYTHON_VERSION_RE.test(pythonVersion)) {
    throw new Error(`Invalid or missing --python-version: ${pythonVersion || '(empty)'} (expected X.Y.Z)`)
  }

  const pyRel = expectedPythonRelPath(platform)
  if (!existsSync(join(runtimeDir, pyRel))) {
    throw new Error(`Runtime directory is missing required Python executable: ${pyRel}`)
  }

  const files = collectRuntimeFiles(runtimeDir)
  if (files.length === 0) {
    throw new Error(`Runtime directory contains no files: ${runtimeDir}`)
  }

  let signingKeyPem
  let derivedSigningRecord
  if (options.signingKeyFile) {
    signingKeyPem = readFileSync(resolve(options.signingKeyFile), 'utf8')
    derivedSigningRecord = publicKeyRecord(publicKeyFromPrivatePem(signingKeyPem))
    if (options.keyId !== undefined && options.keyId.trim() !== '' && options.keyId.trim() !== derivedSigningRecord.keyId) {
      throw new Error(`Invalid --key-id: expected ${derivedSigningRecord.keyId} for the supplied Ed25519 key, got ${options.keyId}`)
    }
  }

  const filename = `dsmatrix-agent-runtime-${runtimeVersion}-${platform}.zip`
  const outZip = resolve(options.out ?? join(options.outDir ?? join(ROOT_DIR, 'dist', 'runtime-packs'), filename))
  const tmpZip = join(dirname(outZip), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.zip`)
  const writer = createStreamingZipWriter(tmpZip)

  let committed = false
  try {
    const entries = []
    for (const file of files) {
      const data = readFileSync(file.fullPath)
      const sha256 = createHash('sha256').update(data).digest('hex')
      entries.push({ path: file.relPosix, sha256, size: data.length })
      await writer.addEntry(file.relPosix, data, (file.mode & 0o111) !== 0)
    }

    const arch = platform.endsWith('-arm64') ? 'arm64' : 'x64'
    const manifestPayload = {
      schema: 'dsmatrix/agent-runtime-manifest',
      version: 1,
      platform,
      arch,
      runtimeVersion,
      desktopVersion: typeof sourceMeta.desktopVersion === 'string' ? sourceMeta.desktopVersion : runtimeVersion,
      pythonVersion,
      python: pythonVersion,
      ...(typeof sourceMeta.node === 'string' ? { node: sourceMeta.node } : {}),
      ...(typeof sourceMeta.pnpm === 'string' ? { pnpm: sourceMeta.pnpm } : {}),
      ...(sourceMeta.pythonPackages && typeof sourceMeta.pythonPackages === 'object'
        ? { pythonPackages: sourceMeta.pythonPackages }
        : {}),
      entries,
    }

    let manifestDoc = manifestPayload
    let verifyKeys
    if (signingKeyPem !== undefined && derivedSigningRecord !== undefined) {
      manifestDoc = signDocument(manifestPayload, signingKeyPem, derivedSigningRecord.keyId)
      verifyKeys = options.verifyOfficialKeys === true
        ? AGENT_RUNTIME_PUBLIC_KEYS
        : [derivedSigningRecord]
    }

    await writer.addEntry('runtime.json', Buffer.from(JSON.stringify(manifestDoc, null, 2) + '\n', 'utf8'), false)
    const { sha256, sizeBytes } = await writer.finalize()

    assertSafeArchiveMetadata(await inspectZipArchiveMetadata(tmpZip))
    const checked = verifyKeys !== undefined
      ? await readRuntimeManifestFromZip(tmpZip, verifyKeys)
      : await readRuntimeManifestFromZip(tmpZip)
    const expectSigned = Boolean(options.signingKeyFile)
    if (
      checked.platform !== platform
      || checked.runtimeVersion !== runtimeVersion
      || checked.pythonVersion !== pythonVersion
      || checked.signed !== expectSigned
    ) {
      throw new Error('Self-verification mismatch on generated runtime pack')
    }

    renameSync(tmpZip, outZip)
    committed = true

    const outFilename = outZip.split(/[\\/]/u).pop() ?? filename
    writeFileSync(`${outZip}.sha256`, `${sha256}  ${outFilename}\n`, 'utf8')
    return { outZip, filename: outFilename, sha256, sizeBytes, platform, runtimeVersion, pythonVersion, signed: expectSigned }
  } finally {
    if (!committed) {
      writer.abort()
      rmSync(tmpZip, { force: true })
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printUsage()
    process.exit(0)
  }
  const result = await packageAgentRuntime({
    runtimeDir: args['runtime-dir'],
    platform: args.platform,
    runtimeVersion: args['runtime-version'],
    pythonVersion: args['python-version'],
    out: args.out,
    outDir: args['out-dir'],
    signingKeyFile: args['signing-key-file'],
    keyId: args['key-id'],
    verifyOfficialKeys: Boolean(args['verify-official-keys']),
  })
  console.log(JSON.stringify(result, null, 2))
}
