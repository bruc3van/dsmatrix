import type { SecretCodec } from '../enterprise/server-session.ts'
import { openMacKeychain } from './mac-keychain.ts'

export class CredentialEncryptionError extends Error {}

export class DeviceKeyDecryptionError extends CredentialEncryptionError {}

export class MacKeychainAccessError extends CredentialEncryptionError {
  readonly restartRequired: boolean
  readonly cancelled: boolean

  constructor(message: string, options: { readonly restartRequired?: boolean; readonly cancelled?: boolean } = {}) {
    super(message)
    this.restartRequired = options.restartRequired === true
    this.cancelled = options.cancelled === true
  }
}

export interface KeychainProbe {
  silently<T>(action: () => T): T
  needsAuthorization(application: string): boolean
}

export interface SecretCodecDependencies {
  readonly platform: NodeJS.Platform
  readonly isEncryptionAvailable: () => boolean
  readonly encryptString: (plain: string) => Buffer
  readonly decryptString: (cipher: Buffer) => string
  readonly applicationName: string
  readonly chinese: () => boolean
  readonly allowPlaintextFallback?: boolean
  readonly openKeychain?: () => KeychainProbe
  readonly confirmAuthorization?: (options: {
    readonly title: string
    readonly message: string
    readonly detail: string
    readonly buttons: readonly string[]
    readonly defaultId: number
    readonly cancelId: number
  }) => Promise<number>
}

export function createPlatformSecretCodecManager(deps: SecretCodecDependencies): () => Promise<SecretCodec> | SecretCodec {
  const encryptedCodec: SecretCodec = {
    encrypted: true,
    isAvailable: () => {
      try {
        if (deps.platform === 'darwin') {
          if (!deps.openKeychain) return false
          return deps.openKeychain().silently(() => deps.isEncryptionAvailable())
        }
        return deps.isEncryptionAvailable()
      } catch {
        return false
      }
    },
    seal: (plain) => {
      try {
        return deps.encryptString(plain).toString('base64')
      } catch (error) {
        if (error instanceof CredentialEncryptionError) throw error
        throw new CredentialEncryptionError(
          'Failed to encrypt enterprise credentials: ' + (error instanceof Error ? error.message : String(error)),
          { cause: error },
        )
      }
    },
    open: (sealed) => deps.decryptString(Buffer.from(sealed, 'base64')),
  }
  const plainCodec: SecretCodec = {
    encrypted: false,
    seal: (plain) => plain,
    open: (sealed) => sealed,
  }

  let inFlight: Promise<SecretCodec> | undefined
  let previousAccessDenied = false

  async function authorizeMacKeychain(): Promise<SecretCodec> {
    const zh = deps.chinese()
    const retryPrompt = zh
      ? '客户端未获得钥匙串访问权限。请点击「重试」，并在接下来的 macOS 系统弹窗中点按「始终允许」。'
      : 'Keychain access was not granted. Click Retry and choose Always Allow in the macOS system dialog.'

    if (!deps.openKeychain) {
      throw new MacKeychainAccessError(zh
        ? '无法加载登录钥匙串检测模块，已阻止明文降级存储。'
        : 'Login keychain probe is unavailable; refusing plaintext fallback.')
    }

    let keychain: KeychainProbe
    let needsAuthorization: boolean
    try {
      keychain = deps.openKeychain()
      needsAuthorization = keychain.needsAuthorization(deps.applicationName)
    } catch {
      throw new MacKeychainAccessError(zh
        ? '无法访问登录钥匙串。请在「钥匙串访问」中确认已设置并解锁登录钥匙串，再重试。'
        : 'The login keychain is unavailable. In Keychain Access, check that the login keychain is present and unlocked, then try again.')
    }

    const interactivePrompt = needsAuthorization || previousAccessDenied
    if (interactivePrompt && deps.confirmAuthorization) {
      const answer = await deps.confirmAuthorization({
        title: 'DSMatrix',
        message: zh ? '允许访问钥匙串' : 'Allow Keychain access',
        detail: zh
          ? '为了安全保存你的企业登录凭据，macOS 会弹出一个钥匙串授权提示。请在接下来的系统弹窗中点按「始终允许」，避免后续重复弹窗。'
          : `To encrypt your organisation sign-in credentials on this Mac, macOS will request access to "${deps.applicationName} Safe Storage". Choose Always Allow in the system dialog to avoid repeated prompts.`,
        buttons: zh ? ['稍后', '继续'] : ['Not Now', 'Continue'],
        defaultId: 0,
        cancelId: 0,
      })
      if (answer !== 1) {
        throw new MacKeychainAccessError(
          zh ? '已取消钥匙串授权。需要时可重试。' : 'Keychain authorisation was cancelled. You can try again when ready.',
          { cancelled: true },
        )
      }
    }

    const available = interactivePrompt
      ? deps.isEncryptionAvailable()
      : keychain.silently(() => deps.isEncryptionAvailable())
    if (available) {
      previousAccessDenied = false
      return encryptedCodec
    }

    if (previousAccessDenied) {
      throw new MacKeychainAccessError(
        zh
          ? '钥匙串访问在当前进程内仍被系统拒绝。请重启客户端，并在接下来的 macOS 系统弹窗中点按「始终允许」。'
          : 'Keychain access is still denied in this process. Restart the app and choose Always Allow in the macOS system dialog.',
        { restartRequired: true },
      )
    }

    previousAccessDenied = true
    throw new MacKeychainAccessError(retryPrompt, { restartRequired: false })
  }

  return () => {
    if (deps.platform !== 'darwin') {
      if (deps.isEncryptionAvailable()) return encryptedCodec
      if (deps.allowPlaintextFallback === true) return plainCodec
      const zh = deps.chinese()
      if (deps.platform === 'linux') {
        throw new CredentialEncryptionError(zh
          ? '当前 Linux 会话未启用或未解锁系统密钥环（GNOME Keyring 或 KWallet），已拒绝明文保存企业凭据。请安装并启动 gnome-keyring（含 libsecret-1-0）或 KWallet，并在桌面会话中解锁默认登录密钥环后重试。'
          : 'System keyring encryption (GNOME Keyring or KWallet) is unavailable or locked in this Linux session; refusing to store enterprise credentials in plaintext. Install and start gnome-keyring (with libsecret-1-0) or KWallet, unlock the login keyring in your desktop session, and try again.')
      }
      if (deps.platform === 'win32') {
        throw new CredentialEncryptionError(zh
          ? '当前 Windows 凭据加密服务（DPAPI）不可用，已拒绝明文保存企业凭据。请检查 Windows 用户凭据保护服务状态后重试。'
          : 'Windows credential encryption (DPAPI) is unavailable; refusing to store enterprise credentials in plaintext. Check the Windows user credential service and try again.')
      }
      throw new CredentialEncryptionError(zh
        ? '当前系统未启用安全凭据加密服务，已拒绝明文保存企业凭据。请启用并解锁系统密钥环后重试。'
        : 'System credential encryption is unavailable; refusing to store enterprise credentials in plaintext. Enable and unlock a system keyring and try again.')
    }
    inFlight ??= authorizeMacKeychain().catch((error: unknown) => {
      inFlight = undefined
      throw error
    })
    return inFlight
  }
}

export function defaultOpenMacKeychain(runtimeRoot: string): KeychainProbe {
  return openMacKeychain(runtimeRoot)
}
