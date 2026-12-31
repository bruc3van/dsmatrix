import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DESKTOP_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop')
const AGENT_PACK_DIR = join(ROOT_DIR, 'runtime-packs', 'agent')

function resolveTargetName(env = process.env) {
  const platform = env.DSH_DESKTOP_TARGET_PLATFORM ?? process.platform
  const arch = env.DSH_DESKTOP_TARGET_ARCH ?? (platform === 'win32' ? 'x64' : process.arch)
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : platform
  return `${os}-${arch}`
}

function resolveDefaultRuntimeRoot(env = process.env) {
  const target = resolveTargetName(env)
  return join(UPSTREAM_DESKTOP_DIR, '.desktop-build', 'targets', target, 'runtime', 'primary-runtime')
}

function normalizeDistKey(name) {
  return name.toLowerCase().replace(/[-_.]+/gu, '-')
}

function resolvePythonBin(runtimeRoot, manifest) {
  return manifest.platform === 'win32'
    ? join(runtimeRoot, 'dependencies', 'python', 'python.exe')
    : join(runtimeRoot, 'dependencies', 'python', 'bin', 'python3')
}

function resolveNodeBins(runtimeRoot, manifest) {
  const win = manifest.platform === 'win32'
  return {
    node: join(runtimeRoot, 'dependencies', 'node', 'bin', win ? 'node.exe' : 'node'),
    pnpm: join(runtimeRoot, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    nodeModules: join(runtimeRoot, 'dependencies', 'node', 'node_modules'),
  }
}

function readInstalledPythonDistributions(pythonBin) {
  const script = [
    'import importlib.metadata as m, json',
    'out = {}',
    'for d in m.distributions():',
    '  name = d.metadata.get("Name")',
    '  if name: out[name] = d.version',
    'print(json.dumps(out))',
  ].join('\n')
  const stdout = execFileSync(pythonBin, ['-I', '-B', '-c', script], { encoding: 'utf8' })
  return JSON.parse(stdout)
}

function mergePythonPackages(existing, installed) {
  const merged = { ...existing }
  const seenNormalized = new Map(Object.keys(merged).map((k) => [normalizeDistKey(k), k]))
  for (const [name, version] of Object.entries(installed)) {
    const norm = normalizeDistKey(name)
    if (norm === 'pip' || norm === 'setuptools' || norm === 'wheel') continue
    const existingKey = seenNormalized.get(norm)
    if (existingKey !== undefined) {
      merged[existingKey] = version
    } else {
      seenNormalized.set(norm, name)
      merged[name] = version
    }
  }
  return merged
}

function prunePythonPackageTests(pythonBin) {
  const script = [
    'import csv, importlib.metadata, io, shutil',
    'for name in ("numpy", "pandas"):',
    '  try:',
    '    dist = importlib.metadata.distribution(name)',
    '  except importlib.metadata.PackageNotFoundError:',
    '    continue',
    '  site_root = dist.locate_file("")',
    '  pkg_root = dist.locate_file(name)',
    '  if not pkg_root.is_dir():',
    '    continue',
    '  removed = []',
    '  for path in sorted(pkg_root.rglob("tests"), key=lambda p: len(p.parts), reverse=True):',
    '    if path.is_dir():',
    '      removed.append(path.relative_to(site_root).as_posix() + "/")',
    '      shutil.rmtree(path)',
    '  if not removed:',
    '    continue',
    '  record_path = dist._path / "RECORD"',
    '  if not record_path.is_file():',
    '    continue',
    '  rows = list(csv.reader(io.StringIO(record_path.read_text(encoding="utf-8"))))',
    '  retained = [r for r in rows if not (r and any(r[0].startswith(prefix) for prefix in removed))]',
    '  buf = io.StringIO()',
    '  csv.writer(buf, lineterminator="\\n").writerows(retained)',
    '  record_path.write_text(buf.getvalue(), encoding="utf-8")',
  ].join('\n')
  execFileSync(pythonBin, ['-I', '-B', '-c', script], { stdio: 'inherit' })
}

function installExtraPythonPackages(runtimeRoot, manifest) {
  const pythonBin = resolvePythonBin(runtimeRoot, manifest)
  if (!existsSync(pythonBin)) {
    throw new Error(`extend-primary-runtime: missing Python executable at ${pythonBin}`)
  }
  const requirementsLock = join(AGENT_PACK_DIR, 'requirements.lock')
  if (!existsSync(requirementsLock)) {
    throw new Error(`extend-primary-runtime: missing pinned Python lockfile at ${requirementsLock}`)
  }
  const uvBin = process.env.UV_BIN || 'uv'
  const env = { ...process.env }
  if (env.http_proxy || env.https_proxy) env.NODE_USE_ENV_PROXY = '1'
  execFileSync(
    uvBin,
    ['pip', 'install', '--python', pythonBin, '--require-hashes', '--requirement', requirementsLock],
    { stdio: 'inherit', env },
  )
  prunePythonPackageTests(pythonBin)
  execFileSync(pythonBin, ['-I', '-B', '-m', 'pip', 'check'], { stdio: 'inherit' })
  execFileSync(
    pythonBin,
    [
      '-I',
      '-B',
      '-c',
      'import defusedxml, pdfplumber, reportlab, matplotlib, numpy, pandas, docx, pptx, openpyxl, PIL, lxml, xlsxwriter, pypdf',
    ],
    { stdio: 'inherit' },
  )
  return readInstalledPythonDistributions(pythonBin)
}

export function resolveOfficePnpmStoreDir(env = process.env) {
  const cacheDir = env.DSH_DESKTOP_PACKAGE_CACHE_DIR?.trim()
  return cacheDir ? resolve(cacheDir, 'pnpm-store') : undefined
}

export function buildOfficeNodeInstallArgs({ pnpm, userConfig, env = process.env }) {
  const args = [
    '--expose-internals',
    pnpm,
    'install',
    '--prod',
    '--frozen-lockfile',
    '--ignore-scripts',
    '--config.node-linker=hoisted',
    '--config.ignore-scripts=true',
    `--config.userconfig=${userConfig}`,
  ]
  const storeDir = resolveOfficePnpmStoreDir(env)
  if (storeDir !== undefined) {
    args.push(
      `--config.store-dir=${storeDir}`,
      '--config.package-import-method=copy',
    )
  }
  return args
}

function installOfficeNodePackages(runtimeRoot, manifest) {
  const { node, pnpm, nodeModules } = resolveNodeBins(runtimeRoot, manifest)
  if (!existsSync(node) || !existsSync(pnpm)) {
    throw new Error(`extend-primary-runtime: missing Node/pnpm in ${runtimeRoot}`)
  }
  const packManifestPath = join(AGENT_PACK_DIR, 'package.json')
  const packLockPath = join(AGENT_PACK_DIR, 'pnpm-lock.yaml')
  const packWorkspacePath = join(AGENT_PACK_DIR, 'pnpm-workspace.yaml')
  if (!existsSync(packManifestPath) || !existsSync(packLockPath) || !existsSync(packWorkspacePath)) {
    throw new Error(`extend-primary-runtime: missing Node lockfile/workspace files in ${AGENT_PACK_DIR}`)
  }
  const packManifest = JSON.parse(readFileSync(packManifestPath, 'utf8'))
  const stageDir = mkdtempSync(join(tmpdir(), 'dsh-node-extend-'))
  try {
    cpSync(packManifestPath, join(stageDir, 'package.json'))
    cpSync(packLockPath, join(stageDir, 'pnpm-lock.yaml'))
    cpSync(packWorkspacePath, join(stageDir, 'pnpm-workspace.yaml'))
    const userConfig = join(stageDir, 'npmrc')
    writeFileSync(userConfig, 'node-linker=hoisted\nshamefully-hoist=true\nignore-scripts=true\n', 'utf8')
    const env = {
      ...process.env,
      npm_config_userconfig: userConfig,
      npm_config_ignore_scripts: 'true',
      npm_config_arch: manifest.arch,
      npm_config_platform: manifest.platform,
    }
    const storeDir = resolveOfficePnpmStoreDir(env)
    if (storeDir !== undefined) {
      mkdirSync(storeDir, { recursive: true })
    }
    execFileSync(
      node,
      buildOfficeNodeInstallArgs({ pnpm, userConfig, env }),
      { cwd: stageDir, stdio: 'inherit', env },
    )
    rmSync(nodeModules, { recursive: true, force: true })
    mkdirSync(nodeModules, { recursive: true })
    cpSync(join(stageDir, 'node_modules'), nodeModules, { recursive: true, dereference: true })
    rmSync(join(nodeModules, '.bin'), { recursive: true, force: true })
    rmSync(join(nodeModules, '.pnpm'), { recursive: true, force: true })
    rmSync(join(nodeModules, '.modules.yaml'), { force: true })

    const requiredModules = Object.keys(packManifest.dependencies)
    const verifyCode = [
      `const { createRequire } = require('node:module');`,
      `const req = createRequire(${JSON.stringify(join(nodeModules, '_probe.js'))});`,
      `for (const name of ${JSON.stringify(requiredModules)}) { req.resolve(name); }`,
      `if (${JSON.stringify(requiredModules)}.includes('sharp')) { req('sharp'); }`,
    ].join(' ')
    execFileSync(node, ['-e', verifyCode], { stdio: 'inherit' })
    return requiredModules
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export function canExtendRuntimeOnHost(
  manifest,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  if (manifest.platform === hostPlatform && manifest.arch === hostArch) {
    return { allowed: true, viaRosetta: false }
  }
  if (
    hostPlatform === 'darwin' &&
    hostArch === 'arm64' &&
    manifest.platform === 'darwin' &&
    manifest.arch === 'x64'
  ) {
    return { allowed: true, viaRosetta: true }
  }
  return { allowed: false, viaRosetta: false }
}

function assertRosettaAvailable() {
  try {
    execFileSync('/usr/bin/arch', ['-x86_64', '/usr/bin/true'], { stdio: 'pipe' })
  } catch (cause) {
    throw new Error(
      'extend-primary-runtime: mac-x64 cross-extension on Apple Silicon requires Rosetta 2 (/usr/bin/arch -x86_64 /usr/bin/true failed)',
      { cause },
    )
  }
}

export function extendPrimaryRuntime(runtimeRoot) {
  const runtimeJsonPath = join(runtimeRoot, 'runtime.json')
  if (!existsSync(runtimeJsonPath)) {
    throw new Error(`extend-primary-runtime: missing ${runtimeJsonPath}`)
  }
  const manifest = JSON.parse(readFileSync(runtimeJsonPath, 'utf8'))
  const capability = canExtendRuntimeOnHost(manifest)
  if (!capability.allowed) {
    if (process.env.DSH_ALLOW_SKIP_CROSS_RUNTIME_EXTEND === '1') {
      return { skipped: true, reason: `cross-target ${manifest.platform}/${manifest.arch}` }
    }
    throw new Error(
      `extend-primary-runtime: cannot extend ${manifest.platform}/${manifest.arch} runtime on ${process.platform}/${process.arch} host without native runner (set DSH_ALLOW_SKIP_CROSS_RUNTIME_EXTEND=1 only for local non-release debugging)`,
    )
  }
  if (capability.viaRosetta) {
    assertRosettaAvailable()
  }

  const installedPython = installExtraPythonPackages(runtimeRoot, manifest)
  const mergedPackages = mergePythonPackages(manifest.pythonPackages ?? {}, installedPython)
  const updatedManifest = { ...manifest, pythonPackages: mergedPackages }
  writeFileSync(runtimeJsonPath, `${JSON.stringify(updatedManifest, null, 2)}\n`, 'utf8')

  const installedNode = installOfficeNodePackages(runtimeRoot, manifest)
  return {
    skipped: false,
    pythonCount: Object.keys(mergedPackages).length,
    nodeModules: installedNode,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const rootArgIndex = process.argv.indexOf('--root')
  const runtimeRoot = rootArgIndex !== -1 && process.argv[rootArgIndex + 1]
    ? resolve(process.argv[rootArgIndex + 1])
    : resolveDefaultRuntimeRoot()
  const result = extendPrimaryRuntime(runtimeRoot)
  console.log('extend-primary-runtime ok:', JSON.stringify(result))
}
