import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const ROOT_DIR = resolve(import.meta.dirname, '..')
const PRO_PACKAGE_JSON = join(ROOT_DIR, 'package.json')
const BUILD_DIR = join(ROOT_DIR, '.build')
const RESOURCES_DIR = join(ROOT_DIR, 'resources')
const PRO_WIN_INSTALLER_SCRIPT = join(ROOT_DIR, 'scripts', 'prepare-pro-windows-installer.ps1')

function readProPackageManifest() {
  const manifest = JSON.parse(readFileSync(PRO_PACKAGE_JSON, 'utf8'))
  if (typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error('pro-builder-overlay: root package.json has no version')
  }
  return manifest
}

const ALLOWED_DMG_FORMATS = new Set(['ULMO', 'UDZO'])

export function resolveDmgFormat(proVersion, env = process.env) {
  const override = env.DSH_DMG_FORMAT?.trim()
  if (override) {
    if (!ALLOWED_DMG_FORMATS.has(override)) {
      throw new Error(
        `pro-builder-overlay: invalid DSH_DMG_FORMAT=${JSON.stringify(override)} (expected ULMO or UDZO)`,
      )
    }
    return override
  }
  return proVersion.split('+', 1)[0].includes('-') ? 'UDZO' : 'ULMO'
}

export function resolveProAppVersion(env = process.env) {
  const fromEnv = env.DSH_PRO_APP_VERSION?.trim()
  if (fromEnv) return fromEnv
  return readProPackageManifest().version
}

function mergeSignIgnore(existing) {
  const patterns = Array.isArray(existing)
    ? [...existing]
    : typeof existing === 'string'
      ? [existing]
      : []
  const required = [
    '/Contents/Resources/app\\.asar\\.unpacked/dsh(?:/|$)',
    '/Contents/Resources/runtime/primary-runtime(?:/|$)',
  ]
  for (const pattern of required) {
    if (!patterns.includes(pattern)) patterns.push(pattern)
  }
  return patterns
}

function normalizeExtraEntries(existing) {
  return Array.isArray(existing) ? [...existing] : []
}

export function applyProBuilderOverlay(baseConfig, env = process.env, { buildDir = BUILD_DIR, requireArtifacts } = {}) {
  const proManifest = readProPackageManifest()
  const proVersion = resolveProAppVersion(env)
  const dmgFormat = resolveDmgFormat(proVersion, env)
  const unsigned = env.DSH_DESKTOP_UNSIGNED === '1'
  const releaseMode = env.DSH_PRO_RELEASE === '1'
  const shouldRequireArtifacts = requireArtifacts ?? (releaseMode || env.DSH_PRO_REQUIRE_ARTIFACTS === '1')
  const artifactSuffix = releaseMode || !unsigned ? '' : '-unsigned'
  const proTrayIco = join(buildDir, 'tray-pro.ico')

  if (shouldRequireArtifacts) {
    const requiredArtifacts = [
      join(buildDir, 'pro-extension.mjs'),
      join(buildDir, 'pro-preload.cjs'),
      join(buildDir, 'pro-shell-preload.cjs'),
      join(buildDir, 'pro-plugin-manager-guard.cjs'),
      join(buildDir, 'welcome-brand.svg'),
      join(buildDir, 'workbench-plugin', 'package.json'),
      join(buildDir, 'workbench-plugin', 'lib', 'index.js'),
      join(buildDir, 'workbench-plugin', 'lib', 'client.js'),
      join(buildDir, 'knowledge-plugin', 'package.json'),
      join(buildDir, 'knowledge-plugin', 'lib', 'index.js'),
      join(buildDir, 'knowledge-plugin', 'lib', 'client.js'),
      join(buildDir, 'enterprise-host-plugin', 'package.json'),
      join(buildDir, 'enterprise-host-plugin', 'lib', 'index.js'),
      join(buildDir, 'bundled-plugins', 'dsh-market-pro', 'package.json'),
      join(ROOT_DIR, 'src', 'pro', 'pro-overlay.patch.yml'),
      join(ROOT_DIR, 'NOTICE'),
    ]
    const missing = requiredArtifacts.filter((artifactPath) => !existsSync(artifactPath))
    if (missing.length > 0) {
      throw new Error(
        `pro-builder-overlay: missing required Pro packaging artifacts:\n  - ${missing.join('\n  - ')}`,
      )
    }
  }

  // pro-preload.cjs is statically inlined into preload-app.cjs by tsdown.
  const proFileNames = ['pro-extension.mjs', 'pro-shell-preload.cjs']
    .filter((name) => existsSync(join(buildDir, name)))
  const proFiles = [
    ...(proFileNames.length > 0 ? [{ from: buildDir, to: 'lib', filter: proFileNames }] : []),
    ...(existsSync(join(buildDir, 'welcome-brand.svg'))
      ? [
          '!renderer/assets/welcome-brand.svg',
          { from: buildDir, to: 'renderer/assets', filter: ['welcome-brand.svg'] },
        ]
      : []),
  ]

  const targetPlatform = env.DSH_DESKTOP_TARGET_PLATFORM ?? process.platform
  const baseExtraResources = normalizeExtraEntries(baseConfig.extraResources)
  const hasTrayIco = baseExtraResources.some((entry) => entry && typeof entry === 'object' && entry.to === 'tray.ico')
  const useProTrayIco = hasTrayIco && (targetPlatform === 'win32' || existsSync(proTrayIco))
  const filteredBaseExtraResources = baseExtraResources.filter(
    (entry) => !(entry && typeof entry === 'object' && (entry.to === 'icon.png' || (useProTrayIco && entry.to === 'tray.ico'))),
  )

  const proExtraResources = [
    { from: join(RESOURCES_DIR, 'icon-win.png'), to: 'icon.png' },
    ...(useProTrayIco ? [{ from: proTrayIco, to: 'tray.ico' }] : []),
    ...(existsSync(join(buildDir, 'workbench-plugin'))
      ? [{ from: join(buildDir, 'workbench-plugin'), to: 'workbench-plugin', filter: ['**/*'] }]
      : []),
    ...(existsSync(join(buildDir, 'knowledge-plugin'))
      ? [{ from: join(buildDir, 'knowledge-plugin'), to: 'knowledge-plugin', filter: ['**/*'] }]
      : []),
    ...(existsSync(join(buildDir, 'enterprise-host-plugin'))
      ? [{ from: join(buildDir, 'enterprise-host-plugin'), to: 'enterprise-host-plugin', filter: ['**/*'] }]
      : []),
    ...(existsSync(join(buildDir, 'bundled-plugins'))
      ? [{ from: join(buildDir, 'bundled-plugins'), to: 'bundled-plugins', filter: ['**/*'] }]
      : []),
    ...(existsSync(join(buildDir, 'pro-plugin-manager-guard.cjs'))
      ? [{ from: join(buildDir, 'pro-plugin-manager-guard.cjs'), to: 'pro-plugin-manager-guard.cjs' }]
      : []),
    ...(existsSync(join(ROOT_DIR, 'src', 'pro', 'pro-overlay.patch.yml'))
      ? [{ from: join(ROOT_DIR, 'src', 'pro', 'pro-overlay.patch.yml'), to: 'pro-overlay.patch.yml' }]
      : []),
    ...(existsSync(join(ROOT_DIR, 'NOTICE'))
      ? [{ from: join(ROOT_DIR, 'NOTICE'), to: 'NOTICE' }]
      : []),
    {
      from: RESOURCES_DIR,
      to: 'pro-icons',
      filter: ['iconMenuTemplate*.png', 'iconTray*.png'],
    },
  ]

  const baseBeforeBuild = typeof baseConfig.beforeBuild === 'function' ? baseConfig.beforeBuild : undefined
  const installerUiDir = typeof baseConfig.nsis?.installerSidebar === 'string'
    ? dirname(baseConfig.nsis.installerSidebar)
    : undefined

  const beforeBuild = async (...args) => {
    const result = baseBeforeBuild ? await baseBeforeBuild(...args) : true
    if (targetPlatform === 'win32' && installerUiDir !== undefined) {
      if (process.platform !== 'win32') {
        throw new Error(
          `[pro-builder-overlay] Windows installer branding requires a win32 host (current host: ${process.platform}).`,
        )
      }
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          PRO_WIN_INSTALLER_SCRIPT,
          '-OutputDirectory',
          installerUiDir,
          '-IconPath',
          join(RESOURCES_DIR, 'icon-win.png'),
          '-TrayIcoPath',
          proTrayIco,
        ],
        { windowsHide: true },
      )
    }
    return result
  }

  const proExtendInfo = {
    CFBundleLocalizations: ['en', 'zh_CN'],
    NSMicrophoneUsageDescription:
      'DSMatrix 需要访问麦克风以进行语音转文字输入。/ DSMatrix uses your microphone to transcribe speech into message drafts.',
    NSDesktopFolderUsageDescription:
      'DSMatrix 需要访问桌面上的文件来完成你交给它的任务。/ DSMatrix needs Desktop files to carry out the tasks you give it.',
    NSDocumentsFolderUsageDescription:
      'DSMatrix 需要访问「文稿」中的文件来完成你交给它的任务。/ DSMatrix needs Documents files to carry out the tasks you give it.',
    NSDownloadsFolderUsageDescription:
      'DSMatrix 需要访问「下载」中的文件来完成你交给它的任务。/ DSMatrix needs Downloads files to carry out the tasks you give it.',
    NSRemovableVolumesUsageDescription:
      'DSMatrix 需要访问可移动磁盘上的项目文件。/ DSMatrix needs project files stored on removable volumes.',
    NSNetworkVolumesUsageDescription:
      'DSMatrix 需要访问网络位置上的项目文件。/ DSMatrix needs project files stored on network volumes.',
  }

  return {
    ...baseConfig,
    appId: 'app.dsmatrix.desktop',
    productName: 'DSMatrix',
    copyright: `Copyright © ${new Date().getFullYear()} bruc3van`,
    protocols: [{ name: 'DSMatrix Join Link', schemes: ['dsmatrix'] }],
    electronLanguages: ['zh-CN', 'zh_CN', 'en-US', 'en'],
    artifactName: `dsmatrix-\${version}-\${os}-\${arch}${artifactSuffix}.\${ext}`,
    // Distinct package name isolates userData and Electron single-instance lock from official DeepSeek Harness.
    extraMetadata: {
      ...(baseConfig.extraMetadata ?? {}),
      name: 'dsmatrix',
      productName: 'DSMatrix',
      version: proVersion,
      ...(typeof proManifest.description === 'string' ? { description: proManifest.description } : {}),
      ...(typeof proManifest.homepage === 'string' ? { homepage: proManifest.homepage } : {}),
      ...(proManifest.repository !== undefined ? { repository: proManifest.repository } : {}),
      ...(proManifest.author !== undefined ? { author: proManifest.author } : {}),
      ...(typeof proManifest.license === 'string' ? { license: proManifest.license } : {}),
      ...(typeof proManifest.desktopName === 'string' ? { desktopName: proManifest.desktopName } : {}),
      dshDesktopAppId: 'app.dsmatrix.desktop',
      dshProAppVersion: proVersion,
    },
    beforeBuild,
    files: [...normalizeExtraEntries(baseConfig.files), ...proFiles],
    extraResources: [...filteredBaseExtraResources, ...proExtraResources],
    mac: {
      ...(baseConfig.mac ?? {}),
      icon: join(RESOURCES_DIR, 'icon-mac.png'),
      identity: '-',
      sign: join(ROOT_DIR, 'scripts', 'sign-mac.mjs'),
      timestamp: 'none',
      hardenedRuntime: false,
      entitlements: undefined,
      entitlementsInherit: undefined,
      signIgnore: mergeSignIgnore(baseConfig.mac?.signIgnore),
      extendInfo: {
        ...(baseConfig.mac?.extendInfo ?? {}),
        ...proExtendInfo,
      },
    },
    dmg: {
      ...(baseConfig.dmg ?? {}),
      format: dmgFormat,
    },
    win: {
      ...(baseConfig.win ?? {}),
      icon: join(RESOURCES_DIR, 'icon-win.png'),
      forceCodeSigning: false,
    },
    linux: {
      ...(baseConfig.linux ?? {}),
      executableName: 'dsmatrix',
      syncDesktopName: true,
      icon: join(RESOURCES_DIR, 'icon-app.png'),
      category: 'Development',
      target: ['AppImage', 'deb'],
      desktop: {
        entry: {
          StartupWMClass: 'dsmatrix',
        },
      },
    },
    deb: {
      ...(baseConfig.deb ?? {}),
      packageName: 'dsmatrix',
      maintainer: 'bruc3van',
      synopsis: 'Open-source enterprise desktop client based on DeepSeek Harness (dsh)',
      packageCategory: 'devel',
      recommends: ['libayatana-appindicator3-1'],
      depends: [
        'libgtk-3-0',
        'libnotify4',
        'libnss3',
        'libxss1',
        'libxtst6',
        'xdg-utils',
        'libatspi2.0-0',
        'libuuid1',
        'libsecret-1-0',
        'libasound2t64 | libasound2',
        'apparmor',
      ],
      afterInstall: join(RESOURCES_DIR, 'deb-after-install.sh'),
      afterRemove: join(RESOURCES_DIR, 'deb-after-remove.sh'),
      appArmorProfile: join(RESOURCES_DIR, 'dsmatrix-deb.apparmor'),
      fpm: [
        join(RESOURCES_DIR, 'linux-package-type') + '=/opt/DSMatrix/resources/package-type',
      ],
    },
    appImage: {
      ...(baseConfig.appImage ?? {}),
      executableArgs: [],
    },
    publish: null,
  }
}
