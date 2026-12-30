export const PANEL_AND_CONTROLS_CSS = `
.dsh_kb_activeChip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  min-width: 0;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_activeChip:hover:not(:disabled) {
    background: color-mix(
      in srgb,
      var(--dsw-alias-state-business-tertiary),
      var(--dsw-alias-state-business-primary) 7%
    );
  }
}
.dsh_kb_activeChip:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh_kb_activeChip:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_activeChipIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}
.dsh_kb_activeChipLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_kb_activeChipCount {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.9;
}
@container (max-width: 460px) {
  .dsh_kb_activeChipLabel {
    display: none;
  }
}

.dsh_kb_sectionCount {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.dsh_kb_sessionSection {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh_kb_panelManageRow {
  margin-top: 2px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_panelManageRow [data-row-part='icon'],
.dsh_kb_panelManageRow [data-row-part='content'] {
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_tooltipAnchor {
  display: inline-flex;
  align-items: center;
}
.dsh_kb_tooltipAnchor.is-flex {
  flex: 1;
  min-width: 0;
  max-width: 100%;
}
.dsh_kb_tooltipAnchor.is-shrink {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}
.dsh_kb_tooltipAnchor.is-shrink > .dsh_kb_panelTitle {
  display: block;
}
.dsh_kb_tooltipAnchor.is-block {
  display: block;
  min-width: 0;
  max-width: 100%;
}
.dsh_kb_tooltipAnchor.is-block > .dsh_kb_treeName,
.dsh_kb_tooltipAnchor.is-block > .dsh_kb_treeSub {
  display: block;
}
.dsh_kb_segmented .dsh_kb_tooltipAnchor {
  display: flex;
  width: 100%;
}
.dsh_kb_segmented .dsh_kb_tooltipAnchor > .dsh_kb_segTab {
  width: 100%;
}
.dsh_kb_tooltip {
  position: fixed;
  z-index: 1100;
  top: var(--kb-tip-top, 0px);
  left: var(--kb-tip-left, 0px);
  padding: 3px 7px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-tooltip-bg);
  color: var(--dsw-alias-tooltip-label);
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: var(--dsw-elevation-prominent);
}
.dsh_kb_tooltip.is-measuring {
  visibility: hidden;
}

.dsh_kb_tabTitle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh_kb_tabTitleIcon {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-secondary);
}

.dsh_kb_modalBackdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
  background: var(--dsw-alias-bg-mask-1);
  animation: dshKbFadeIn var(--ds-transition-duration) var(--ds-ease-in-out);
}
.dsh_kb_modalCard {
  box-sizing: border-box;
  width: min(720px, 100%);
  max-height: min(720px, calc(100vh - 48px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 0;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  animation: dshKbModalIn var(--ds-transition-duration) var(--ds-ease-in-out);
}
.dsh_kb_modalCard * {
  box-sizing: border-box;
}
.dsh_kb_modalCard:focus {
  outline: none;
}
@keyframes dshKbFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes dshKbModalIn {
  from { opacity: 0; transform: translateY(6px) scale(0.99); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes dshKbPulse {
  0%, 100% { opacity: 0.65; }
  50% { opacity: 1; }
}
@keyframes dshKbSpin {
  to { transform: rotate(360deg); }
}
.dsh_kb_spin {
  animation: dshKbSpin 0.9s linear infinite;
}
@media (prefers-reduced-motion: reduce) {
  .dsh_kb_modalBackdrop,
  .dsh_kb_modalCard,
  .dsh_kb_skelBar,
  .dsh_kb_treeChevron,
  .dsh_kb_spin {
    animation: none;
    transition: none;
  }
}

.dsh_kb_modalHeader {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 22px 24px 12px;
}
.dsh_kb_modalTitleWrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh_kb_modalTitle {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_modalSubtitle {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_iconClose {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_iconClose:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_iconClose:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_kb_iconClose:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_iconClose:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsh_kb_modalControls {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 24px 12px;
}
.dsh_kb_scopeBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_kb_segmented {
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh_kb_segTab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.dsh_kb_segTab[aria-selected='true'] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-soft);
}
@media (hover: hover) {
  .dsh_kb_segTab:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_segTab:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dsh_kb_segTab:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_segCount {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.dsh_kb_segTab[aria-selected='true'] .dsh_kb_segCount {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_clearBtn {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_clearBtn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_clearBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_clearBtn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsh_kb_searchWrap {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
}
.dsh_kb_searchIcon {
  position: absolute;
  left: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
}
.dsh_kb_searchInput {
  width: 100%;
  height: 34px;
  padding: 0 32px;
  border: 0.5px solid var(--dsw-alias-border-control, color-mix(in srgb, var(--dsw-alias-label-primary) 47%, var(--dsw-alias-bg-layer-1)));
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  outline: none;
  box-sizing: border-box;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_kb_searchInput::placeholder {
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_searchInput:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_searchInput:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
}
@media (pointer: coarse) {
  .dsh_kb_searchInput {
    font-size: 16px;
  }
}
.dsh_kb_searchClear {
  position: absolute;
  right: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_searchClear:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_kb_searchClear:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_inlineError {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0 24px 10px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary));
  font-size: 12px;
  line-height: 18px;
}
.dsh_kb_inlineErrorText {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh_kb_retryBtn {
  flex: 0 0 auto;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent);
  background: transparent;
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary));
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_retryBtn:hover {
    background: var(--dsw-alias-interactive-bg-hover-danger);
  }
}
.dsh_kb_retryBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_treeScroll {
  flex: 1 1 auto;
  min-height: 200px;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 6px 16px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  scrollbar-gutter: stable;
}
.dsh_kb_treeList {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh_kb_treeRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding: 4px 10px 4px calc(10px + var(--kb-depth, 0) * 20px);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.dsh_kb_treeRow.is-space {
  min-height: 36px;
  margin-top: 4px;
}
.dsh_kb_treeRow.is-space:first-child {
  margin-top: 0;
}
.dsh_kb_treeRow.is-checked {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, transparent);
}
.dsh_kb_treeRow.is-indeterminate {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 4%, transparent);
}
@media (hover: hover) {
  .dsh_kb_treeRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .dsh_kb_treeRow.is-checked:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent);
  }
  .dsh_kb_treeRow.is-indeterminate:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent);
  }
}
.dsh_kb_treeRow.is-file {
  cursor: pointer;
}
.dsh_kb_treeExpand {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_treeExpand:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_treeExpand:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_treeExpandSpacer {
  display: inline-block;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
}
.dsh_kb_treeChevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_kb_treeChevron.is-expanded {
  transform: rotate(90deg);
}

.dsh_kb_checkboxWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  cursor: pointer;
}
.dsh_kb_checkboxInput {
  appearance: none;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  margin: 0;
  border: 0.5px solid var(--dsw-alias-border-control, color-mix(in srgb, var(--dsw-alias-label-primary) 47%, var(--dsw-alias-bg-layer-1)));
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
}
.dsh_kb_checkboxInput:checked,
.dsh_kb_checkboxInput:indeterminate {
  border-color: var(--dsw-alias-button-primary-fill);
  background: var(--dsw-alias-button-primary-fill);
}
.dsh_kb_checkboxInput:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh_kb_checkboxMark {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-primary-foreground);
  pointer-events: none;
  visibility: hidden;
}
.dsh_kb_checkboxInput:checked:not(:indeterminate) + .dsh_kb_checkboxMark {
  visibility: visible;
}`
