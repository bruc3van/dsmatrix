import { createHash } from 'node:crypto'
import { renderProBrandMarkSvgContent } from '../brand-mark.ts'
import { releaseNotesCss, renderReleaseNotes } from '../../workbench-plugin/client/shared/release-notes.ts'
import { hostTokensCss } from './tokens.ts'

export interface ShellPageOptions {
  readonly chinese: boolean
  readonly dark: boolean
}

export interface ShellErrorPayload extends ShellPageOptions {
  readonly title?: string
  readonly message: string
  readonly detail?: string
}

export interface ShellEnterpriseLoginPayload extends ShellPageOptions {
  readonly serverUrl?: string
  readonly orgName?: string
  readonly authKind?: string
  readonly reasonCode?: string
  readonly error?: string
  readonly personalAllowed?: boolean
  readonly lockedServer?: boolean
}

export interface ShellUpdatePayload extends ShellPageOptions {
  readonly currentVersion: string
  readonly availableVersion: string
  readonly notes?: string
  readonly mandatory?: boolean
  readonly percent?: number
  readonly phase: string
  readonly failure?: 'check' | 'download' | 'install'
  readonly manualInstallReason?: 'linux' | 'mac-permission'
  readonly error?: string
}

export interface ShellBootSplashPayload extends ShellPageOptions {
  readonly brandName: string
  readonly version: string
  readonly statusText?: string
}

export interface ShellConfirmButton {
  readonly label: string
  readonly variant?: 'primary' | 'secondary' | 'danger'
}

export interface ShellModalWindowPolicy {
  readonly modal: boolean
  readonly attachParent: boolean
  readonly minimizable: boolean
  readonly maximizable: boolean
}

export function resolveShellModalWindowPolicy(input: {
  readonly route: 'onboarding' | 'error' | 'enterprise' | 'update'
  readonly hasMainWindow: boolean
  readonly mandatoryUpdate: boolean
}): ShellModalWindowPolicy {
  const modal = input.hasMainWindow && (input.route !== 'update' || input.mandatoryUpdate)
  return {
    modal,
    attachParent: modal,
    minimizable: !modal,
    maximizable: false,
  }
}

export interface ShellConfirmPayload extends ShellPageOptions {
  readonly eyebrow?: string
  readonly title: string
  readonly message: string
  readonly detail?: string
  readonly badge?: string
  readonly tone?: 'default' | 'warning' | 'danger' | 'error'
  readonly buttons: readonly ShellConfirmButton[]
  readonly defaultId?: number
}

const USER_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<circle cx="12" cy="8" r="4"></circle><path d="M5 20a7 7 0 0 1 14 0"></path></svg>'

const ORG_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M4 20V5.6A1.6 1.6 0 0 1 5.6 4h7.8A1.6 1.6 0 0 1 15 5.6V20M15 10h3.4A1.6 1.6 0 0 1 20 11.6V20M2 20h20M8 8h3M8 12h3M8 16h3"></path></svg>'

const CHECK_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M3.5 8.5l3 3 6-7"></path></svg>'

const ALERT_CIRCLE_SVG = '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">'
  + '<path vector-effect="non-scaling-stroke" d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z"></path>'
  + '<path vector-effect="non-scaling-stroke" d="M8 4.29199V9.79199"></path>'
  + '<path vector-effect="non-scaling-stroke" d="M8 10.708V11.708"></path></svg>'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Serialize JSON safely for embedding inside an HTML `<script>` element. */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function buildShellCsp(scriptContent?: string): string {
  if (scriptContent === undefined) {
    return "default-src 'none'; style-src 'unsafe-inline'"
  }
  const hash = createHash('sha256').update(scriptContent, 'utf8').digest('base64')
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'`
}

export function extractShellPageCsp(html: string): string | undefined {
  const match = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/u.exec(html)
  return match?.[1]
}

function shellModalBaseCss(): string {
  return `
    ${hostTokensCss()}
    * { box-sizing: border-box; font-family: var(--dsw-font-family); }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
    main { height: 100vh; display: flex; flex-direction: column; overflow-y: auto; }
    [hidden] { display: none !important; }
    .header { flex-shrink: 0; padding: 22px 24px 16px; }
    h1 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
    .subtitle { margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
    .footer { flex-shrink: 0; margin-top: auto; padding: 16px 24px 20px; display: flex; flex-direction: column; gap: 12px; }
    .actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; flex-wrap: wrap; }
    .stack { display: flex; flex-direction: column; gap: 8px; }
    button { font: inherit; appearance: none; -webkit-appearance: none; display: inline-flex; align-items: center; justify-content: center; min-width: 88px; height: 36px; border: 0; box-shadow: inset 0 0 0 .5px var(--dsw-alias-border-control); background: transparent; color: var(--dsw-alias-label-primary); border-radius: var(--dsw-radius-md); padding: 0 14px; font-size: 14px; line-height: 22px; font-weight: 400; cursor: pointer; text-align: center; transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out); }
    @media (hover: hover) { button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
    button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
    button:disabled { opacity: 0.4; cursor: not-allowed; }
    button.primary { min-width: 108px; padding: 0 16px; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-weight: 500; box-shadow: none; }
    @media (hover: hover) { button.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); } }
    button.primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover); opacity: .9; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    .field-label { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
    input { font: inherit; width: 100%; height: 36px; padding: 0 12px; border-radius: var(--dsw-radius-md); border: .5px solid var(--dsw-alias-border-control); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; outline: none; transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out); }
    input:focus { border-color: var(--dsw-alias-state-business-primary); }
    input:focus-visible { box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent); }
    input::placeholder { color: var(--dsw-alias-label-tertiary); }
    @media (pointer: coarse) { input { font-size: 16px; } }
    .err { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); background: var(--dsw-alias-interactive-bg-hover-danger); border: .5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent); border-radius: var(--dsw-radius-md); padding: 8px 12px; font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
  `
}

function joinAddressPlaceholder(chinese: boolean): string {
  return chinese ? '请输入组织管理员提供的加入地址' : 'Enter the join address from your admin'
}

export function renderOnboardingHtml(opts: ShellPageOptions): string {
  const zh = opts.chinese
  const h = (cn: string, en: string): string => (zh ? cn : en)
  const item = (cn: string, en: string): string => `<li>${CHECK_SVG}<span>${escapeHtml(h(cn, en))}</span></li>`
  const title = h('欢迎使用 DSMatrix', 'Welcome to DSMatrix')
  const scriptContent = `
    const personalBtn = document.getElementById('personal-btn');
    const joinBtn = document.getElementById('join-btn');
    const joinInput = document.getElementById('join-url');
    const joinStatus = document.getElementById('join-status');
    const quitBtn = document.getElementById('quit-btn');
    let busy = false;
    const setDisabled = (disabled) => {
      personalBtn.disabled = disabled;
      joinBtn.disabled = disabled;
      quitBtn.disabled = disabled;
    };
    personalBtn.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      setDisabled(true);
      window.dsmatrixShell.invoke('pro-shell:onboarding-choose', 'personal').catch((err) => {
        busy = false;
        setDisabled(false);
        joinStatus.className = 'status error';
        joinStatus.textContent = (err && err.message) ? err.message : String(err);
      });
    });
    quitBtn.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      setDisabled(true);
      window.dsmatrixShell.invoke('pro-shell:onboarding-choose', 'quit').catch((err) => {
        busy = false;
        setDisabled(false);
        joinStatus.className = 'status error';
        joinStatus.textContent = (err && err.message) ? err.message : String(err);
      });
    });
    const submitJoin = async () => {
      if (busy) return;
      const address = joinInput.value.trim();
      busy = true;
      setDisabled(true);
      joinStatus.className = 'status';
      joinStatus.textContent = ${safeInlineJson(h('正在连接组织并准备登录…', 'Connecting to organisation…'))};
      try {
        const res = await window.dsmatrixShell.invoke('pro-shell:onboarding-join', address);
        if (res && res.saved) return;
        if (res && res.cancelled) {
          joinStatus.className = 'status';
          joinStatus.textContent = ${safeInlineJson(h('已取消登录', 'Sign-in cancelled'))};
        } else {
          joinStatus.className = 'status error';
          joinStatus.textContent = (res && res.error) ? res.error : ${safeInlineJson(h('加入组织失败', 'Failed to join organisation'))};
        }
      } catch (err) {
        joinStatus.className = 'status error';
        joinStatus.textContent = (err && err.message) ? err.message : String(err);
      } finally {
        busy = false;
        setDisabled(false);
      }
    };
    joinBtn.addEventListener('click', submitJoin);
    joinInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submitJoin(); });
  `
  const csp = buildShellCsp(scriptContent)
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>
    ${hostTokensCss()}
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: var(--dsw-font-family); }
    html, body { height: 100%; }
    body { display: flex; flex-direction: column; min-height: 100vh; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
    main { flex: 1; display: grid; place-items: center; padding: 24px 24px 12px; }
    .shell { width: min(740px, 100%); }
    .head { text-align: center; margin-bottom: 18px; }
    .mark { width: 42px; height: 42px; border: .5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); display: grid; place-items: center; margin: 0 auto 12px; }
    h1 { font-size: 20px; line-height: 28px; font-weight: 500; color: var(--dsw-alias-label-primary); }
    .lead { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: stretch; }
    .card { display: flex; flex-direction: column; background: var(--dsw-alias-settings-card-fill); border: .5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); padding: 20px 20px 18px; }
    .card-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .badge-icon { width: 34px; height: 34px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); display: grid; place-items: center; flex: none; }
    .card h2 { font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
    .desc { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
    ul { list-style: none; margin: 12px 0 16px; display: grid; gap: 8px; flex: 1; }
    li { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
    li svg { flex: none; margin-top: 2px; color: var(--dsw-alias-state-success-primary); }
    .card-foot { margin-top: auto; }
    .row { display: flex; gap: 10px; }
    button { font: inherit; display: inline-flex; align-items: center; justify-content: center; font-size: 14px; line-height: 22px; cursor: pointer; border-radius: var(--dsw-radius-md); transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out); }
    button:disabled { opacity: .4; cursor: not-allowed; }
    .primary { display: flex; width: 100%; height: 36px; padding: 0 14px; border: 0; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-weight: 500; }
    @media (hover: hover) { .primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); } }
    .primary:active:not(:disabled) { background: var(--dsw-alias-button-primary-hover); opacity: .9; }
    .secondary { display: flex; width: 100%; height: 36px; padding: 0 14px; border: 0; box-shadow: inset 0 0 0 .5px var(--dsw-alias-border-control); background: transparent; color: var(--dsw-alias-label-primary); font-weight: 400; }
    @media (hover: hover) { .secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
    .secondary:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
    .join-form { display: flex; flex-direction: column; gap: 8px; }
    .field-label { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
    input { font: inherit; font-size: 13px; line-height: 20px; width: 100%; height: 34px; padding: 0 12px; border: .5px solid var(--dsw-alias-border-control); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); outline: none; transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out); }
    input:focus { border-color: var(--dsw-alias-state-business-primary); }
    input:focus-visible { box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent); }
    input::placeholder { color: var(--dsw-alias-label-tertiary); }
    @media (pointer: coarse) { input { font-size: 16px; } }
    .status { margin-top: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
    .status.error { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); }
    .status:empty { display: none; }
    footer { display: flex; justify-content: center; gap: 8px; padding: 4px 20px 18px; }
    .link { height: 28px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; padding: 0 12px; border-radius: var(--dsw-radius-sm); }
    @media (hover: hover) { .link:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); } }
    @media (max-width: 680px) { .grid { grid-template-columns: 1fr; } }
  </style></head><body><main><div class="shell">
    <div class="head">
      <div class="mark" aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 50 50" fill="none" xmlns="http://www.w3.org/2000/svg">${renderProBrandMarkSvgContent('currentColor')}</svg>
      </div>
      <h1>${escapeHtml(title)}</h1>
      <p class="lead">${escapeHtml(h('选择使用方式，随时可在桌面设置中切换', 'Choose how to start. Switch any time in Desktop settings.'))}</p>
    </div>
    <div class="grid" id="onboarding-grid">
      <section class="card">
        <div class="card-head"><span class="badge-icon">${USER_SVG}</span><h2>${escapeHtml(h('个人使用', 'Personal use'))}</h2></div>
        <p class="desc">${escapeHtml(h('使用个人账号或 API Key，本地即开即用', 'Start locally with your own account or API key'))}</p>
        <ul>
          ${item('打开即用，无需复杂配置', 'Ready to use out of the box')}
          ${item('自带离线 Python 与 Word、Excel、PPT、PDF 处理能力', 'Built-in offline Python and Word, Excel, PPT, PDF support')}
          ${item('内置精选插件与工具市场，数据保存在本机', 'Built-in plugin market with local data storage')}
        </ul>
        <div class="card-foot"><button id="personal-btn" class="primary" type="button">${escapeHtml(h('开始个人使用', 'Continue for personal use'))}</button></div>
      </section>
      <section class="card">
        <div class="card-head"><span class="badge-icon">${ORG_SVG}</span><h2>${escapeHtml(h('加入组织', 'Join organisation'))}</h2></div>
        <p class="desc">${escapeHtml(h('输入 IT 提供的组织地址或加入链接，企业账号一键接入', 'Enter the organisation address or join link from IT'))}</p>
        <ul>
          ${item('自动配置公司模型、工具权限与办公环境', 'Managed company models, permissions, and office runtime')}
          ${item('自动同步团队插件、公司 Skill 与 MCP 服务', 'Synced team plugins, company skills, and MCPs')}
          ${item('与个人数据完全隔离，随时可退出', 'Isolated from personal data; leave any time')}
        </ul>
        <div class="card-foot">
          <div class="join-form">
            <label class="field-label" for="join-url">${escapeHtml(h('组织加入地址', 'Join address'))}</label>
            <input id="join-url" type="text" spellcheck="false" autocomplete="url" placeholder="${escapeHtml(joinAddressPlaceholder(zh))}" />
            <button id="join-btn" class="secondary" type="button">${escapeHtml(h('登录并加入', 'Sign in and join'))}</button>
          </div>
          <p id="join-status" class="status" role="status" aria-live="polite"></p>
        </div>
      </section>
    </div>
  </div></main>
  <footer>
    <button id="quit-btn" class="link" type="button">${escapeHtml(h('退出', 'Quit'))}</button>
  </footer>
  <script>${scriptContent}</script></body></html>`
}

export function renderErrorHtml(opts: ShellErrorPayload): string {
  const zh = opts.chinese
  const title = opts.title || (zh ? '启动失败' : 'Failed to start')
  const scriptContent = `
      document.getElementById('reset-proxy').addEventListener('click', () => window.dsmatrixShell.invoke('pro-shell:error-action', 'reset-proxy'));
      document.getElementById('disable-plugins').addEventListener('click', () => window.dsmatrixShell.invoke('pro-shell:error-action', 'disable-plugins'));
      document.getElementById('diag-or-switch').addEventListener('click', () => window.dsmatrixShell.invoke('pro-shell:error-action', 'diagnostics-or-switch'));
      document.getElementById('quit-app').addEventListener('click', () => window.dsmatrixShell.invoke('pro-shell:error-action', 'quit'));
    `
  const csp = buildShellCsp(scriptContent)
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>
    ${shellModalBaseCss()}
    .eyebrow { font-size: 11px; line-height: 17px; font-weight: 500; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); margin-bottom: 6px; }
    .detail-scroll { flex: 1; min-height: 0; overflow: auto; padding: 12px 24px; border-top: .5px solid var(--dsw-alias-border-l2); border-bottom: .5px solid var(--dsw-alias-border-l2); scrollbar-gutter: stable; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
    .detail { margin: 0; font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
    .stack button { width: 100%; }
    .quit-row { margin-top: 8px; text-align: center; }
  </style></head><body>
    <main>
      <header class="header">
        <div class="eyebrow">${zh ? '启动异常' : 'Startup error'}</div>
        <h1>${escapeHtml(title)}</h1>
        <p class="subtitle">${escapeHtml(opts.message)}</p>
      </header>
      ${opts.detail ? `<section class="detail-scroll"><pre class="detail">${escapeHtml(opts.detail)}</pre></section>` : ''}
      <footer class="footer">
        <div class="stack">
          <button type="button" class="primary" id="disable-plugins">${zh ? '禁用第三方插件并重启' : 'Disable third-party plugins and restart'}</button>
          <button type="button" id="reset-proxy">${zh ? '重置代理为系统默认' : 'Reset proxy to system default'}</button>
          <button type="button" id="diag-or-switch">${zh ? '导出诊断包 / 切换个人或企业模式' : 'Export diagnostics / switch mode'}</button>
        </div>
        <div class="quit-row"><button type="button" class="link" id="quit-app">${zh ? '退出应用' : 'Quit'}</button></div>
      </footer>
    </main>
    <script>${scriptContent}</script>
  </body></html>`
}

export function renderEnterpriseLoginHtml(opts: ShellEnterpriseLoginPayload): string {
  const zh = opts.chinese
  const lockedServer = opts.lockedServer === true && typeof opts.serverUrl === 'string' && opts.serverUrl !== ''
  const isClockSkew = lockedServer && opts.reasonCode === 'clock_skew'
  const showPersonal = opts.personalAllowed !== false
  const title = opts.orgName || (zh ? '连接企业工作区' : 'Connect to organisation')
  const primaryLabel = isClockSkew
    ? (zh ? '重试连接' : 'Retry connection')
    : lockedServer
      ? (zh ? '在浏览器中登录' : 'Sign in in browser')
      : (zh ? '连接并登录' : 'Connect and sign in')
  const waitingText = isClockSkew
    ? (zh ? '正在重新连接企业服务器…' : 'Reconnecting to organisation server…')
    : (zh ? '已打开系统浏览器，请在浏览器中完成组织账号登录…' : 'System browser opened. Complete sign-in in your browser…')
  const scriptContent = `
      const input = document.getElementById('server-url');
      const connectBtn = document.getElementById('connect-btn');
      const cancelBtn = document.getElementById('cancel-btn');
      const personalBtn = document.getElementById('personal-btn');
      const waitingNote = document.getElementById('waiting-note');
      let connecting = false;
      const setWaiting = (active) => {
        connecting = active;
        connectBtn.disabled = active;
        if (input) input.disabled = active;
        if (personalBtn) personalBtn.disabled = active;
        if (waitingNote) waitingNote.hidden = !active;
        if (cancelBtn) {
          cancelBtn.hidden = !active
          cancelBtn.disabled = false
        }
      };
      const connect = () => {
        if (connecting || connectBtn.disabled) return;
        setWaiting(true);
        const val = input ? input.value.trim() : ${safeInlineJson(opts.serverUrl ?? '')};
        window.dsmatrixShell.invoke('pro-shell:enterprise-connect', val).finally(() => {
          setWaiting(false);
        });
      };
      connectBtn.addEventListener('click', connect);
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          if (!connecting) return;
          cancelBtn.disabled = true;
          window.dsmatrixShell.invoke('pro-shell:enterprise-cancel');
        });
      }
      if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); connect(); } });
      if (personalBtn) personalBtn.addEventListener('click', () => { if (!connecting) window.dsmatrixShell.invoke('pro-shell:enterprise-switch-personal'); });
    `
  const csp = buildShellCsp(scriptContent)
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>
    ${shellModalBaseCss()}
    .body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 24px; display: flex; flex-direction: column; gap: 10px; }
    .server-box { font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); border-radius: var(--dsw-radius-md); padding: 9px 12px; word-break: break-all; }
    .waiting { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); border: .5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); padding: 8px 12px; overflow-wrap: anywhere; }
  </style></head><body>
    <main>
      <header class="header">
        <h1>${escapeHtml(title)}</h1>
        <p class="subtitle">${lockedServer
          ? (isClockSkew
            ? (zh ? '校准本机系统时间后，点击重试连接即可恢复同步' : 'After adjusting your system clock, click retry to resume syncing.')
            : (zh ? '需要使用组织账号在浏览器中完成登录，以同步企业配置与工作区权限' : 'Sign in with your organisation account in the browser to sync configuration and workspace access.'))
          : (zh ? '输入企业服务端地址或企业加入链接（dsmatrix://join?...）' : 'Enter your organisation server URL or join link (dsmatrix://join?...)')}</p>
      </header>
      <div class="body">
        ${opts.error ? `<div class="err" role="alert">${escapeHtml(opts.error)}</div>` : ''}
        ${lockedServer
          ? `<div class="server-box">${escapeHtml(opts.serverUrl ?? '')}</div>`
          : `<div class="field"><label class="field-label" for="server-url">${zh ? '组织加入地址' : 'Join address'}</label><input id="server-url" type="text" value="${escapeHtml(opts.serverUrl ?? '')}" placeholder="${escapeHtml(joinAddressPlaceholder(zh))}" /></div>`}
        <div id="waiting-note" class="waiting" role="status" aria-live="polite" hidden>${escapeHtml(waitingText)}</div>
      </div>
      <footer class="footer">
        <div class="actions">
          ${showPersonal ? `<button type="button" id="personal-btn">${zh ? '切换个人模式' : 'Switch to personal'}</button>` : ''}
          <button type="button" id="cancel-btn" hidden>${zh ? '取消等待' : 'Cancel'}</button>
          <button type="button" class="primary" id="connect-btn">${escapeHtml(primaryLabel)}</button>
        </div>
      </footer>
    </main>
    <script>${scriptContent}</script>
  </body></html>`
}

export function renderConfirmDialogHtml(opts: ShellConfirmPayload): string {
  const zh = opts.chinese
  const defaultId = opts.defaultId ?? 0
  const toneIconHtml = opts.tone === 'warning'
    ? `<span class="tone-icon is-warning">${ALERT_CIRCLE_SVG}</span>`
    : opts.tone === 'error' || opts.tone === 'danger'
      ? `<span class="tone-icon is-error">${ALERT_CIRCLE_SVG}</span>`
      : ''
  const buttonsHtml = opts.buttons.map((button, index) => {
    const cls = button.variant === 'primary'
      ? 'primary'
      : button.variant === 'danger'
        ? 'danger'
        : 'secondary'
    const idAttr = index === defaultId ? ' id="default-action"' : ''
    return `<a role="button" href="dsmatrix-confirm:${String(index)}" class="${cls}"${idAttr}>${escapeHtml(button.label)}</a>`
  }).join('')
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <meta name="color-scheme" content="light dark">
    <title>${escapeHtml(opts.title)}</title>
    <style>
      ${hostTokensCss()}
      * { box-sizing: border-box; font-family: var(--dsw-font-family); }
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
      body:not(.kbd) a:focus-visible { outline: none; }
      main { width: 100%; height: 100%; display: flex; flex-direction: column; }
      .content { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 22px 24px 0; scrollbar-gutter: stable; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
      .content-inner { display: flex; flex-direction: column; }
      .eyebrow { font-size: 12px; line-height: 18px; font-weight: 400; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; overflow-wrap: anywhere; }
      h1 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
      h1.has-icon { display: flex; align-items: flex-start; gap: 8px; }
      .tone-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; margin-top: 3px; }
      .tone-icon.is-warning { color: var(--dsw-alias-state-warn-primary); }
      .tone-icon.is-error { color: var(--dsw-alias-state-error-primary); }
      .badge { align-self: flex-start; max-width: 100%; margin: 10px 0 0; padding: 4px 10px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); border: .5px solid var(--dsw-alias-border-l2); font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
      p { margin: 6px 0 0; font-size: 13px; line-height: 20px; font-weight: 400; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: pre-wrap; overflow-wrap: anywhere; }
      .badge + p { margin-top: 10px; }
      footer { flex: 0 0 auto; padding: 20px 24px 24px; display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
      a { display: inline-flex; align-items: center; justify-content: center; min-width: 72px; height: 36px; padding: 0 14px; text-decoration: none; font: inherit; font-size: 14px; line-height: 22px; font-weight: 400; border: .5px solid transparent; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary); background: transparent; box-shadow: inset 0 0 0 .5px var(--dsw-alias-border-control); transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out); }
      @media (hover: hover) { a:hover { background: var(--dsw-alias-interactive-bg-hover); } }
      a:active { background: var(--dsw-alias-interactive-bg-active); }
      a.primary { border: 0; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-weight: 500; box-shadow: none; }
      @media (hover: hover) { a.primary:hover { background: var(--dsw-alias-button-primary-hover); } }
      a.primary:active { background: var(--dsw-alias-button-primary-hover); opacity: .9; }
      a.danger { border: .5px solid transparent; background: transparent; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); font-weight: 500; box-shadow: inset 0 0 0 .5px color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); }
      @media (hover: hover) { a.danger:hover { background: var(--dsw-alias-interactive-bg-hover-danger); } }
      a.danger:active { background: var(--dsw-alias-interactive-bg-hover-danger); opacity: .88; }
    </style></head><body><main>
      <div class="content">
        <div class="content-inner">
          ${opts.eyebrow ? `<div class="eyebrow">${escapeHtml(opts.eyebrow)}</div>` : ''}
          <h1${toneIconHtml ? ' class="has-icon"' : ''}>${toneIconHtml}<span>${escapeHtml(opts.message)}</span></h1>
          ${opts.badge ? `<div class="badge">${escapeHtml(opts.badge)}</div>` : ''}
          ${opts.detail ? `<p>${escapeHtml(opts.detail)}</p>` : ''}
        </div>
      </div>
      <footer>${buttonsHtml}</footer>
    </main></body></html>`
}

export function renderUpdateDialogHtml(opts: ShellUpdatePayload): string {
  const zh = opts.chinese
  const notesHtml = opts.notes ? renderReleaseNotes(opts.notes) : ''
  const mandatory = opts.mandatory === true
  const downloading = opts.phase === 'downloading'
  const installing = opts.phase === 'installing'
  const busy = downloading || installing
  const percent = Math.max(0, Math.min(100, Math.round(opts.percent ?? 0)))
  const manualInstall = opts.phase === 'restartRequired'
  const macPermissionManual = manualInstall && opts.manualInstallReason === 'mac-permission'
  const titleText = zh
    ? `发现新版本 v${opts.availableVersion}`
    : `Update available: v${opts.availableVersion}`
  const installLabel = downloading
    ? (zh ? `正在下载 ${String(percent)}%…` : `Downloading ${String(percent)}%…`)
    : installing
      ? (zh ? '正在安装更新…' : 'Installing update…')
      : macPermissionManual
        ? (zh ? '在访达中定位已验证的 DMG 安装包' : 'Reveal verified DMG in Finder')
        : manualInstall
          ? (zh ? '在文件夹中查看安装包' : 'Show installer in folder')
          : opts.phase === 'downloaded'
            ? (zh ? '重启并安装' : 'Restart and install')
            : opts.phase === 'error' && opts.failure === 'install'
              ? (zh ? '重试安装' : 'Retry install')
              : mandatory
                ? (zh ? '立即下载并安装' : 'Download and install')
                : (zh ? '下载更新' : 'Download update')
  const laterLabel = manualInstall
    ? (zh ? '关闭' : 'Close')
    : downloading
      ? (zh ? '后台下载' : 'Download in background')
      : opts.phase === 'downloaded'
        ? (zh ? '稍后安装' : 'Install later')
        : (zh ? '稍后提醒' : 'Later')
  const manualHint = macPermissionManual
    ? `<p class="hint">${zh ? '当前账号无权直接写入应用程序目录，已为您在访达中定位校验通过的 DMG 安装包。请双击打开并将 DSMatrix 拖入「应用程序」以管理员身份完成覆盖安装。' : 'Your account does not have write permission to the Applications folder. The verified DMG installer has been revealed in Finder — open it and drag DSMatrix to Applications with administrator privileges.'}</p>`
    : manualInstall
      ? `<p class="hint">${zh ? '安装包已校验并下载完成，请在打开的文件夹中运行安装包完成升级，然后重新启动客户端' : 'The verified installer has been downloaded. Run it from the opened folder to complete the upgrade, then relaunch the app.'}</p>`
      : ''
  const backgroundHint = !mandatory && downloading
    ? `<p class="hint">${zh ? '可关闭此窗口在后台继续下载，完成后可在主界面左下角或托盘重启安装' : 'You can close this window to continue downloading in the background, then restart from the app or tray when ready.'}</p>`
    : ''
  const scriptContent = `
      const installBtn = document.getElementById('install-btn');
      if (installBtn && !installBtn.disabled) {
        installBtn.addEventListener('click', () => {
          installBtn.disabled = true;
          let shouldReenable = ${manualInstall ? 'true' : 'false'};
          window.dsmatrixShell.invoke('pro-shell:update-install').then((res) => {
            if (res && res.ok === false) shouldReenable = true;
          }).catch(() => {
            shouldReenable = true;
          }).finally(() => {
            if (shouldReenable) installBtn.disabled = false;
          });
        });
      }
      const later = document.getElementById('later-btn');
      if (later && !later.disabled) {
        later.addEventListener('click', () => window.dsmatrixShell.invoke('pro-shell:update-later'));
      }
    `
  const csp = buildShellCsp(scriptContent)
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light dark"><title>${escapeHtml(titleText)}</title><style>
    ${shellModalBaseCss()}
    .title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tag-warn { display: inline-flex; align-items: center; font-size: 11px; line-height: 17px; font-weight: 500; padding: 1px 8px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-state-warn-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 55%, var(--dsw-alias-label-primary)); }
    .subtitle { font-variant-numeric: tabular-nums; }
    .policy-note { margin: 6px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
    .notes-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 24px; border-top: .5px solid var(--dsw-alias-border-l2); border-bottom: .5px solid var(--dsw-alias-border-l2); scrollbar-gutter: stable; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
    ${releaseNotesCss('.notes', {
      text: 'var(--dsw-alias-label-secondary)',
      strong: 'var(--dsw-alias-label-primary)',
      border: 'var(--dsw-alias-border-l2)',
      surface: 'var(--dsw-alias-bg-module-platform)',
    })}
    .notes { margin: 0; max-height: none; overflow: visible; overflow-wrap: anywhere; }
    .hint { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
    .progress { width: 100%; height: 4px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l2); overflow: hidden; }
    .progress > div { height: 100%; border-radius: inherit; corner-shape: round; background: var(--dsw-alias-button-primary-fill); transition: width var(--ds-transition-duration) var(--ds-ease-in-out); }
  </style></head><body>
    <main>
      <header class="header">
        <div class="title-row">
          <h1>${escapeHtml(titleText)}</h1>
          ${mandatory ? `<span class="tag-warn">${zh ? '必需更新' : 'Required'}</span>` : ''}
        </div>
        <p class="subtitle">${zh ? `当前版本 v${escapeHtml(opts.currentVersion)}` : `Current version v${escapeHtml(opts.currentVersion)}`}</p>
        ${mandatory ? `<p class="policy-note">${zh ? '组织策略要求升级到此版本后方可继续使用' : 'Organisation policy requires this update before continuing.'}</p>` : ''}
      </header>
      ${notesHtml ? `<section class="notes-scroll"><div class="notes">${notesHtml}</div></section>` : ''}
      <footer class="footer">
        ${manualHint}
        ${opts.error ? `<div class="err" role="alert">${escapeHtml(opts.error)}</div>` : ''}
        ${backgroundHint}
        ${downloading ? `<div class="progress"><div id="progress-fill" style="width:${String(Math.max(4, percent))}%"></div></div>` : ''}
        <div class="actions">
          ${mandatory && !manualInstall ? '' : `<button type="button" id="later-btn"${installing ? ' disabled' : ''}>${escapeHtml(laterLabel)}</button>`}
          <button type="button" class="primary" id="install-btn"${busy ? ' disabled' : ''}>${escapeHtml(installLabel)}</button>
        </div>
      </footer>
    </main>
    <script>${scriptContent}</script>
  </body></html>`
}

export function renderBootSplashHtml(opts: ShellBootSplashPayload): string {
  const zh = opts.chinese
  const csp = buildShellCsp()
  return `<!DOCTYPE html><html lang="${zh ? 'zh-CN' : 'en'}" data-theme="${opts.dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light dark"><style>
    ${hostTokensCss()}
    * { box-sizing: border-box; font-family: var(--dsw-font-family); }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); overflow: hidden; user-select: none; -webkit-app-region: drag; }
    body { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 28px; text-align: center; }
    .mark { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; }
    .title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
    .ver { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
    .track { width: 200px; height: 3px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l2); overflow: hidden; margin-top: 6px; }
    .bar { width: 42%; height: 100%; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-brand-primary); animation: slide 1.3s ease-in-out infinite; }
    .status { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); margin-top: 2px; }
    @keyframes slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(260%); } }
    @media (prefers-reduced-motion: reduce) { .bar { animation: none; width: 100%; opacity: .35; } }
  </style></head><body>
    <div class="mark" aria-hidden="true">
      <svg width="40" height="40" viewBox="0 0 50 50" fill="none" xmlns="http://www.w3.org/2000/svg">
        ${renderProBrandMarkSvgContent('currentColor')}
      </svg>
    </div>
    <h1 class="title">${escapeHtml(opts.brandName)}</h1>
    <div class="ver">v${escapeHtml(opts.version)}</div>
    <div class="track"><div class="bar"></div></div>
    <div class="status">${escapeHtml(opts.statusText || (zh ? '正在启动，请稍候…' : 'Starting up…'))}</div>
  </body></html>`
}
