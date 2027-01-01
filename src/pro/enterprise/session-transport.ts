import { CredentialEncryptionError, DeviceKeyDecryptionError, MacKeychainAccessError } from '../security/secret-codec.ts'
import { readJsonCapped } from './bounded-fetch.ts'
import {
  accessRefusedMessage,
  CALLBACK_HTML,
  CALLBACK_PROGRESS_HTML,
  callbackFinishScript,
  clockSkewMessage,
  deviceLimitMessage,
  deviceMismatchMessage,
  drainResponse,
  errorDetail,
  fileStamp,
  isAborted,
  LOCAL_SESSION_FILE,
  malformedServerMessage,
  parseRetryAfterMs,
  readJson,
  retiredMessage,
  SessionError,
  serverUnavailableMessage,
  signInAgainMessage,
  signInRefusedMessage,
  TERMINAL_SESSION_ERROR_CODES,
  terminalSessionError,
  unreachableMessage,
  withDetail,
  writePrivate,
  zh,
  type DeviceFile,
  type ServerSessionOptions,
  type SessionFile,
} from './session-helpers.ts'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, type EnrollResponse, OAUTH_CLIENT_ID, pkceChallenge, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_LEASE_HEADER, type TokenResponse } from '@dsmatrix/protocol'
import { createPrivateKey, generateKeyPairSync, type KeyObject, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'

export * from './session-helpers.ts'

export class SessionTransport {
  /** @internal */ readonly options: ServerSessionOptions
  /** @internal */ readonly fetch: typeof fetch
  /** @internal */ accessToken: string | undefined
  /** @internal */ accessExpiresAt = 0
  /** @internal */ sessionEpoch = 0
  /** @internal */ signInInFlight: Promise<void> | undefined
  /** @internal */ activitySupported = true
  /** @internal */ sessionDecryptedCache: { stamp: string; value: SessionFile | undefined } | undefined
  /** @internal */ deviceDecryptedCache: { stamp: string; value: { record: DeviceFile; privateKey: KeyObject } } | undefined
  /** @internal */ deviceIdCache: { stamp: string; value: string | undefined } | undefined
  /** @internal */ refreshing: Promise<void> | undefined
  /** @internal */ enrolling: Promise<void> | undefined

  constructor(options: ServerSessionOptions) {
    this.options = options
    this.fetch = options.fetchImpl ?? fetch
  }

  /** @internal */ get server(): string { return this.options.enrollment.server }
  /** @internal */ get deviceFile(): string { return join(this.options.home, 'device.json') }
  /** @internal */ get sessionFile(): string { return join(this.options.home, LOCAL_SESSION_FILE) }

  credentialProtection(): 'os' | 'file-permissions' { return this.options.secrets.encrypted ? 'os' : 'file-permissions' }

  /** @internal */ readSession(): SessionFile | undefined {
    const stamp = fileStamp(this.sessionFile)
    if (stamp === undefined) {
      this.sessionDecryptedCache = undefined
      return undefined
    }
    if (this.sessionDecryptedCache !== undefined && this.sessionDecryptedCache.stamp === stamp) {
      return this.sessionDecryptedCache.value
    }
    const stored = readJson<SessionFile & { sealed?: string }>(this.sessionFile)
    if (stored?.server !== this.server || typeof stored.sealed !== 'string') {
      this.sessionDecryptedCache = { stamp, value: undefined }
      return undefined
    }
    try {
      const value: SessionFile = { server: stored.server, user: stored.user, refreshToken: this.options.secrets.open(stored.sealed) }
      this.sessionDecryptedCache = { stamp, value }
      return value
    } catch {
      this.sessionDecryptedCache = { stamp, value: undefined }
      return undefined
    }
  }

  /** @internal */ sealSecret(plain: string): string {
    try {
      return this.options.secrets.seal(plain)
    } catch (error) {
      if (error instanceof CredentialEncryptionError) throw error
      throw new CredentialEncryptionError('Failed to encrypt enterprise credentials: ' + errorDetail(error), { cause: error })
    }
  }

  /** @internal */ isCodecHealthyForDeviceKeyRecovery(): boolean {
    if (!this.options.secrets.encrypted || typeof this.options.secrets.isAvailable !== 'function') {
      return false
    }
    try {
      if (!this.options.secrets.isAvailable()) return false
      const probe = 'dsmatrix-credential-probe'
      const sealed = this.options.secrets.seal(probe)
      return this.options.secrets.open(sealed) === probe
    } catch {
      return false
    }
  }

  /** @internal */ writeSession(session: SessionFile): void {
    writePrivate(this.sessionFile, JSON.stringify({
      server: session.server, user: session.user, sealed: this.sealSecret(session.refreshToken),
      encrypted: this.options.secrets.encrypted,
    }, undefined, 2) + '\n')
    const stamp = fileStamp(this.sessionFile)
    this.sessionDecryptedCache = stamp !== undefined ? { stamp, value: session } : undefined
  }

  /** @internal */ device(): { record: DeviceFile; privateKey: KeyObject } {
    let stamp: string | undefined
    try {
      const info = statSync(this.deviceFile, { bigint: true })
      stamp = `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new CredentialEncryptionError('Failed to inspect enterprise device key file: ' + errorDetail(error))
      }
      stamp = undefined
    }
    if (stamp !== undefined && this.deviceDecryptedCache !== undefined && this.deviceDecryptedCache.stamp === stamp) {
      return this.deviceDecryptedCache.value
    }
    let stored: DeviceFile | undefined
    if (stamp !== undefined) {
      let raw: string
      try {
        raw = readFileSync(this.deviceFile, 'utf8')
      } catch (error) {
        throw new CredentialEncryptionError('Failed to read enterprise device key file: ' + errorDetail(error))
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        const message = 'Enterprise device key file is corrupted: ' + errorDetail(error)
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
      if (
        parsed === null
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
        || typeof (parsed as DeviceFile).server !== 'string'
        || typeof (parsed as DeviceFile).privateKey !== 'string'
      ) {
        const message = 'Enterprise device key file has an invalid structure'
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
      stored = parsed as DeviceFile
    }
    if (stored?.server === this.server) {
      try {
        const value = { record: stored, privateKey: createPrivateKey(this.options.secrets.open(stored.privateKey)) }
        if (stamp !== undefined) this.deviceDecryptedCache = { stamp, value }
        return value
      } catch (error) {
        if (error instanceof CredentialEncryptionError || error instanceof MacKeychainAccessError) throw error
        const message = 'Failed to decrypt enterprise device private key: ' + errorDetail(error)
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const record: DeviceFile = {
      server: this.server,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: this.sealSecret(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }
    writePrivate(this.deviceFile, JSON.stringify(record, undefined, 2) + '\n')
    const nextStamp = fileStamp(this.deviceFile)
    const value = { record, privateKey }
    this.deviceDecryptedCache = nextStamp !== undefined ? { stamp: nextStamp, value } : undefined
    this.deviceIdCache = undefined
    return value
  }

  isSignedIn(): boolean { return this.readSession() !== undefined }

  user(): TokenResponse['user'] | undefined { return this.readSession()?.user }

  deviceId(): string | undefined {
    const stamp = fileStamp(this.deviceFile)
    if (stamp === undefined) {
      this.deviceIdCache = undefined
      this.deviceDecryptedCache = undefined
      return undefined
    }
    if (this.deviceIdCache !== undefined && this.deviceIdCache.stamp === stamp) {
      return this.deviceIdCache.value
    }
    const value = readJson<DeviceFile>(this.deviceFile)?.deviceId
    this.deviceIdCache = { stamp, value }
    return value
  }

  signIn(signal?: AbortSignal): Promise<void> {
    this.signInInFlight ??= this.runSignIn(signal).finally(() => { this.signInInFlight = undefined })
    return this.signInInFlight
  }

  /** @internal */ async runSignIn(signal?: AbortSignal): Promise<void> {
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('base64url')
    const copy = {
      done: 'Signed in',
      failed: 'Sign-in did not complete',
      doneDetail: 'You can return to DSMatrix.',
      failedDetail: 'Return to DSMatrix and sign in again.',
      working: 'Finishing sign-in…',
      workingDetail: 'Keep this tab open while DSMatrix confirms your account and enrols this device.',
      lang: 'en',
      ...this.options.callbackPage,
    }
    let server: Server | undefined
    const callbackResponses = new Set<ServerResponse>()
    // Once the outcome is decided, a late or repeated callback (a reload, a
    // redirect arriving after a timeout) gets the final page at once instead of
    // a progress stream nothing would ever finish.
    let settled: boolean | undefined
    let settledDetail: string | undefined
    const finishCallback = (ok: boolean, detailOverride?: string): void => {
      // Token exchange and device enrolment happen after the redirect. The
      // response stays open so the browser cannot claim success before both have finished.
      if (settled !== undefined) return
      settled = ok
      settledDetail = detailOverride
      const detail = ok ? (copy.doneDetail ?? '') : (detailOverride ?? copy.failedDetail ?? '')
      const script = callbackFinishScript(ok, ok ? copy.done : copy.failed, detail)
      for (const response of callbackResponses) {
        if (!response.destroyed && !response.writableEnded) response.end(script)
      }
      callbackResponses.clear()
    }
    if (signal?.aborted === true) {
      throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
        '登录没有完成。请回到客户端重新登录。',
        'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
    }
    try {
      const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          signal?.removeEventListener('abort', abort)
        }
        const abort = (): void => {
          cleanup()
          reject(new SessionError('cancelled', withDetail(zh(this.options.chinese,
            '登录没有完成。请回到客户端重新登录。',
            'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled')))
        }
        timer = setTimeout(() => {
          cleanup()
          reject(new SessionError('cancelled', withDetail(zh(this.options.chinese,
            '等待浏览器登录超时。请回到客户端重新登录；如果企业登录页无法打开，请检查网络或公司 VPN。',
            'Waiting for browser sign-in timed out. Return to the client and sign in again; if the organisation sign-in page did not open, check your network or company VPN.'), 'sign-in timed out')))
        }, this.options.signInTimeoutMs ?? 5 * 60_000)
        signal?.addEventListener('abort', abort, { once: true })
        const callbackHeaders = {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        }
        const safeStateEqual = (candidate: string | null): boolean => {
          if (candidate === null) return false
          const a = Buffer.from(candidate, 'utf8')
          const b = Buffer.from(state, 'utf8')
          return a.length === b.length && timingSafeEqual(a, b)
        }
        server = createServer((req, res) => {
          const listenAddr = server?.address()
          const listenPort = typeof listenAddr === 'object' && listenAddr !== null ? listenAddr.port : 0
          const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
          if (reqHost !== '' && reqHost !== `127.0.0.1:${String(listenPort)}` && reqHost !== '127.0.0.1') {
            res.writeHead(400).end()
            return
          }
          let url: URL
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1')
          } catch {
            res.writeHead(400).end()
            return
          }
          if (url.pathname !== '/callback') { res.writeHead(404).end(); return }
          const stateMatched = safeStateEqual(url.searchParams.get('state'))
          const callbackError = stateMatched ? url.searchParams.get('error') : null
          if (callbackError !== null) {
            const errorCode = url.searchParams.get('error_description') ?? callbackError
            const detail = errorCode === 'user_disabled'
              ? zh(this.options.chinese, '你的账号已被管理员停用，请联系 IT 管理员。', 'Your account has been disabled by your administrator. Please contact IT.')
              : errorCode === 'email_unverified'
                ? zh(this.options.chinese, '身份提供商未返回已验证的邮箱地址，无法完成账号匹配。请先完成邮箱验证，或联系 IT 管理员。', 'Your identity provider did not return a verified email address. Verify your email or contact IT.')
                : errorCode === 'not_a_member' || errorCode === 'not_in_directory'
                ? zh(this.options.chinese, '你的账号尚未开通本组织权限，请联系 IT 管理员。', 'Your account is not enabled for this organisation. Please contact IT.')
                : errorCode === 'wrong_organization'
                  ? zh(this.options.chinese, '请使用公司指定的组织账号登录。', 'Please sign in with your organisation account.')
                  : signInRefusedMessage(this.options.chinese, errorCode)
            res.writeHead(200, callbackHeaders)
            res.end(CALLBACK_HTML(false, copy.failed, detail, copy.lang))
            cleanup()
            reject(new SessionError(errorCode === 'user_disabled' ? 'device-revoked' : 'sign-in-required', detail))
            return
          }
          const ok = stateMatched && url.searchParams.get('code') !== null
          res.writeHead(ok ? 200 : 400, callbackHeaders)
          if (!ok) {
            res.end(CALLBACK_HTML(false, copy.failed, copy.failedDetail ?? '', copy.lang))
            return
          }
          if (settled !== undefined) {
            res.end(CALLBACK_HTML(settled, settled ? copy.done : copy.failed, settled ? copy.doneDetail ?? '' : (settledDetail ?? copy.failedDetail ?? ''), copy.lang))
            return
          }
          res.write(CALLBACK_PROGRESS_HTML(copy.working ?? 'Finishing sign-in…', copy.workingDetail ?? '', copy.lang))
          callbackResponses.add(res)
          res.on('close', () => { callbackResponses.delete(res) })
          cleanup()
          const address = server?.address()
          resolve({ code: url.searchParams.get('code') ?? '', redirectUri: 'http://127.0.0.1:' + String(typeof address === 'object' && address !== null ? address.port : 0) + '/callback' })
        })
        server.on('error', (error) => {
          cleanup()
          reject(new SessionError('network', withDetail(zh(this.options.chinese,
            '无法在本机接收浏览器登录结果。请检查安全软件、代理或浏览器设置后重试；如果仍然失败，请联系管理员/IT。',
            'The browser sign-in result could not be received on this computer. Check security software, proxy or browser settings and try again; if it still fails, contact your administrator/IT.'), 'loopback listener failed: ' + error.message)))
        })
        server.listen(0, '127.0.0.1', () => {
          const address = server?.address()
          const port = typeof address === 'object' && address !== null ? address.port : 0
          const authorize = new URL(API.authorize, this.server)
          authorize.searchParams.set('response_type', 'code')
          authorize.searchParams.set('client_id', OAUTH_CLIENT_ID)
          authorize.searchParams.set('redirect_uri', 'http://127.0.0.1:' + String(port) + '/callback')
          authorize.searchParams.set('code_challenge', pkceChallenge(verifier))
          authorize.searchParams.set('code_challenge_method', 'S256')
          authorize.searchParams.set('state', state)
          Promise.resolve(this.options.openBrowser(authorize.href)).catch((error: unknown) => {
            cleanup()
            reject(new SessionError('network', withDetail(zh(this.options.chinese,
              '无法打开浏览器完成登录。请检查默认浏览器设置后重试；如果仍然失败，请联系管理员/IT。',
              'The browser could not be opened for sign-in. Check the default browser setting and try again; if it still fails, contact your administrator/IT.'), 'could not open the browser: ' + errorDetail(error))))
          })
        })
      })
      const token = await this.tokenRequest({
        grant_type: 'authorization_code', code: code.code, code_verifier: verifier, redirect_uri: code.redirectUri, client_id: OAUTH_CLIENT_ID,
      }, signal)
      try {
        this.device()
      } catch (error) {
        if (error instanceof DeviceKeyDecryptionError) {
          this.forgetDevice()
        } else {
          throw error
        }
      }
      // Invalidate any pre-sign-in in-flight refresh so it cannot overwrite or wipe the fresh session.
      this.sessionEpoch += 1
      this.acceptToken(token)
      try {
        await this.ensureEnrolled(signal)
      } catch (error) {
        if (error instanceof CredentialEncryptionError) {
          this.forgetSession()
        }
        throw error
      }
      finishCallback(true)
    } catch (error) {
      // A timeout or cancellation after the browser already received the
      // progress page must not leave it spinning: settle it as failed.
      finishCallback(false, error instanceof SessionError || error instanceof CredentialEncryptionError ? error.message : undefined)
      throw error
    } finally {
      server?.close()
    }
  }

  /** @internal */ async tokenRequest(body: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
    if (signal?.aborted === true) {
      throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
        '登录没有完成。请回到客户端重新登录。',
        'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
    }
    const timeoutSignal = AbortSignal.timeout(20_000)
    const requestSignal = signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
    let response: Response
    try {
      response = await this.fetch(new URL(API.token, this.server), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        body: new URLSearchParams(body).toString(),
        signal: requestSignal,
      })
    } catch (error) {
      if (isAborted(signal)) {
        throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
          '登录没有完成。请回到客户端重新登录。',
          'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
      }
      throw new SessionError('network', unreachableMessage(this.options.chinese, 'cannot reach ' + this.server + ': ' + errorDetail(error)))
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      const reason = await readJsonCapped<{ error?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string }))
      const code = reason.error
      if (code === 'user_disabled' || code === 'device_revoked') {
        throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: response.status, code })
      }
      if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
        throw terminalSessionError(this.options.chinese, code, response.status)
      }
      if (body['grant_type'] === 'refresh_token' && code === 'invalid_grant') {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code), { httpStatus: response.status, code })
      }
      const detail = code !== undefined && code !== '' ? code : 'the server refused the sign-in (HTTP ' + String(response.status) + ')'
      throw new SessionError('sign-in-required', signInRefusedMessage(this.options.chinese, detail), { httpStatus: response.status, ...code !== undefined && { code } })
    }
    if (!response.ok) {
      await drainResponse(response)
      throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'token endpoint answered HTTP ' + String(response.status)))
    }
    const token = await readJsonCapped<Partial<TokenResponse>>(response, 256 * 1024, 'token response').catch(() => undefined)
    if (token === undefined || typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' || typeof token.user?.id !== 'string') {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the token response is incomplete'))
    }
    return token as TokenResponse
  }

  /** @internal */ acceptToken(token: TokenResponse): void {
    this.accessToken = token.access_token
    this.accessExpiresAt = Date.now() + Math.max(30, token.expires_in - 30) * 1000
    this.writeSession({ server: this.server, refreshToken: token.refresh_token, user: token.user })
  }

  /** @internal */ async bearer(): Promise<string> {
    if (this.accessToken !== undefined && Date.now() < this.accessExpiresAt) return this.accessToken
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined })
    await this.refreshing
    return this.accessToken ?? ''
  }

  /** @internal */ async refresh(): Promise<void> {
    const epoch = this.sessionEpoch
    const session = this.readSession()
    if (session === undefined) throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'not signed in'))
    try {
      const token = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: session.refreshToken, client_id: OAUTH_CLIENT_ID })
      if (this.sessionEpoch !== epoch) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'signed out while refreshing'))
      }
      this.acceptToken(token)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'sign-in-required' && this.sessionEpoch === epoch) this.forgetSession()
      throw error
    }
  }

  /** @internal */ forgetSession(): void {
    this.sessionEpoch += 1
    this.accessToken = undefined
    this.accessExpiresAt = 0
    rmSync(this.sessionFile, { force: true })
    this.sessionDecryptedCache = undefined
  }

  /** @internal */ async ensureEnrolled(signal?: AbortSignal): Promise<void> {
    this.enrolling ??= this.runEnsureEnrolled(signal).finally(() => { this.enrolling = undefined })
    await this.enrolling
  }

  /** @internal */ async runEnsureEnrolled(signal?: AbortSignal): Promise<void> {
    const { record } = this.device()
    const kind = this.options.deviceKind?.()
    const body = {
      publicKey: record.publicKey,
      ...record.deviceId !== undefined && { deviceId: record.deviceId },
      ...kind !== undefined && { deviceKind: kind },
      platform: this.options.platform ?? process.platform,
      arch: this.options.arch ?? process.arch,
      clientVersion: this.options.clientVersion,
      hostname: osHostname().slice(0, 200),
    }
    const response = await this.call('POST', API.devices, body, { proof: false, returnClientError: true, signal })
    if (response.status === 409) {
      await drainResponse(response)
      this.forgetSession()
      throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session bound to another device'))
    }
    if (!response.ok) {
      await drainResponse(response)
      throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'POST ' + API.devices + ' answered HTTP ' + String(response.status)))
    }
    const enrolled = await readJsonCapped<Partial<EnrollResponse>>(response, 256 * 1024, 'enrollment response').catch(() => undefined)
    if (enrolled === undefined || typeof enrolled.deviceId !== 'string') throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'enrollment returned no device id'))
    if (enrolled.deviceId !== record.deviceId) {
      writePrivate(this.deviceFile, JSON.stringify({ ...record, deviceId: enrolled.deviceId }, undefined, 2) + '\n')
      this.deviceDecryptedCache = undefined
      this.deviceIdCache = undefined
    }
  }

  /** @internal */ async call(method: string, path: string, body?: unknown, options: { proof?: boolean; query?: string; timeoutMs?: number; returnClientError?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (options.signal?.aborted === true) {
        throw new SessionError('cancelled', 'request aborted')
      }
      const usedToken = await this.bearer()
      const headers: Record<string, string> = {
        authorization: 'Bearer ' + usedToken,
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      }
      if (body !== undefined) headers['content-type'] = 'application/json'
      // The proof signs these exact bytes, so they are serialised once.
      const text = body === undefined ? undefined : JSON.stringify(body)
      // Construct the final URL before signing so device proofs always cover the canonical pathname that the server verifies.
      const requestUrl = new URL(path + (options.query ?? ''), this.server)
      if (options.proof !== false) {
        let device = this.device()
        if (device.record.deviceId === undefined) {
          await this.ensureEnrolled(options.signal)
          device = this.device()
        }
        if (device.record.deviceId === undefined) {
          this.forgetSession()
          throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'this device is not enrolled'))
        }
        headers[DEVICE_ID_HEADER] = device.record.deviceId
        headers[DEVICE_PROOF_HEADER] = createDeviceProof(device.privateKey, method, requestUrl.pathname, Date.now(), text ?? '')
      }
      let response: Response
      const externalSignal = options.signal
      const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 30_000)
      const requestSignal = externalSignal !== undefined ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal
      try {
        response = await this.fetch(requestUrl, {
          method, headers, signal: requestSignal,
          ...text !== undefined && { body: text },
        })
      } catch (error) {
        if (externalSignal?.aborted === true) {
          throw new SessionError('cancelled', 'request aborted')
        }
        throw new SessionError('network', unreachableMessage(this.options.chinese, 'cannot reach ' + this.server + ': ' + errorDetail(error)))
      }
      if (response.status === 401) {
        const reason = await readJsonCapped<{ error?: string; serverTime?: number }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; serverTime?: number }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'clock_skew') {
          const serverTime = typeof reason.serverTime === 'number' && Number.isFinite(reason.serverTime) ? reason.serverTime : undefined
          throw new SessionError('network', clockSkewMessage(this.options.chinese, serverTime), {
            httpStatus: 401,
            code: 'clock_skew',
            ...serverTime !== undefined && { serverTime },
          })
        }
        if (code === 'replayed_device_proof') {
          if (attempt === 0) continue
          throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'replayed_device_proof'), { httpStatus: 401, code: 'replayed_device_proof' })
        }
        if (code === 'unknown_device' || code === 'session_device_mismatch') {
          this.forgetDevice()
          throw new SessionError('sign-in-required', deviceMismatchMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code === 'invalid_device_proof') {
          if (attempt === 0) continue
          // Keep device.json so transient or proxy-induced proof failures do not mint extra active devices against maxDevicesPerUser.
          this.forgetSession()
          throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
          this.forgetSession()
          throw terminalSessionError(this.options.chinese, code, 401)
        }
        if (attempt === 0) {
          // Only clear the cached access token if this request actually used it; concurrent requests may have already refreshed.
          if (this.accessToken === usedToken) {
            this.accessToken = undefined
            this.accessExpiresAt = 0
          }
          continue
        }
        this.forgetSession()
        const detail = code ?? 'the session is no longer valid'
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, detail), { httpStatus: 401, code: code ?? 'unauthorized' })
      }
      if (response.status === 403) {
        const reason = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'device_revoked' || code === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'device_limit_reached') {
          this.forgetSession()
          throw new SessionError('sign-in-required', deviceLimitMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'session_revoked' || code === 'token_revoked' || code === 'invalid_device_proof') {
          this.forgetSession()
          throw new SessionError('sign-in-required', accessRefusedMessage(this.options.chinese, 'forbidden: ' + code), { httpStatus: 403, code })
        }
        if (options.returnClientError === true) {
          return new Response(JSON.stringify(reason), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        throw new SessionError('sign-in-required', accessRefusedMessage(this.options.chinese, 'forbidden: ' + String(code ?? 'unknown')), { httpStatus: 403, ...code !== undefined && { code } })
      }
      if (!response.ok) {
        if (options.returnClientError === true && response.status >= 400 && response.status < 500) {
          return response
        }
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        await drainResponse(response)
        throw new SessionError('network', serverUnavailableMessage(this.options.chinese, method + ' ' + path + ' answered HTTP ' + String(response.status)), {
          httpStatus: response.status,
          ...retryAfterMs !== undefined && { retryAfterMs },
        })
      }
      return response
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'the session is no longer valid'))
  }

  /** @internal */ async unwrapBusinessJson<T>(response: Response, maxBytes: number, label: string): Promise<T> {
    if (!response.ok) {
      const errBody = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, label).catch(() => ({} as { error?: string; message?: string }))
      const msg = typeof errBody.error === 'string' && errBody.error !== ''
        ? errBody.error
        : typeof errBody.message === 'string' && errBody.message !== ''
          ? errBody.message
          : `HTTP ${String(response.status)}`
      throw Object.assign(new Error(msg), { httpStatus: response.status, code: errBody.error })
    }
    return readJsonCapped<T>(response, maxBytes, label)
  }

  /** @internal */ async callWithLeaseHeader(
    method: 'POST',
    path: string,
    leaseToken: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const rawBody = JSON.stringify(body)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted === true) {
        throw new SessionError('cancelled', 'request aborted')
      }
      const usedToken = await this.bearer()
      const dev = this.device()
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const requestUrl = new URL(path, this.server)
      const proof = createDeviceProof(dev.privateKey, method, requestUrl.pathname, Date.now(), rawBody)
      let res: Response
      const timeoutSignal = AbortSignal.timeout(20_000)
      const requestSignal = signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
      try {
        res = await this.fetch(requestUrl, {
          method,
          headers: {
            authorization: 'Bearer ' + usedToken,
            [DEVICE_ID_HEADER]: dev.record.deviceId,
            [DEVICE_PROOF_HEADER]: proof,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_LEASE_HEADER]: leaseToken,
            'content-type': 'application/json',
          },
          body: rawBody,
          signal: requestSignal,
        })
      } catch (error) {
        if (isAborted(signal)) {
          throw new SessionError('cancelled', 'request aborted')
        }
        throw new SessionError('network', unreachableMessage(this.options.chinese, 'cannot reach ' + this.server + ': ' + errorDetail(error)))
      }
      if (res.status === 401) {
        const reason = await readJsonCapped<{ error?: string; serverTime?: number }>(res, 64 * 1024, 'error response').catch(() => ({} as { error?: string; serverTime?: number }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'clock_skew') {
          const serverTime = typeof reason.serverTime === 'number' && Number.isFinite(reason.serverTime) ? reason.serverTime : undefined
          throw new SessionError('network', clockSkewMessage(this.options.chinese, serverTime), {
            httpStatus: 401,
            code: 'clock_skew',
            ...serverTime !== undefined && { serverTime },
          })
        }
        if (code === 'replayed_device_proof') {
          if (attempt === 0) continue
          throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'replayed_device_proof'), { httpStatus: 401, code: 'replayed_device_proof' })
        }
        if (code === 'unknown_device' || code === 'session_device_mismatch') {
          this.forgetDevice()
          throw new SessionError('sign-in-required', deviceMismatchMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code === 'invalid_device_proof') {
          if (attempt === 0) continue
          this.forgetSession()
          throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
          this.forgetSession()
          throw terminalSessionError(this.options.chinese, code, 401)
        }
        if (attempt === 0) {
          if (this.accessToken === usedToken) {
            this.accessToken = undefined
            this.accessExpiresAt = 0
          }
          continue
        }
        this.forgetSession()
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code ?? 'unauthorized'), { httpStatus: 401, code: code ?? 'unauthorized' })
      }
      if (res.status === 403) {
        const cloned = res.clone()
        const reason = await readJsonCapped<{ error?: string }>(cloned, 64 * 1024, 'error response').catch(() => ({} as { error?: string }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'device_revoked' || code === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'session_revoked' || code === 'token_revoked' || code === 'invalid_device_proof') {
          this.forgetSession()
          throw terminalSessionError(this.options.chinese, code, 403)
        }
      }
      return res
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session invalid'), { httpStatus: 401, code: 'unauthorized' })
  }

  async signOut(): Promise<void> {
    const session = this.readSession()
    if (session !== undefined) {
      const response = await this.fetch(new URL(API.logout, this.server), {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        body: new URLSearchParams({ refresh_token: session.refreshToken }).toString(), signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined)
      if (response !== undefined) await drainResponse(response)
    }
    this.forgetSession()
  }

  forgetDevice(): void {
    this.forgetSession()
    rmSync(this.deviceFile, { force: true })
    this.deviceDecryptedCache = undefined
    this.deviceIdCache = undefined
  }

  resetLocalCredentials(): void {
    this.forgetDevice()
  }
}
