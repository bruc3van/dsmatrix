export const MODALS_AND_KB_BROWSER_CSS = `@media (hover: hover) {
  .dsh_wb_toastClose:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_wb_toastClose:active {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_wb_toastClose:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
@keyframes dsh-wb-toast-in {
  from { opacity: 0; transform: translateY(-8px) scale(.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh_wb_toast { animation: none; }
}
.dsh_wb_brandMark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  overflow: hidden;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_brandMarkImg {
  display: block;
  flex: none;
  border-radius: var(--dsw-radius-xs);
  object-fit: cover;
}
.dsh_wb_brandMarkBadge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 500;
  line-height: 1;
}
.dsh_wb_brandName {
  font-size: 14px;
  font-weight: 500;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh_wb_modalBackdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
  background: var(--dsw-alias-bg-mask-1);
}
.dsh_wb_modalBackdrop.is-drawer {
  justify-content: flex-end;
  align-items: stretch;
  padding: 0;
}
.dsh_wb_modalCard {
  max-height: calc(100vh - 48px);
  overflow: hidden;
  width: min(400px, 100%);
  border-radius: var(--dsw-radius-panel);
  border: 0;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent);
  display: flex;
  flex-direction: column;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.dsh_wb_drawerCard {
  width: min(780px, calc(100vw - 32px));
  height: 100dvh;
  max-height: 100dvh;
  border-radius: 0;
  padding-top: var(--dsh-frame-overlay-top, 0px);
}
@media (prefers-reduced-motion: no-preference) {
  .dsh_wb_drawerCard {
    animation: dshWbDrawerIn var(--ds-transition-duration) var(--ds-ease-in-out);
  }
  @keyframes dshWbDrawerIn {
    from { transform: translateX(10px); opacity: 0.85; }
    to { transform: none; opacity: 1; }
  }
}
@media (max-width: 767px) {
  .dsh_wb_modalBackdrop:not(.is-drawer) {
    padding: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  }
  .dsh_wb_drawerCard,
  .dsh_wb_drawerCard.dsh_wb_kb_modal {
    width: 100vw;
  }
}
.dsh_wb_modalCard:focus {
  outline: none;
}
.dsh_wb_modalHeader {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 22px 24px 12px;
}
.dsh_wb_modalBody {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 0 24px 12px;
  scrollbar-gutter: stable;
}
.dsh_wb_modalEyebrow {
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_modalCard.is-danger .dsh_wb_modalEyebrow {
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_modalCard.is-warning .dsh_wb_modalEyebrow {
  color: var(--dsw-alias-state-warn-label);
}
.dsh_wb_modalTitle {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_modalTitleIcon {
  flex: none;
}
.dsh_wb_modalTitleIcon.is-warning {
  color: var(--dsw-alias-state-warn-label);
}
.dsh_wb_modalTitleIcon.is-danger {
  color: var(--dsw-alias-state-error-label);
}
.dsh_wb_modalBadge {
  align-self: flex-start;
  max-width: 100%;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-all;
}
.dsh_wb_modalDetail {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh_wb_legacySources {
  display: grid;
  gap: 8px;
}
.dsh_wb_legacySources label {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: transparent;
  cursor: pointer;
  overflow-wrap: anywhere;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_legacySources label:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_legacySources .dsh_wb_legacySource.is-selected {
  background: var(--dsw-alias-bg-module-platform);
  border-color: var(--dsw-alias-border-selected);
}
.dsh_wb_radioInput {
  appearance: none;
  position: relative;
  flex: none;
  width: 16px;
  height: 16px;
  margin: 0;
  border-radius: 50%;
  corner-shape: round;
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
}
.dsh_wb_radioInput:checked {
  background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
}
.dsh_wb_radioInput:checked::after {
  content: "";
  position: absolute;
  inset: 0;
  margin: auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-primary-foreground);
}
.dsh_wb_radioInput:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_radioInput:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
@media (forced-colors: active) {
  .dsh_wb_radioInput {
    appearance: auto;
  }
  .dsh_wb_radioInput:checked::after {
    display: none;
  }
}
.dsh_wb_legacySources .dsh_wb_mono {
  display: block;
  margin-top: 4px;
  white-space: normal;
}
.dsh_wb_modalActions {
  flex-shrink: 0;
  padding: 12px 24px 24px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.dsh_wb_modalActions .dsh_wb_btn {
  height: 36px;
  padding: 0 14px;
  font-size: 14px;
  line-height: 22px;
}
.dsh_wb_kb_wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh_wb_kb_browser {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  min-height: 460px;
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  overflow: hidden;
}
.dsh_wb_kb_sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-right: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_kb_sideHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_kb_sideTitle {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_kb_spaceList {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  max-height: 220px;
  overflow-y: auto;
}
.dsh_wb_kb_spaceItem {
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid transparent;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_kb_spaceItem:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_kb_spaceItem.is-active {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-selected);
}
.dsh_wb_kb_spaceSelect {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 8px 10px 6px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh_wb_kb_spaceSelect:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_kb_spaceFoot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 10px 6px;
}
.dsh_wb_kb_spaceTop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh_wb_kb_spaceName {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_kb_spaceMeta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_statusErr {
  color: var(--dsw-alias-state-error-primary);
  font-weight: 500;
}
.dsh_wb_kb_linkBtn {
  margin-left: auto;
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 11px;
  color: var(--dsw-alias-state-business-primary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_wb_kb_linkBtn:hover:not(:disabled) {
    text-decoration: underline;
  }
}
.dsh_wb_kb_linkBtn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_kb_treeWrap {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  padding: 10px 8px;
}
.dsh_wb_kb_treeTitle {
  padding: 0 6px 6px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_tree {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dsh_wb_kb_treeRow {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px 0 4px;
  border-radius: var(--dsw-radius-sm);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  user-select: none;
}
@media (hover: hover) {
  .dsh_wb_kb_treeRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_kb_treeRow.is-active {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.dsh_wb_kb_treeRow.is-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
@media (hover: hover) {
  .dsh_wb_kb_treeRow.is-disabled:hover {
    background: transparent;
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_wb_kb_treeHint {
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
  flex: none;
}
.dsh_wb_kb_treeRow:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_kb_guides {
  display: inline-flex;
  align-self: stretch;
  flex: none;
}
.dsh_wb_kb_guide {
  width: 14px;
  height: 100%;
  border-right: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_kb_toggle,
.dsh_wb_kb_toggleGap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_toggle {
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_wb_kb_toggle:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_kb_chev {
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_kb_chev.is-open {
  transform: rotate(90deg);
}
.dsh_wb_kb_treeLabel {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_kb_treeCount {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_treeAction {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 22px;
  min-width: 22px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  cursor: pointer;
}
.dsh_wb_kb_treeAction.has-count {
  color: var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
}
@media (hover: hover) {
  .dsh_wb_kb_treeRow .dsh_wb_kb_treeAction:not(.has-count) {
    opacity: 0;
  }
  .dsh_wb_kb_treeRow:hover .dsh_wb_kb_treeAction,
  .dsh_wb_kb_treeRow:focus-within .dsh_wb_kb_treeAction,
  .dsh_wb_kb_treeRow.is-active .dsh_wb_kb_treeAction {
    opacity: 1;
  }
  .dsh_wb_kb_treeAction:hover {
    background: var(--dsw-alias-interactive-bg-active);
    color: var(--dsw-alias-label-primary);
  }
  .dsh_wb_kb_treeAction.has-count:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent);
    color: var(--dsw-alias-state-business-primary);
  }
}
.dsh_wb_kb_treeAction:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
  opacity: 1;
}
.dsh_wb_kb_main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 14px 16px;
  gap: 12px;
}
.dsh_wb_kb_toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh_wb_kb_crumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
}
.dsh_wb_kb_crumbSeg {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh_wb_kb_crumbSep {
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_crumbBtn {
  padding: 2px 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  font: inherit;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_wb_kb_crumbBtn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_kb_crumbCurrent {
  padding: 2px 6px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_kb_search {
  width: 220px;
  max-width: 100%;
  flex: none;
}
.dsh_wb_kb_list {
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  overflow: hidden;
}
.dsh_wb_kb_row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px 6px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_kb_row:last-child {
  border-bottom: 0;
}
@media (hover: hover) {
  .dsh_wb_kb_row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_kb_rowMainBtn {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh_wb_kb_rowMainBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_kb_rowIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_kb_rowMain {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.dsh_wb_kb_rowTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}`
