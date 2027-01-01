/**
 * Authenticated HTML5 RFB 3.8 (noVNC-compatible) timed human takeover page
 * and static viewer assets served under strict origin-scoped CSP (`script-src 'self'`,
 * `style-src 'self'`, `connect-src 'self' <ws(s)://publicUrl>`, `form-action 'none'`).
 * @module @dsmatrix/server/vnc-page
 */

import { escapeHtml } from './http.ts'
import { SHARED_TOKENS_CSS, type PageLanguage } from './pages.ts'

export interface VncTakeoverPageParams {
  readonly lang: PageLanguage
  readonly deviceId: string
  readonly deviceLabel: string
  readonly approvalId: string
  readonly reason: string
  readonly expiresAtMs: number
  readonly decisionEndpoint: string
  readonly ticket?: string
  readonly canDecide: boolean
}

export const VNC_VIEWER_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

export function buildVncViewerCsp(publicUrl: string): string {
  let wsOrigin = ''
  try {
    const parsed = new URL(publicUrl)
    const wsScheme = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
    wsOrigin = ` ${wsScheme}//${parsed.host}`
  } catch {
    wsOrigin = ''
  }
  return `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'${wsOrigin}; img-src 'self' data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
}

export const VNC_VIEWER_CSS = SHARED_TOKENS_CSS + `
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--dsw-font-family);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);height:100vh;height:100dvh;display:flex;flex-direction:column;overflow:hidden;-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:var(--dsw-alias-bg-layer-1);border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap;flex:none}
.meta{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
h1{font-size:14px;line-height:22px;font-weight:500}
.reason{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);max-width:480px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:2px 10px;border-radius:999px;corner-shape:round;font-size:12px;line-height:18px;white-space:nowrap;font-variant-numeric:tabular-nums;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.pill.ok::before,.pill.warn::before,.pill.err::before{content:"";width:7px;height:7px;border-radius:50%;corner-shape:round;flex:none}
.pill.ok{color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,var(--dsw-alias-label-primary))}
.pill.ok::before{background:var(--dsw-alias-state-success-primary)}
.pill.warn{color:color-mix(in srgb,var(--dsw-alias-state-warn-label) 60%,var(--dsw-alias-label-primary))}
.pill.warn::before{background:var(--dsw-alias-state-warn-primary)}
.pill.err{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 70%,var(--dsw-alias-label-primary))}
.pill.err::before{background:var(--dsw-alias-state-error-primary)}
.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button{height:32px;padding:0 12px;border-radius:var(--dsw-radius-md);border:0;font:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer;background:transparent;color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-control);transition:background var(--ds-transition-duration-fast) var(--ds-ease-in-out),opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out)}
button.primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);box-shadow:none}
button.danger{color:var(--dsw-alias-state-error-primary);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}
button.danger.confirming{background:var(--dsw-alias-interactive-bg-hover-danger);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary)}
button:disabled{opacity:.4;cursor:not-allowed}
button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}
button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
button.primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover);opacity:.9}
@media(hover:hover){button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}button.primary:not(:disabled):hover{background:var(--dsw-alias-button-primary-hover)}button.danger:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-danger)}}
main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:12px;overflow:hidden;container-type:size}
.stage{position:relative;display:flex;align-items:center;justify-content:center;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);overflow:hidden;max-width:100%;max-height:100%}
canvas{display:block;max-width:100%;max-width:100cqi;max-height:calc(100dvh - 96px);max-height:100cqb;width:auto;height:auto;cursor:crosshair}
canvas:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.banner{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:20px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);text-align:center}
.banner.hidden{display:none}
.banner button[hidden]{display:none}
@media(max-width:767px){header{padding:10px 12px}.reason{max-width:100%;white-space:normal}}
@media(pointer:coarse),(max-width:767px){button{height:44px;padding:0 14px}}
`

export const VNC_VIEWER_JS = `(() => {
  'use strict'
  const root = document.getElementById('vnc-root')
  if (!root) return
  const deviceId = root.dataset.deviceId || ''
  const approvalId = root.dataset.approvalId || ''
  const expiresAt = Number(root.dataset.expiresAt || '0')
  const decisionUrl = root.dataset.decisionUrl || ''
  const ticket = root.dataset.ticket || ''
  const lang = root.dataset.lang === 'en' ? 'en' : 'zh'
  const T = lang === 'en'
    ? {
        connecting: 'Connecting to virtual desktop…',
        connected: 'Connected',
        disconnected: 'Disconnected',
        expired: 'Takeover window expired',
        resuming: 'Submitting…',
        resumed: 'Resumed — session closed',
        resumedPill: 'Resumed',
        cancelled: 'Task terminated — session closed',
        cancelledPill: 'Terminated',
        cancelLabel: 'Terminate task',
        cancelConfirm: 'Click again to terminate',
        reconnect: 'Reconnect',
        failed: 'Action failed',
        remaining: 'Remaining',
      }
    : {
        connecting: '正在连接云端虚拟桌面…',
        connected: '已连接',
        disconnected: '连接已断开',
        expired: '接管窗口已到期',
        resuming: '正在提交…',
        resumed: '已恢复执行，远程桌面连接已关闭',
        resumedPill: '已恢复',
        cancelled: '已终止任务，远程桌面连接已关闭',
        cancelledPill: '已终止',
        cancelLabel: '终止任务',
        cancelConfirm: '再次点击确认终止',
        reconnect: '重新连接',
        failed: '操作失败',
        remaining: '剩余',
      }

  const canvas = document.getElementById('vnc-canvas')
  const statusEl = document.getElementById('vnc-status')
  const timerEl = document.getElementById('vnc-timer')
  const bannerEl = document.getElementById('vnc-banner')
  const bannerTextEl = document.getElementById('vnc-banner-text')
  const reconnectBtn = document.getElementById('btn-reconnect')
  const resumeBtn = document.getElementById('btn-resume')
  const cancelBtn = document.getElementById('btn-cancel')
  const ctx2d = canvas ? canvas.getContext('2d') : null

  const setStatus = (text, cls) => {
    if (!statusEl) return
    statusEl.textContent = text
    statusEl.className = 'pill' + (cls ? ' ' + cls : '')
  }
  const showBanner = (text, isAlert, allowReconnect) => {
    if (!bannerEl) return
    bannerEl.setAttribute('role', isAlert ? 'alert' : 'status')
    if (bannerTextEl) bannerTextEl.textContent = text
    else bannerEl.textContent = text
    if (reconnectBtn) reconnectBtn.hidden = !(allowReconnect === true && !terminal && expiresAt > Date.now())
    bannerEl.classList.remove('hidden')
  }
  const hideBanner = () => {
    if (reconnectBtn) reconnectBtn.hidden = true
    if (bannerEl) bannerEl.classList.add('hidden')
  }

  let ws = null
  let terminal = false
  let cancelArmed = false
  let cancelArmTimer = null

  const resetCancelArm = () => {
    cancelArmed = false
    if (cancelArmTimer !== null) {
      clearTimeout(cancelArmTimer)
      cancelArmTimer = null
    }
    if (cancelBtn) {
      cancelBtn.textContent = T.cancelLabel
      cancelBtn.classList.remove('confirming')
    }
  }

  const updateCountdown = () => {
    if (!timerEl) return
    const remSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
    const mm = String(Math.floor(remSec / 60)).padStart(2, '0')
    const ss = String(remSec % 60).padStart(2, '0')
    timerEl.textContent = T.remaining + ' ' + mm + ':' + ss
    if (remSec <= 0 && !terminal) {
      terminal = true
      clearInterval(countdownHandle)
      resetCancelArm()
      if (resumeBtn) resumeBtn.disabled = true
      if (cancelBtn) cancelBtn.disabled = true
      setStatus(T.expired, 'err')
      showBanner(T.expired, true, false)
      if (ws && ws.readyState <= 1) ws.close()
    }
  }
  const countdownHandle = setInterval(updateCountdown, 1000)
  updateCountdown()

  const submitDecision = async (action) => {
    if (terminal || !decisionUrl) return
    resetCancelArm()
    if (resumeBtn) resumeBtn.disabled = true
    if (cancelBtn) cancelBtn.disabled = true
    setStatus(T.resuming, 'warn')
    try {
      const url = ticket ? (decisionUrl + (decisionUrl.includes('?') ? '&' : '?') + 'ticket=' + encodeURIComponent(ticket)) : decisionUrl
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      if (!res.ok) {
        let reasonText = 'HTTP ' + res.status
        try {
          const errBody = await res.json()
          if (errBody && typeof errBody.message === 'string' && errBody.message.trim() !== '') {
            reasonText = errBody.message.trim()
          } else if (errBody && typeof errBody.error === 'string' && errBody.error.trim() !== '') {
            reasonText = errBody.error.trim()
          }
        } catch (_ignoreJsonErr) {
          // Non-JSON error response falls back to HTTP status text.
        }
        throw new Error(reasonText)
      }
      terminal = true
      if (ws && ws.readyState <= 1) ws.close()
      clearInterval(countdownHandle)
      const doneText = action === 'resume' ? T.resumed : T.cancelled
      const pillText = action === 'resume' ? T.resumedPill : T.cancelledPill
      setStatus(pillText, action === 'resume' ? 'ok' : 'err')
      showBanner(doneText, action !== 'resume', false)
    } catch (err) {
      if (terminal) return
      const detail = err && typeof err.message === 'string' && err.message ? (T.failed + ': ' + err.message) : T.failed
      setStatus(detail, 'err')
      if (resumeBtn) resumeBtn.disabled = false
      if (cancelBtn) cancelBtn.disabled = false
    }
  }
  if (resumeBtn) resumeBtn.addEventListener('click', () => { void submitDecision('resume') })
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      if (!cancelArmed) {
        cancelArmed = true
        cancelBtn.textContent = T.cancelConfirm
        cancelBtn.classList.add('confirming')
        cancelArmTimer = setTimeout(resetCancelArm, 4000)
        return
      }
      void submitDecision('cancel')
    })
  }

  if (!canvas || !ctx2d || !deviceId || !approvalId) return

  // Minimal RFB 3.8 client over binary WebSocket supporting Raw & CopyRect encodings.
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  let wsUrl = proto + '//' + location.host + '/v1/computer-nodes/' + encodeURIComponent(deviceId) + '/vnc?approvalId=' + encodeURIComponent(approvalId)
  if (ticket) wsUrl += '&ticket=' + encodeURIComponent(ticket)

  let buf = new Uint8Array(0)
  let stage = 'version'
  let fbWidth = 0
  let fbHeight = 0
  let rectsRemaining = 0
  let waitingRectHeader = false
  let curRect = null
  let pointerMask = 0

  const appendBytes = (chunk) => {
    const merged = new Uint8Array(buf.length + chunk.length)
    merged.set(buf, 0)
    merged.set(chunk, buf.length)
    buf = merged
  }
  const consume = (n) => {
    const out = buf.subarray(0, n)
    buf = buf.subarray(n)
    return out
  }
  const u16 = (b, o) => (b[o] << 8) | b[o + 1]
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0

  const sendFramebufferUpdateRequest = (incremental) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || fbWidth <= 0 || fbHeight <= 0) return
    const req = new Uint8Array(10)
    req[0] = 3
    req[1] = incremental ? 1 : 0
    req[6] = (fbWidth >> 8) & 0xff
    req[7] = fbWidth & 0xff
    req[8] = (fbHeight >> 8) & 0xff
    req[9] = fbHeight & 0xff
    ws.send(req)
  }

  const sendPixelFormatAndEncodings = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    // SetPixelFormat: 32bpp, depth 24, little-endian, true-colour, RGB shifts 16/8/0 (BGRA byte order).
    const pf = new Uint8Array(20)
    pf[0] = 0
    pf[4] = 32; pf[5] = 24; pf[6] = 0; pf[7] = 1
    pf[8] = 0; pf[9] = 255; pf[10] = 0; pf[11] = 255; pf[12] = 0; pf[13] = 255
    pf[14] = 16; pf[15] = 8; pf[16] = 0
    ws.send(pf)
    // SetEncodings: Raw (0), CopyRect (1).
    const enc = new Uint8Array(12)
    enc[0] = 2; enc[2] = 0; enc[3] = 2
    enc[7] = 0; enc[11] = 1
    ws.send(enc)
    sendFramebufferUpdateRequest(false)
  }

  const processRfb = () => {
    while (true) {
      if (stage === 'version') {
        if (buf.length < 12) return
        consume(12)
        ws.send(new TextEncoder().encode('RFB 003.008\\n'))
        stage = 'sec-types'
      } else if (stage === 'sec-types') {
        if (buf.length < 1) return
        const count = buf[0]
        if (count === 0) {
          if (buf.length < 5) return
          const reasonLen = u32(buf, 1)
          if (buf.length < 5 + reasonLen) return
          consume(5 + reasonLen)
          ws.close()
          return
        }
        if (buf.length < 1 + count) return
        const types = consume(1 + count).subarray(1)
        const hasNone = types.includes(1)
        if (!hasNone) { ws.close(); return }
        ws.send(new Uint8Array([1]))
        stage = 'sec-result'
      } else if (stage === 'sec-result') {
        if (buf.length < 4) return
        const status = u32(consume(4), 0)
        if (status !== 0) { ws.close(); return }
        ws.send(new Uint8Array([0]))
        stage = 'server-init'
      } else if (stage === 'server-init') {
        if (buf.length < 24) return
        const nameLen = u32(buf, 20)
        if (buf.length < 24 + nameLen) return
        const init = consume(24 + nameLen)
        fbWidth = u16(init, 0)
        fbHeight = u16(init, 2)
        canvas.width = fbWidth
        canvas.height = fbHeight
        hideBanner()
        setStatus(T.connected, 'ok')
        sendPixelFormatAndEncodings()
        stage = 'normal'
      } else if (stage === 'normal') {
        if (rectsRemaining > 0) {
          if (waitingRectHeader) {
            if (buf.length < 12) return
            const h = consume(12)
            curRect = { x: u16(h, 0), y: u16(h, 2), w: u16(h, 4), h: u16(h, 6), enc: u32(h, 8) }
            waitingRectHeader = false
          }
          if (curRect.enc === 0) {
            const need = curRect.w * curRect.h * 4
            if (buf.length < need) return
            const raw = consume(need)
            if (curRect.w > 0 && curRect.h > 0) {
              const img = ctx2d.createImageData(curRect.w, curRect.h)
              const dst = img.data
              for (let i = 0; i < need; i += 4) {
                dst[i] = raw[i + 2]
                dst[i + 1] = raw[i + 1]
                dst[i + 2] = raw[i]
                dst[i + 3] = 255
              }
              ctx2d.putImageData(img, curRect.x, curRect.y)
            }
          } else if (curRect.enc === 1) {
            if (buf.length < 4) return
            const src = consume(4)
            const sx = u16(src, 0)
            const sy = u16(src, 2)
            if (curRect.w > 0 && curRect.h > 0) {
              ctx2d.drawImage(canvas, sx, sy, curRect.w, curRect.h, curRect.x, curRect.y, curRect.w, curRect.h)
            }
          } else {
            ws.close()
            return
          }
          rectsRemaining -= 1
          waitingRectHeader = rectsRemaining > 0
          if (rectsRemaining === 0) sendFramebufferUpdateRequest(true)
          continue
        }
        if (buf.length < 1) return
        const msgType = buf[0]
        if (msgType === 0) {
          if (buf.length < 4) return
          const hdr = consume(4)
          rectsRemaining = u16(hdr, 2)
          waitingRectHeader = rectsRemaining > 0
          if (rectsRemaining === 0) sendFramebufferUpdateRequest(true)
        } else if (msgType === 1) {
          if (buf.length < 6) return
          const count = u16(buf, 4)
          if (buf.length < 6 + count * 6) return
          consume(6 + count * 6)
        } else if (msgType === 2) {
          consume(1)
        } else if (msgType === 3) {
          if (buf.length < 8) return
          const len = u32(buf, 4)
          if (buf.length < 8 + len) return
          consume(8 + len)
        } else {
          ws.close()
          return
        }
      }
    }
  }

  const readOnly = root.dataset.readOnly === '1'
  const sendPointer = (ev) => {
    if (readOnly || !ws || ws.readyState !== WebSocket.OPEN || stage !== 'normal' || fbWidth <= 0 || fbHeight <= 0) return
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const x = Math.max(0, Math.min(fbWidth - 1, Math.round((ev.clientX - rect.left) * fbWidth / rect.width)))
    const y = Math.max(0, Math.min(fbHeight - 1, Math.round((ev.clientY - rect.top) * fbHeight / rect.height)))
    const msg = new Uint8Array(6)
    msg[0] = 5; msg[1] = pointerMask
    msg[2] = (x >> 8) & 0xff; msg[3] = x & 0xff
    msg[4] = (y >> 8) & 0xff; msg[5] = y & 0xff
    ws.send(msg)
  }

  const buttonBit = (button) => (button === 0 ? 1 : button === 1 ? 2 : button === 2 ? 4 : 0)
  const keyToKeysym = (ev) => {
    const special = {
      Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b,
      Insert: 0xff63, Delete: 0xffff, Home: 0xff50, End: 0xff57,
      PageUp: 0xff55, PageDown: 0xff56, ArrowLeft: 0xff51, ArrowUp: 0xff52,
      ArrowRight: 0xff53, ArrowDown: 0xff54, Shift: 0xffe1, Control: 0xffe3,
      Alt: 0xffe9, Meta: 0xffe7,
    }
    if (special[ev.key] !== undefined) return special[ev.key]
    if (ev.key.length === 1) {
      const code = ev.key.codePointAt(0) || 0
      return code >= 0x20 && code <= 0x7e ? code : (0x01000000 | code)
    }
    return 0
  }
  const sendKey = (ev, down) => {
    if (readOnly || !ws || ws.readyState !== WebSocket.OPEN || stage !== 'normal') return
    const sym = keyToKeysym(ev)
    if (sym === 0) return
    ev.preventDefault()
    const msg = new Uint8Array(8)
    msg[0] = 4; msg[1] = down ? 1 : 0
    msg[4] = (sym >>> 24) & 0xff; msg[5] = (sym >>> 16) & 0xff
    msg[6] = (sym >>> 8) & 0xff; msg[7] = sym & 0xff
    ws.send(msg)
  }
  if (!readOnly) {
    canvas.addEventListener('mousedown', (ev) => { ev.preventDefault(); canvas.focus(); pointerMask |= buttonBit(ev.button); sendPointer(ev) })
    canvas.addEventListener('mouseup', (ev) => { ev.preventDefault(); pointerMask &= ~buttonBit(ev.button); sendPointer(ev) })
    canvas.addEventListener('mousemove', (ev) => { sendPointer(ev) })
    canvas.addEventListener('contextmenu', (ev) => { ev.preventDefault() })
    canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault()
      const bit = ev.deltaY < 0 ? 8 : 16
      pointerMask |= bit; sendPointer(ev)
      pointerMask &= ~bit; sendPointer(ev)
    }, { passive: false })
    canvas.addEventListener('keydown', (ev) => sendKey(ev, true))
    canvas.addEventListener('keyup', (ev) => sendKey(ev, false))
  }

  const connectWs = () => {
    if (terminal || expiresAt <= Date.now()) return
    if (ws && ws.readyState <= 1) {
      try { ws.close() } catch (_ignoreCloseErr) { /* Socket may already be closing or closed before reconnect. */ }
    }
    buf = new Uint8Array(0)
    stage = 'version'
    rectsRemaining = 0
    waitingRectHeader = false
    curRect = null
    pointerMask = 0
    setStatus(T.connecting, 'warn')
    showBanner(T.connecting, false, false)
    const sock = new WebSocket(wsUrl)
    ws = sock
    sock.binaryType = 'arraybuffer'
    sock.addEventListener('message', (ev) => {
      if (ws !== sock) return
      if (ev.data instanceof ArrayBuffer) {
        appendBytes(new Uint8Array(ev.data))
        processRfb()
      }
    })
    sock.addEventListener('close', () => {
      if (ws !== sock || terminal) return
      setStatus(T.disconnected, 'err')
      showBanner(T.disconnected, true, true)
    })
    sock.addEventListener('error', () => {
      if (ws !== sock || terminal) return
      setStatus(T.disconnected, 'err')
      showBanner(T.disconnected, true, true)
    })
  }
  const scrubTicketFromUrl = () => {
    if (typeof history === 'undefined' || typeof history.replaceState !== 'function') return
    const cleanUrl = new URL(location.href)
    if (!cleanUrl.searchParams.has('ticket')) return
    cleanUrl.searchParams.delete('ticket')
    try {
      history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
    } catch (_ignoreHistoryErr) {
      // History API may be restricted in sandboxed contexts; cookie auth still works.
    }
  }
  if (reconnectBtn) {
    reconnectBtn.addEventListener('click', () => { connectWs() })
  }
  connectWs()
  scrubTicketFromUrl()
})()
`

export function renderVncTakeoverPage(params: VncTakeoverPageParams): string {
  const isEn = params.lang === 'en'
  const title = isEn ? 'DSMatrix timed remote takeover' : 'DSMatrix 限时远程接管'
  const resumeLabel = isEn ? 'Done, resume task' : '已完成，继续执行'
  const cancelLabel = isEn ? 'Terminate task' : '终止任务'
  const reconnectLabel = isEn ? 'Reconnect' : '重新连接'
  const viewOnlyLabel = isEn ? 'View only' : '仅观看模式'
  const connectingLabel = isEn ? 'Connecting to virtual desktop…' : '正在连接云端虚拟桌面…'
  const canvasLabel = isEn ? 'Virtual desktop screen' : '虚拟桌面画面'
  const remSec = Math.max(0, Math.ceil((params.expiresAtMs - Date.now()) / 1000))
  const initialTimer = `${isEn ? 'Remaining' : '剩余'} ${String(Math.floor(remSec / 60)).padStart(2, '0')}:${String(remSec % 60).padStart(2, '0')}`
  const actionsHtml = params.canDecide
    ? `<button id="btn-resume" class="primary" type="button">${escapeHtml(resumeLabel)}</button>`
      + `<button id="btn-cancel" class="danger" type="button">${escapeHtml(cancelLabel)}</button>`
    : `<span class="pill" id="vnc-view-only">${escapeHtml(viewOnlyLabel)}</span>`
  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/console/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="/v1/assets/vnc-viewer.css">
</head>
<body>
<div id="vnc-root" data-device-id="${escapeHtml(params.deviceId)}" data-approval-id="${escapeHtml(params.approvalId)}" data-expires-at="${String(params.expiresAtMs)}" data-decision-url="${escapeHtml(params.decisionEndpoint)}" data-ticket="${escapeHtml(params.ticket ?? '')}" data-read-only="${params.canDecide ? '0' : '1'}" data-lang="${params.lang}"></div>
<header>
  <div class="meta">
    <h1>${escapeHtml(params.deviceLabel)}</h1>
    <span class="reason" title="${escapeHtml(params.reason)}">${escapeHtml(params.reason)}</span>
    <span id="vnc-status" class="pill warn" role="status" aria-live="polite" aria-atomic="true">${escapeHtml(connectingLabel)}</span>
    <span id="vnc-timer" class="pill">${escapeHtml(initialTimer)}</span>
  </div>
  <div class="actions">${actionsHtml}</div>
</header>
<main>
  <div class="stage">
    <canvas id="vnc-canvas" tabindex="0" width="1280" height="800" role="application" aria-label="${escapeHtml(canvasLabel)}"></canvas>
    <div id="vnc-banner" class="banner" role="status"><span id="vnc-banner-text">${escapeHtml(connectingLabel)}</span><button id="btn-reconnect" type="button" hidden>${escapeHtml(reconnectLabel)}</button></div>
  </div>
</main>
<script src="/v1/assets/vnc-viewer.js"></script>
</body>
</html>`
}
