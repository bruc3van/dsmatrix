/**
 * Zero-mock end-to-end integration test suite for the decoupled IM gateway
 * (`@dsmatrix/im-adapters`, `@dsmatrix/im-gateway`, and `apps/server/src/im/*`).
 * Portable across SQLite (default) and PostgreSQL (`DSMATRIX_CHECK_DATABASE_URL`).
 */

import { randomBytes } from 'node:crypto'
import { describe } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { registerWeixinWecomTests } from './checks/im-gateway/weixin-wecom.mjs'
import { registerFeishuDingtalkTests } from './checks/im-gateway/feishu-dingtalk.mjs'
import { registerPrivacyAndRegressionsTests } from './checks/im-gateway/privacy-and-regressions.mjs'
import { registerWechatCdnAndBarriersTests } from './checks/im-gateway/wechat-cdn-and-barriers.mjs'
import { registerQueueIdempotencyTests } from './checks/im-gateway/queue-idempotency.mjs'
import { registerInboundImagesTests } from './checks/im-gateway/inbound-images.mjs'
import { registerInboundDocumentsTests } from './checks/im-gateway/inbound-documents.mjs'
import { registerUserQuestionsTests } from './checks/im-gateway/user-questions.mjs'
import { registerRenderingAndSanitizationTests } from './checks/im-gateway/rendering-and-sanitization.mjs'
import { registerSecurityAuditRegressionsTests } from './checks/im-gateway/security-audit-regressions.mjs'

export const IM_GATEWAY_SECTIONS = [
  'weixin-wecom',
  'feishu-dingtalk',
  'privacy-and-regressions',
  'wechat-cdn-and-barriers',
  'queue-idempotency',
  'inbound-images',
  'inbound-documents',
  'user-questions',
  'rendering-and-sanitization',
  'security-audit-regressions',
]

const { listSections, sections } = parseSectionArgs('check-im-gateway', IM_GATEWAY_SECTIONS)
if (listSections) {
  console.log(IM_GATEWAY_SECTIONS.join('\n'))
} else {
  describe('decoupled IM gateway E2E integration', () => {
    const sharedServerSecret = randomBytes(32).toString('hex')
    if (sections.has('weixin-wecom')) registerWeixinWecomTests(sharedServerSecret)
    if (sections.has('feishu-dingtalk')) registerFeishuDingtalkTests(sharedServerSecret)
    if (sections.has('privacy-and-regressions')) registerPrivacyAndRegressionsTests(sharedServerSecret)
    if (sections.has('wechat-cdn-and-barriers')) registerWechatCdnAndBarriersTests(sharedServerSecret)
    if (sections.has('queue-idempotency')) registerQueueIdempotencyTests(sharedServerSecret)
    if (sections.has('inbound-images')) registerInboundImagesTests(sharedServerSecret)
    if (sections.has('inbound-documents')) registerInboundDocumentsTests(sharedServerSecret)
    if (sections.has('user-questions')) registerUserQuestionsTests(sharedServerSecret)
    if (sections.has('rendering-and-sanitization')) registerRenderingAndSanitizationTests()
    if (sections.has('security-audit-regressions')) registerSecurityAuditRegressionsTests(sharedServerSecret)
  })
}
