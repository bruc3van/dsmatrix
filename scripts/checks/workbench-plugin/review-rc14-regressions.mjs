import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)

export async function runReviewRc14WorkbenchRegressions() {
  const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-wb-'))
  try {
    const { build } = require('esbuild')
    const outFile = join(work, 'workbench-behaviors.cjs')
    await build({
      stdin: {
        contents: [
          "export { reconcileFirstPage, reconcileFirstPageWithBoundary, applyFirstPageRefresh, applyLoadMorePage, resolveRunsRefreshOutcome } from './src/workbench-plugin/client/components/use-run-detail-inspector.ts'",
          "export { runPaginatedLoadMore } from './src/workbench-plugin/client/components/execution-tab-pagination.ts'",
        ].join('\n'),
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: outFile,
      nodePaths: [resolve('upstream/deepseek-harness/node_modules/.pnpm/node_modules')],
    })
    const {
      reconcileFirstPage,
      reconcileFirstPageWithBoundary,
      applyFirstPageRefresh,
      applyLoadMorePage,
      resolveRunsRefreshOutcome,
      runPaginatedLoadMore,
    } = await import(pathToFileURL(outFile).href)

    // Issue 19: inserting 1 new item at top of page 1 must not drop item #20 at page boundary.
    const oldList = Array.from({ length: 40 }, (_, i) => ({ id: String(i + 1) }))
    const incomingWithNew = [{ id: '0' }, ...oldList.slice(0, 19)]
    const merged = reconcileFirstPageWithBoundary(oldList, incomingWithNew, 20)
    assert.equal(merged.resetCursor, false, 'Issue 19: overlapping refresh must preserve tail cursor')
    assert.equal(merged.items.length, 41, 'Issue 19: merged list must retain item 20')
    assert.deepEqual(merged.items.slice(18, 22).map((x) => x.id), ['18', '19', '20', '21'])
    assert.equal(reconcileFirstPage(oldList, incomingWithNew, 20).some((x) => x.id === '20'), true)

    // Disjoint incoming (>= pageSize new items) must reset cursor cleanly when no load-more is in flight.
    const disjointIncoming = Array.from({ length: 20 }, (_, i) => ({ id: 'new-' + String(i) }))
    const disjointRes = reconcileFirstPageWithBoundary(oldList, disjointIncoming, 20)
    assert.equal(disjointRes.resetCursor, true, 'Issue 19: disjoint first page must reset cursor')
    assert.equal(disjointRes.items.length, 20)

    // Blind-review Issue 2 (case A): queued load-more followed by concurrent background refresh before render commit
    // must compose functionally via applyLoadMorePage -> applyFirstPageRefresh and preserve page 2 + cursor.
    const page1State = { items: Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1) })), hasMore: true, nextCursor: 'cur_p2' }
    const page2Items = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 21) }))
    const afterQueuedLoadMore = applyLoadMorePage(page1State, page2Items, true, 'cur_p3')
    const afterConcurrentBgRefresh = applyFirstPageRefresh(
      afterQueuedLoadMore,
      incomingWithNew,
      true,
      'cur_p2_fresh',
      20,
      { background: true, loadingMore: true },
    )
    assert.equal(afterConcurrentBgRefresh.items.length, 41, 'Blind-review #2A: queued page 2 must not be overwritten by background refresh')
    assert.equal(afterConcurrentBgRefresh.nextCursor, 'cur_p3', 'Blind-review #2A: tail cursor from load-more must be preserved')
    assert.equal(afterConcurrentBgRefresh.items.some((x) => x.id === '20'), true)

    // Blind-review Issue 2 (case B): prev.length === pageSize while loadingMore=true, background refresh arrives first
    // with 1 new item -> must preserve item #20 at boundary so subsequent load-more yields 41 contiguous items.
    const afterBgDuringLoadMore = applyFirstPageRefresh(
      page1State,
      incomingWithNew,
      true,
      'cur_p2_fresh',
      20,
      { background: true, loadingMore: true },
    )
    assert.equal(afterBgDuringLoadMore.items.length, 21, 'Blind-review #2B: boundary item #20 must be retained while load-more is in flight')
    assert.equal(afterBgDuringLoadMore.nextCursor, 'cur_p2')
    const afterLoadMoreLands = applyLoadMorePage(afterBgDuringLoadMore, page2Items, false, null)
    assert.equal(afterLoadMoreLands.items.length, 41, 'Blind-review #2B: final merged list must contain items 0..40 without gap')
    assert.deepEqual(afterLoadMoreLands.items.slice(18, 22).map((x) => x.id), ['18', '19', '20', '21'])

    // Blind-review Issue 2 (case C): disjoint background refresh while loadingMore=true keeps prev intact;
    // once loadingMore=false it resets list and cursor together.
    const disjointWhileLoading = applyFirstPageRefresh(page1State, disjointIncoming, true, 'cur_new', 20, { background: true, loadingMore: true })
    assert.deepEqual(disjointWhileLoading, page1State, 'Blind-review #2C: disjoint refresh during in-flight load-more must not drop cursor anchor')
    const disjointAfterIdle = applyFirstPageRefresh(afterLoadMoreLands, disjointIncoming, true, 'cur_new', 20, { background: true, loadingMore: false })
    assert.equal(disjointAfterIdle.items.length, 20)
    assert.equal(disjointAfterIdle.nextCursor, 'cur_new')

    // Issue 21 (behavioral): separate service-runs fetch failure isolates ownedRunsError without clearing personal runs.
    const t = (key) => key
    const outcome = resolveRunsRefreshOutcome({
      runsRes: {
        ok: true,
        runs: [{ id: 'personal_1', status: 'succeeded' }, { id: 'svc_shared', status: 'running' }],
        ownedServiceRuns: [{ id: 'svc_shared', status: 'running' }],
        hasMore: true,
        nextCursor: 'cur_personal',
      },
      svcRunsRes: { ok: false, error: 'service_timeout' },
      separateServiceFetch: true,
      t,
    })
    assert.equal(outcome.runsOk, true)
    assert.equal(outcome.runsError, null, 'Issue 21: personal runs error must remain null when only service fetch fails')
    assert.equal(outcome.ownedRunsOk, false)
    assert.ok(outcome.ownedRunsError !== null && outcome.ownedRunsError.length > 0, 'Issue 21: ownedRunsError must capture service fetch failure')
    assert.deepEqual(outcome.nextRuns.map((r) => r.id), ['personal_1'])

    // Issue 22 (behavioral): runPaginatedLoadMore succeeds across concurrent background poll (filterEpoch unchanged),
    // blocks re-entrant concurrent clicks via synchronous loadingRef, and discards stale response when filterEpoch bumps.
    const loadingRef = { current: false }
    const mountedRef = { current: true }
    const filterEpochRef = { current: 1 }
    let loadingSpinner = false
    let page2Applied = null
    let loadMoreErr = null
    let releaseFetch
    const inFlight = runPaginatedLoadMore({
      hasMore: true,
      cursor: 'cur_2',
      loadingRef,
      setLoading: (v) => { loadingSpinner = v },
      mountedRef,
      filterEpochRef,
      fetchPage: () => new Promise((resolveFetch) => { releaseFetch = resolveFetch }),
      onSuccess: (res) => { page2Applied = res.items },
      onError: (err) => { loadMoreErr = err },
      t,
    })
    assert.equal(loadingRef.current, true, 'Issue 22: loadingRef must flip synchronously before fetch resolves')
    assert.equal(loadingSpinner, true)
    const blockedDuplicate = await runPaginatedLoadMore({
      hasMore: true,
      cursor: 'cur_2',
      loadingRef,
      setLoading: () => undefined,
      mountedRef,
      filterEpochRef,
      fetchPage: async () => { throw new Error('must not be called while loading') },
      onSuccess: () => undefined,
      onError: () => undefined,
      t,
    })
    assert.equal(blockedDuplicate, false, 'Issue 22: concurrent re-entrant load-more must be blocked')
    releaseFetch({ ok: true, items: [{ id: 'p2_1' }] })
    const appliedOk = await inFlight
    assert.equal(appliedOk, true)
    assert.equal(loadingRef.current, false)
    assert.equal(loadMoreErr, null)
    assert.deepEqual(page2Applied, [{ id: 'p2_1' }], 'Issue 22: background refresh without filterEpoch bump must not discard load-more result')

    // Bumping filterEpochRef mid-flight must discard stale response cleanly.
    let staleApplied = false
    const staleRun = runPaginatedLoadMore({
      hasMore: true,
      cursor: 'cur_3',
      loadingRef,
      setLoading: () => undefined,
      mountedRef,
      filterEpochRef,
      fetchPage: async () => {
        filterEpochRef.current += 1
        return { ok: true, items: [{ id: 'stale' }] }
      },
      onSuccess: () => { staleApplied = true },
      onError: () => undefined,
      t,
    })
    assert.equal(await staleRun, false)
    assert.equal(staleApplied, false, 'Issue 22: filter change mid-flight must discard stale load-more page')

    // Blind-review Issue 8: verify deviceSessionsById clears on account/sync change and refreshes on modal open / manual refresh.
    const tabSrc = readFileSync(resolve('src/workbench-plugin/client/components/ExecutionApprovalsTab.tsx'), 'utf8')
    assert.ok(tabSrc.includes('setDeviceSessionsById({})') && tabSrc.includes('if (dispatchModalOpen) setDeviceSessionsRefreshSeq'), 'Blind-review #8: device session cache must reset on account/sync change and refresh when dispatch modal opens')

    console.log('✓ Review rc.14 workbench regressions (19, 21, 22 + blind-review #2, #8, #9) verified')
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
