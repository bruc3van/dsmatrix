/**
 * The few pages the management server shows in a browser: choosing how to
 * sign in, and the short notices when a sign-in cannot go on. They share the
 * client's sign-in look so people can tell where they are signing in.
 *
 * Served under strict CSP: shared CSS is served via same-origin stylesheets and icons are inline SVG.
 * @module @dsmatrix/server/pages
 */

import { isLoopbackHost, logoToSafeImageUrl, type ClientUpdatePlatform, type EnterpriseBranding } from '@dsmatrix/protocol'
import { escapeHtml } from './http.ts'

export type PageLanguage = 'zh' | 'en'

/** Chinese when preferred or the browser prefers it, English otherwise. */
export function pageLanguage(acceptLanguage: string | string[] | undefined, preferred?: string | null): PageLanguage {
  if (preferred === 'zh' || preferred === 'en') return preferred
  const first = String(Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage ?? '').split(',')[0]?.trim().toLowerCase() ?? ''
  return first.startsWith('zh') ? 'zh' : 'en'
}

const BRAND_MARK_DOTS_SVG = '<rect x="4" y="4.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.38"/>'
  + '<rect x="10" y="4.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.72"/>'
  + '<rect x="16" y="4.625" width="4" height="4" rx="0.94" fill="currentColor"/>'
  + '<rect x="4" y="10.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.72"/>'
  + '<rect x="10" y="10.625" width="4" height="4" rx="0.94" fill="currentColor"/>'
  + '<rect x="16" y="10.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.72"/>'
  + '<rect x="4" y="16.625" width="4" height="4" rx="0.94" fill="currentColor"/>'
  + '<rect x="10" y="16.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.72"/>'
  + '<rect x="16" y="16.625" width="4" height="4" rx="0.94" fill="currentColor" fill-opacity="0.38"/>'
const BRAND_WHALE_PATH = 'M5.655 30.716C5.628 30.738 5.633 30.777 5.645 30.806C8.387 34.707 12.723 37.368 17.358 38.299C17.403 38.310 17.455 38.310 17.492 38.280C16.882 37.477 16.270 36.670 15.659 35.869C12.715 34.877 10.017 33.103 8.004 30.716C7.221 30.716 6.438 30.716 5.655 30.716ZM1.090 30.738C4.770 37.805 12.616 42.426 20.536 42.466C20.584 42.467 20.634 42.452 20.670 42.420C20.179 41.766 19.651 41.117 19.148 40.473C12.732 39.959 6.651 36.272 3.283 30.738C2.560 30.701 1.810 30.701 1.090 30.738ZM38.236 29.150C35.148 32.897 30.732 35.509 25.996 36.422C26.252 36.936 26.710 37.359 27.048 37.832C31.682 36.549 35.863 33.331 38.236 29.150ZM40.228 26.733C38.591 32.195 34.301 36.850 28.972 38.904C28.705 39.046 28.394 39.094 28.144 39.264C28.476 39.703 28.793 40.165 29.151 40.585C34.282 38.360 38.519 33.807 39.970 28.366C40.075 27.826 40.226 27.286 40.228 26.733ZM31.926 15.320C31.918 15.708 31.931 16.128 31.926 16.529C31.926 16.790 31.926 17.051 31.926 17.312C31.907 18.378 32.509 19.394 33.358 20.018C34.764 20.779 36.223 21.446 37.632 22.190C38.423 20.972 39.120 19.699 39.937 18.498C39.295 17.660 38.269 17.196 37.252 16.998C36.084 16.904 34.893 16.977 33.716 16.954C33.090 16.448 32.558 15.797 31.926 15.320ZM47.210 16.954C46.598 16.954 45.986 16.954 45.375 16.954C44.943 16.968 44.504 16.925 44.077 16.977C43.720 16.993 43.368 17.072 43.025 17.171C42.401 17.331 41.840 17.661 41.347 18.072C39.232 20.253 38.626 23.907 35.551 25.116C35.121 25.312 34.654 25.437 34.186 25.479C33.698 25.534 33.203 25.525 32.709 25.524C32.105 25.524 31.501 25.524 30.897 25.524C29.957 25.524 29.016 25.526 28.077 25.523C28.021 25.517 27.978 25.475 27.943 25.435C27.942 24.309 27.943 23.178 27.943 22.056C25.586 23.145 23.279 24.401 20.916 25.518C15.420 25.532 9.921 25.523 4.424 25.522C4.275 25.548 4.126 25.560 3.976 25.576C3.462 25.701 2.957 25.889 2.522 26.198C1.633 26.840 1.066 27.881 1.000 28.971C1.021 28.999 1.057 29.011 1.090 29.018C2.432 29.012 3.775 29.017 5.117 29.015C5.938 29.015 6.759 29.015 7.579 29.015C9.371 28.965 11.262 28.940 12.793 30.015C13.299 30.352 13.737 30.773 14.160 31.208C16.145 33.744 18.027 36.352 20.015 38.884C21.717 41.601 24.402 43.759 27.562 44.440C28.414 44.632 29.312 44.784 30.180 44.680C29.924 44.230 29.537 43.844 29.251 43.404C28.912 42.955 28.548 42.524 28.227 42.062C26.904 40.445 25.743 38.702 24.382 37.119C23.450 36.202 22.274 35.586 21.028 35.236C21.035 35.196 21.078 35.167 21.117 35.167C28.790 35.236 36.802 31.383 40.539 24.450C40.767 24.072 41.058 23.733 41.369 23.420C43.297 21.841 45.757 21.162 47.836 19.829C48.005 19.698 48.132 19.524 48.278 19.371C49.239 18.215 48.900 16.657 49.000 15.276C48.367 15.785 47.829 16.423 47.210 16.954Z'
const BRAND_MARK_SVG_INNER = BRAND_MARK_DOTS_SVG + '<path fill="currentColor" fill-rule="nonzero" d="' + BRAND_WHALE_PATH + '"/>'

const MARK = '<span class="tile tile-app" aria-hidden="true"><svg viewBox="0 0 50 50">' + BRAND_MARK_SVG_INNER + '</svg></span>'
const LOCK = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>'
const ALERT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v5m0 3.2v.3M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

export const SHARED_TOKENS_CSS = ':root{color-scheme:light dark;--dsw-font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;'
  + '--ds-font-family-code:"SF Mono","JetBrains Mono","Fira Code",Consolas,"Liberation Mono",Menlo,Courier,"PingFang SC","Microsoft YaHei";'
  + '--ds-ease-in-out:cubic-bezier(0.4,0,0.2,1);--ds-transition-duration-fast:0.1s;'
  + '--dsw-radius-sm:8px;--dsw-radius-md:12px;--dsw-radius-lg:16px;--dsw-radius-xl:20px;--dsw-focus-ring-width:2px;'
  + '--dsw-alias-label-primary:rgb(15,17,21);--dsw-alias-label-secondary:rgb(97,102,107);--dsw-alias-label-tertiary:rgb(129,133,140);--dsw-alias-label-caption:rgb(173,178,184);'
  + '--dsw-alias-label-primary-foreground:#fff;--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#fff;'
  + '--dsw-alias-bg-module-platform:rgb(245,246,247);--dsw-alias-markdown-code-block:rgb(249,250,251);'
  + '--dsw-alias-border-l2:rgba(0,0,0,.1);--dsw-alias-border-l3:rgba(0,0,0,.12);--dsw-alias-border-l4:rgba(0,0,0,.16);--dsw-alias-border-control:rgb(142,145,150);'
  + '--dsw-alias-interactive-bg-hover:rgba(38,49,72,.06);--dsw-alias-interactive-bg-active:rgba(38,49,72,.1);--dsw-alias-interactive-bg-hover-danger:rgba(236,19,19,.05);'
  + '--dsw-alias-brand-primary:rgb(15,17,21);--dsw-alias-button-primary-fill:var(--dsw-alias-brand-primary);--dsw-alias-button-primary-hover:rgb(67,69,74);--dsw-alias-button-elevated-fill:#fff;'
  + '--dsw-alias-state-business-primary:rgb(65,118,230);--dsw-alias-link:rgb(56,106,214);--dsw-alias-state-success-primary:rgb(34,197,94);--dsw-alias-state-warn-primary:rgb(245,158,11);--dsw-alias-state-warn-label:rgb(221,134,41);--dsw-alias-state-warn-tertiary:rgb(254,245,231);--dsw-alias-state-error-primary:rgb(236,19,19);'
  + '--console-canvas:var(--dsw-alias-markdown-code-block);--console-surface:var(--dsw-alias-bg-layer-1);'
  + '--console-ink-secondary:color-mix(in srgb,var(--dsw-alias-label-secondary) 72%,var(--dsw-alias-label-primary));--console-ink-muted:var(--dsw-alias-label-secondary)}'
  + '@media(prefers-color-scheme:dark){:root{--dsw-alias-label-primary:rgb(249,250,251);--dsw-alias-label-secondary:rgb(207,211,214);--dsw-alias-label-tertiary:rgb(173,178,184);--dsw-alias-label-caption:rgb(129,133,140);'
  + '--dsw-alias-label-primary-foreground:rgb(15,17,21);--dsw-alias-bg-base:rgb(21,21,23);--dsw-alias-bg-layer-1:rgb(35,35,36);--dsw-alias-bg-layer-2:rgb(44,44,46);'
  + '--dsw-alias-bg-module-platform:rgb(53,54,56);--dsw-alias-markdown-code-block:rgb(27,27,28);'
  + '--dsw-alias-border-l2:rgba(255,255,255,.12);--dsw-alias-border-l3:rgba(255,255,255,.16);--dsw-alias-border-l4:rgba(255,255,255,.2);--dsw-alias-border-control:rgb(132,134,138);'
  + '--dsw-alias-interactive-bg-hover:rgba(255,255,255,.08);--dsw-alias-interactive-bg-active:rgba(255,255,255,.14);--dsw-alias-interactive-bg-hover-danger:rgba(242,90,90,.15);'
  + '--dsw-alias-brand-primary:rgb(249,250,251);--dsw-alias-button-primary-hover:rgb(235,238,242);--dsw-alias-button-elevated-fill:rgb(67,69,74);'
  + '--dsw-alias-state-business-primary:rgb(122,170,255);--dsw-alias-link:rgb(122,170,255);--dsw-alias-state-success-primary:rgb(74,222,128);--dsw-alias-state-warn-tertiary:rgb(39,36,31);--dsw-alias-state-error-primary:rgb(242,90,90)}}'
  + '@supports (corner-shape:superellipse(1.5)){*,*::before,*::after{corner-shape:superellipse(1.5)}}'
  + '@media(prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important}}'

const STYLE = SHARED_TOKENS_CSS
  + '*{box-sizing:border-box;margin:0;padding:0}'
  + '[hidden]{display:none!important}'
  + 'body{font-family:var(--dsw-font-family);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 20px;-webkit-font-smoothing:antialiased}'
  + 'main{width:min(400px,100%);background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xl);padding:28px 24px 24px}'
  + '.identity{display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:20px}'
  + '.tile{width:40px;height:40px;border-radius:var(--dsw-radius-md);display:grid;place-items:center;flex:none;overflow:hidden}'
  + '.tile-app{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);border:.5px solid var(--dsw-alias-border-l3)}.tile-app svg{width:26px;height:26px}.tile-app img{width:100%;height:100%;object-fit:cover;display:block}'
  + '.tile-alert{background:var(--dsw-alias-bg-module-platform);color:color-mix(in srgb,var(--dsw-alias-state-warn-label) 55%,var(--dsw-alias-label-primary));border:.5px solid var(--dsw-alias-border-l3)}.tile-alert svg{width:20px;height:20px}'
  + 'h1{font-size:20px;line-height:28px;font-weight:500;text-align:center;overflow-wrap:anywhere}'
  + '.lead{margin-top:6px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);text-align:center}'
  + '.methods{margin-top:24px;display:grid;gap:8px}'
  + '.form-block{margin-top:20px}'
  + '.button,button{display:flex;align-items:center;justify-content:center;width:100%;height:36px;padding:0 14px;border-radius:var(--dsw-radius-md);border:0;font:inherit;font-size:14px;line-height:22px;font-weight:500;text-decoration:none;cursor:pointer;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);transition:background var(--ds-transition-duration-fast) var(--ds-ease-in-out),opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out)}'
  + '@media(hover:hover){.button:hover,button:hover{background:var(--dsw-alias-button-primary-hover)}}'
  + '.button:active,button:active{opacity:.9}'
  + ':focus-visible:not(input,textarea,select){outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}'
  + '.button.secondary,button.secondary{background:transparent;color:var(--dsw-alias-label-primary);font-weight:400;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-control)}'
  + '@media(hover:hover){.button.secondary:hover,button.secondary:hover{background:var(--dsw-alias-interactive-bg-hover)}}'
  + '.button.secondary:active,button.secondary:active{background:var(--dsw-alias-interactive-bg-active);opacity:1}'
  + '.actions{margin-top:20px;display:grid;gap:8px}'
  + '.back-row{margin-top:16px;padding-top:14px;border-top:.5px solid var(--dsw-alias-border-l2);text-align:center}'
  + '.back-link{display:inline-flex;align-items:center;justify-content:center;min-height:24px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);text-decoration:none;border-radius:var(--dsw-radius-sm);padding:2px 6px}'
  + '@media(hover:hover){.back-link:hover{color:var(--dsw-alias-label-primary);text-decoration:underline;text-decoration-style:dotted;text-underline-offset:3px}}'
  + '.or{display:flex;align-items:center;gap:12px;margin:20px 0 14px;font-size:12px;line-height:18px;color:var(--console-ink-muted)}.or::before,.or::after{content:"";flex:1;height:.5px;background:var(--dsw-alias-border-l2)}'
  + '.dev-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;line-height:20px;font-weight:500}'
  + 'form{display:grid;gap:12px}'
  + '.field{display:grid;gap:6px}'
  + '.field label{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}'
  + 'input{width:100%;height:36px;padding:0 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-control);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;outline:none;transition:border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out)}'
  + 'input:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent)}'
  + 'input[aria-invalid="true"]{border:1px solid var(--dsw-alias-state-error-primary)}'
  + 'input[aria-invalid="true"]:focus{border-color:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-error-primary) 22%,transparent)}'
  + '#device-user-code{font-family:var(--ds-font-family-code);letter-spacing:.08em;text-transform:uppercase}'
  + 'input::placeholder{color:var(--dsw-alias-label-tertiary)}'
  + '@media(pointer:coarse),(max-width:767px){input{height:44px;font-size:16px;line-height:24px}.button,button{height:44px}.back-link,.alt-methods summary{min-height:36px}}'
  + '.help{font-size:12px;line-height:18px;color:var(--console-ink-muted)}'
  + '.alert-error{margin-top:16px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);background:var(--dsw-alias-interactive-bg-hover-danger);color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 70%,var(--dsw-alias-label-primary));font-size:12px;line-height:18px}'
  + '.device-code{margin-top:20px;padding:14px 16px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font-family:var(--ds-font-family-code);font-size:20px;line-height:28px;font-weight:500;letter-spacing:.08em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);text-align:center}'
  + '.empty{margin-top:20px;padding:12px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);text-align:center}'
  + '.alt-methods{margin-top:18px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:12px}'
  + '.alt-methods summary{display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);list-style:none;text-align:center;border-radius:var(--dsw-radius-sm);padding:2px 6px}'
  + '.alt-methods summary::-webkit-details-marker{display:none}'
  + '.alt-methods[open] summary{margin-bottom:12px}'
  + 'footer{display:flex;align-items:center;justify-content:center;gap:6px;margin-top:16px;font-size:12px;line-height:18px;color:var(--console-ink-muted);text-align:center}footer svg{width:13px;height:13px;flex:none}'

export const AUTH_PAGES_CSS = STYLE

const PILLAR_LAYERS = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>'
const PILLAR_FOLDER = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
const PILLAR_SHIELD = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>'

const OS_LOGO_MACOS = '<svg class="os-logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"/></svg>'
const OS_LOGO_WINDOWS = '<svg class="os-logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 4.2 10.6 3.15v8.15H3V4.2zm8.8-1.23L21 1.75v9.55h-9.2V2.97zM3 12.65h7.6v8.18L3 19.78v-7.13zm8.8 0H21v9.6l-9.2-1.27v-8.33z"/></svg>'
const OS_LOGO_LINUX = '<svg class="os-logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.01 2c-2.2 0-3.48 1.74-3.48 4.16 0 1.25.25 2.04.06 2.62-.26.82-1.56 2.62-2.2 4.3-.62 1.62-.77 3.04-.35 4.11-.52.27-1.15.6-1.45 1.07-.36.57-.26 1.33.3 1.72.64.45 1.98.66 2.87.64.72-.02 1.32-.22 1.69-.5.66.44 1.56.69 2.56.69.99 0 1.88-.25 2.54-.68.37.27.97.47 1.68.49.89.02 2.23-.19 2.87-.64.56-.39.66-1.15.3-1.72-.3-.47-.93-.8-1.45-1.07.42-1.07.27-2.49-.35-4.11-.64-1.68-1.94-3.48-2.2-4.3-.19-.58.06-1.37.06-2.62C15.49 3.74 14.21 2 12.01 2zm-1.15 3.6c.42 0 .76.43.76.96s-.34.96-.76.96-.76-.43-.76-.96.34-.96.76-.96zm2.3 0c.42 0 .76.43.76.96s-.34.96-.76.96-.76-.43-.76-.96.34-.96.76-.96zM12 7.95c.95 0 1.72.42 1.72.88 0 .35-.47.55-.84.74-.28.14-.55.34-.88.34s-.6-.2-.88-.34c-.37-.19-.84-.39-.84-.74 0-.46.77-.88 1.72-.88zm0 3.05c1.73 0 3.35 1.98 3.65 4.45.2 1.62-.25 3.16-1.04 3.89-.67.62-1.6.96-2.61.96s-1.94-.34-2.61-.96c-.79-.73-1.24-2.27-1.04-3.89.3-2.47 1.92-4.45 3.65-4.45z"/></svg>'

function osLogoSvg(os: 'macos' | 'windows' | 'linux'): string {
  if (os === 'macos') return OS_LOGO_MACOS
  if (os === 'windows') return OS_LOGO_WINDOWS
  return OS_LOGO_LINUX
}

const PORTAL_STYLE = SHARED_TOKENS_CSS
  + '*{box-sizing:border-box}'
  + '[hidden]{display:none!important}'
  + 'html,body{margin:0}'
  + 'body{font-family:var(--dsw-font-family);font-size:14px;line-height:22px;background:var(--console-surface);color:var(--dsw-alias-label-primary);-webkit-font-smoothing:antialiased}'
  + ':focus-visible:not(input,textarea,select){outline:var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);outline-offset:2px}'
  + 'svg.icon{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}'
  + 'svg.os-logo{width:18px;height:18px;flex:none;display:block}'
  + '.login{min-height:100vh;display:grid;grid-template-columns:minmax(380px,44%) minmax(0,1fr);background:var(--console-surface)}'
  + '.login-stage{display:flex;flex-direction:column;justify-content:space-between;min-height:100vh;padding:32px clamp(32px,4.5vw,64px);background-color:var(--console-canvas);background-image:radial-gradient(circle,color-mix(in srgb,var(--dsw-alias-label-primary) 11%,transparent) 1px,transparent 1px);background-size:22px 22px;border-right:.5px solid var(--dsw-alias-border-l2)}'
  + '.login-brand{display:flex;align-items:center;gap:10px}'
  + '.brand-tile{width:32px;height:32px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);display:grid;place-items:center;flex:none;overflow:hidden}'
  + '.brand-tile svg{width:20px;height:20px}.brand-tile img{width:100%;height:100%;object-fit:cover;display:block}'
  + '.login-brand-name{font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary);letter-spacing:-0.01em}'
  + '.login-brand-pill{font-size:11px;line-height:17px;font-weight:500;padding:1px 8px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--console-ink-secondary);border:.5px solid var(--dsw-alias-border-l2)}'
  + '.login-stage-body{margin:auto 0;max-width:440px;padding:32px 0}'
  + '.login-stage-title{font-size:24px;line-height:32px;font-weight:500;letter-spacing:-0.02em;color:var(--dsw-alias-label-primary);margin:0 0 10px;overflow-wrap:anywhere}'
  + '.login-stage-desc{font-size:14px;line-height:22px;color:var(--console-ink-secondary);margin:0 0 32px}'
  + '.login-pillars{list-style:none;margin:0;padding:0;display:grid;gap:18px}'
  + '.login-pillar{display:flex;align-items:flex-start;gap:12px}'
  + '.login-pillar-icon{width:32px;height:32px;flex:none;border-radius:var(--dsw-radius-sm);background:var(--console-surface);border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);display:grid;place-items:center}'
  + '.login-pillar-text{min-width:0}'
  + '.login-pillar-title{font-size:14px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary)}'
  + '.login-pillar-desc{font-size:13px;line-height:20px;color:var(--console-ink-secondary);margin-top:1px}'
  + '.login-stage-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;line-height:20px;color:var(--console-ink-muted);padding-top:16px;border-top:.5px solid var(--dsw-alias-border-l2)}'
  + '.login-stage-foot-host{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.login-stage-foot-host svg{width:13px;height:13px;flex:none}'
  + '.login-main{display:flex;flex-direction:column;min-height:100vh;padding:24px clamp(20px,4vw,48px);background:var(--console-surface)}'
  + '.login-topbar{display:flex;align-items:center;justify-content:flex-end;gap:12px;min-height:36px}'
  + '.login-mobile-brand{display:none;align-items:center;gap:10px;min-width:0;margin-right:auto}'
  + '.login-mobile-brand-name{font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
  + '.lang-switch{display:inline-flex;gap:2px;padding:4px;background:var(--dsw-alias-bg-module-platform);border-radius:var(--dsw-radius-md)}'
  + '.lang-switch a{text-decoration:none;color:var(--console-ink-secondary);font-size:13px;line-height:20px;padding:2px 10px;border-radius:var(--dsw-radius-sm);transition:background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),color var(--ds-transition-duration-fast) var(--ds-ease-in-out)}'
  + '.lang-switch a.active{background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:0 0 0 .5px var(--dsw-alias-border-l2)}'
  + '@media(hover:hover){.lang-switch a:hover:not(.active){color:var(--dsw-alias-label-primary)}}'
  + '.login-panel{width:min(440px,100%);margin:auto;padding:16px 0 32px}'
  + '.login-header{margin-bottom:24px}'
  + '.login-status-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;font-size:12px;line-height:18px;color:var(--console-ink-muted)}'
  + '.portal-pill{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l2);color:var(--console-ink-secondary);font-size:12px;line-height:18px;font-weight:500;font-variant-numeric:tabular-nums}'
  + '.login-panel h1{font-size:24px;line-height:32px;font-weight:500;letter-spacing:-0.015em;margin:0 0 6px;color:var(--dsw-alias-label-primary)}'
  + '.login-sub{margin:0;font-size:14px;line-height:22px;color:var(--console-ink-secondary)}'
  + '.login-note{padding:12px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font-size:13px;line-height:20px;color:var(--console-ink-secondary)}'
  + '.portal-rec{display:grid;gap:10px}'
  + '.portal-rec-note{font-size:12px;line-height:18px;color:var(--console-ink-muted);margin:0}'
  + '.button,button{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;height:36px;padding:0 16px;border-radius:var(--dsw-radius-md);border:0;font:inherit;font-size:14px;line-height:22px;font-weight:500;text-decoration:none;cursor:pointer;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);transition:background var(--ds-transition-duration-fast) var(--ds-ease-in-out),opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out)}'
  + '@media(hover:hover){.button:hover,button:hover{background:var(--dsw-alias-button-primary-hover)}}'
  + '.button:active,button:active{opacity:.9}'
  + '.button.secondary,button.secondary{background:transparent;color:var(--dsw-alias-label-primary);font-weight:400;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-control)}'
  + '@media(hover:hover){.button.secondary:hover,button.secondary:hover{background:var(--dsw-alias-interactive-bg-hover)}}'
  + '.button.secondary:active,button.secondary:active{background:var(--dsw-alias-interactive-bg-active);opacity:1}'
  + '.button-label{flex:1;text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
  + '.button-sub{font-size:12px;line-height:18px;font-weight:400;opacity:.76;font-variant-numeric:tabular-nums;flex:none}'
  + '.button.compact,button.compact{width:auto;height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm);flex:none;white-space:nowrap}'
  + '.portal-section{margin-top:22px;padding-top:18px;border-top:.5px solid var(--dsw-alias-border-l2)}'
  + '.portal-section-title{font-size:12px;line-height:18px;font-weight:500;color:var(--console-ink-muted);margin:0 0 10px}'
  + '.portal-list{display:grid;gap:8px}'
  + '.portal-item{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--console-surface);padding:10px 12px}'
  + '.portal-item-row{display:flex;align-items:center;gap:12px}'
  + '.portal-os-tile{width:34px;height:34px;flex:none;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);display:grid;place-items:center}'
  + '.portal-os-tile svg.os-logo{width:18px;height:18px}'
  + '.portal-item-info{flex:1;min-width:0;display:grid;gap:1px}'
  + '.portal-item-name{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}'
  + '.portal-item-meta{font-size:12px;line-height:18px;color:var(--console-ink-muted);font-variant-numeric:tabular-nums}'
  + '.portal-details{margin-top:8px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2)}'
  + '.portal-details summary{cursor:pointer;font-size:12px;line-height:18px;color:var(--console-ink-muted);list-style:none;user-select:none}'
  + '.portal-details summary::-webkit-details-marker{display:none}'
  + '.portal-details[open] summary{margin-bottom:6px;color:var(--console-ink-secondary)}'
  + '.portal-kv{display:grid;gap:4px;font-size:12px;line-height:18px;color:var(--console-ink-secondary)}'
  + '.portal-code-row{display:flex;align-items:center;gap:8px;min-width:0}'
  + '.portal-code{flex:1;min-width:0;padding:6px 8px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);font-family:var(--ds-font-family-code);font-size:11px;line-height:14px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;user-select:all}'
  + '.portal-steps{margin:0 0 10px 18px;padding:0;display:grid;gap:4px;font-size:12px;line-height:18px;color:var(--console-ink-secondary)}'
  + '.portal-warn{margin:8px 0 0;font-size:12px;line-height:18px;color:color-mix(in srgb,var(--dsw-alias-state-warn-label) 55%,var(--dsw-alias-label-primary))}'
  + '@media(max-width:920px){.login{grid-template-columns:minmax(0,1fr)}.login-stage{display:none}.login-mobile-brand{display:flex}.login-panel{padding-top:24px}}'
  + '@media(pointer:coarse),(max-width:767px){.button:not(.compact),button:not(.compact){height:44px}.button.compact,button.compact{height:36px;padding:0 12px}.lang-switch a{display:inline-flex;align-items:center;min-height:36px}}'

export const DOWNLOAD_PORTAL_CSS = PORTAL_STYLE

function escapeHtmlEmailSafe(value: string): string {
  return escapeHtml(value).replaceAll('@', '&#64;')
}

function renderFaviconLink(branding?: EnterpriseBranding): string {
  const customFavicon = branding?.logoSvg ? logoToSafeImageUrl(branding.logoSvg) : null
  if (customFavicon !== null) {
    return '<link rel="icon" href="' + escapeHtml(customFavicon) + '">'
  }
  return '<link rel="icon" href="/console/logo.svg" type="image/svg+xml">'
}

function page(lang: PageLanguage, title: string, body: string, host: string, options?: { mainClass?: string; scriptSrc?: string; branding?: EnterpriseBranding }): string {
  const mainAttr = options?.mainClass ? ' class="' + escapeHtml(options.mainClass) + '"' : ''
  const scriptTag = options?.scriptSrc ? '<script src="' + escapeHtml(options.scriptSrc) + '" defer></script>' : ''
  return '<!doctype html><html lang="' + (lang === 'zh' ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="light dark"><title>' + escapeHtml(title) + '</title>' + renderFaviconLink(options?.branding) + '<link rel="stylesheet" href="/v1/assets/auth-pages.css"></head><body>'
    // Disable CDN email obfuscation (e.g. Cloudflare) because strict default-src 'none' CSP blocks injected decoder scripts.
    + '<!--email_off--><main' + mainAttr + '>' + body + '</main><!--/email_off-->'
    + '<footer>' + LOCK + '<span>' + escapeHtml(host !== '' ? host : 'DSMatrix') + '</span></footer>'
    + scriptTag
    + '</body></html>'
}

export interface SignInPageOptions {
  organization: string
  branding?: EnterpriseBranding
  flowId: string
  methods: Array<{ id: string; label: string; labels?: { zh: string; en: string } }>
  devLogin: boolean
  passwordLogin: boolean
  /** `client` for DSMatrix, `console` for the management console, `device` for CLI device-code, `web_app` for hosted web workbench. */
  audience: 'client' | 'console' | 'device' | 'web_app'
  lang: PageLanguage
  host: string
  errorMessage?: string
  emailValue?: string
  preferredMethod?: 'password' | 'dev'
}

function renderCardBrandMark(branding?: EnterpriseBranding): string {
  const safeLogo = branding?.logoSvg ? logoToSafeImageUrl(branding.logoSvg) : null
  if (safeLogo !== null) {
    return '<span class="tile tile-app" aria-hidden="true"><img src="' + escapeHtml(safeLogo) + '" alt=""></span>'
  }
  return MARK
}

/** Choosing how to sign in: the company SSO first, then password login, and evaluation login below. */
export function signInPage(options: SignInPageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const sso = options.methods.filter(method => method.id !== 'dev' && method.id !== 'password')
  const buttons = sso.map(method => '<a class="button" href="/v1/auth/start/' + escapeHtml(method.id) + '?flow=' + encodeURIComponent(options.flowId) + '">'
    + escapeHtml(t('使用' + (method.labels?.zh ?? method.label) + '登录', 'Continue with ' + (method.labels?.en ?? method.label))) + '</a>').join('')
  const errorBox = options.errorMessage ? '<div class="alert-error" role="alert">' + escapeHtml(options.errorMessage) + '</div>' : ''
  const preferred = options.preferredMethod === 'password' && options.passwordLogin
    ? 'password'
    : options.preferredMethod === 'dev' && options.devLogin
      ? 'dev'
      : undefined
  const renderPasswordForm = (primary: boolean): string => (primary ? '<div class="form-block">' : '<div class="or">' + t('或', 'or') + '</div><div>')
    + '<div class="dev-head">' + t('账号密码登录', 'Sign in with password') + '</div>'
    + '<form method="post" action="/v1/auth/password"><input type="hidden" name="flow" value="' + escapeHtml(options.flowId) + '">'
    + '<div class="field"><label for="signin-email">' + t('邮箱', 'Email') + '</label>'
    + '<input id="signin-email" name="email" type="email" required value="' + escapeHtml(options.emailValue ?? '') + '" placeholder="name@example.com" autocomplete="email"></div>'
    + '<div class="field"><label for="signin-password">' + t('密码', 'Password') + '</label>'
    + '<input id="signin-password" name="password" type="password" required placeholder="' + t('输入密码', 'Enter password') + '" autocomplete="current-password"></div>'
    + '<button type="submit">' + t('登录', 'Sign in') + '</button></form></div>'
  const renderDevForm = (primary: boolean): string => (primary ? '<div class="form-block">' : '<div class="or">' + t('或', 'or') + '</div><div>')
    + '<div class="dev-head">' + t('评估登录', 'Evaluation sign-in') + '</div>'
    + '<form method="post" action="/v1/auth/dev"><input type="hidden" name="flow" value="' + escapeHtml(options.flowId) + '">'
    + '<div class="field"><label for="dev-email">' + t('邮箱', 'Email') + '</label>'
    + '<input id="dev-email" name="email" type="email" required placeholder="name@example.com" autocomplete="email"></div>'
    + '<button type="submit"' + (primary ? '' : ' class="secondary"') + '>' + t('继续', 'Continue') + '</button>'
    + '<p class="help">' + t('评估入口，正式使用前请启用企业 SSO 或账号密码登录，并将 DSMATRIX_DEV_LOGIN 设为 0 后重启服务', 'Evaluation sign-in. Enable company SSO or password sign-in, then set DSMATRIX_DEV_LOGIN=0 and restart before production use.') + '</p></form></div>'
  let content = ''
  if (preferred === 'password') {
    const others = (buttons !== '' ? '<div class="methods">' + buttons + '</div>' : '') + (options.devLogin ? renderDevForm(false) : '')
    content = renderPasswordForm(true) + (others !== '' ? '<details class="alt-methods"><summary>' + t('切换其他登录方式', 'Use another sign-in method') + '</summary>' + others + '</details>' : '')
  } else if (preferred === 'dev') {
    const others = (buttons !== '' ? '<div class="methods">' + buttons + '</div>' : '') + (options.passwordLogin ? renderPasswordForm(false) : '')
    content = renderDevForm(true) + (others !== '' ? '<details class="alt-methods"><summary>' + t('切换其他登录方式', 'Use another sign-in method') + '</summary>' + others + '</details>' : '')
  } else {
    const passwordForm = options.passwordLogin ? renderPasswordForm(sso.length === 0) : ''
    const dev = options.devLogin ? renderDevForm(sso.length === 0 && !options.passwordLogin) : ''
    content = (buttons !== '' ? '<div class="methods">' + buttons + '</div>' : '') + passwordForm + dev
  }
  const none = sso.length === 0 && !options.passwordLogin && !options.devLogin
    ? '<p class="empty">' + t('暂未配置登录方式，请联系 IT 管理员', 'No sign-in method configured. Contact your IT administrator.') + '</p>'
    : ''
  const forConsole = options.audience === 'console'
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const heading = forConsole
    ? t('登录管理控制台', 'Sign in to console')
    : options.audience === 'device'
      ? t('授权命令行登录 ' + orgName, 'Authorize CLI sign-in to ' + orgName)
      : options.audience === 'web_app'
        ? t('登录 ' + orgName + ' 云端工作区', 'Sign in to ' + orgName + ' cloud workspace')
        : t('登录 ' + orgName, 'Sign in to ' + orgName)
  const lead = forConsole
    ? orgName
    : options.audience === 'device'
      ? t('验证身份后，终端设备将获得当前企业账号的访问授权', 'After signing in, your terminal device will be authorized with your company account')
      : options.audience === 'web_app'
        ? t('使用企业账号登录，进入专属云端工作区', 'Sign in with your company account to open your cloud workspace')
        : t('使用企业账号登录，自动应用组织配置', 'Sign in with your company account to apply organisation settings')
  const back = forConsole
    ? '<div class="back-row"><a class="back-link" href="/console/">' + escapeHtml(t('← 返回控制台登录', '← Back to console sign-in')) + '</a></div>'
    : ''
  return page(options.lang, heading,
    '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + escapeHtml(lead) + '</p>'
    + errorBox
    + content + none + back,
    options.host,
    options.branding !== undefined ? { branding: options.branding } : undefined)
}

export interface ChangePasswordPageOptions {
  flowId: string
  email: string
  branding?: EnterpriseBranding
  lang: PageLanguage
  host: string
  errorMessage?: string
}

export function changePasswordPage(options: ChangePasswordPageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const heading = t('修改初始密码', 'Change initial password')
  const safeEmail = escapeHtmlEmailSafe(options.email)
  const leadHtml = zh
    ? '首次使用密码登录须设置新密码（' + safeEmail + '）'
    : 'Set a new password before continuing (' + safeEmail + ')'
  const errorBox = options.errorMessage ? '<div class="alert-error" role="alert">' + escapeHtml(options.errorMessage) + '</div>' : ''
  const form = '<form class="form-block" method="post" action="/v1/auth/password/change">'
    + '<input type="hidden" name="flow" value="' + escapeHtml(options.flowId) + '">'
    + '<div class="field"><label for="change-new-password">' + t('新密码', 'New password') + '</label>'
    + '<input id="change-new-password" name="new_password" type="password" required minlength="8" maxlength="128" placeholder="' + t('至少 8 位，含字母和数字', '8+ chars, letters & numbers') + '" autocomplete="new-password"></div>'
    + '<div class="field"><label for="change-confirm-password">' + t('确认新密码', 'Confirm new password') + '</label>'
    + '<input id="change-confirm-password" name="confirm_password" type="password" required minlength="8" maxlength="128" placeholder="' + t('再次输入新密码', 'Re-enter new password') + '" autocomplete="new-password"></div>'
    + '<p class="help">' + t('密码需 8–128 位，且同时包含英文字母与数字。', 'Password must be 8–128 characters and contain both letters and numbers.') + '</p>'
    + '<button type="submit">' + t('保存并继续登录', 'Save and continue') + '</button></form>'
  return page(options.lang, heading,
    '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + leadHtml + '</p>'
    + errorBox + form,
    options.host,
    options.branding !== undefined ? { branding: options.branding } : undefined)
}

export interface MessageAction {
  label: string
  href: string
  primary?: boolean
}

/** A short notice when a browser step cannot go on. */
export function messagePage(lang: PageLanguage, title: string, message: string, host = '', actions: readonly MessageAction[] = []): string {
  const buttons = actions.length === 0 ? '' : '<div class="actions">' + actions.map(action =>
    '<a class="button' + (action.primary ? '' : ' secondary') + '" href="' + escapeHtml(action.href) + '">' + escapeHtml(action.label) + '</a>').join('') + '</div>'
  return page(lang, title,
    '<div class="identity"><span class="tile tile-alert">' + ALERT + '</span></div>'
    + '<h1>' + escapeHtml(title) + '</h1><p class="lead">' + escapeHtml(message) + '</p>' + buttons,
    host)
}

export const DOWNLOAD_PORTAL_SCRIPT = `(function () {
  function fallbackCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    document.body.removeChild(area);
    return ok;
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }
  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    var btn = target.closest('[data-copy]');
    if (!btn) return;
    var text = btn.getAttribute('data-copy') || '';
    if (!text) return;
    copyText(text).then(function (ok) {
      if (!ok) return;
      var original = btn.getAttribute('data-original-label') || btn.textContent || '';
      if (!btn.getAttribute('data-original-label')) btn.setAttribute('data-original-label', original);
      btn.textContent = btn.getAttribute('data-copied-label') || 'Copied';
      var prev = Number(btn.getAttribute('data-reset-timer') || '0');
      if (prev) window.clearTimeout(prev);
      var timer = window.setTimeout(function () {
        btn.textContent = original;
        btn.removeAttribute('data-reset-timer');
      }, 2000);
      btn.setAttribute('data-reset-timer', String(timer));
    });
  });
})();
`

export interface VisitorPlatform {
  os: 'windows' | 'macos' | 'linux' | 'unknown'
  arch?: 'arm64' | 'x64'
}

function headerText(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value
  return (first ?? '').trim().replace(/^"|"$/g, '').toLowerCase()
}

export function detectVisitorPlatform(headers: Record<string, string | string[] | undefined>): VisitorPlatform {
  const chPlatform = headerText(headers['sec-ch-ua-platform'])
  const chArch = headerText(headers['sec-ch-ua-arch'])
  const ua = headerText(headers['user-agent'])
  const isIosMobile = chPlatform === 'ios' || /\b(?:iphone|ipad|ipod)\b/.test(ua)
  let os: VisitorPlatform['os'] = 'unknown'
  if (isIosMobile) os = 'unknown'
  else if (chPlatform.includes('windows') || ua.includes('windows')) os = 'windows'
  else if (chPlatform.includes('macos') || ua.includes('macintosh') || ua.includes('mac os x')) os = 'macos'
  else if (chPlatform.includes('linux') && !ua.includes('android')) os = 'linux'
  else if (ua.includes('linux') && !ua.includes('android')) os = 'linux'

  let arch: VisitorPlatform['arch']
  if (chArch.includes('arm') || ua.includes('arm64') || ua.includes('aarch64') || ua.includes('win64; arm')) {
    arch = 'arm64'
  } else if (chArch.includes('x86') || chArch.includes('amd64') || ua.includes('x86_64') || ua.includes('win64') || ua.includes('x64') || ua.includes('amd64')) {
    arch = 'x64'
  }
  return arch !== undefined ? { os, arch } : { os }
}

const PORTAL_PLATFORM_META: Record<ClientUpdatePlatform, { zh: string; en: string; format: string; os: 'windows' | 'macos' | 'linux' }> = {
  'mac-arm64': { zh: 'macOS Apple Silicon', en: 'macOS Apple Silicon', format: '.dmg', os: 'macos' },
  'mac-x64': { zh: 'macOS Intel', en: 'macOS Intel', format: '.dmg', os: 'macos' },
  'win-x64': { zh: 'Windows x64', en: 'Windows x64', format: '.exe', os: 'windows' },
  'win-arm64': { zh: 'Windows ARM64', en: 'Windows ARM64', format: '.exe', os: 'windows' },
  'linux-deb-x64': { zh: 'Linux Debian/Ubuntu x64', en: 'Linux Debian/Ubuntu x64', format: '.deb', os: 'linux' },
  'linux-deb-arm64': { zh: 'Linux Debian/Ubuntu ARM64', en: 'Linux Debian/Ubuntu ARM64', format: '.deb', os: 'linux' },
  'linux-x64': { zh: 'Linux x64', en: 'Linux x64', format: '.AppImage', os: 'linux' },
  'linux-arm64': { zh: 'Linux ARM64', en: 'Linux ARM64', format: '.AppImage', os: 'linux' },
}

export interface DownloadPortalAsset {
  platform: ClientUpdatePlatform
  filename: string
  sha256: string
  sizeBytes: number
  downloadUrl: string
}

export interface DownloadPortalRelease {
  version: string
  publishedAt: number | null
  assets: DownloadPortalAsset[]
}

export interface DownloadPortalPageOptions {
  organization: string
  branding?: EnterpriseBranding
  lang: PageLanguage
  host: string
  serverOrigin: string
  release?: DownloadPortalRelease
  visitor: VisitorPlatform
  showJoinAddress: boolean
  joinAddress?: string
  webWorkspaceUrl?: string
}

function formatPortalMb(bytes: number): string {
  return (Math.max(0, bytes) / 1024 / 1024).toFixed(1) + ' MB'
}

function pickRecommendedAssets(assets: readonly DownloadPortalAsset[], visitor: VisitorPlatform): DownloadPortalAsset[] {
  if (visitor.os === 'unknown') return []
  const byPlatform = new Map(assets.map(item => [item.platform, item]))
  const pick = (keys: readonly ClientUpdatePlatform[]): DownloadPortalAsset[] =>
    keys.map(key => byPlatform.get(key)).filter((item): item is DownloadPortalAsset => item !== undefined)
  if (visitor.os === 'windows') {
    if (visitor.arch === 'arm64') {
      const arm = pick(['win-arm64'])
      if (arm.length > 0) return arm
    }
    const x64 = pick(['win-x64'])
    return x64.length > 0 ? x64 : pick(['win-arm64'])
  }
  if (visitor.os === 'macos') {
    return pick(['mac-arm64', 'mac-x64'])
  }
  if (visitor.arch === 'arm64') {
    const arm = pick(['linux-deb-arm64', 'linux-arm64'])
    if (arm.length > 0) return arm
  }
  const x64 = pick(['linux-deb-x64', 'linux-x64'])
  return x64.length > 0 ? x64 : pick(['linux-deb-arm64', 'linux-arm64'])
}

function renderStageBrandMark(branding?: EnterpriseBranding): string {
  const safeLogo = branding?.logoSvg ? logoToSafeImageUrl(branding.logoSvg) : null
  if (safeLogo !== null) {
    return '<span class="brand-tile" aria-hidden="true"><img src="' + escapeHtml(safeLogo) + '" alt=""></span>'
  }
  return '<span class="brand-tile" aria-hidden="true"><svg viewBox="0 0 50 50">' + BRAND_MARK_SVG_INNER + '</svg></span>'
}

function isPlainIntranetHttp(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

export function downloadPortalPage(options: DownloadPortalPageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const appName = options.branding?.appName?.trim() || 'DSMatrix'
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const heading = t('下载 ' + appName, 'Download ' + appName)
  const release = options.release
  const assets = release?.assets ?? []
  const hostLabel = options.host !== '' ? options.host : 'DSMatrix'

  const pubDateText = release?.publishedAt
    ? new Date(release.publishedAt).toISOString().slice(0, 10)
    : undefined

  const brandMark = renderStageBrandMark(options.branding)
  const pillars = [
    [PILLAR_LAYERS, t('场景包与能力分发', 'Profiles & distribution'), t('统一配置模型、插件、Skill 与 MCP 工具', 'Centralized models, plugins, skills, and MCP tools')],
    [PILLAR_FOLDER, t('企业知识库协同', 'Enterprise knowledge'), t('目录级权限管理、安全预览与客户端自动同步', 'Folder-level permissions, safe preview, and auto-sync')],
    [PILLAR_SHIELD, t('安全防护与审计', 'Security & audit'), t('云端密钥托管、工具权限防护与安全审计', 'Cloud key custody, tool permissions, and security audit')],
  ].map(([iconSvg, title, desc]) =>
    '<li class="login-pillar">'
    + '<span class="login-pillar-icon">' + iconSvg + '</span>'
    + '<div class="login-pillar-text">'
    + '<div class="login-pillar-title">' + escapeHtml(title ?? '') + '</div>'
    + '<div class="login-pillar-desc">' + escapeHtml(desc ?? '') + '</div>'
    + '</div></li>').join('')

  const stage = '<aside class="login-stage">'
    + '<div class="login-brand">'
    + brandMark
    + '<span class="login-brand-name">' + escapeHtml(appName) + '</span>'
    + '<span class="login-brand-pill">' + escapeHtml(t('客户端下载', 'Download')) + '</span>'
    + '</div>'
    + '<div class="login-stage-body">'
    + '<div class="login-stage-title">' + escapeHtml(orgName) + '</div>'
    + '<p class="login-stage-desc">' + escapeHtml(t('企业级 AI 智能体与私有化管理平台', 'Enterprise AI agent workspace & self-hosted platform')) + '</p>'
    + '<ul class="login-pillars">' + pillars + '</ul>'
    + '</div>'
    + '<div class="login-stage-foot">'
    + '<span class="login-stage-foot-host">' + LOCK + '<span>' + escapeHtml(hostLabel) + '</span></span>'
    + '<span>' + escapeHtml(t('© 2026 DSMatrix 版权所有 · DSMatrix License', 'Copyright © 2026 DSMatrix · DSMatrix License')) + '</span>'
    + '</div>'
    + '</aside>'

  const langSwitch = '<nav class="lang-switch" aria-label="' + escapeHtml(t('语言', 'Language')) + '">'
    + '<a href="/download?lang=zh"' + (zh ? ' class="active" aria-current="true"' : '') + '>中文</a>'
    + '<a href="/download?lang=en"' + (!zh ? ' class="active" aria-current="true"' : '') + '>EN</a>'
    + '</nav>'

  const statusRow = release && assets.length > 0
    ? '<div class="login-status-row">'
      + '<span class="portal-pill">v' + escapeHtml(release.version) + '</span>'
      + (pubDateText ? '<span>' + escapeHtml(t('发布于 ' + pubDateText, 'Released ' + pubDateText)) + '</span>' : '')
      + '</div>'
    : ''

  const webSection = options.webWorkspaceUrl
    ? '<section class="portal-section">'
      + '<div class="portal-section-title">' + escapeHtml(t('云端工作区', 'Cloud workspace')) + '</div>'
      + '<div class="portal-rec">'
      + '<p class="portal-rec-note">' + escapeHtml(t('无需安装客户端，在浏览器中使用企业账号直接打开个人专属云端工作区', 'Open your personal cloud workspace directly in the browser using your company account — no desktop installation required')) + '</p>'
      + '<a class="button secondary" href="' + escapeHtml(options.webWorkspaceUrl) + '">'
      + escapeHtml(t('打开云端工作区', 'Open cloud workspace'))
      + '</a>'
      + '</div>'
      + '</section>'
    : ''

  let panelBody: string
  if (!release || assets.length === 0) {
    panelBody = '<div class="login-note">'
      + escapeHtml(t('暂无可下载的安装包，请联系 IT 管理员', 'No installers are currently published. Contact your IT administrator.'))
      + '</div>'
      + webSection
  } else {
    const recommended = pickRecommendedAssets(assets, options.visitor)
    let recSection = ''
    if (recommended.length > 0) {
      const bothMac = options.visitor.os === 'macos' && recommended.length > 1
      const recButtons = recommended.map((asset, index) => {
        const meta = PORTAL_PLATFORM_META[asset.platform]
        const baseLabel = zh ? meta.zh : meta.en
        const tag = bothMac && asset.platform === 'mac-arm64'
          ? t('（M 系列，推荐）', ' (M-series, Recommended)')
          : ''
        const secondary = bothMac && index > 0 ? ' secondary' : ''
        return '<a class="button' + secondary + '" data-os-logo="' + meta.os + '" href="' + escapeHtml(asset.downloadUrl) + '">'
          + osLogoSvg(meta.os)
          + '<span class="button-label">' + escapeHtml(t('下载 ' + baseLabel + tag, 'Download ' + baseLabel + tag)) + '</span>'
          + '<span class="button-sub">' + escapeHtml(formatPortalMb(asset.sizeBytes)) + '</span>'
          + '</a>'
      }).join('')
      const recNote = bothMac
        ? '<p class="portal-rec-note">' + escapeHtml(t('检测到 macOS，请按芯片类型选择（Apple 菜单 → 关于本机 查看）', 'macOS detected. Choose the build matching your Mac chip (Apple menu → About This Mac).')) + '</p>'
        : ''
      recSection = '<div class="portal-rec">' + recNote + recButtons + '</div>'
    } else if (options.visitor.os !== 'unknown') {
      recSection = '<div class="login-note">'
        + escapeHtml(t('暂未提供当前系统的安装包，请从下方选择其他版本或联系 IT 管理员', 'No installer is available for your detected OS. Choose another platform below or contact your IT administrator.'))
        + '</div>'
    }

    const listItems = assets.map((asset) => {
      const meta = PORTAL_PLATFORM_META[asset.platform]
      const label = zh ? meta.zh : meta.en
      return '<div class="portal-item">'
        + '<div class="portal-item-row">'
        + '<span class="portal-os-tile" data-os-logo="' + meta.os + '">' + osLogoSvg(meta.os) + '</span>'
        + '<div class="portal-item-info">'
        + '<div class="portal-item-name">' + escapeHtml(label) + '</div>'
        + '<div class="portal-item-meta">' + escapeHtml(meta.format + ' · ' + formatPortalMb(asset.sizeBytes)) + '</div>'
        + '</div>'
        + '<a class="button secondary compact" href="' + escapeHtml(asset.downloadUrl) + '">' + escapeHtml(t('下载', 'Download')) + '</a>'
        + '</div>'
        + '<details class="portal-details">'
        + '<summary>' + escapeHtml(t('文件名与 SHA-256 校验值', 'Filename & SHA-256 checksum')) + '</summary>'
        + '<div class="portal-kv">'
        + '<div>' + escapeHtml(asset.filename) + '</div>'
        + '<div class="portal-code-row">'
        + '<code class="portal-code">' + escapeHtml(asset.sha256) + '</code>'
        + '<button type="button" class="secondary compact" data-copy="' + escapeHtml(asset.sha256) + '" data-copied-label="' + escapeHtml(t('已复制', 'Copied')) + '">' + escapeHtml(t('复制', 'Copy')) + '</button>'
        + '</div>'
        + '</div>'
        + '</details>'
        + '</div>'
    }).join('')

    const allSection = '<section class="portal-section">'
      + '<div class="portal-section-title">' + escapeHtml(t('全部可用平台', 'All available platforms')) + '</div>'
      + '<div class="portal-list">' + listItems + '</div>'
      + '</section>'

    const httpHint = isPlainIntranetHttp(options.serverOrigin)
      ? '<p class="portal-warn">' + escapeHtml(t('当前通过内网 HTTP 访问，建议通过企业 IM 或邮件核对校验码', 'Loaded over intranet HTTP. Verify the check code via company IM or email if needed.')) + '</p>'
      : ''

    const joinSection = options.showJoinAddress && options.joinAddress
      ? '<section class="portal-section">'
        + '<div class="portal-section-title">' + escapeHtml(t('首次安装后接入组织（覆盖升级无需重新加入）', 'Connect after first install (upgrades keep existing sign-in)')) + '</div>'
        + '<ol class="portal-steps">'
        + '<li>' + escapeHtml(t('安装并打开 ' + appName, 'Install and open ' + appName)) + '</li>'
        + '<li>' + escapeHtml(t('在欢迎页点击「加入组织」，粘贴下方加入地址并使用公司账号登录', 'Click Join Organisation on the welcome screen, paste the address below, and sign in')) + '</li>'
        + '</ol>'
        + '<div class="portal-code-row">'
        + '<code class="portal-code">' + escapeHtml(options.joinAddress) + '</code>'
        + '<button type="button" class="secondary compact" data-copy="' + escapeHtml(options.joinAddress) + '" data-copied-label="' + escapeHtml(t('已复制', 'Copied')) + '">' + escapeHtml(t('复制', 'Copy')) + '</button>'
        + '</div>'
        + httpHint
        + '</section>'
      : ''

    panelBody = recSection + webSection + allSection + joinSection
  }

  const subline = release && assets.length > 0
    ? t('无需登录，直接下载当前组织发布的客户端安装包', 'Download the organisation’s published desktop installer directly')
    : orgName

  const faviconLink = renderFaviconLink(options.branding)

  return '<!doctype html><html lang="' + (zh ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="light dark"><title>' + escapeHtml(heading) + '</title>' + faviconLink + '<link rel="stylesheet" href="/download/portal.css"></head><body>'
    + '<main class="login">'
    + stage
    + '<section class="login-main">'
    + '<div class="login-topbar">'
    + '<div class="login-mobile-brand">' + brandMark + '<span class="login-mobile-brand-name">' + escapeHtml(orgName) + '</span></div>'
    + langSwitch
    + '</div>'
    + '<div class="login-panel">'
    + '<div class="login-header">'
    + statusRow
    + '<h1>' + escapeHtml(heading) + '</h1>'
    + '<p class="login-sub">' + escapeHtml(subline) + '</p>'
    + '</div>'
    + panelBody
    + '</div>'
    + '</section>'
    + '</main>'
    + '<script src="/download/portal.js" defer></script>'
    + '</body></html>'
}

export interface DeviceVerifyPageOptions {
  organization: string
  branding?: EnterpriseBranding
  userCode?: string
  lang: PageLanguage
  host: string
  errorMessage?: string
}

export function deviceVerifyPage(options: DeviceVerifyPageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const heading = t('设备授权登录', 'Authorize device sign-in')
  const lead = t('输入终端显示的 8 位授权码，继续完成 ' + orgName + ' 身份验证', 'Enter the 8-character code displayed in your terminal to sign in to ' + orgName)
  const errorBox = options.errorMessage ? '<div id="device-code-error" class="alert-error" role="alert">' + escapeHtml(options.errorMessage) + '</div>' : ''
  const invalidAttrs = options.errorMessage ? ' aria-invalid="true" aria-describedby="device-code-error"' : ''
  const form = '<form class="form-block" method="post" action="/v1/auth/device">'
    + '<div class="field"><label for="device-user-code">' + t('授权码', 'Verification code') + '</label>'
    + '<input id="device-user-code" name="user_code" type="text" required maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false"' + invalidAttrs + ' value="' + escapeHtml(options.userCode ?? '') + '" placeholder="ABCD-EFGH"></div>'
    + '<button type="submit">' + t('验证并继续', 'Verify and continue') + '</button>'
    + '</form>'
  return page(options.lang, heading,
    '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + escapeHtml(lead) + '</p>'
    + errorBox + form,
    options.host,
    options.branding !== undefined ? { branding: options.branding } : undefined)
}

export interface DeviceConfirmPageOptions {
  organization: string
  branding?: EnterpriseBranding
  userCode: string
  userLabel: string
  flowId: string
  lang: PageLanguage
  host: string
}

export function deviceConfirmPage(options: DeviceConfirmPageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const heading = t('确认授权命令行设备', 'Confirm device authorization')
  const safeUserLabel = escapeHtmlEmailSafe(options.userLabel)
  const safeOrgName = escapeHtml(orgName)
  const leadHtml = zh
    ? '你正在以 ' + safeUserLabel + ' 的身份授权终端登录 ' + safeOrgName + '，请核对授权码后决定'
    : 'You are authorizing a terminal device to sign in to ' + safeOrgName + ' as ' + safeUserLabel + '.'
  const form = '<div class="device-code">' + escapeHtml(options.userCode) + '</div>'
    + '<form class="form-block" method="post" action="/v1/auth/device/decision">'
    + '<input type="hidden" name="flow" value="' + escapeHtml(options.flowId) + '">'
    + '<button type="submit" name="decision" value="approve">' + t('批准授权', 'Approve device') + '</button>'
    + '<button type="submit" name="decision" value="deny" class="secondary">' + t('拒绝', 'Deny') + '</button>'
    + '</form>'
  return page(options.lang, heading,
    '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + leadHtml + '</p>'
    + form,
    options.host,
    options.branding !== undefined ? { branding: options.branding } : undefined)
}

export const WORKSPACE_WAKE_CSS = STYLE
  + '.wake-progress{margin-top:20px;display:flex;align-items:center;justify-content:center;gap:10px;padding:12px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);flex-wrap:wrap}'
  + '.wake-elapsed{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}'
  + '.wake-spinner{width:14px;height:14px;border-radius:50%;corner-shape:round;border:2px solid var(--dsw-alias-border-l3);border-top-color:var(--dsw-alias-label-primary);flex:none;animation:wake-spin .75s linear infinite}'
  + '@keyframes wake-spin{to{transform:rotate(360deg)}}'
  + '.wake-error{margin-top:16px;display:none}'
  + '.wake-error.is-visible{display:block}'
  + '.wake-slow-hint{margin-top:12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);text-align:center;display:none}'
  + '.wake-slow-hint.is-visible{display:block}'

export const WORKSPACE_WAKE_POLL_SCRIPT = `(function () {
  var root = document.querySelector('[data-workspace-id]');
  if (!root) return;
  var workspaceId = root.getAttribute('data-workspace-id') || '';
  var progressEl = document.getElementById('wake-progress');
  var statusEl = document.getElementById('wake-status');
  var elapsedEl = document.getElementById('wake-elapsed');
  var slowHintEl = document.getElementById('wake-slow-hint');
  var errorEl = document.getElementById('wake-error');
  var actionsEl = document.getElementById('wake-actions');
  var retryBtn = document.getElementById('wake-retry');
  if (!workspaceId) return;
  var stopped = false;
  var startedMs = Date.now();
  var elapsedTpl = root.getAttribute('data-elapsed-tpl') || '{sec}s';
  function updateElapsed() {
    if (stopped) return;
    var sec = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
    if (elapsedEl) elapsedEl.textContent = elapsedTpl.replace('{sec}', String(sec));
    if (sec >= 90) {
      if (slowHintEl) slowHintEl.classList.add('is-visible');
      if (actionsEl) actionsEl.hidden = false;
    }
  }
  var elapsedTimer = window.setInterval(updateElapsed, 1000);
  updateElapsed();
  function showError(msg) {
    stopped = true;
    window.clearInterval(elapsedTimer);
    if (progressEl) progressEl.hidden = true;
    if (slowHintEl) slowHintEl.classList.remove('is-visible');
    if (errorEl) {
      errorEl.textContent = msg;
      errorEl.classList.add('is-visible');
    }
    if (actionsEl) actionsEl.hidden = false;
  }
  function resolveErrorText(data) {
    var code = data && typeof data.error === 'string' ? data.error : '';
    if (code === 'workspace_capacity_exceeded') return root.getAttribute('data-err-capacity') || root.getAttribute('data-error-text') || 'Workspace startup failed';
    if (code === 'workspace_tier_quota_exceeded') return root.getAttribute('data-err-tier-quota') || root.getAttribute('data-error-text') || 'Workspace startup failed';
    return root.getAttribute('data-error-text') || 'Workspace startup failed';
  }
  function poll() {
    if (stopped) return;
    fetch('/v1/web/workspaces/' + encodeURIComponent(workspaceId) + '/status', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) {
        if (res.status === 401) {
          stopped = true;
          window.clearInterval(elapsedTimer);
          window.location.href = '/v1/auth/web-login?returnTo=' + encodeURIComponent(window.location.pathname + window.location.search);
          return null;
        }
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (errData) {
            showError(resolveErrorText(errData));
            return null;
          });
        }
        return res.json();
      })
      .then(function (data) {
        if (!data || stopped) return;
        if (data.ready === true && data.status === 'running') {
          stopped = true;
          window.clearInterval(elapsedTimer);
          window.location.reload();
          return;
        }
        if (data.status === 'error' || (typeof data.error === 'string' && data.error !== '')) {
          showError(resolveErrorText(data));
          return;
        }
        if (statusEl && data.status) {
          var label = data.pendingWorkspaceKind === 'virtual_desktop'
            ? (root.getAttribute('data-escalating-text') || root.getAttribute('data-starting-text') || 'Upgrading to virtual desktop...')
            : data.status === 'starting'
              ? (root.getAttribute('data-starting-text') || 'Starting...')
              : (root.getAttribute('data-sleeping-text') || 'Waking...');
          statusEl.textContent = label;
        }
        window.setTimeout(poll, 1500);
      })
      .catch(function () {
        if (!stopped) window.setTimeout(poll, 2500);
      });
  }
  if (retryBtn) {
    retryBtn.addEventListener('click', function () {
      window.location.reload();
    });
  }
  window.setTimeout(poll, 1000);
})();
`

export interface WorkspaceWakePageOptions {
  workspaceId: string
  organization: string
  branding?: EnterpriseBranding
  lang: PageLanguage
  host: string
  escalatingTo?: 'web' | 'virtual_desktop' | null
}

export function workspaceWakePage(options: WorkspaceWakePageOptions): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const isEscalating = options.escalatingTo === 'virtual_desktop'
  const heading = isEscalating
    ? t('正在升级至云端虚拟桌面', 'Upgrading to cloud virtual desktop')
    : t('正在打开云端工作区', 'Opening your cloud workspace')
  const lead = isEscalating
    ? t('环境升级完成后将自动恢复当前会话', 'Your session will resume automatically once the upgrade is ready')
    : t('正在为你在 ' + orgName + ' 启动专属工作环境，就绪后自动进入', 'Starting your isolated workspace in ' + orgName + '. You will be redirected automatically.')
  const escalatingText = t('环境升级中，请稍候…', 'Upgrading environment, please wait…')
  const startingText = isEscalating ? escalatingText : t('正在启动工作环境，请稍候…', 'Starting your workspace, please wait…')
  const sleepingText = t('正在唤醒云端工作区…', 'Waking your cloud workspace…')
  const elapsedTpl = t('已等待 {sec} 秒', 'Waiting {sec}s')
  const slowHintText = t('启动耗时较长，系统仍在后台准备中；你也可以刷新重试或联系管理员确认服务状态。', 'Startup is taking longer than usual. You can keep waiting, reload to retry, or contact your administrator.')
  const errorText = t('云端工作区启动失败，请点击重试或联系管理员', 'Could not start your cloud workspace. Try again or contact your administrator.')
  const errCapacityText = t('当前组织活跃云端工作区数量已达上限，请稍后重试或联系管理员。', 'Active cloud workspaces have reached the organisation capacity limit. Try again later or contact your administrator.')
  const errTierQuotaText = t('当前云端虚拟桌面并发数已达上限，请稍后重试或联系管理员。', 'Cloud virtual desktop concurrency has reached the limit. Try again later or contact your administrator.')
  const retryText = t('重新加载', 'Reload')
  const downloadText = t('前往客户端下载', 'Download desktop client')
  return '<!doctype html><html lang="' + (zh ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="light dark"><title>' + escapeHtml(heading) + '</title>' + renderFaviconLink(options.branding)
    + '<link rel="stylesheet" href="/v1/web/wake.css"></head><body>'
    + '<main data-workspace-id="' + escapeHtml(options.workspaceId) + '" data-starting-text="' + escapeHtml(startingText) + '" data-escalating-text="' + escapeHtml(escalatingText) + '" data-sleeping-text="' + escapeHtml(sleepingText) + '" data-elapsed-tpl="' + escapeHtml(elapsedTpl) + '" data-error-text="' + escapeHtml(errorText) + '" data-err-capacity="' + escapeHtml(errCapacityText) + '" data-err-tier-quota="' + escapeHtml(errTierQuotaText) + '">'
    + '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + escapeHtml(lead) + '</p>'
    + '<div id="wake-progress" class="wake-progress" role="status" aria-live="polite"><span class="wake-spinner" aria-hidden="true"></span><span id="wake-status">' + escapeHtml(startingText) + '</span><span id="wake-elapsed" class="wake-elapsed"></span></div>'
    + '<div id="wake-slow-hint" class="wake-slow-hint" role="status">' + escapeHtml(slowHintText) + '</div>'
    + '<div id="wake-error" class="alert-error wake-error" role="alert"></div>'
    + '<div id="wake-actions" class="actions" hidden><button id="wake-retry" type="button">' + escapeHtml(retryText) + '</button><a class="button secondary" href="/download">' + escapeHtml(downloadText) + '</a></div>'
    + '</main>'
    + '<footer>' + LOCK + '<span>' + escapeHtml(options.host !== '' ? options.host : 'DSMatrix') + '</span></footer>'
    + '<script src="/v1/web/wake-poll.js" defer></script>'
    + '</body></html>'
}

export function workspaceForbiddenPage(options: {
  organization: string
  branding?: EnterpriseBranding
  lang: PageLanguage
  host: string
}): string {
  const zh = options.lang === 'zh'
  const t = (chinese: string, english: string): string => zh ? chinese : english
  const orgName = zh && options.organization === 'My Organisation' ? '我的组织' : options.organization
  const heading = t('暂未开通云端工作区', 'Cloud workspace is not available')
  const lead = t(
    orgName + ' 当前未向你的账号开放云端工作区。请使用桌面客户端继续工作，或联系管理员开通权限。',
    'Cloud workspaces are not enabled for your account in ' + orgName + '. Use the desktop client or contact your administrator to request access.',
  )
  const downloadLabel = t('前往下载桌面客户端', 'Download desktop client')
  return '<!doctype html><html lang="' + (zh ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="light dark"><title>' + escapeHtml(heading) + '</title>' + renderFaviconLink(options.branding)
    + '<link rel="stylesheet" href="/v1/web/wake.css"></head><body>'
    + '<main>'
    + '<div class="identity">' + renderCardBrandMark(options.branding) + '</div>'
    + '<h1>' + escapeHtml(heading) + '</h1><p class="lead">' + escapeHtml(lead) + '</p>'
    + '<div class="actions"><a class="button secondary" href="/download">' + escapeHtml(downloadLabel) + '</a></div>'
    + '</main>'
    + '<footer>' + LOCK + '<span>' + escapeHtml(options.host !== '' ? options.host : 'DSMatrix') + '</span></footer>'
    + '</body></html>'
}
