import assert from 'node:assert/strict'
import { test } from 'node:test'

export function registerImBindingsHelperTests() {
  test('IM bindings helpers: summarizeProviderChannelBadge and startImChannelStatusAutoRefresh', async () => {
    const { startImChannelStatusAutoRefresh, summarizeProviderChannelBadge } = await import('../../../apps/console/src/im-bindings-helpers.ts')

    const makeAcc = (provider, enabled, status, lastError = null) => ({
      id: `${provider}_${status}_${String(enabled)}`,
      provider,
      scope: 'tenant',
      ownerUserId: null,
      label: 'bot',
      enabled,
      status,
      lastError,
      externalBotId: 'bot1',
      reusedIdentity: false,
      platform: null,
      createdAt: 0,
      updatedAt: 0,
    })

    assert.deepEqual(summarizeProviderChannelBadge('feishu', [makeAcc('feishu', true, 'connected')], false, false), { label: '飞书：长连接已接入', tone: 'ok' })
    assert.deepEqual(summarizeProviderChannelBadge('feishu', [makeAcc('feishu', true, 'disconnected')], true, true), { label: '飞书：长连接未就绪', tone: 'warn' })
    assert.deepEqual(summarizeProviderChannelBadge('feishu', [makeAcc('feishu', true, 'connecting')], false, false), { label: '飞书：长连接未就绪', tone: 'warn' })
    assert.deepEqual(summarizeProviderChannelBadge('feishu', [makeAcc('feishu', true, 'error', 'boom')], false, false), { label: '飞书：长连接异常', tone: 'bad' })
    assert.deepEqual(summarizeProviderChannelBadge('feishu', [makeAcc('feishu', false, 'disconnected')], true, false), { label: '飞书：可复用身份源', tone: 'ok' })
    assert.deepEqual(summarizeProviderChannelBadge('dingtalk', [makeAcc('dingtalk', true, 'connected')], false, false), { label: '钉钉：长连接已接入', tone: 'ok' })
    assert.deepEqual(summarizeProviderChannelBadge('dingtalk', [makeAcc('dingtalk', true, 'disconnected')], false, false), { label: '钉钉：长连接未就绪', tone: 'warn' })
    assert.deepEqual(summarizeProviderChannelBadge('dingtalk', [makeAcc('dingtalk', true, 'error')], false, false), { label: '钉钉：长连接异常', tone: 'bad' })
    assert.deepEqual(summarizeProviderChannelBadge('dingtalk', [], false, false), { label: '钉钉：待配置', tone: 'plain' })

    // No polling when no enabled account is pending.
    let idlePolls = 0
    const stopIdle = startImChannelStatusAutoRefresh({
      accounts: [makeAcc('feishu', true, 'connected')],
      gatewayConfigured: true,
      isCurrent: () => true,
      hasOpenDialog: () => false,
      fetchChannels: async () => { idlePolls += 1; return { accounts: [] } },
      onChanged: () => undefined,
    })
    stopIdle()
    assert.equal(idlePolls, 0)

    // Skips while dialog is open without consuming the 12-poll budget, then triggers onChanged when status flips.
    let dialogOpen = true
    let calls = 0
    let changed = 0
    const ac = new AbortController()
    const origSetTimeout = globalThis.setTimeout
    const timers = []
    globalThis.setTimeout = (fn, _ms) => {
      const handle = { fn, cleared: false }
      timers.push(handle)
      return handle
    }
    const origClearTimeout = globalThis.clearTimeout
    globalThis.clearTimeout = (handle) => {
      if (handle && typeof handle === 'object') handle.cleared = true
    }
    try {
      startImChannelStatusAutoRefresh({
        accounts: [makeAcc('feishu', true, 'disconnected')],
        gatewayConfigured: true,
        signal: ac.signal,
        isCurrent: () => true,
        hasOpenDialog: () => dialogOpen,
        fetchChannels: async () => {
          calls += 1
          return { accounts: [makeAcc('feishu', true, 'connected')] }
        },
        onChanged: () => { changed += 1 },
      })
      for (let i = 0; i < 15; i += 1) {
        assert.equal(timers.length, 1)
        await timers.shift().fn()
      }
      assert.equal(calls, 0, 'poll must skip while dialog is open')
      assert.equal(changed, 0)

      dialogOpen = false
      assert.equal(timers.length, 1)
      await timers.shift().fn()
      assert.equal(calls, 1)
      assert.equal(changed, 1)

      // Abort cancels pending timer.
      const stopAc = new AbortController()
      startImChannelStatusAutoRefresh({
        accounts: [makeAcc('feishu', true, 'connecting')],
        gatewayConfigured: true,
        signal: stopAc.signal,
        isCurrent: () => true,
        hasOpenDialog: () => false,
        fetchChannels: async () => ({ accounts: [makeAcc('feishu', true, 'connecting')] }),
        onChanged: () => undefined,
      })
      const pendingTimer = timers.pop()
      stopAc.abort()
      assert.equal(pendingTimer?.cleared, true)
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
}
