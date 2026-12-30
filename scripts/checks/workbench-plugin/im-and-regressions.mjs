import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { APP_DIR, tempDir } from './harness.mjs'

export async function runImAndRegressionsPhase(_ctx) {

      // Verify IM session grouping, escalation headline/turn-count preservation, source filters & zh/en locale parity.
      {
        const { groupMemberRunsForDisplay, resolveImGroupDisplayMeta } = await import('../../../src/workbench-plugin/client/shared/exec-format.ts')
        const { zh, en } = await import('../../../src/workbench-plugin/client/locales.ts')
        const zhKeys = Object.keys(zh).sort()
        const enKeys = Object.keys(en).sort()
        assert.deepEqual(zhKeys, enKeys, 'workbench zh and en locale dictionaries must remain 100% symmetric')
        for (const reqKey of [
          'wb.exec.sourceFilterAria',
          'wb.exec.imEscalatedBadge',
          'wb.exec.escalationResumeTag',
          'wb.exec.imTurnCount',
        ]) {
          assert.ok(zh[reqKey] && en[reqKey], `missing bilingual locale key: ${reqKey}`)
        }

        const mixedRuns = [
          {
            id: 'run_esc_child',
            prompt: 'The cloud workspace upgrade to the full virtual desktop is now COMPLETE...',
            status: 'succeeded',
            triggerKind: 'escalation_resume',
            parentRunId: 'run_esc_parent',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_esc',
            dshSessionId: 'dsh_wx_esc',
            artifacts: [],
          },
          {
            id: 'run_esc_parent',
            prompt: '打开 dsmatrix.app 截图预售页面',
            status: 'handed_off',
            handedOffToRunId: 'run_esc_child',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_esc',
            dshSessionId: 'dsh_wx_esc',
            artifacts: [{ id: 'art_p1', relPath: 'screenshots/shot.png', downloadUrl: '/v1/member/runs/run_esc_parent/artifacts/art_p1' }],
          },
          {
            id: 'run_wx_t2',
            prompt: '第二轮追问',
            status: 'succeeded',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_chat',
            dshSessionId: 'dsh_wx_chat',
          },
          {
            id: 'run_regular',
            prompt: '常规网页任务',
            status: 'succeeded',
            triggerKind: 'remote',
          },
          {
            id: 'run_wx_t1',
            prompt: '第一轮提问',
            status: 'succeeded',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_chat',
            dshSessionId: 'dsh_wx_chat',
          },
        ]

        const allGrouped = groupMemberRunsForDisplay(mixedRuns, 'all')
        assert.equal(allGrouped.length, 3, 'mixed runs must group into 1 escalated IM + 1 multi-turn IM + 1 regular task')
        assert.equal(groupMemberRunsForDisplay(mixedRuns, 'tasks').length, 1)
        assert.equal(groupMemberRunsForDisplay(mixedRuns, 'im').length, 2)

        const escEntry = allGrouped.find((e) => e.imSessionId === 'ims_wx_esc')
        assert.ok(escEntry && escEntry.runs.length === 2)
        const escMeta = resolveImGroupDisplayMeta(escEntry.runs)
        assert.equal(escMeta.headlineRun.id, 'run_esc_parent', 'P1 #16: escalated IM group headline must preserve user prompt instead of English system resume prompt')
        assert.equal(escMeta.naturalTurnCount, 1, 'P1 #16: single user turn + escalation_resume must report naturalTurnCount=1')
        assert.equal(escMeta.hasEscalationResume, true)
        assert.equal(escMeta.artifactRun.id, 'run_esc_parent', 'P1 #17: artifactRun must fall back to parent run artifacts when latest turn has none')

        const chatEntry = allGrouped.find((e) => e.imSessionId === 'ims_wx_chat')
        assert.ok(chatEntry && chatEntry.runs.length === 2)
        const chatMeta = resolveImGroupDisplayMeta(chatEntry.runs)
        assert.equal(chatMeta.naturalTurnCount, 2)
        assert.equal(chatMeta.headlineRun.id, 'run_wx_t2')

        // Verify run-detail projection & token fallback for realistic upstream ledger + ops events.
        const { parseRunDetailResponse, projectRunTimeline } = await import('../../../src/workbench-plugin/client/shared/run-detail-format.ts')
        const tZh = (key, vars) => {
          const raw = zh[key] ?? key
          if (!vars) return raw
          return raw.replace(/\{(\w+)\}/gu, (_, name) => String(vars[name] ?? `{${name}}`))
        }
        const t0 = 1767060000000
        const sampleDetail = parseRunDetailResponse({
          run: {
            id: 'run_weather_1',
            status: 'succeeded',
            prompt: '定时帮我拉取一下每天广州市天河区的天气情况',
            final_reply_text: '已为你配置每天早上 8:00 自动拉取广州市天河区天气。',
            started_at: t0,
            finished_at: t0 + 8200,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            denial_count: 1,
            dsh_session_id: 'sess_weather_001',
          },
          events: [
            { id: 'e1', channel: 'ops', seq: 1, event_type: 'session.created', severity: 'info', occurred_at: t0, payload: { formatVersion: 4 } },
            { id: 'e2', channel: 'ledger', seq: 1, event_type: 'turn/start', severity: 'info', occurred_at: t0 + 100, payload: { turn: 1 } },
            { id: 'e3', channel: 'ledger', seq: 2, event_type: 'step/start', severity: 'info', occurred_at: t0 + 120, payload: { turn: 1, step: 1 } },
            { id: 'e4', channel: 'ledger', seq: 3, event_type: 'user/message', severity: 'info', occurred_at: t0 + 130, payload: { turn: 1, step: 1 } },
            {
              id: 'e5',
              channel: 'ledger',
              seq: 4,
              event_type: 'assistant/message',
              severity: 'info',
              occurred_at: t0 + 900,
              payload: {
                turn: 1,
                step: 1,
                message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"query":"广州市天河区 天气"}' }] },
                usage: { inputTokens: 800, cacheReadTokens: 2000, outputTokens: 120 },
              },
            },
            {
              id: 'e6',
              channel: 'ledger',
              seq: 5,
              event_type: 'tool/call',
              severity: 'info',
              occurred_at: t0 + 950,
              payload: { turn: 1, step: 1, callId: 'call_1', name: 'web_search', arguments: '{"query":"广州市天河区 天气"}' },
            },
            {
              id: 'e7',
              channel: 'ledger',
              seq: 6,
              event_type: 'job/registered',
              severity: 'info',
              occurred_at: t0 + 960,
              payload: { jobId: 'job_1', kind: 'web', label: 'search weather', startedAt: t0 + 960, toolCall: { callId: 'call_1', rootCallId: 'call_1' } },
            },
            {
              id: 'e8',
              channel: 'ledger',
              seq: 7,
              event_type: 'job/settled',
              severity: 'info',
              occurred_at: t0 + 2100,
              payload: { jobId: 'job_1', kind: 'web', label: 'search weather', startedAt: t0 + 960, finishedAt: t0 + 2100, status: 'completed', toolCall: { callId: 'call_1', rootCallId: 'call_1' } },
            },
            {
              id: 'e9',
              channel: 'ledger',
              seq: 8,
              event_type: 'tool/result',
              severity: 'info',
              occurred_at: t0 + 2150,
              payload: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '天河区今日晴，24°C' }] } },
            },
            { id: 'e10', channel: 'ledger', seq: 9, event_type: 'step/end', severity: 'info', occurred_at: t0 + 2200, payload: { turn: 1, step: 1 } },
            {
              id: 'e11',
              channel: 'ledger',
              seq: 10,
              event_type: 'job/registered',
              severity: 'info',
              occurred_at: t0 + 2500,
              payload: { jobId: 'job_bg', kind: 'bash', label: 'weather-sync-check', startedAt: t0 + 2500 },
            },
            {
              id: 'e12',
              channel: 'ledger',
              seq: 11,
              event_type: 'job/settled',
              severity: 'info',
              occurred_at: t0 + 4000,
              payload: { jobId: 'job_bg', kind: 'bash', label: 'weather-sync-check', startedAt: t0 + 2500, finishedAt: t0 + 4000, status: 'completed' },
            },
            {
              id: 'e13',
              channel: 'ledger',
              seq: 12,
              event_type: 'schedule/change',
              severity: 'info',
              occurred_at: t0 + 4500,
              payload: { action: 'create', name: '广州天河区每日天气', cron: '0 8 * * *' },
            },
            {
              id: 'e14',
              channel: 'ledger',
              seq: 13,
              event_type: 'deliverables/presented',
              severity: 'info',
              occurred_at: t0 + 5000,
              payload: { turn: 1, callId: 'call_2', files: [{ path: '/tmp/weather.md', description: '今日天气报告' }] },
            },
            {
              id: 'e15',
              channel: 'ops',
              seq: 2,
              event_type: 'tool.denied',
              severity: 'warn',
              occurred_at: t0 + 5200,
              payload: { toolName: 'bash', rule: 'no_curl_pipe', reason: '策略拦截危险命令' },
            },
            {
              id: 'e16',
              channel: 'ledger',
              seq: 14,
              event_type: 'assistant/message',
              severity: 'info',
              occurred_at: t0 + 8000,
              payload: {
                turn: 1,
                step: 2,
                message: { role: 'assistant', content: [{ type: 'text', text: '已为你配置每天早上 8:00 自动拉取广州市天河区天气。' }] },
                usage: { inputTokens: 900, cacheReadTokens: 2500, outputTokens: 180 },
              },
            },
            { id: 'e17', channel: 'ledger', seq: 15, event_type: 'turn/end', severity: 'info', occurred_at: t0 + 8100, payload: { turn: 1, reason: { kind: 'completed' } } },
          ],
          artifacts: [],
          approvals: [],
        })

        assert.equal(sampleDetail.inputTokens, 1700, 'fallback token sum must aggregate inputTokens from assistant/message events')
        assert.equal(sampleDetail.cacheReadTokens, 4500, 'fallback token sum must aggregate cacheReadTokens from assistant/message events')
        assert.equal(sampleDetail.outputTokens, 300, 'fallback token sum must aggregate outputTokens from assistant/message events')
        assert.equal(sampleDetail.finalReplyText, '已为你配置每天早上 8:00 自动拉取广州市天河区天气。')

        const projected = projectRunTimeline(sampleDetail.events, {
          runActive: false,
          finalReplyText: sampleDetail.finalReplyText,
          t: tZh,
        })
        assert.equal(projected.steps.length, 5, `expected 5 meaningful steps (tool, standalone job, schedule, deliverables, policy denial), got ${projected.steps.length}: ${projected.steps.map((s) => s.title).join(', ')}`)
        assert.equal(projected.steps[0]?.title, '网页搜索')
        assert.equal(projected.steps[0]?.status, 'ok')
        assert.equal(projected.steps[0]?.durationMs, 1200)
        assert.ok(projected.steps[0]?.summary?.includes('广州市天河区 天气'))
        assert.ok(projected.steps[0]?.detailOutput?.includes('天河区今日晴'))
        assert.equal(projected.steps[1]?.kind, 'job')
        assert.ok(projected.steps[1]?.summary?.includes('weather-sync-check'))
        assert.equal(projected.steps[2]?.kind, 'schedule')
        assert.ok(projected.steps[2]?.summary?.includes('广州天河区每日天气'))
        assert.equal(projected.steps[3]?.kind, 'deliverables')
        assert.ok(projected.steps[3]?.summary?.includes('weather.md'))
        assert.equal(projected.steps[4]?.kind, 'policy')
        assert.equal(projected.steps[4]?.status, 'error')
        assert.ok(projected.hiddenNoiseCount >= 10, 'internal plumbing and paired events must be counted as hidden noise')

        console.log('✓ Workbench IM session grouping, run detail timeline projection, token fallback & locale parity verified')
      }

      // --- Review Issues 30 & 31: session-catalog-sync turnCount hydration, upstream contracts, dispose drain & disk spool ---
      {
        const http = await import('node:http')
        const { attachSessionCatalogSync } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'host', 'session-catalog-sync.ts')).href)
        const syncReceived = []
        let syncMode = 'ok'
        let slowDelayMs = 0
        const syncBridge = http.createServer((req, res) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            const respond = () => {
              if (syncMode === 'fail500') {
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: 'simulated_failure' }))
                return
              }
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              syncReceived.push(body.entries)
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ synced: body.entries.length }))
            }
            if (slowDelayMs > 0) setTimeout(respond, slowDelayMs)
            else respond()
          })
        })
        await new Promise((ok) => syncBridge.listen(0, '127.0.0.1', ok))
        const syncPort = syncBridge.address().port
        const prevSyncSock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
        const prevSyncTok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
        process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = `http://127.0.0.1:${String(syncPort)}`
        process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = 'sync-test-tok'
        const spoolHome = join(tempDir, 'session-catalog-spool')
        try {
          const makeMockCtx = (services = {}) => {
            const listeners = new Map()
            let disposer
            return {
              get: (name) => services[name],
              on: (event, fn) => {
                const list = listeners.get(event) ?? []
                list.push(fn)
                listeners.set(event, list)
                return () => {
                  const cur = listeners.get(event) ?? []
                  listeners.set(event, cur.filter((x) => x !== fn))
                }
              },
              effect: (fn) => {
                disposer = fn()
                return () => { void disposer?.() }
              },
              emit: (event, ...args) => {
                for (const fn of listeners.get(event) ?? []) fn(...args)
              },
              dispose: async () => { await disposer?.() },
            }
          }

          // 1) Reopened session turnCount via agents.turnBoundaryOf + SessionTitleSnapshot object + origin:'subagent' + { kind:'user' } + readEvents fallback + multi-batch dispose drain
          const ctx1 = makeMockCtx({
            sessionTitle: { get: (s) => s.id === 'sess_reopen_1' ? { title: '对象标题快照', source: { kind: 'provider' } } : undefined },
            agents: { turnBoundaryOf: (s) => s.id === 'sess_reopen_1' ? { lastTurn: 7, openTurnStartSeq: null } : undefined },
          })
          attachSessionCatalogSync(ctx1, { clientHome: spoolHome, drainTimeoutMs: 2_000 })
          // Subagent with origin: 'subagent' must be ignored
          ctx1.emit('session/created', { id: 'sess_sub_ignored', header: { origin: 'subagent', cwd: '/tmp/sub' } })
          // Reopened session with object title & boundary lastTurn=7
          const reopen1 = { id: 'sess_reopen_1', header: { cwd: '/tmp/proj-alpha', agentPreset: 'coder' } }
          ctx1.emit('session/created', reopen1)
          ctx1.emit('session/event', reopen1, { type: 'user/message', data: { source: { kind: 'user' } }, time: Date.now() })
          ctx1.emit('session/event', reopen1, { type: 'turn/start', data: { turn: 8 }, time: Date.now() + 10 })
          // Reopened session hydrated asynchronously via session.readEvents()
          const reopen2 = {
            id: 'sess_reopen_read_events',
            header: { cwd: '/tmp/proj-beta' },
            readEvents: async () => [
              { type: 'turn/start', data: { turn: 1 } },
              { type: 'turn/start', data: { turn: 2 } },
              { type: 'turn/start', data: { turn: 4 } },
            ],
          }
          ctx1.emit('session/created', reopen2)
          await new Promise((r) => setTimeout(r, 40))
          // Trigger an in-flight request via session/disposed while slowDelayMs > 0, then add more items and dispose()
          slowDelayMs = 60
          ctx1.emit('session/disposed', reopen1)
          await new Promise((r) => setTimeout(r, 15))
          // Add 105 more sessions to verify multi-batch (>100) dispose drain after awaiting active inFlight
          for (let i = 0; i < 105; i += 1) {
            ctx1.emit('session/created', { id: `sess_bulk_${String(i).padStart(3, '0')}`, header: { cwd: '/tmp/bulk' } })
          }
          await ctx1.dispose()
          slowDelayMs = 0

          const flat1 = syncReceived.flat()
          const byId1 = new Map(flat1.map((e) => [e.dshSessionId, e]))
          assert.equal(byId1.has('sess_sub_ignored'), false, 'Issue 30: origin=subagent session must be ignored')
          assert.equal(byId1.get('sess_reopen_1')?.title, '对象标题快照', 'Issue 30: SessionTitleSnapshot object title must be extracted')
          assert.equal(byId1.get('sess_reopen_1')?.turnCount, 8, 'Issue 30: turnBoundaryOf + explicit turn/start must track turnCount=8')
          assert.ok(typeof byId1.get('sess_reopen_1')?.revision === 'number' && byId1.get('sess_reopen_1').revision > 0, 'Issue 31: revision must be populated')
          assert.equal(byId1.get('sess_reopen_read_events')?.turnCount, 4, 'Issue 30: async session.readEvents() fallback must hydrate turnCount=4')
          assert.equal(byId1.size, 107, `Issue 31: dispose drain must flush all 107 sessions across multiple 100-item batches, got ${String(byId1.size)}`)
          assert.equal(existsSync(join(spoolHome, 'session-catalog-pending.json')), false, 'Issue 31: clean drain must not leave pending spool file')

          // 2) Failed flush / timed-out dispose writes pending spool file and replays on next startup
          syncReceived.length = 0
          syncMode = 'fail500'
          const ctx2 = makeMockCtx()
          attachSessionCatalogSync(ctx2, { clientHome: spoolHome, drainTimeoutMs: 500 })
          ctx2.emit('session/created', { id: 'sess_spool_persist', header: { cwd: '/tmp/spool' } })
          ctx2.emit('session/event', { id: 'sess_spool_persist' }, { type: 'session/title', data: { title: '离线缓存会话' }, time: Date.now() })
          await ctx2.dispose()
          const spoolFile = join(spoolHome, 'session-catalog-pending.json')
          assert.equal(existsSync(spoolFile), true, 'Issue 31: failed dispose drain must persist pending spool file')

          // Next startup hydrates and replays pending spool, then deletes spool file
          syncMode = 'ok'
          const ctx3 = makeMockCtx()
          attachSessionCatalogSync(ctx3, { clientHome: spoolHome, drainTimeoutMs: 2_000 })
          const replayDeadline = Date.now() + 2_000
          while (syncReceived.length === 0 && Date.now() < replayDeadline) {
            await new Promise((r) => setTimeout(r, 25))
          }
          await ctx3.dispose()
          const flat3 = syncReceived.flat()
          assert.ok(flat3.some((e) => e.dshSessionId === 'sess_spool_persist' && e.title === '离线缓存会话'), 'Issue 31: startup must replay persisted spool entry')
          assert.equal(existsSync(spoolFile), false, 'Issue 31: spool file must be removed once replayed cleanly')

          // Blind #3: scoped session-catalog spool fails closed on scope mismatch & deletes foreign spool
          syncReceived.length = 0
          syncMode = 'fail500'
          const scopedSpoolDir = join(tempDir, 'session-catalog-scoped-spool')
          const ctxOrgA = makeMockCtx()
          attachSessionCatalogSync(ctxOrgA, { spoolDir: scopedSpoolDir, scopeKey: 'org-a:dev-1', drainTimeoutMs: 300 })
          ctxOrgA.emit('session/created', { id: 'sess_org_a_secret', header: { cwd: '/tmp/org-a' } })
          ctxOrgA.emit('session/event', { id: 'sess_org_a_secret' }, { type: 'session/title', data: { title: '组织A私密会话' }, time: Date.now() })
          await ctxOrgA.dispose()
          const scopedSpoolFile = join(scopedSpoolDir, 'session-catalog-pending.json')
          assert.equal(existsSync(scopedSpoolFile), true, 'Blind #3: failed flush writes scoped pending spool')

          syncMode = 'ok'
          const ctxOrgB = makeMockCtx()
          attachSessionCatalogSync(ctxOrgB, { spoolDir: scopedSpoolDir, scopeKey: 'org-b:dev-2', drainTimeoutMs: 500 })
          await new Promise((r) => setTimeout(r, 150))
          await ctxOrgB.dispose()
          assert.equal(syncReceived.flat().some((e) => e.dshSessionId === 'sess_org_a_secret'), false, 'Blind #3: mismatched scopeKey must never replay foreign org spool')
          assert.equal(existsSync(scopedSpoolFile), false, 'Blind #3: mismatched scopeKey must remove foreign spool fail-closed')

          // Blind #1, #28, #45: formatDurationCompact, canonical eventsMeta, truncated assistant/message timeline visibility
          const {
            formatDurationCompact,
            parseRunDetailResponse,
            projectRunTimeline,
          } = await import('../../../src/workbench-plugin/client/shared/run-detail-format.ts')
          assert.equal(formatDurationCompact(59_600), '1m', 'Blind #45: 59_600ms must round to 1m')
          assert.equal(formatDurationCompact(119_600), '2m', 'Blind #45: 119_600ms must round to 2m')
          assert.equal(formatDurationCompact(61_400), '1m 1s', 'Blind #45: 61_400ms must format as 1m 1s')
          const parsedMetaDetail = parseRunDetailResponse({
            run: { status: 'succeeded' },
            events: [
              {
                id: 'ev_trunc_1',
                channel: 'ledger',
                seq: 1,
                event_type: 'assistant/message',
                severity: 'info',
                payload: { _truncated: true, preview: '这是被截断的超长回复预览内容' },
                payloadTruncated: true,
                payloadBytes: 32_000,
                occurred_at: Date.now(),
              },
            ],
            eventsMeta: {
              order: 'desc',
              returnedCount: 1,
              totalCount: 15,
              truncatedCount: 1,
              hasMore: true,
              nextCursor: 'cur_abc',
              truncatedByBytes: true,
            },
          })
          assert.equal(parsedMetaDetail.eventsMeta?.totalCount, 15, 'Blind #1: parseRunDetailResponse preserves canonical totalCount')
          assert.equal(parsedMetaDetail.eventsMeta?.returnedCount, 1)
          assert.equal(parsedMetaDetail.eventsMeta?.truncatedByBytes, true)
          assert.equal(parsedMetaDetail.eventsMeta?.truncatedCount, 1)
          const timeline = projectRunTimeline(parsedMetaDetail.events, { runActive: false, t: (k) => k })
          assert.equal(timeline.steps.length, 1, 'Blind #28: truncated assistant/message must remain visible in timeline')
          assert.match(timeline.steps[0]?.summary ?? '', /截断的超长回复预览/, 'Blind #28: truncated event preview must be extracted')

          console.log('✓ Review Issues 30 & 31 & blind-review regressions (#1, #3, #28, #45) verified')
        } finally {
          if (prevSyncSock === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
          else process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = prevSyncSock
          if (prevSyncTok === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
          else process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = prevSyncTok
          syncBridge.closeAllConnections?.()
          await new Promise((ok) => syncBridge.close(ok))
        }
      }
}
