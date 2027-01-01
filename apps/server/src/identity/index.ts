/**
 * The identity sources this deployment has: the sign-in connectors, and the
 * directory connector when an upstream directory is configured.
 * @module @dsmatrix/server/identity
 */

import type { ServerConfig } from '../config.ts'
import { createDingTalk } from './dingtalk.ts'
import { createFeishu } from './feishu.ts'
import { identityConfigFingerprint } from './fingerprint.ts'
import { createOidc } from './oidc.ts'
import type { DirectoryConnector, SignInConnector } from './types.ts'
import { createWeCom } from './wecom.ts'

export function createIdentitySources(config: ServerConfig, fetchImpl: typeof fetch = fetch): { signIn: SignInConnector[]; directory?: DirectoryConnector } {
  const signIn: SignInConnector[] = []
  let directory: DirectoryConnector | undefined
  if (config.directory !== undefined) {
    const source = config.directory.kind === 'feishu' ? createFeishu(config.directory.feishu, fetchImpl)
      : config.directory.kind === 'dingtalk' ? createDingTalk(config.directory.dingtalk, fetchImpl)
        : createWeCom(config.directory.wecom, fetchImpl)
    signIn.push({ ...source.signIn, configFingerprint: identityConfigFingerprint(config.secret, config.directory) })
    directory = source.directory
  }
  if (config.oidc !== undefined) {
    signIn.push({
      ...createOidc(config.oidc, fetchImpl, {
        allowPrivateEndpoints: config.allowPrivateEndpoints === true,
        ...(config.outboundPolicy !== undefined ? { outboundPolicy: config.outboundPolicy } : {}),
        ...(config.allowedPrivateHosts !== undefined ? { allowedPrivateHosts: config.allowedPrivateHosts } : {}),
        ...(config.tlsCaPem !== undefined ? { tlsCaPem: config.tlsCaPem } : {}),
      }),
      configFingerprint: identityConfigFingerprint(config.secret, config.oidc),
    })
  }
  return { signIn, ...directory !== undefined && { directory } }
}
