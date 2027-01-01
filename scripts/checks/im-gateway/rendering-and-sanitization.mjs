import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatApprovalShortCodeHints,
  formatMarkdownForDingTalk,
  formatMarkdownForFeishu,
  formatMarkdownForProvider,
  formatMarkdownForWeCom,
  renderEnvelopeAsMarkdown,
  sanitizeImReplyText,
  stripRichMarkdown,
  truncateMarkdownSafely,
} from '@dsmatrix/im-adapters'
import { buildFeishuCard } from '../../../packages/im-adapters/src/drivers/feishu-card.ts'
import { wecomAibotDriver } from '../../../packages/im-adapters/src/drivers/wecom-aibot.ts'
import { formatImErrorSummary } from '../../../apps/server/src/app-helpers.ts'
import { buildApprovalOutboundEnvelope, buildRunTerminalEnvelope } from '../../../apps/server/src/im/outbound-format.ts'
import { formatApprovalDecisionReplyText, formatApprovalErrorForIm } from '../../../apps/server/src/im/question-reply.ts'
import { createWeComWsStub, restoreEnvVar } from './stubs.mjs'

export function registerRenderingAndSanitizationTests() {
  test('IM content rendering, fence/think state machine, truncation, rolling-upgrade compat, and troubleshooting sanitization', () => {
    // 1. P1-1 & P2-1: <think>/<thought> containing fenced code blocks is stripped cleanly,
    // while <think> and <br> inside fenced code blocks or inline code spans are preserved.
    const rawWithNestedThink = [
      '<think>',
      '先写草稿代码：',
      '```python',
      'print("internal_secret_draft")',
      '```',
      '</think>',
      '第一行<br/>第二行，使用 `<br/>` 和 `<think>inline</think>` 说明 \x1b[31m高亮\x1b[0m',
      '```html',
      '<think>keep-in-code</think>',
      'a<br/>b',
      '```',
    ].join('\n')
    const sanitized = sanitizeImReplyText(rawWithNestedThink)
    assert.equal(sanitized.includes('internal_secret_draft'), false, '<think> containing code fence must be stripped completely')
    assert.equal(sanitized.includes('先写草稿代码'), false)
    assert.equal(sanitized.includes('\x1b['), false)
    assert.ok(sanitized.includes('第一行\n第二行，使用 `<br/>` 和 `<think>inline</think>` 说明 高亮'), `inline code spans must stay intact: ${sanitized}`)
    assert.ok(sanitized.includes('<think>keep-in-code</think>\na<br/>b'), 'fenced code block content must stay intact')

    // 2. P1-2: line-leading triple-backtick inline code must NOT open a code fence;
    // 4-space indented fence inside a code block must NOT prematurely close it.
    assert.equal(stripRichMarkdown('```npm run test```'), 'npm run test', 'single-line triple-backtick inline code must not be dropped in WeChat')
    const inlineThenMd = '```a`b```\n### 后续标题\n**加粗**'
    const wxInlineThenMd = stripRichMarkdown(inlineThenMd)
    assert.ok(wxInlineThenMd.includes('a`b') && wxInlineThenMd.includes('后续标题') && !wxInlineThenMd.includes('###') && !wxInlineThenMd.includes('**'), `inline code at BOL must not disable subsequent formatting: ${wxInlineThenMd}`)
    const indentedFenceInside = [
      '```md',
      '示例：',
      '    ```',
      '仍在代码块内 # keep',
      '```',
      '### 块外标题',
    ].join('\n')
    const fsIndented = formatMarkdownForFeishu(indentedFenceInside)
    assert.ok(fsIndented.includes('仍在代码块内 # keep'), '4-space indented fence must not prematurely close outer fence')
    assert.ok(fsIndented.includes('**块外标题**'), 'heading after real closing fence must still convert')

    // 3. P2-1: WeChat plain-text edge cases (nested bold, balanced-paren URLs, __private vs __bold__, C# heading, narrow tables).
    const sampleMd = [
      '### 季度汇报',
      '### 学习 C#',
      '### **Phase 1** 进展',
      '',
      '> 重点关注 `foo__bar__baz`、变量 __private 和 __粗体__、**重要 *补充* 说明**、**匹配 *.ts 文件**、~~旧项~~',
      '',
      '| 指标 | 数值 |',
      '| -- | :-: |',
      '| 响应延迟 | 12ms |',
      '| 可用率 | 99.95% |',
      '',
      '- 访问 [工作台](https://dsmatrix.example/app/)',
      '- 百科 [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)/baz)',
      '- 直链 [https://dsmatrix.example/docs](https://dsmatrix.example/docs)',
      '',
      '```python',
      '# keep python comment',
      'def __init__(self):',
      '    return 2 * 3',
      '```',
    ].join('\n')
    const wxPlain = stripRichMarkdown(sampleMd)
    assert.equal(wxPlain.includes('###'), false)
    assert.equal(wxPlain.includes('---'), false)
    assert.equal(wxPlain.includes('**'), false, `nested bold must be cleanly stripped: ${wxPlain}`)
    assert.equal(wxPlain.includes('~~'), false)
    assert.equal(wxPlain.includes('```'), false)
    assert.ok(wxPlain.includes('学习 C#'), `ATX heading must preserve trailing C#: ${wxPlain}`)
    assert.ok(wxPlain.includes('foo__bar__baz'), 'dunder identifiers must stay intact')
    assert.ok(wxPlain.includes('变量 __private 和 粗体'), `underscore bold must not pair across whitespace: ${wxPlain}`)
    assert.ok(wxPlain.includes('重要 补充 说明') && wxPlain.includes('匹配 *.ts 文件'), `nested bold/star must unwrap cleanly: ${wxPlain}`)
    assert.ok(wxPlain.includes('指标 | 数值\n响应延迟 | 12ms\n可用率 | 99.95%'), `narrow GFM table must render cleanly: ${wxPlain}`)
    assert.ok(wxPlain.includes('• 访问 工作台：https://dsmatrix.example/app/'))
    assert.ok(wxPlain.includes('• 百科 Wiki：https://en.wikipedia.org/wiki/Foo_(bar)/baz'), `balanced-paren URL must stay intact: ${wxPlain}`)
    assert.ok(wxPlain.includes('• 直链 https://dsmatrix.example/docs') && !wxPlain.includes('(https://dsmatrix.example/docs)'))
    assert.ok(wxPlain.includes('# keep python comment') && wxPlain.includes('def __init__(self):'))

    // 4. Feishu Card 1.0 Markdown normalization (including C#, already-bold heading, narrow tables).
    const fsMd = formatMarkdownForFeishu(sampleMd)
    assert.ok(fsMd.includes('**季度汇报**') && fsMd.includes('**学习 C#**'), `Feishu heading conversion must keep C#: ${fsMd}`)
    assert.ok(fsMd.includes('**Phase 1 进展**') && !fsMd.includes('****'), `Feishu must not produce double-bold ****: ${fsMd}`)
    assert.ok(fsMd.includes('# keep python comment'))
    assert.equal(fsMd.includes('| -- |'), false)
    assert.ok(fsMd.includes('**指标** | **数值**'))

    // 5. DingTalk & WeCom Markdown normalization.
    const dtMd = formatMarkdownForDingTalk('状态：已完成\n耗时：5 秒\n\n```sh\necho a\necho b\n```')
    assert.ok(dtMd.includes('状态：已完成  \n耗时：5 秒'))
    assert.ok(dtMd.includes('echo a\necho b'))
    const wcMd = formatMarkdownForWeCom('### 标题\n\n| A | B |\n| - | - |\n| 1 | 2 |')
    assert.ok(wcMd.includes('### 标题') && !wcMd.includes('| - |') && wcMd.includes('**A** | **B**\n1 | 2'))

    // 6. P1-6: strict UTF-8 byte ceiling even with long fence info string & small maxTextBytes.
    const longInfoCode = `\`\`\`typescript title="src/very/long/path/with/many/segments/component-metadata-header.tsx"\n${'const line = "hello_world_0123456789";\n'.repeat(18)}\`\`\``
    for (const limit of [160, 260]) {
      const chunks = formatMarkdownForProvider('wecom', longInfoCode, limit)
      assert.ok(chunks.length >= 2)
      for (const chunk of chunks) {
        assert.ok(Buffer.byteLength(chunk, 'utf8') <= limit, `chunk exceeded maxTextBytes=${String(limit)}: ${String(Buffer.byteLength(chunk, 'utf8'))}`)
        const fenceCount = (chunk.match(/```/gu) ?? []).length
        assert.equal(fenceCount % 2, 0, `balanced code fences required, got: ${chunk}`)
      }
    }

    // 7. P1-3: truncateMarkdownSafely closes open fences and avoids splitting UTF-16 surrogate pairs.
    const fencedLong = `\`\`\`json\n${'{"k":"v"}\n'.repeat(30)}\`\`\``
    const clippedFence = truncateMarkdownSafely(fencedLong, 50)
    assert.equal(clippedFence.truncated, true)
    assert.equal(clippedFence.closedFence, true)
    assert.ok(clippedFence.text.endsWith('\n```'), `truncated code block must auto-close fence: ${clippedFence.text}`)
    const sepAfterClip = clippedFence.closedFence ? '\n' : ''
    const renderedAfterClip = stripRichMarkdown(`${clippedFence.text}${sepAfterClip}…\n\n[打开工作台](https://dsmatrix.example/app/)`)
    assert.ok(renderedAfterClip.includes('打开工作台：https://dsmatrix.example/app/'), `WeChat link after closed fence must convert cleanly: ${renderedAfterClip}`)
    const fencedRunEnv = buildRunTerminalEnvelope({
      run: { id: 'run_code_trunc', job_id: null, status: 'succeeded', final_reply_text: `\`\`\`json\n${'{"k":"v"}\n'.repeat(500)}\`\`\`` },
      title: 'DSMatrix 任务已完成',
      statusLabel: '已完成',
      durationSec: 5,
      isFailure: false,
      isAdminTarget: false,
      imPolicy: { personalDmEnabled: true, personalWeixinEnabled: true, replyBodyMode: 'summary' },
      publicBase: 'https://dsmatrix.example',
      readableError: '',
      artifactCount: 0,
      eligibleAttachmentCount: 0,
      targetAccountId: 'acc_1',
      targetProvider: 'weixin',
      streamKey: 'run:run_code_trunc',
    })
    const renderedFencedRunWx = stripRichMarkdown(renderEnvelopeAsMarkdown(fencedRunEnv))
    assert.ok(renderedFencedRunWx.includes('打开工作台：https://dsmatrix.example/app/'), `WeChat link after buildRunTerminalEnvelope fenced truncation must render cleanly: ${renderedFencedRunWx.slice(-160)}`)
    const emojiStr = '前🚀后'
    const clippedEmoji = truncateMarkdownSafely(emojiStr, 2)
    assert.equal(clippedEmoji.text, '前', 'must not leave unpaired high surrogate')

    // 8. P1-5, P1-7 & P2-4: buildApprovalOutboundEnvelope & buildFeishuCard & buildRunTerminalEnvelope matrix.
    const baseApproval = {
      id: 'apr_1',
      shortCode: 'ABC123',
      runId: 'run_1',
      userId: 'u_1',
      approverUserId: null,
      deviceId: 'dev_1',
      runnerId: null,
      kind: 'user_question',
      toolName: null,
      reason: '需要确认方案',
      payload: { questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] },
      screenshotSha256: null,
      status: 'pending',
      decision: null,
      decidedBy: null,
      vncPath: null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      decidedAt: null,
    }
    const p2pInteractiveEnv = buildApprovalOutboundEnvelope({
      created: baseApproval,
      kind: 'approval',
      shortCode: 'ABC123',
      defaultTitle: 'DSMatrix 任务需要确认',
      allowedActions: ['answer', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: true,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(p2pInteractiveEnv.title, 'DSMatrix 任务需要确认', 'P1-7: keep non-empty title on wire for rolling-upgrade compatibility with older im-gateway')
    assert.equal(p2pInteractiveEnv.hideShortCodeHints, true)
    assert.equal(p2pInteractiveEnv.actionUrl, '')
    assert.equal(renderEnvelopeAsMarkdown(p2pInteractiveEnv).includes('DSMatrix 任务需要确认'), false, 'new renderer hides ticket header when hideShortCodeHints is true')
    const p2pFsCard = buildFeishuCard(p2pInteractiveEnv)
    assert.equal(p2pFsCard['header'], undefined, 'Feishu card omits header for P2P interactive question')
    assert.equal(JSON.stringify(p2pFsCard).includes('"tag":"action"'), false)
    assert.equal(JSON.stringify(p2pFsCard).includes('快捷回复：'), false)

    // P1-5: user_question with empty questions[] must NOT hide shortCode hints (prevents P2P deadlock).
    const emptyQEnv = buildApprovalOutboundEnvelope({
      created: { ...baseApproval, payload: {} },
      kind: 'approval',
      shortCode: 'EMPTY1',
      defaultTitle: 'DSMatrix 任务需要确认',
      allowedActions: ['answer', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: false,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(emptyQEnv.hideShortCodeHints, undefined, 'P1-5: empty-questions user_question must retain /answer hint')
    assert.ok(renderEnvelopeAsMarkdown(emptyQEnv).includes('/answer EMPTY1 <回复>'))

    // Group user_question retains /answer hint on Feishu card; button tool_approval card omits duplicate shortCode hints.
    const groupQEnv = buildApprovalOutboundEnvelope({
      created: baseApproval,
      kind: 'approval',
      shortCode: 'GRP123',
      defaultTitle: 'DSMatrix 任务需要确认',
      allowedActions: ['answer', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: false,
      isServiceJobRun: true,
      directReplySupported: false,
    })
    const groupFsCardStr = JSON.stringify(buildFeishuCard(groupQEnv))
    assert.ok(groupFsCardStr.includes('快捷回复：/answer GRP123 <回复>'))
    const toolFsCardStr = JSON.stringify(buildFeishuCard({
      kind: 'approval',
      approvalId: 'apr_tool',
      shortCode: 'TOOL12',
      title: 'DSMatrix 操作审批请求',
      body: '执行危险命令',
      actionUrl: '',
      allowedActions: ['approve', 'deny', 'cancel'],
    }))
    assert.ok(toolFsCardStr.includes('"tag":"action"'))
    assert.equal(toolFsCardStr.includes('快捷回复：'), false, 'Feishu card with action buttons must omit duplicate short-code line')

    // buildRunTerminalEnvelope: attachment-only conversational reply omits status/duration/title/URL.
    const attOnlyEnv = buildRunTerminalEnvelope({
      run: {
        id: 'run_att_1',
        job_id: null,
        status: 'succeeded',
        final_reply_text: '',
      },
      title: 'DSMatrix 任务已完成',
      statusLabel: '已完成',
      durationSec: 8,
      isFailure: false,
      isAdminTarget: true,
      imPolicy: { personalDmEnabled: true, personalWeixinEnabled: true, replyBodyMode: 'summary' },
      publicBase: 'https://dsmatrix.example',
      readableError: '',
      artifactCount: 1,
      eligibleAttachmentCount: 1,
      targetAccountId: 'acc_1',
      targetProvider: 'weixin',
      streamKey: 'run:run_att_1',
    })
    assert.equal(attOnlyEnv.title, '')
    assert.equal(attOnlyEnv.body, '已生成文件，请查收。')
    assert.equal(attOnlyEnv.actionUrl, '')

    // 9. P1-4 & P2-2: approval error mapping and stack-only / ESM stack trace sanitization.
    assert.equal(formatApprovalShortCodeHints('ABC123', ['answer', 'deny', 'cancel']), '/answer ABC123 <回复>')
    assert.equal(formatApprovalShortCodeHints('ABC123', ['approve', 'deny', 'cancel']), '/approve ABC123 | /reject ABC123')
    assert.equal(formatApprovalShortCodeHints('ABC123', ['resume', 'cancel']), '/resume ABC123 | /cancel ABC123')
    assert.equal(formatApprovalErrorForIm('invalid_decision_action'), '该请求不支持此操作。')
    assert.equal(formatApprovalErrorForIm('auditor_readonly'), '您无权操作该请求。')
    assert.equal(formatApprovalErrorForIm('decision_too_large'), '回复内容过长，请精简后重试。')
    assert.equal(formatApprovalErrorForIm('approval_already_decided'), '该请求已处理，无需重复操作。')
    assert.equal(formatApprovalErrorForIm('unknown_internal_code'), '操作未能生效，请稍后重试。')
    assert.equal(formatApprovalDecisionReplyText('user_question', 'expired'), '该请求已过期。')

    assert.equal(formatImErrorSummary('lease_lost:lease_expired'), '执行节点连接中断，任务未能完成，请稍后重试。')
    assert.equal(formatImErrorSummary('runner_revoked'), '执行节点已被停用，任务已中止。')
    const stackErr = [
      '\x1b[31mError: HTTP 429 rate limit exceeded from upstream provider\x1b[0m',
      '    at fetchJson (/app/packages/runner/src/executor.ts:120:15)',
      '    at async file:///app/packages/runner/src/daemon.ts:44:9',
      'Node.js v24.0.0',
    ].join('\n')
    assert.equal(formatImErrorSummary(stackErr), 'Error: HTTP 429 rate limit exceeded from upstream provider')
    const pureStackErr = [
      '    at fetchJson (/app/packages/runner/src/executor.ts:120:15)',
      '    at async file:///app/packages/runner/src/daemon.ts:44:9',
      'Node.js v24.0.0',
    ].join('\n')
    assert.equal(formatImErrorSummary(pureStackErr), '任务执行过程中发生异常，请稍后重试。', 'P2-2: pure stack trace must never fall back to leaking raw stack')

    // 10. Blind-review regressions:
    // (a) Python traceback frames with ", in <func>" suffix must be filtered.
    const pyTraceback = [
      'Traceback (most recent call last):',
      '  File "/srv/dsmatrix/worker/runner.py", line 42, in execute_task',
      '  File "/srv/dsmatrix/worker/sub.py", line 18, in <module>',
      'ValueError: upstream schema mismatch',
    ].join('\n')
    assert.equal(formatImErrorSummary(pyTraceback), 'ValueError: upstream schema mismatch')
    const purePyTraceback = [
      'Traceback (most recent call last):',
      '  File "/srv/dsmatrix/worker/runner.py", line 42, in execute_task',
    ].join('\n')
    assert.equal(formatImErrorSummary(purePyTraceback), '任务执行过程中发生异常，请稍后重试。')

    // (b) Unicode case-expansion characters (e.g. 'İ' U+0130 -> 'i\u0307') must not skew <think> indices.
    assert.equal(
      sanitizeImReplyText('İstanbul <think>secret_reasoning</think> 正常回答'),
      'İstanbul 正常回答',
      'Unicode case-expansion before <think> must not leak reasoning',
    )
    assert.equal(
      sanitizeImReplyText('<think>İstanbul internal</think> 正文必须完整保留'),
      '正文必须完整保留',
      'Unicode case-expansion inside <think> must not truncate following body',
    )

    // (c) WeChat plain-text rendering must preserve URLs containing __dunder__, /*glob*/, /~~strike~~/.
    const wxUrlMd = [
      '- [单测](https://github.com/org/repo/blob/main/__tests__/app.spec.ts)',
      '- [通配](https://example.com/a/*glob*/b)',
      '- [归档](https://example.com/~~old~~/v1)',
      '裸链接 https://github.com/org/repo/__init__.py 与（https://example.com/x/*glob*/y）',
    ].join('\n')
    const wxUrlOut = stripRichMarkdown(wxUrlMd)
    assert.ok(wxUrlOut.includes('https://github.com/org/repo/blob/main/__tests__/app.spec.ts'), `URL __tests__ corrupted: ${wxUrlOut}`)
    assert.ok(wxUrlOut.includes('https://example.com/a/*glob*/b'), `URL *glob* corrupted: ${wxUrlOut}`)
    assert.ok(wxUrlOut.includes('https://example.com/~~old~~/v1'), `URL ~~old~~ corrupted: ${wxUrlOut}`)
    assert.ok(wxUrlOut.includes('https://github.com/org/repo/__init__.py'), `bare URL __init__.py corrupted: ${wxUrlOut}`)
    assert.ok(wxUrlOut.includes('（https://example.com/x/*glob*/y）'), `bare URL inside parens corrupted: ${wxUrlOut}`)

    // (d) Tables with <br> inside cells must not break table parsing across all 4 providers.
    const tableWithBr = [
      '| 能力<br>分类 | 支持范围 |',
      '| --- | --- |',
      '| 渲染 | 支持飞书<br>支持钉钉<br/>支持企微 |',
      '| 状态 | 正常 |',
    ].join('\n')
    for (const [label, rendered] of [
      ['weixin', stripRichMarkdown(tableWithBr)],
      ['feishu', formatMarkdownForFeishu(tableWithBr)],
      ['dingtalk', formatMarkdownForDingTalk(tableWithBr)],
      ['wecom', formatMarkdownForWeCom(tableWithBr)],
    ]) {
      assert.equal(rendered.includes('| --- |'), false, `${label}: table separator leaked: ${rendered}`)
      assert.equal(/^\|\s/mu.test(rendered), false, `${label}: table outer pipes leaked: ${rendered}`)
      assert.ok(rendered.includes('支持飞书 支持钉钉 支持企微'), `${label}: <br> inside table cell must fold cleanly: ${rendered}`)
      assert.ok(rendered.includes('状态 | 正常'), `${label}: subsequent table rows must still convert: ${rendered}`)
    }

    // (e) Inline code inside headings and tables must stay protected from ** stripping and | splitting.
    const protectedInlineMd = [
      '### 使用 `a ** b` 计算幂',
      '',
      '| 表达式 `x ** y` | 示例 |',
      '| --- | --- |',
      '| 管道 | `a|b` |',
    ].join('\n')
    const fsProtected = formatMarkdownForFeishu(protectedInlineMd)
    assert.ok(fsProtected.includes('`a ** b`'), `Feishu heading must preserve ** inside inline code: ${fsProtected}`)
    assert.ok(fsProtected.includes('`x ** y`'), `Feishu table header must preserve ** inside inline code: ${fsProtected}`)
    assert.ok(fsProtected.includes('`a|b`'), `Feishu table cell must preserve | inside inline code: ${fsProtected}`)
    assert.ok(formatMarkdownForDingTalk(protectedInlineMd).includes('`a|b`'), 'DingTalk table cell must preserve | inside inline code')
    assert.ok(formatMarkdownForWeCom(protectedInlineMd).includes('`a|b`'), 'WeCom table cell must preserve | inside inline code')

    // (f) Long fence markers exceeding reserve bytes must still close fences cleanly with zero lost lines.
    const longFence = '`'.repeat(16)
    const codeLines = Array.from({ length: 12 }, (_, idx) => `const item_${String(idx).padStart(2, '0')} = "payload_${String(idx).padStart(2, '0')}";`)
    const longFenceCode = `${longFence}typescript_extra_lang_name\n${codeLines.join('\n')}\n${longFence}`
    const reflowChunks = formatMarkdownForProvider('wecom', longFenceCode, 160)
    assert.ok(reflowChunks.length >= 2)
    const recoveredBodyLines = []
    for (const chunk of reflowChunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 160, `reflow chunk exceeded 160 bytes: ${String(Buffer.byteLength(chunk, 'utf8'))}`)
      const lines = chunk.split('\n')
      assert.ok((lines[0] ?? '').startsWith(longFence), `chunk must start with opening fence: ${chunk}`)
      assert.equal(lines[lines.length - 1], longFence, `chunk must end with closing fence: ${chunk}`)
      recoveredBodyLines.push(...lines.slice(1, -1))
    }
    assert.equal(recoveredBodyLines.join('\n'), codeLines.join('\n'), 'code fence balancing must not silently drop lines')

    // (g) Blind-review 2 P1: splitTextByUtf8Bytes must preserve horizontal indentation inside split code blocks
    // (including 4-space indented literal backtick lines that must NOT prematurely close the outer fence).
    const indentedCodeLines = [
      'def handler():',
      '    alpha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
      '    beta = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"',
      '    ```',
      '    gamma = "cccccccccccccccccccccccccccccccccccc"',
    ]
    const indentedMd = `\`\`\`python\n${indentedCodeLines.join('\n')}\n\`\`\``
    const indentedChunks = formatMarkdownForProvider('feishu', indentedMd, 140)
    assert.ok(indentedChunks.length >= 2)
    const recoveredIndented = []
    for (const chunk of indentedChunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 140)
      const lines = chunk.split('\n')
      assert.equal(lines[0], '```python', `split chunk must reopen python fence: ${chunk}`)
      assert.equal(lines[lines.length - 1], '```', `split chunk must close fence cleanly: ${chunk}`)
      recoveredIndented.push(...lines.slice(1, -1))
    }
    assert.equal(
      recoveredIndented.join('\n'),
      indentedCodeLines.join('\n'),
      'horizontal indentation and 4-space indented backticks must survive chunk splitting intact',
    )

    // (h) Blind-review 2 P2: delegated non-service-job approval to an admin uses /console/#/approvals,
    // while admin's own self-approval stays on /app/.
    const delegatedAdminEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'tool_approval',
        userId: 'usr_member_1',
        approverUserId: 'usr_admin_1',
        reason: 'x'.repeat(3500),
      },
      kind: 'approval',
      shortCode: 'DEL123',
      defaultTitle: 'DSMatrix 操作审批请求',
      allowedActions: ['approve', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: true,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(delegatedAdminEnv.actionUrl, 'https://dsmatrix.example/console/#/approvals')
    const selfAdminEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'tool_approval',
        userId: 'usr_admin_1',
        approverUserId: 'usr_admin_1',
        reason: 'x'.repeat(3500),
      },
      kind: 'approval',
      shortCode: 'SLF123',
      defaultTitle: 'DSMatrix 操作审批请求',
      allowedActions: ['approve', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: true,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(selfAdminEnv.actionUrl, 'https://dsmatrix.example/app/')

    // (i) Blind-review 2 P3: inline <think> preserves single separator, O(n) on unclosed tags,
    // restoreInlineCodeSpans avoids double-expansion, and verbose fence info-strings fall back losslessly.
    assert.equal(sanitizeImReplyText('Hello<think>internal</think> world'), 'Hello world')
    assert.equal(sanitizeImReplyText('第一行<think>internal</think>\n第二行'), '第一行\n第二行')
    const manyUnclosed = '<think>'.repeat(500) + 'tail'
    assert.equal(sanitizeImReplyText(manyUnclosed), manyUnclosed)
    const sentinelInline = '代码 `\uE000CODE1\uE001` 与 `second_val`'
    assert.equal(formatMarkdownForFeishu(sentinelInline), sentinelInline)
    const verboseInfoMd = '```' + 'lang_'.repeat(30) + '\n🚀 payload_line_1\n🚀 payload_line_2\n```'
    const verboseChunks = formatMarkdownForProvider('wecom', verboseInfoMd, 128)
    assert.ok(verboseChunks.every((c) => Buffer.byteLength(c, 'utf8') <= 128))
    const rejoinedVerbose = verboseChunks.join('\n')
    assert.ok(rejoinedVerbose.includes('payload_line_1') && rejoinedVerbose.includes('payload_line_2'))

    // (j) Review fixes:
    // 1. Admin self-approval with approverUserId === null must stay on /app/ (never /console/#/approvals).
    const nullApproverAdminEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'tool_approval',
        userId: 'usr_admin_1',
        approverUserId: null,
        reason: 'x'.repeat(3500),
      },
      kind: 'approval',
      shortCode: 'NUL123',
      defaultTitle: 'DSMatrix 操作审批请求',
      allowedActions: ['approve', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: true,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(nullApproverAdminEnv.actionUrl, 'https://dsmatrix.example/app/')
    const nullApproverQuestionEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'user_question',
        userId: 'usr_admin_1',
        approverUserId: null,
        payload: { questions: [{ id: 'q1', question: '请确认详细方案', detail: 'd'.repeat(3500) }] },
      },
      kind: 'approval',
      shortCode: 'NULQ12',
      defaultTitle: 'DSMatrix 任务需要确认',
      allowedActions: ['answer', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: true,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.equal(nullApproverQuestionEnv.actionUrl, 'https://dsmatrix.example/app/')

    // 2. Leading blank line(s) before an oversized line during code-fence chunk reflow must never drop tail bytes.
    const longToken = `MARKER_START_${'z'.repeat(180)}_MARKER_END`
    const blankBeforeLongFence = [
      '```typescript',
      'a'.repeat(85),
      '',
      longToken,
      '',
      '',
      `SECOND_${'y'.repeat(160)}_TAIL`,
      '```',
    ].join('\n')
    for (const limit of [128, 160]) {
      const chunks = formatMarkdownForProvider('wecom', blankBeforeLongFence, limit)
      assert.ok(chunks.length >= 4)
      const bodyParts = []
      for (const chunk of chunks) {
        assert.ok(Buffer.byteLength(chunk, 'utf8') <= limit, `chunk exceeded limit=${String(limit)}: ${String(Buffer.byteLength(chunk, 'utf8'))}`)
        const lines = chunk.split('\n')
        assert.equal(lines[0], '```typescript', `reopened fence expected: ${chunk}`)
        assert.equal(lines[lines.length - 1], '```', `closed fence expected: ${chunk}`)
        bodyParts.push(lines.slice(1, -1).join('\n'))
      }
      const joined = bodyParts.join('')
      assert.ok(joined.includes('MARKER_START_') && joined.includes('_MARKER_END'), `oversized line after blank line must stay intact: ${joined}`)
      assert.ok(joined.includes('SECOND_') && joined.includes('_TAIL'), `oversized line after double blank line must stay intact: ${joined}`)
      assert.equal((joined.match(/z/gu) ?? []).length, 180, 'exact byte count of first oversized line must be preserved')
      assert.equal((joined.match(/y/gu) ?? []).length, 160, 'exact byte count of second oversized line must be preserved')
    }

    // 3. Unclipped replies & approvals with an unclosed code fence must auto-close the fence
    // so trailing status lines, guidance, and action links render outside the code block.
    const shortUnclosed = '```python\ndef demo():\n    return 42'
    const balancedShort = truncateMarkdownSafely(shortUnclosed, 3600)
    assert.equal(balancedShort.truncated, false)
    assert.equal(balancedShort.closedFence, true)
    assert.ok(balancedShort.text.endsWith('\n```'))
    const unclosedRunEnv = buildRunTerminalEnvelope({
      run: { id: 'run_unclosed', job_id: null, status: 'succeeded', final_reply_text: shortUnclosed },
      title: 'DSMatrix 任务已完成',
      statusLabel: '已完成',
      durationSec: 3,
      isFailure: false,
      isAdminTarget: false,
      imPolicy: { personalDmEnabled: true, personalWeixinEnabled: true, replyBodyMode: 'summary' },
      publicBase: 'https://dsmatrix.example',
      readableError: '',
      artifactCount: 1,
      eligibleAttachmentCount: 0,
      targetAccountId: 'acc_1',
      targetProvider: 'weixin',
      streamKey: 'run:run_unclosed',
    })
    const unclosedRunWx = stripRichMarkdown(renderEnvelopeAsMarkdown(unclosedRunEnv))
    assert.ok(unclosedRunWx.includes('输出文件：1 个'), `trailing artifact summary must stay outside code block: ${unclosedRunWx}`)
    assert.ok(unclosedRunWx.includes('打开工作台：https://dsmatrix.example/app/'), `trailing link must convert cleanly in WeChat: ${unclosedRunWx}`)
    const unclosedApprovalEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'tool_approval',
        userId: 'usr_member_1',
        approverUserId: 'usr_member_1',
        reason: '```bash\nrm -rf /tmp/demo',
      },
      kind: 'approval',
      shortCode: 'UNCL12',
      defaultTitle: 'DSMatrix 操作审批请求',
      allowedActions: ['approve', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: false,
      isServiceJobRun: false,
      directReplySupported: false,
    })
    const unclosedApprWx = stripRichMarkdown(renderEnvelopeAsMarkdown(unclosedApprovalEnv))
    assert.ok(unclosedApprWx.includes('快捷回复：/approve UNCL12 | /reject UNCL12'), `approval short-code hint must stay outside code block: ${unclosedApprWx}`)
    const unclosedQuestionEnv = buildApprovalOutboundEnvelope({
      created: {
        ...baseApproval,
        kind: 'user_question',
        payload: { questions: [{ id: 'q1', question: '确认如下配置？', detail: '```yaml\nmode: fast' }] },
      },
      kind: 'approval',
      shortCode: 'UNCLQ1',
      defaultTitle: 'DSMatrix 任务需要确认',
      allowedActions: ['answer', 'deny', 'cancel'],
      publicBase: 'https://dsmatrix.example',
      isAdminTarget: false,
      isServiceJobRun: false,
      directReplySupported: true,
    })
    assert.ok(unclosedQuestionEnv.body.includes('mode: fast\n```\n\n直接回复'), `question guidance must stay outside code block: ${unclosedQuestionEnv.body}`)
  })

  test('WeCom oversized approval card followup retries per-chunk without duplicating chunk 0', async () => {
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const wecomStub = createWeComWsStub()
    let conn
    try {
      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      const wsUrl = await wecomStub.start()
      conn = await wecomAibotDriver.connect(
        {
          accountId: 'acc_wecom_retry_test',
          provider: 'wecom',
          ownerScope: 'tenant',
          credentials: { botId: 'bot_retry', secret: 'sec_retry' },
          endpoints: { wsUrl },
        },
        {
          onInbound: async () => undefined,
          onStatus: () => undefined,
          onCursor: () => undefined,
        },
      )

      // Inject a single retryable error (-1) on the 2nd markdown chunk (chunk index 1) of the followup.
      let markdownSendCount = 0
      wecomStub.injectSendErrorOnce((msg) => {
        if (msg.cmd !== 'aibot_send_msg' || msg.body?.msgtype !== 'markdown') return false
        markdownSendCount += 1
        return markdownSendCount === 2
      }, -1)

      // Build a Chinese body (~2,200 chars -> ~6,600 UTF-8 bytes) that exceeds WeCom's 4,000-byte chunk ceiling.
      const longApprovalBody = Array.from(
        { length: 44 },
        (_, i) => `第${String(i + 1).padStart(2, '0')}项审批明细：校验生产环境配置变更与回滚预案是否齐全，请确认执行。`,
      ).join('\n')
      const outcome = await conn.deliver(
        { externalChatId: 'chat_wecom_retry', chatType: 'p2p' },
        {
          kind: 'approval',
          approvalId: 'apr_wecom_retry_1',
          shortCode: 'WCR123',
          title: 'DSMatrix 操作审批请求',
          body: longApprovalBody,
          actionUrl: 'https://dsmatrix.example/app/',
          allowedActions: ['approve', 'deny', 'cancel'],
        },
      )
      assert.equal(outcome.outcome, 'sent')

      const sendFrames = wecomStub.frames.filter((f) => f.cmd === 'aibot_send_msg')
      const cardFrames = sendFrames.filter((f) => f.body?.msgtype === 'template_card')
      const markdownFrames = sendFrames.filter((f) => f.body?.msgtype === 'markdown')
      assert.equal(cardFrames.length, 1, 'template card must be sent exactly once')
      // Expected: chunk 0 sent once (ok), chunk 1 attempt 1 (injected -1), chunk 1 attempt 2 (ok).
      assert.equal(markdownFrames.length, 3, `expected 1 send for chunk 0 + 2 attempts for chunk 1, got ${String(markdownFrames.length)}`)
      const chunk0Content = String(markdownFrames[0]?.body?.markdown?.content ?? '')
      const chunk1Attempt1 = String(markdownFrames[1]?.body?.markdown?.content ?? '')
      const chunk1Attempt2 = String(markdownFrames[2]?.body?.markdown?.content ?? '')
      assert.notEqual(chunk0Content, chunk1Attempt1, 'chunk 0 and chunk 1 must be distinct chunks')
      assert.equal(chunk1Attempt1, chunk1Attempt2, 'retry must resend chunk 1 only, never chunk 0')
      const chunk0Occurrences = markdownFrames.filter((f) => String(f.body?.markdown?.content ?? '') === chunk0Content).length
      assert.equal(chunk0Occurrences, 1, 'chunk 0 must never be duplicated on chunk 1 retry')
    } finally {
      await conn?.disconnect().catch(() => undefined)
      await wecomStub.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
    }
  })
}
