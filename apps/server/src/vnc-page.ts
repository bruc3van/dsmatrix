/**
 * Authenticated HTML5 RFB 3.8 (noVNC-compatible) timed human takeover page
 * and static viewer assets served under strict CSP (`script-src 'self'`,
 * `style-src 'self'`, `connect-src 'self' ws: wss:`).
 * @module @dsmatrix/server/vnc-page
 */

import { escapeHtml } from './http.ts'
import type { PageLanguage } from './pages.ts'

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

export const VNC_VIEWER_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'"

export const VNC_VIEWER_CSS = `:root{color-scheme:light dark;--dsw-font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;--dsw-radius-sm:8px;--dsw-radius-md:12px;--dsw-radius-lg:16px;--dsw-alias-label-primary:rgb(15,17,21);--dsw-alias-label-secondary:rgb(97,102,107);--dsw-alias-label-primary-foreground:#fff;--dsw-alias-bg-base:rgb(245,246,247);--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#fff;--dsw-alias-border-l2:rgba(0,0,0,.1);--dsw-alias-border-control:rgb(142,145,150);--dsw-alias-button-primary-fill:rgb(15,17,21);--dsw-alias-button-primary-hover:rgb(67,69,74);--dsw-alias-interactive-bg-hover:rgba(38,49,72,.06);--dsw-alias-state-error-primary:rgb(236,19,19);--dsw-alias-interactive-bg-hover-danger:rgba(236,19,19,.08);--dsw-alias-state-warn-label:rgb(221,134,41);--dsw-alias-state-success-primary:rgb(22,163,74)}
@media(prefers-color-scheme:dark){:root{--dsw-alias-label-primary:rgb(249,250,251);--dsw-alias-label-secondary:rgb(207,211,214);--dsw-alias-label-primary-foreground:rgb(15,17,21);--dsw-alias-bg-base:rgb(21,21,23);--dsw-alias-bg-layer-1:rgb(35,35,36);--dsw-alias-bg-layer-2:rgb(44,44,46);--dsw-alias-border-l2:rgba(255,255,255,.12);--dsw-alias-border-control:rgb(132,134,138);--dsw-alias-button-primary-fill:rgb(249,250,251);--dsw-alias-button-primary-hover:rgb(235,238,242);--dsw-alias-interactive-bg-hover:rgba(255,255,255,.08);--dsw-alias-state-error-primary:rgb(242,90,90);--dsw-alias-interactive-bg-hover-danger:rgba(242,90,90,.16);--dsw-alias-state-success-primary:rgb(74,222,128)}}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--dsw-font-family);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);height:100vh;display:flex;flex-direction:column;overflow:hidden}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:var(--dsw-alias-bg-layer-1);border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}
.meta{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
h1{font-size:14px;line-height:20px;font-weight:500}
.reason{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);max-width:480px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;corner-shape:round;font-size:12px;line-height:18px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary)}
.pill.ok{color:var(--dsw-alias-state-success-primary)}
.pill.warn{color:var(--dsw-alias-state-warn-label)}
.pill.err{color:var(--dsw-alias-state-error-primary)}
.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button{height:32px;padding:0 12px;border-radius:var(--dsw-radius-md);border:0;font:inherit;font-size:13px;line-height:18px;font-weight:500;cursor:pointer;background:transparent;color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-control)}
button.primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);box-shadow:none}
button.danger{color:var(--dsw-alias-state-error-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary)}
button:disabled{opacity:.4;cursor:not-allowed}
@media(hover:hover){button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}button.primary:not(:disabled):hover{background:var(--dsw-alias-button-primary-hover)}button.danger:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-danger)}}
main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:12px;overflow:auto}
.stage{position:relative;display:inline-flex;align-items:center;justify-content:center;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);overflow:hidden;max-width:100%;max-height:100%}
canvas{display:block;max-width:100%;max-height:calc(100vh - 96px);outline:none;cursor:crosshair}
.banner{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:20px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.banner.hidden{display:none}
@media(max-width:767px){header{padding:10px 12px}.reason{max-width:100%}}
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
        resuming: 'Submitting resume…',
        resumed: 'Resumed — session closed',
        cancelled: 'Task terminated — session closed',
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
        cancelled: '已终止任务，远程桌面连接已关闭',
        failed: '操作失败',
        remaining: '剩余',
      }

  const canvas = document.getElementById('vnc-canvas')
  const statusEl = document.getElementById('vnc-status')
  const timerEl = document.getElementById('vnc-timer')
  const bannerEl = document.getElementById('vnc-banner')
  const resumeBtn = document.getElementById('btn-resume')
  const cancelBtn = document.getElementById('btn-cancel')
  const ctx2d = canvas ? canvas.getContext('2d') : null

  const setStatus = (text, cls) => {
    if (!statusEl) return
    statusEl.textContent = text
    statusEl.className = 'pill' + (cls ? ' ' + cls : '')
  }
  const showBanner = (text) => {
    if (!bannerEl) return
    bannerEl.textContent = text
    bannerEl.classList.remove('hidden')
  }
  const hideBanner = () => {
    if (bannerEl) bannerEl.classList.add('hidden')
  }

  let ws = null
  let closed = false

  const updateCountdown = () => {
    if (!timerEl) return
    const remSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
    const mm = String(Math.floor(remSec / 60)).padStart(2, '0')
    const ss = String(remSec % 60).padStart(2, '0')
    timerEl.textContent = T.remaining + ' ' + mm + ':' + ss
    if (remSec <= 0 && !closed) {
      closed = true
      setStatus(T.expired, 'err')
      showBanner(T.expired)
      if (ws && ws.readyState <= 1) ws.close()
    }
  }
  updateCountdown()
  const countdownHandle = setInterval(updateCountdown, 1000)

  const submitDecision = async (action) => {
    if (!decisionUrl) return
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
      if (!res.ok) throw new Error('HTTP ' + res.status)
      closed = true
      if (ws && ws.readyState <= 1) ws.close()
      clearInterval(countdownHandle)
      const doneText = action === 'resume' ? T.resumed : T.cancelled
      setStatus(doneText, action === 'resume' ? 'ok' : 'err')
      showBanner(doneText)
    } catch (_err) {
      setStatus(T.failed, 'err')
      if (resumeBtn) resumeBtn.disabled = false
      if (cancelBtn) cancelBtn.disabled = false
    }
  }
  if (resumeBtn) resumeBtn.addEventListener('click', () => { void submitDecision('resume') })
  if (cancelBtn) cancelBtn.addEventListener('click', () => { void submitDecision('cancel') })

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

  const sendPointer = (ev) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || stage !== 'normal' || fbWidth <= 0 || fbHeight <= 0) return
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
    if (!ws || ws.readyState !== WebSocket.OPEN || stage !== 'normal') return
    const sym = keyToKeysym(ev)
    if (sym === 0) return
    ev.preventDefault()
    const msg = new Uint8Array(8)
    msg[0] = 4; msg[1] = down ? 1 : 0
    msg[4] = (sym >>> 24) & 0xff; msg[5] = (sym >>> 16) & 0xff
    msg[6] = (sym >>> 8) & 0xff; msg[7] = sym & 0xff
    ws.send(msg)
  }
  canvas.addEventListener('keydown', (ev) => sendKey(ev, true))
  canvas.addEventListener('keyup', (ev) => sendKey(ev, false))

  setStatus(T.connecting, 'warn')
  showBanner(T.connecting)
  ws = new WebSocket(wsUrl)
  ws.binaryType = 'arraybuffer'
  ws.addEventListener('message', (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      appendBytes(new Uint8Array(ev.data))
      processRfb()
    }
  })
  ws.addEventListener('close', () => {
    if (!closed) {
      closed = true
      setStatus(T.disconnected, 'err')
      showBanner(T.disconnected)
    }
  })
  ws.addEventListener('error', () => {
    if (!closed) {
      setStatus(T.disconnected, 'err')
      showBanner(T.disconnected)
    }
  })
})()
`

export function renderVncTakeoverPage(params: VncTakeoverPageParams): string {
  const isEn = params.lang === 'en'
  const title = isEn ? 'DSMatrix Timed Virtual Desktop Takeover' : 'DSMatrix 限时虚拟桌面接管'
  const resumeLabel = isEn ? 'Done, resume task' : '已完成，继续执行'
  const cancelLabel = isEn ? 'Terminate task' : '终止任务'
  const connectingLabel = isEn ? 'Connecting to virtual desktop…' : '正在连接云端虚拟桌面…'
  const actionsHtml = params.canDecide
    ? `<button id="btn-resume" class="primary" type="button">${escapeHtml(resumeLabel)}</button>`
      + `<button id="btn-cancel" class="danger" type="button">${escapeHtml(cancelLabel)}</button>`
    : ''
  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/v1/assets/vnc-viewer.css">
</head>
<body>
<div id="vnc-root" data-device-id="${escapeHtml(params.deviceId)}" data-approval-id="${escapeHtml(params.approvalId)}" data-expires-at="${String(params.expiresAtMs)}" data-decision-url="${escapeHtml(params.decisionEndpoint)}" data-ticket="${escapeHtml(params.ticket ?? '')}" data-lang="${params.lang}"></div>
<header>
  <div class="meta">
    <h1>${escapeHtml(params.deviceLabel)}</h1>
    <span class="reason" title="${escapeHtml(params.reason)}">${escapeHtml(params.reason)}</span>
    <span id="vnc-status" class="pill warn">${escapeHtml(connectingLabel)}</span>
    <span id="vnc-timer" class="pill"></span>
  </div>
  <div class="actions">${actionsHtml}</div>
</header>
<main>
  <div class="stage">
    <canvas id="vnc-canvas" tabindex="0" width="1280" height="800"></canvas>
    <div id="vnc-banner" class="banner">${escapeHtml(connectingLabel)}</div>
  </div>
</main>
<script src="/v1/assets/vnc-viewer.js"></script>
</body>
</html>`
}
