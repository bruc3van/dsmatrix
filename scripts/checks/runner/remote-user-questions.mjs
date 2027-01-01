import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT_DIR = resolve(import.meta.dirname, '../../..')
const UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')

const importFile = (filePath) => import(pathToFileURL(filePath).href)

export function registerRemoteUserQuestionsTests() {
  test('enterprise-host remoteApproval: prepends ahead of api-remotes for active remote/IM runs, preserves runId/questions, enforces CUA fail-closed, avoids queued hijack, and honors enableHumanTakeover=false', async () => {
    const { Context: CordisContext } = await importFile(join(UPSTREAM_DIR, 'vendor', 'cordis', 'lib', 'index.js'))
    const { default: SessionStore } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session-store', 'lib', 'index.js'))
    const { buildSessionHeader } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session', 'lib', 'index.js'))
    const { default: AgentRegistry } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'agent', 'lib', 'index.js'))
    const { default: PersistedSessionDataService } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-data-persisted', 'lib', 'index.js'))
    const sessionPersistenceJsonl = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-persistence-jsonl', 'lib', 'index.js'))
    const { default: SessionProjectionRegistry } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-projection', 'lib', 'index.js'))
    const { ApprovalService } = await importFile(join(UPSTREAM_DIR, 'packages', 'interaction', 'user-approval', 'lib', 'index.js'))
    const { UserQuestionService } = await importFile(join(UPSTREAM_DIR, 'packages', 'interaction', 'user-questions', 'lib', 'index.js'))
    const { ToolsService } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'tools', 'lib', 'index.js'))
    const NativeToolRegistry = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'tool-registry-native', 'lib', 'index.js'))
    const { SystemPrompt } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'system-prompt', 'lib', 'index.js'))
    const { createUserMessage } = await importFile(join(UPSTREAM_DIR, 'packages', 'llm', 'llm', 'lib', 'index.js'))
    const hostPlugin = await importFile(join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'))
    const { mapRemoteDecisionToQuestionAnswer } = await importFile(join(ROOT_DIR, 'packages', 'enterprise-host-plugin', 'src', 'remote-approval-questions.ts'))

    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-remote-uq-seam-'))
    const createdApprovals = []
    const cancelledApprovals = []
    let screenshotCaptures = 0
    let aprSeq = 0
    let nextDecisionPayload = { note: '1\n2\n1, 3\n跳过' }
    let nextApprovalMode = 'immediate' // 'immediate' | 'pending_forever' | 'delayed_answer' | 'bridge_500'
    let delayedAnswerStatus = 'answered'
    let delayedAnswerDelayMs = 260

    let sseRes
    const bridgeSrv = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && u.pathname === '/host-runs/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(': connected\n\n')
        sseRes = res
        req.once('close', () => { if (sseRes === res) sseRes = undefined })
        return
      }
      if (req.method === 'GET' && u.pathname.startsWith('/approvals/')) {
        const aprId = decodeURIComponent(u.pathname.slice('/approvals/'.length))
        const existing = createdApprovals.find((a) => a.id === aprId)
        const waitMs = Math.min(80, Number(u.searchParams.get('waitMs') ?? '50') || 50)
        setTimeout(() => {
          if (res.writableEnded) return
          if (nextApprovalMode === 'delayed_answer' && existing !== undefined && Date.now() - existing.createdAt >= delayedAnswerDelayMs) {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              id: aprId,
              status: delayedAnswerStatus,
              decision: nextDecisionPayload,
            }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: aprId, status: 'pending', decision: null }))
        }, waitMs)
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw.trim() ? JSON.parse(raw) : {}
        if (req.method === 'POST' && u.pathname === '/approvals/capture-screenshot') {
          screenshotCaptures += 1
          res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ sha256: 'a'.repeat(64), sizeBytes: 12 }))
          return
        }
        if (req.method === 'POST' && /^\/approvals\/[^/]+\/decision$/u.test(u.pathname)) {
          const aprId = decodeURIComponent(u.pathname.split('/')[2] ?? '')
          if (body.action === 'cancel') cancelledApprovals.push({ id: aprId, note: body.note ?? '' })
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: aprId, status: 'cancelled' }))
          return
        }
        if (req.method === 'POST' && u.pathname === '/approvals') {
          if (nextApprovalMode === 'bridge_500') {
            res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bridge_down' }))
            return
          }
          const id = `apr-uq-${String(++aprSeq)}`
          const isPendingMode = nextApprovalMode === 'pending_forever' || nextApprovalMode === 'delayed_answer'
          const status = isPendingMode
            ? 'pending'
            : (body.kind === 'user_question' && !(body.payload?.questions ?? []).some((q) => q.intent?.kind === 'approval')
              ? 'answered'
              : 'approved')
          const rec = { id, ...body, status, decision: isPendingMode ? null : nextDecisionPayload, createdAt: Date.now() }
          createdApprovals.push(rec)
          res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(rec))
          return
        }
        if (req.method === 'POST' && (u.pathname === '/vnc/session' || u.pathname === '/workspace/gui-activity' || u.pathname.endsWith('/complete') || u.pathname.endsWith('/events'))) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }))
      })
    })
    await new Promise((r) => bridgeSrv.listen(0, '127.0.0.1', r))
    const bridgeUrl = `http://127.0.0.1:${bridgeSrv.address().port}`

    let seamCtx
    let lightCtx
    let imAgent
    let releaseImTurn
    let busyAgent
    let releaseBusyTurn
    try {
      // 0. Pure unit guard: CUA approval-intent mapping must strictly fail-closed on `answered`, `decision.answers`, and empty note.
      const cuaQuestions = [{
        id: 'cua-app',
        question: 'Allow Terminal access?',
        options: [{ label: 'Allow once' }, { label: 'Deny' }, { label: 'Always allow' }],
        intent: { kind: 'approval', approve: 'Allow once', reject: 'Deny' },
      }]
      assert.equal(mapRemoteDecisionToQuestionAnswer(cuaQuestions, 'answered', { note: '' }), undefined, 'CUA approval must reject answered with empty note')
      assert.equal(mapRemoteDecisionToQuestionAnswer(cuaQuestions, 'answered', { note: '3' }), undefined, 'CUA approval must reject answered with index note')
      assert.equal(
        mapRemoteDecisionToQuestionAnswer(cuaQuestions, 'answered', { answers: [{ id: 'cua-app', selected: ['Always allow'] }] }),
        undefined,
        'CUA approval must reject decision.answers bypass',
      )
      assert.deepEqual(
        mapRemoteDecisionToQuestionAnswer(cuaQuestions, 'approved', { action: 'approve' }),
        { answers: [{ id: 'cua-app', selected: ['Allow once'] }] },
      )
      assert.deepEqual(
        mapRemoteDecisionToQuestionAnswer(cuaQuestions, 'denied', { action: 'deny' }),
        { answers: [{ id: 'cua-app', selected: ['Deny'] }] },
      )
      assert.equal(
        mapRemoteDecisionToQuestionAnswer(
          [{ id: 'q1', question: '选一个？', options: [{ label: '甲' }] }],
          'denied',
          { answers: [{ id: 'q1', selected: ['甲'] }] },
        ),
        undefined,
        'denied ordinary user_question must ignore decision.answers',
      )
      const mixedApprovalQuestions = [
        { id: 'q-info', question: '背景说明' },
        ...cuaQuestions,
      ]
      assert.deepEqual(
        mapRemoteDecisionToQuestionAnswer(mixedApprovalQuestions, 'approved', { action: 'approve' }),
        { answers: [{ id: 'cua-app', selected: ['Allow once'] }] },
        'approval-intent mapping must locate the approval-intent question item rather than assuming index 0',
      )

      // 1. Full Host plugin (hostSessionRunner + remoteApproval) with an already-registered api-remotes-like browser listener.
      seamCtx = new CordisContext()
      await seamCtx.plugin(sessionPersistenceJsonl, { root: join(work, 'sessions') })
      await seamCtx.plugin(PersistedSessionDataService)
      await seamCtx.plugin(SessionStore)
      await seamCtx.plugin(AgentRegistry)
      await seamCtx.plugin(SessionProjectionRegistry)
      await seamCtx.plugin(ApprovalService, { policy: 'ask' })
      await seamCtx.plugin(UserQuestionService)
      await seamCtx.plugin(ToolsService)
      await seamCtx.plugin(NativeToolRegistry)
      await seamCtx.plugin(SystemPrompt)

      const sessionDataSvc = seamCtx.get('sessionData')
      const sessionStore = seamCtx.get('sessions')
      const imSessionData = await sessionDataSvc.create(buildSessionHeader('sess-im-active-1', { cwd: work }))
      const imSession = sessionStore.prepare(imSessionData, { mode: 'create' })
      sessionStore.enter(imSession)
      sessionStore.announce(imSession)
      imSession.append('turn/start', { turn: 1 })
      imSession.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'im run' }] }), { surfaceOp: 'append' })

      const localSessionData = await sessionDataSvc.create(buildSessionHeader('sess-local-ui-1', { cwd: work }))
      const localSession = sessionStore.prepare(localSessionData, { mode: 'create' })
      sessionStore.enter(localSession)
      sessionStore.announce(localSession)
      localSession.append('turn/start', { turn: 1 })
      localSession.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'local ui' }] }), { surfaceOp: 'append' })

      const busySessionData = await sessionDataSvc.create(buildSessionHeader('sess-local-busy-1', { cwd: work }))
      const busySession = sessionStore.prepare(busySessionData, { mode: 'create' })
      sessionStore.enter(busySession)
      sessionStore.announce(busySession)

      const imTurnReady = new Promise((r) => { releaseImTurn = r })
      const busyTurnReady = new Promise((r) => { releaseBusyTurn = r })
      let promptStartedResolve
      const promptStarted = new Promise((r) => { promptStartedResolve = r })
      let busyPromptResolve
      const busyPromptStarted = new Promise((r) => { busyPromptResolve = r })

      imAgent = {
        id: imSession.id,
        session: imSession,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        steer: () => {},
        inject: () => {},
        whenIdle: () => imTurnReady,
      }
      const localAgent = {
        id: localSession.id,
        session: localSession,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        steer: () => {},
        inject: () => {},
        whenIdle: async () => undefined,
      }
      busyAgent = {
        id: busySession.id,
        session: busySession,
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        steer: () => {},
        inject: () => {},
        whenIdle: () => busyTurnReady,
      }
      seamCtx.get('agents').enter(imAgent)
      seamCtx.get('agents').enter(localAgent)
      seamCtx.get('agents').enter(busyAgent)

      seamCtx.provide('sessionController', {
        resolveAgent: async (sid) => {
          if (sid === imSession.id) return { agent: imAgent }
          if (sid === busySession.id) return { agent: busyAgent }
          return { agent: localAgent }
        },
        prompt: async (opts) => {
          if (opts.sessionId === imSession.id) {
            imAgent.status = 'running'
            promptStartedResolve()
          } else if (opts.sessionId === busySession.id) {
            busyPromptResolve()
          }
        },
        cancel: () => {},
      })

      const browserQuestionHits = []
      const browserApprovalHits = []
      seamCtx.on('user-questions/request', async (req) => {
        browserQuestionHits.push(req)
        return { answers: req.questions.map((q) => ({ id: q.id, selected: [], custom: 'answered-by-browser-ui' })) }
      })
      seamCtx.on('approval/request', async (req) => {
        browserApprovalHits.push(req)
        return 'allowed-once'
      })

      await seamCtx.plugin(hostPlugin, {
        hostSessionRunner: {
          enabled: true,
          bridgeSocket: bridgeUrl,
          bridgeToken: 'seam-uq-tok',
          workDir: work,
        },
        remoteApproval: {
          enabled: true,
          cuaMode: 'approval-required',
          bridgeSocket: bridgeUrl,
          bridgeToken: 'seam-uq-tok',
          timeoutMs: 1200,
          timedForegroundMs: 120,
          pollWaitMs: 50,
        },
      })
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && (sseRes === undefined || seamCtx.get('tools')?.get('request_human_takeover') === undefined)) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.ok(sseRes !== undefined, 'hostSessionRunner must connect SSE within 5000ms')

      // Trigger an active remote IM run on idle imSession so activeRunsBySession maps sess-im-active-1 -> run-im-42.
      sseRes.write(`data: ${JSON.stringify({ type: 'execute', runId: 'run-im-42', dshSessionId: imSession.id, prompt: '帮我做海报' })}\n\n`)
      await promptStarted

      const uqSvc = seamCtx.get('userQuestions')
      const approvalSvc = seamCtx.get('approval')

      // 1a. Active IM run question: remoteApproval prepends ahead of browser listener, passes runId, preserves header/multiSelect, skips screenshot, parses answers.
      const questions = [
        { id: 'topic', header: '主题', question: '海报主题？', options: [{ label: '活动宣传', description: '活动文案' }, { label: '产品推广' }] },
        { id: 'audience', header: '受众', question: '受众？', options: [{ label: '企业' }, { label: '开发者' }] },
        { id: 'channels', header: '渠道', question: '渠道？', multiSelect: true, options: [{ label: '朋友圈' }, { label: '公众号' }, { label: '线下' }] },
        { id: 'notes', header: '补充', question: '补充？' },
      ]
      const imAnswer = await uqSvc.ask({ agent: imAgent, questions })
      assert.equal(browserQuestionHits.length, 0, 'active IM run question must not be swallowed by api-remotes browser listener')
      assert.equal(createdApprovals.length, 1)
      assert.equal(createdApprovals[0].kind, 'user_question')
      assert.equal(createdApprovals[0].runId, 'run-im-42', 'remoteApproval must attach active runId from activeRunsBySession')
      assert.equal(createdApprovals[0].payload.questions[0].header, '主题')
      assert.equal(createdApprovals[0].payload.questions[2].multiSelect, true)
      assert.equal(screenshotCaptures, 0, 'ordinary interactive user_question must skip unnecessary desktop screenshot')
      assert.deepEqual(imAnswer.answers, [
        { id: 'topic', selected: ['活动宣传'] },
        { id: 'audience', selected: ['开发者'] },
        { id: 'channels', selected: ['朋友圈', '线下'] },
        { id: 'notes', selected: [] },
      ])

      // 1b. Two-level nested subagent inherits active runId via `agent.parent` chain, and CUA approval-intent triggers screenshot & strips bloated icon payload.
      const sub2SessionData = await sessionDataSvc.create(buildSessionHeader('sess-sub-2', { cwd: work }))
      const sub2Session = sessionStore.prepare(sub2SessionData, { mode: 'create' })
      sessionStore.enter(sub2Session)
      sessionStore.announce(sub2Session)
      sub2Session.append('turn/start', { turn: 1 })
      sub2Session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'sub2' }] }), { surfaceOp: 'append' })
      const grandChildAgent = {
        id: sub2Session.id,
        session: sub2Session,
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        steer: () => {},
        inject: () => {},
        whenIdle: async () => undefined,
        parent: {
          id: 'sub-child-1',
          session: { id: 'sess-sub-1', header: { id: 'sess-sub-1' } },
          parent: imAgent,
        },
      }
      seamCtx.get('agents').enter(grandChildAgent)
      const cuaAns = await uqSvc.ask({
        agent: grandChildAgent,
        questions: [{
          id: 'cua-1',
          question: 'Allow clicking submit?',
          detail: 'Click submit button on ERP',
          options: [{ label: 'Allow' }, { label: 'Deny' }],
          intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', subject: { icon: 'x'.repeat(20_000) } },
        }],
      })
      assert.deepEqual(cuaAns.answers, [{ id: 'cua-1', selected: ['Allow'] }])
      assert.equal(createdApprovals.at(-1)?.runId, 'run-im-42', 'nested subagent must inherit parent active runId')
      assert.equal(screenshotCaptures, 1, 'CUA approval-intent user_question must still capture desktop screenshot')
      assert.equal(createdApprovals.at(-1)?.payload?.questions?.[0]?.intent?.subject, undefined, 'bloated intent.subject.icon must be stripped before posting')

      // 1c. Queued IM run on a session currently running a local browser turn must NOT hijack the local turn's question,
      // even when the local turn emits a user/message without source.rpcId (such as user-question-reply)!
      busyAgent.inbox.nextTurn.push({ id: 'queued-item-99', source: { kind: 'user', rpcId: 'dsm-run-run-im-queued-99' } })
      sseRes.write(`data: ${JSON.stringify({ type: 'execute', runId: 'run-im-queued-99', dshSessionId: busySession.id, prompt: 'queued im turn' })}\n\n`)
      await busyPromptStarted
      busySession.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user-question-reply', callId: 'local-call-1', outcome: 'answered' },
          content: [{ type: 'text', text: 'local reply' }],
        }),
        { surfaceOp: 'append' },
      )
      const approvalsBeforeBusy = createdApprovals.length
      const busyLocalAnswer = await uqSvc.ask({ agent: busyAgent, questions: [questions[0]] })
      assert.equal(browserQuestionHits.length, 1, 'local running turn must not be hijacked by queued IM run')
      assert.deepEqual(busyLocalAnswer.answers, [{ id: 'topic', selected: [], custom: 'answered-by-browser-ui' }])
      assert.equal(createdApprovals.length, approvalsBeforeBusy)

      // 1d. Active IM run tool approval & request_human_takeover carry active runId.
      const imToolDecision = await approvalSvc.request({ agent: imAgent, toolName: 'bash', reason: 'run script' })
      assert.equal(imToolDecision, 'allowed-once')
      assert.equal(browserApprovalHits.length, 0)
      assert.equal(createdApprovals.at(-1)?.kind, 'tool_approval')
      assert.equal(createdApprovals.at(-1)?.runId, 'run-im-42')
      assert.equal(screenshotCaptures, 2)

      const takeoverTool = seamCtx.get('tools')?.get('request_human_takeover')
      assert.ok(takeoverTool !== undefined)
      const takeoverRes = await takeoverTool.execute({ category: 'login', reason: '请扫码登录' }, { agent: imAgent })
      assert.equal(takeoverRes.status, 'resumed')
      assert.equal(createdApprovals.at(-1)?.kind, 'desktop_takeover')
      assert.equal(createdApprovals.at(-1)?.runId, 'run-im-42')

      // 1e. Active IM run with `askTimed` (`wait.timed: true`) must hold upstream TimedQuestionWait via attachWait
      // so an upstream timeoutMs (120ms) shorter than reply latency (260ms) neither aborts with caller_aborted nor detaches early.
      nextApprovalMode = 'delayed_answer'
      delayedAnswerStatus = 'answered'
      delayedAnswerDelayMs = 260
      nextDecisionPayload = { note: '2' }
      const cancelsBeforeTimedIm = cancelledApprovals.length
      const timedImRes = await uqSvc.askTimed(
        { agent: imAgent, questions: [questions[0]] },
        'call-timed-im-1',
        120,
      )
      assert.equal(timedImRes.pending, undefined, 'active IM run askTimed must wait past upstream timeoutMs via attachWait')
      assert.deepEqual(timedImRes.answers, [{ id: 'topic', selected: ['产品推广'] }])
      assert.equal(
        cancelledApprovals.slice(cancelsBeforeTimedIm).length,
        0,
        'active IM run askTimed must not emit caller_aborted while holding TimedQuestionWait',
      )

      // 1e-deny. Ordinary interactive user_question denied during askTimed must reject with ASK_CANCELLED (not pending: true).
      nextApprovalMode = 'delayed_answer'
      delayedAnswerStatus = 'denied'
      delayedAnswerDelayMs = 80
      nextDecisionPayload = { action: 'deny', note: '不需要了' }
      await assert.rejects(
        () => uqSvc.askTimed({ agent: imAgent, questions: [questions[0]] }, 'call-timed-im-deny-1', 2000),
        (err) => err?.code === 'ASK_CANCELLED',
        'denied ordinary user_question in askTimed must reject with ASK_CANCELLED instead of returning pending',
      )

      // 1f. AbortSignal cancellation throws ASK_ABORTED and cancels pending remote approval; Bridge 500 throws NO_PROVIDER; timeout cancels remote approval.
      nextApprovalMode = 'pending_forever'
      const abortAc = new AbortController()
      setTimeout(() => abortAc.abort(), 90)
      await assert.rejects(
        () => uqSvc.ask({ agent: imAgent, questions: [questions[0]], signal: abortAc.signal }),
        (err) => err?.code === 'ASK_ABORTED',
        'aborted signal must throw ASK_ABORTED',
      )
      await new Promise((r) => setTimeout(r, 60))
      assert.ok(cancelledApprovals.some((c) => c.note === 'caller_aborted'), 'aborted question must best-effort cancel remote approval')

      nextApprovalMode = 'bridge_500'
      await assert.rejects(
        () => uqSvc.ask({ agent: imAgent, questions: [questions[0]] }),
        (err) => err?.code === 'NO_PROVIDER',
        'unavailable bridge must throw NO_PROVIDER instead of ASK_TIMED_OUT',
      )

      nextApprovalMode = 'pending_forever'
      const cancelBeforeTimeout = cancelledApprovals.length
      await assert.rejects(
        () => uqSvc.ask({ agent: imAgent, questions: [questions[0]] }),
        (err) => err?.code === 'ASK_TIMED_OUT',
      )
      await new Promise((r) => setTimeout(r, 60))
      assert.ok(
        cancelledApprovals.slice(cancelBeforeTimeout).some((c) => c.note === 'client_timed_out'),
        'client wait timeout must cancel pending remote approval to prevent zombie approvals',
      )
      nextApprovalMode = 'immediate'

      // 1g. Local interactive browser/desktop session delegates to browser UI via next().
      const approvalsCountBeforeLocal = createdApprovals.length
      const localAnswer = await uqSvc.ask({ agent: localAgent, questions: [questions[0]] })
      assert.equal(browserQuestionHits.length, 2, 'local interactive session must still reach browser UI card')
      assert.deepEqual(localAnswer.answers, [{ id: 'topic', selected: [], custom: 'answered-by-browser-ui' }])
      assert.equal(createdApprovals.length, approvalsCountBeforeLocal)

      const localToolOutcome = await approvalSvc.request({ agent: localAgent, toolName: 'bash', reason: 'local cmd' })
      assert.equal(localToolOutcome, 'allowed-once')
      assert.equal(browserApprovalHits.length, 1)
      assert.equal(createdApprovals.length, approvalsCountBeforeLocal)

      // 2. Lightweight hosted Web workspace config (`enableHumanTakeover: false`):
      // confirm remoteApproval is active via live userQuestions probe first, then verify request_human_takeover is absent.
      lightCtx = new CordisContext()
      await lightCtx.plugin(sessionPersistenceJsonl, { root: join(work, 'sessions-light') })
      await lightCtx.plugin(PersistedSessionDataService)
      await lightCtx.plugin(SessionStore)
      await lightCtx.plugin(AgentRegistry)
      await lightCtx.plugin(SessionProjectionRegistry)
      await lightCtx.plugin(ApprovalService, { policy: 'ask' })
      await lightCtx.plugin(UserQuestionService)
      await lightCtx.plugin(ToolsService)
      await lightCtx.plugin(NativeToolRegistry)
      await lightCtx.plugin(SystemPrompt)
      await lightCtx.plugin(hostPlugin, {
        remoteApproval: {
          enabled: true,
          enableHumanTakeover: false,
          cuaMode: 'disabled',
          bridgeSocket: bridgeUrl,
          bridgeToken: 'seam-uq-tok',
          timeoutMs: 2000,
          pollWaitMs: 100,
        },
      })
      nextDecisionPayload = { note: '2' }
      const lightAns = await lightCtx.get('userQuestions').ask({
        questions: [{ id: 'q1', question: '选一个？', options: [{ label: '甲' }, { label: '乙' }] }],
      })
      assert.deepEqual(lightAns.answers, [{ id: 'q1', selected: ['乙'] }])
      assert.equal(lightCtx.get('tools')?.get('request_human_takeover'), undefined, 'lightweight web workspace must not register request_human_takeover')
      const lightPrompt = await lightCtx.get('systemPrompt')?.assemble({ scope: lightCtx })
      assert.equal(JSON.stringify(lightPrompt).includes('request_human_takeover'), false, 'lightweight web workspace must not inject human takeover prompt')
    } finally {
      if (imAgent !== undefined) imAgent.status = 'idle'
      releaseImTurn?.()
      if (busyAgent !== undefined) busyAgent.status = 'idle'
      releaseBusyTurn?.()
      sseRes?.end()
      await seamCtx?.stop?.().catch(() => undefined)
      await lightCtx?.stop?.().catch(() => undefined)
      bridgeSrv.closeAllConnections?.()
      await new Promise((r) => bridgeSrv.close(r))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
