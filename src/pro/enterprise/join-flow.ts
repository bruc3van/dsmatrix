import { randomBytes, type X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENROLLMENT_SCHEMA, isLoopbackHost, keyFingerprint, normalizeKeyFingerprint, parseAndValidateCaPem, verifyEnterpriseTlsCaBundle } from '@dsmatrix/protocol'
import { writeAtomicFile } from '../atomic-file.ts'
import { CredentialEncryptionError, DeviceKeyDecryptionError, MacKeychainAccessError } from '../security/secret-codec.ts'
import {
  tryParseUrl,
  type ActiveEnterpriseCa,
  type ControllerBaseDeps,
  type JoinResult,
  type Readiness,
  type SecretCodec,
} from './controller-types.ts'
import { discoverServer, ServerSession, SessionError } from './server-session.ts'
import {
  createNodeCaFetch,
  ENTERPRISE_CA_FILE,
  fetchSignedTlsCaUntrusted,
  isTlsCertificateError,
  removeUserEnterpriseCa,
  writeUserEnterpriseCa,
} from './tls-ca.ts'

const TRAILING_JOIN_PUNCTUATION = /[。，、；：！？）】」』》"'`,.;:!?)>}]+$/u
const LEADING_JOIN_PUNCTUATION = /^[（【「『《"'`<({]+/u

function cleanJoinCandidate(raw: string): string {
  let value = raw.trim()
  let previous = ''
  while (value !== previous) {
    previous = value
    value = value.replace(LEADING_JOIN_PUNCTUATION, '').replace(TRAILING_JOIN_PUNCTUATION, '').trim()
  }
  return value
}

/**
 * Unwrap a `dsmatrix://join?...` deep-link or extract a join URL from a pasted
 * IM notification message while preserving the `#key=` fingerprint check code.
 */
export function extractJoinAddressInput(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '') return ''
  // Custom protocol: dsmatrix://join?url=https%3A%2F%2F... or dsmatrix://join?server=...&key=...
  const deepLinkMatch = /dsmatrix:\/\/join(?:[/?#][^\s]*)?/i.exec(trimmed)
  if (deepLinkMatch !== null) {
    const link = tryParseUrl(cleanJoinCandidate(deepLinkMatch[0]))
    if (link !== undefined && link.hostname.toLowerCase() === 'join') {
      const embedded = link.searchParams.get('url') ?? link.searchParams.get('address')
      if (embedded !== null && embedded.trim() !== '') {
        const cleanedEmbedded = cleanJoinCandidate(embedded)
        if (!cleanedEmbedded.includes('#') && link.hash !== '') {
          return cleanedEmbedded + link.hash
        }
        return cleanedEmbedded
      }
      const server = link.searchParams.get('server')
      if (server !== null && server.trim() !== '') {
        const key = link.searchParams.get('key')?.trim()
        const cleanedServer = cleanJoinCandidate(server)
        return key !== undefined && key !== '' ? cleanedServer.replace(/\/+$/, '') + '/#key=' + encodeURIComponent(key) : cleanedServer
      }
    }
  }
  if (/^dsmatrix:\/\//i.test(trimmed)) {
    return trimmed
  }
  // Multi-line or IM message containing an embedded http(s) URL (possibly with #key=...)
  const httpMatch = /https?:\/\/[^\s<>"']+?(?=\s|$|[。，、；！？）】」』》])/iu.exec(trimmed)
  if (httpMatch !== null) {
    return cleanJoinCandidate(httpMatch[0])
  }
  return cleanJoinCandidate(trimmed)
}

/**
 * Read the address a person pasted. HTTPS needs nothing more. Plain HTTP —
 * common on internal networks — is accepted only with the check code from
 * the console, because the organisation's keys then cross the network in the
 * clear and the code is the only way to tell them from a stranger's. This
 * machine (127.0.0.1, localhost) is exempt, for trying the server out.
 */
export function parseJoinAddress(input: string): JoinAddress | { problem: JoinAddressProblem } {
  const text = extractJoinAddressInput(input)
  if (text === '') return { problem: 'empty' }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text)
  } catch {
    return { problem: 'invalid' }
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return { problem: 'invalid' }
  const code = new URLSearchParams(url.hash.replace(/^#/, '')).get('key')
  const fingerprint = code === null ? undefined : normalizeKeyFingerprint(code)
  if (code !== null && fingerprint === undefined) return { problem: 'bad-code' }
  const loopback = isLoopbackHost(url.hostname)
  if (url.protocol === 'http:' && fingerprint === undefined && !loopback) return { problem: 'needs-code' }
  return { server: url.origin, ...fingerprint !== undefined && { fingerprint } }
}

/** What the confirmation can tell the person about the address they gave. */
export interface JoinAddress { server: string; fingerprint?: string }
export type JoinAddressProblem = 'empty' | 'invalid' | 'needs-code' | 'bad-code'

export interface JoinCheck {
  /** The organisation's keys will be checked against the code in the address. */
  checked: boolean
  /** The server is reached over plain HTTP. */
  plainHttp: boolean
  /** True when the server uses an enterprise custom root CA verified via `#key=`. */
  customCa?: boolean
}

export type JoinPreviewResult =
  | { ok: true; organization: { id: string; name: string }; server: string; check: JoinCheck }
  | { ok: false; error: string }

export interface JoinFlowDeps extends Pick<
  ControllerBaseDeps,
  | 'root'
  | 'joinedPath'
  | 'personalChoicePath'
  | 'options'
  | 'state'
  | 'zh'
  | 'isAborted'
  | 'errorDetail'
  | 'explainJoinFailure'
  | 'callbackPage'
  | 'isPersonalAllowed'
  | 'organizationName'
> {
  readonly clearRetiredNotice: () => void
  readonly activeEnterpriseCa: () => ActiveEnterpriseCa | undefined
}

export function createJoinFlow(deps: JoinFlowDeps) {
  const {
    root,
    joinedPath,
    personalChoicePath,
    options,
    state,
    zh,
    isAborted,
    errorDetail,
    explainJoinFailure,
    callbackPage,
    isPersonalAllowed,
    organizationName,
    clearRetiredNotice,
    activeEnterpriseCa,
  } = deps

  async function prepareJoinTarget(input: string): Promise<
    | {
      ok: true
      organization: { id: string; name: string }
      server: string
      fingerprint?: string
      check: JoinCheck
      trialCa?: { serverOrigin: string; pem: string; certs: X509Certificate[] }
      checkCodeMismatch: () => string
    }
    | { ok: false; error: string }
  > {
    if (state.source.kind !== 'personal') return { ok: false, error: zh('这台电脑已经由组织管理', 'This computer is already managed by an organisation') }
    const address = parseJoinAddress(input)
    if ('problem' in address) {
      const messages: Record<JoinAddressProblem, string> = {
        'empty': zh('请先填写加入地址', 'Enter the join address first'),
        'invalid': zh('加入地址格式不正确。请粘贴组织管理员提供的完整加入地址。', 'Invalid join address. Paste the full join address from your administrator.'),
        'bad-code': zh('加入地址末尾的校验码不完整。请向管理员/IT 索取完整的加入地址。', 'The check code at the end of the address is incomplete. Ask your administrator/IT for the complete join address.'),
        'needs-code': zh('这是 HTTP 地址：请向管理员/IT 索取完整的加入地址（末尾带 #key= 校验码）。', 'This is an HTTP address: ask your administrator/IT for the complete join address (it ends with #key= and a check code).'),
      }
      return { ok: false, error: messages[address.problem] }
    }
    const { server, fingerprint } = address
    const checkCodeMismatch = (): string => zh(
      '组织公钥和加入地址里的校验码对不上。可能是地址抄错了、组织换过公钥，也可能有人冒充这个服务端；请向管理员/IT 索取新的完整加入地址。',
      'The organisation\'s keys do not match the check code in the join address. The address may be mistyped or out of date after a key change, or someone may be posing as this server; ask your administrator/IT for a new complete join address.')
    let organization: { id: string; name: string }
    let discoveredFingerprint: string | undefined
    let trialCa: { serverOrigin: string; pem: string; certs: X509Certificate[] } | undefined
    try {
      const discovered = await discoverServer(server, options.fetchImpl ?? fetch, options.chinese)
      organization = discovered.organization
      discoveredFingerprint = discovered.keyFingerprint
    } catch (error) {
      if (server.startsWith('https:') && isTlsCertificateError(error)) {
        if (fingerprint === undefined) {
          return {
            ok: false,
            error: zh(
              '该 HTTPS 服务端使用了未被系统信任的自签证书。请使用管理员提供的含 #key= 校验码的完整加入地址，或先将企业根证书导入系统信任库。',
              'This HTTPS server uses an untrusted self-signed certificate. Use the full join address with #key= from your administrator, or install the enterprise root CA in the OS trust store.',
            ),
          }
        }
        let caResponse: { status: number; body?: unknown }
        try {
          caResponse = await (options.fetchTlsCaUntrusted ?? fetchSignedTlsCaUntrusted)(server)
        } catch (bootstrapError) {
          return {
            ok: false,
            error: zh(
              '无法从该自签 HTTPS 服务端拉取企业 CA 证书。',
              'Could not fetch the enterprise CA bundle from this self-signed HTTPS server.',
            ) + ' (' + errorDetail(bootstrapError) + ')',
          }
        }
        if (caResponse.status === 404) {
          return {
            ok: false,
            error: zh(
              '该服务端使用自签 HTTPS 证书，且未配置 DSMATRIX_TLS_CA_FILE 下发根证书。请联系管理员配置企业 CA 或将根证书导入系统信任库。',
              'This server uses a self-signed HTTPS certificate and has not configured DSMATRIX_TLS_CA_FILE. Ask your administrator to configure it or trust the root CA on this device.',
            ),
          }
        }
        if (caResponse.status !== 200) {
          return {
            ok: false,
            error: zh(
              '拉取企业 CA 证书失败（HTTP ' + String(caResponse.status) + '）。',
              'Failed to fetch the enterprise CA bundle (HTTP ' + String(caResponse.status) + ').',
            ),
          }
        }
        const verifiedCa = verifyEnterpriseTlsCaBundle(caResponse.body, {
          expectedServerOrigin: server,
          expectedFingerprint: fingerprint,
        })
        if (!verifiedCa.ok) {
          return { ok: false, error: checkCodeMismatch() }
        }
        let parsedCa: ReturnType<typeof parseAndValidateCaPem>
        try {
          parsedCa = parseAndValidateCaPem(verifiedCa.value.caPem)
        } catch {
          return { ok: false, error: checkCodeMismatch() }
        }
        trialCa = { serverOrigin: server, pem: parsedCa.pem, certs: parsedCa.certs }
        try {
          const discoverWithCa = async () => options.withTrialTlsCa !== undefined
            ? await discoverServer(server, options.fetchImpl ?? fetch, options.chinese)
            : await discoverServer(server, createNodeCaFetch(parsedCa.pem), options.chinese)
          const discovered = options.withTrialTlsCa !== undefined
            ? await options.withTrialTlsCa(trialCa, discoverWithCa)
            : await discoverWithCa()
          organization = discovered.organization
          discoveredFingerprint = discovered.keyFingerprint
        } catch (retryError) {
          return {
            ok: false,
            error: retryError instanceof SessionError ? retryError.message : zh(
              '已校验企业 CA，但连接该 HTTPS 服务端时证书校验仍未通过（请确认服务端证书 SAN 包含当前域名或 IP）。',
              'The enterprise CA was verified, but TLS validation still failed (ensure the server certificate SAN matches this hostname or IP).',
            ) + ' (' + errorDetail(retryError) + ')',
          }
        }
      } else {
        return {
          ok: false,
          error: error instanceof SessionError ? error.message : zh(
            '无法连接这个企业服务器。请检查网络或公司 VPN 后重试；如果仍然失败，请联系管理员/IT。',
            'This organisation server cannot be reached. Check your network or company VPN and try again; if it still fails, contact your administrator/IT.') + ' (' + errorDetail(error) + ')',
        }
      }
    }
    if (fingerprint !== undefined && discoveredFingerprint !== undefined && discoveredFingerprint !== fingerprint) {
      return { ok: false, error: checkCodeMismatch() }
    }
    return {
      ok: true,
      organization,
      server,
      ...(fingerprint !== undefined && { fingerprint }),
      check: {
        checked: fingerprint !== undefined,
        plainHttp: server.startsWith('http:'),
        ...(trialCa !== undefined && { customCa: true }),
      },
      ...(trialCa !== undefined && { trialCa }),
      checkCodeMismatch,
    }
  }

  /** Discover and validate an organisation join target without opening the browser or writing files. */
  async function previewJoinOrganisation(input: string): Promise<JoinPreviewResult> {
    const target = await prepareJoinTarget(input)
    if (!target.ok) return target
    return {
      ok: true,
      organization: target.organization,
      server: target.server,
      check: target.check,
    }
  }

  /**
   * Join an organisation from the client's settings, on a machine IT does not
   * manage. The person signs in first, in their own browser; only then does
   * the server hand over the organisation's keys, and only then is anything
   * written. `confirm` is asked between finding the server and opening the
   * browser, with the organisation's name. The caller restarts on success.
   */
  async function joinOrganisation(input: string, confirm: (organization: string, server: string, check: JoinCheck, organizationId?: string) => Promise<boolean>, signal?: AbortSignal): Promise<JoinResult> {
    if (state.joinInFlight) {
      return {
        ok: false,
        error: zh('已有加入组织流程正在进行中，请稍候。', 'An organisation join is already in progress. Please wait.'),
      }
    }
    state.joinInFlight = true
    try {
      return await runJoinOrganisation(input, confirm, signal)
    } finally {
      state.joinInFlight = false
    }
  }

  async function runJoinOrganisation(input: string, confirm: (organization: string, server: string, check: JoinCheck, organizationId?: string) => Promise<boolean>, signal?: AbortSignal): Promise<JoinResult> {
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    const target = await prepareJoinTarget(input)
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    if (!target.ok) return { ok: false, error: target.error }
    const { organization, server, fingerprint, check, trialCa, checkCodeMismatch } = target
    if (!await confirm(organization.name, server, check, organization.id)) return { ok: false, cancelled: true }
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    let secrets: SecretCodec
    try {
      secrets = await options.secrets()
    } catch (error) {
      return { ok: false, error: zh('企业登录已暂停。', 'Organisation sign-in is paused. ') + errorDetail(error) }
    }
    const trialFetch = trialCa !== undefined && options.withTrialTlsCa === undefined
      ? createNodeCaFetch(trialCa.pem)
      : options.fetchImpl
    const trial = new ServerSession({
      // Keys are not known yet; nothing signed is verified before fetchEnrollment.
      enrollment: { schema: ENROLLMENT_SCHEMA, version: 1, server, organization, keys: [] },
      home: root,
      secrets,
      openBrowser: options.openBrowser,
      clientVersion: options.clientVersion,
      chinese: options.chinese,
      fetchImpl: trialFetch,
      callbackPage: callbackPage(),
    })
    const executeJoin = async (): Promise<JoinResult> => {
      const temporary = `${joinedPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
      const userCaPath = join(root, ENTERPRISE_CA_FILE)
      const previousEnrollment = existsSync(joinedPath) ? readFileSync(joinedPath) : undefined
      const previousUserCa = existsSync(userCaPath) ? readFileSync(userCaPath, 'utf8') : undefined
      const previousPersonalChoice = existsSync(personalChoicePath) ? readFileSync(personalChoicePath) : undefined
      let wroteUserCa = false
      let wroteEnrollment = false
      let removedPersonalChoice = false
      try {
        await trial.signIn(signal)
        options.focusApp?.()
        const enrollment = await trial.fetchEnrollment(signal)
        if (fingerprint !== undefined && keyFingerprint(enrollment.keys) !== fingerprint) {
          throw new SessionError('invalid-response', checkCodeMismatch())
        }
        mkdirSync(root, { recursive: true, mode: 0o700 })
        if (trialCa !== undefined) {
          const caPath = writeUserEnterpriseCa(root, trialCa.pem)
          wroteUserCa = true
          options.onTlsCaChanged?.({
            serverOrigin: server,
            path: caPath,
            pem: trialCa.pem,
            certs: trialCa.certs,
            source: 'user',
          })
        }
        writeFileSync(temporary, JSON.stringify(enrollment, undefined, 2) + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temporary, joinedPath)
        wroteEnrollment = true
        rmSync(personalChoicePath, { force: true })
        removedPersonalChoice = true
        clearRetiredNotice()
        options.log('[enterprise] joined ' + enrollment.organization.id + ' at ' + server)
        return { ok: true, organization: enrollment.organization.name }
      } catch (error) {
        try {
          rmSync(temporary, { force: true })
        } catch (rollbackError) {
          options.log('[enterprise] join rollback temp cleanup warning: ' + errorDetail(rollbackError))
        }
        if (wroteEnrollment) {
          try {
            if (previousEnrollment !== undefined) {
              writeAtomicFile(joinedPath, previousEnrollment)
            } else {
              rmSync(joinedPath, { force: true })
            }
          } catch (rollbackError) {
            options.log('[enterprise] join rollback enrollment warning: ' + errorDetail(rollbackError))
          }
        }
        if (removedPersonalChoice && previousPersonalChoice !== undefined) {
          try {
            writeFileSync(personalChoicePath, previousPersonalChoice, { mode: 0o600 })
          } catch (rollbackError) {
            options.log('[enterprise] join rollback personal-mode warning: ' + errorDetail(rollbackError))
          }
        }
        if (wroteUserCa) {
          try {
            if (previousUserCa !== undefined) {
              try {
                writeUserEnterpriseCa(root, previousUserCa)
              } catch {
                removeUserEnterpriseCa(root)
              }
            } else {
              removeUserEnterpriseCa(root)
            }
            options.onTlsCaChanged?.(activeEnterpriseCa())
          } catch (rollbackError) {
            options.log('[enterprise] join rollback CA warning: ' + errorDetail(rollbackError))
          }
        }
        // Leave nothing half-joined: mark any newly registered server device as left, then clear local credentials.
        await trial.leave().catch(() => undefined)
        await trial.signOut().catch(() => undefined)
        try {
          trial.forgetDevice()
        } catch (_cleanupFailed) {
          // Best-effort cleanup of local device key file.
        }
        if (error instanceof SessionError && error.kind === 'cancelled') return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
        return { ok: false, error: explainJoinFailure(error) }
      }
    }
    if (trialCa !== undefined && options.withTrialTlsCa !== undefined) {
      return await options.withTrialTlsCa(trialCa, executeJoin)
    }
    return await executeJoin()
  }

  function buildCredentialEncryptionReadiness(
    error: CredentialEncryptionError,
    interactive: boolean,
    gateOverride?: { organization: string; server: string; personalAllowed: boolean },
  ): Readiness {
    const personalAllowed = gateOverride?.personalAllowed ?? isPersonalAllowed()
    const gate = gateOverride ?? {
      organization: organizationName() ?? (state.source.kind === 'server' ? state.source.enrollment.organization.name : ''),
      server: state.source.kind === 'server' ? state.source.enrollment.server : '',
      personalAllowed,
    }
    if (error instanceof DeviceKeyDecryptionError) {
      if (interactive) {
        return {
          kind: 'sign-in',
          ...gate,
          reason: zh(
            '由于系统环境发生变化，本机原有的登录凭据已失效，请重新登录以验证当前设备。',
            'Your saved device credentials are no longer valid after a system environment change. Sign in again to re-enrol this device.',
          ),
        }
      }
      return {
        kind: 'blocked',
        title: zh('本地设备凭据已失效', 'Device credentials need to be reset'),
        reason: zh(
          '由于系统环境发生变化（常见于云桌面重建、系统迁移或重置），本机原有的登录凭据已失效。点击「重置设备凭据并重新登录」可重新验证当前设备，本地会话与工作区文件不受影响。',
          'Your saved device credentials are no longer valid after a system environment change (for example, after a cloud desktop rebuild or system reset). Click "Reset device credentials and sign in" to re-enrol this device. Your local conversations and files will not be removed.',
        ),
        personalAllowed,
        recoverableDeviceKey: true,
      }
    }
    const genericReason = error instanceof MacKeychainAccessError
      ? zh(
          '无法访问 macOS 系统钥匙串，请允许 DSMatrix 访问钥匙串后重试。',
          error.message,
        )
      : zh(
          '系统凭据加密服务当前不可用，请检查系统账户锁屏或凭据存储服务状态后重试。',
          error.message,
        )
    if (interactive) {
      return { kind: 'sign-in', ...gate, reason: genericReason }
    }
    return {
      kind: 'blocked',
      title: error instanceof MacKeychainAccessError
        ? zh('需要钥匙串访问权限', 'Keychain access required')
        : zh('凭据加密服务不可用', 'Credential encryption unavailable'),
      reason: genericReason,
      personalAllowed,
    }
  }

  return {
    prepareJoinTarget,
    previewJoinOrganisation,
    joinOrganisation,
    buildCredentialEncryptionReadiness,
  }
}
