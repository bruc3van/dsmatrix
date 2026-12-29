const STYLE_ID = 'dsmatrix-knowledge-styles'

const CSS = `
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
}
.dsh_kb_checkboxDash {
  position: absolute;
  inset: 0;
  margin: auto;
  width: 8px;
  height: 2px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-label-primary-foreground);
  pointer-events: none;
  visibility: hidden;
}
.dsh_kb_checkboxInput:indeterminate ~ .dsh_kb_checkboxDash {
  visibility: visible;
}
@media (forced-colors: active) {
  .dsh_kb_checkboxInput {
    appearance: auto;
  }
  .dsh_kb_checkboxInput:checked:not(:indeterminate) + .dsh_kb_checkboxMark,
  .dsh_kb_checkboxInput:indeterminate ~ .dsh_kb_checkboxDash {
    visibility: hidden;
  }
}

.dsh_kb_treeMain {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh_kb_treeMain:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_kb_treeIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_treeRow.is-checked .dsh_kb_treeIcon,
.dsh_kb_panelRow.is-attached .dsh_kb_treeIcon {
  color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_treeName {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_treeRow.is-space .dsh_kb_treeName {
  font-weight: 500;
}
.dsh_kb_treeSub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_treeMeta {
  flex: 0 0 auto;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh_kb_treeTag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_treeTag.is-selected {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_treeEmpty {
  padding: 4px 10px 4px calc(36px + var(--kb-depth, 0) * 20px);
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-caption);
}
.dsh_kb_emptyState {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 180px;
  padding: 24px;
  text-align: center;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_searchText {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh_kb_searchSnippet {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_unsyncedBadge {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
}
.dsh_kb_skelList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 8px;
}
.dsh_kb_skelRow {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 26px;
  padding-left: calc(var(--kb-depth, 0) * 20px);
}
.dsh_kb_skelBar {
  height: 12px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-skeleton);
  animation: dshKbPulse 1.4s ease-in-out infinite;
}
.dsh_kb_skelBar.is-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}
.dsh_kb_skelBar.is-short {
  width: 140px;
}
.dsh_kb_skelBar.is-mid {
  width: 220px;
}
.dsh_kb_skelBar.is-long {
  width: 280px;
  max-width: 70%;
}

.dsh_kb_modalFooter {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 24px 20px;
}
.dsh_kb_footerSummary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.dsh_kb_modalActions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.dsh_kb_actionBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
}
.dsh_kb_actionBtn.is-outline {
  background: transparent;
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
}
@media (hover: hover) {
  .dsh_kb_actionBtn.is-outline:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_kb_actionBtn.is-outline:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_kb_actionBtn.is-primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 500;
}
@media (hover: hover) {
  .dsh_kb_actionBtn.is-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}
.dsh_kb_actionBtn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_actionBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsh_kb_btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm);
  border: 0;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.dsh_kb_btn.is-primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  box-shadow: none;
  font-weight: 500;
}
@media (hover: hover) {
  .dsh_kb_btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .dsh_kb_btn.is-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}
.dsh_kb_btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_kb_btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_panel {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.dsh_kb_panel * {
  box-sizing: border-box;
}
.dsh_kb_panelHeader {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 38px;
  padding: 0 6px 0 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
}
.dsh_kb_panelTitleWrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh_kb_panelTitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_statusDot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-caption);
}
.dsh_kb_statusDot.is-ok {
  background: var(--dsw-alias-state-success-primary);
}
.dsh_kb_statusDot.is-warn {
  background: var(--dsw-alias-state-warn-primary);
}
.dsh_kb_statusDot.is-err {
  background: var(--dsw-alias-state-error-primary);
}
.dsh_kb_panelTools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.dsh_kb_iconTool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-caption);
  cursor: pointer;
}
.dsh_kb_iconTool.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
@media (hover: hover) {
  .dsh_kb_iconTool:hover:not(:disabled):not([aria-disabled='true']) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_kb_iconTool:active:not(:disabled):not([aria-disabled='true']) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_kb_iconTool:disabled,
.dsh_kb_iconTool[aria-disabled='true'] {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_iconTool:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_spaceStrip {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
  padding: 8px 12px 2px;
  overflow-x: auto;
  scrollbar-width: none;
}
.dsh_kb_spacePill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  white-space: nowrap;
  flex: 0 0 auto;
  cursor: pointer;
}
.dsh_kb_spacePill.is-active {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
@media (hover: hover) {
  .dsh_kb_spacePill:hover:not(.is-active) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_spacePill:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_spacePillName {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh_kb_spacePillDot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-caption);
}

.dsh_kb_spaceMeta {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 6px 12px 6px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_kb_spaceMetaBadges {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}
.dsh_kb_spaceMetaCount {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh_kb_spaceMetaActions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.dsh_kb_miniBtn {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.dsh_kb_miniBtn.is-active {
  box-shadow: none;
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
}
@media (hover: hover) {
  .dsh_kb_miniBtn:hover:not(.is-active) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_miniBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_panelSearch {
  flex: 0 0 auto;
  padding: 8px 10px 4px;
}
.dsh_kb_noticeBar,
.dsh_kb_panelAlert {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 6px 10px 0;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md);
  font-size: 12px;
  line-height: 18px;
}
.dsh_kb_noticeBar {
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_panelAlert.is-err {
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh_kb_alertClose {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_kb_alertClose:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_kb_alertClose:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_fallbackCard {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 10px 0;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-lg);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh_kb_fallbackTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsh_kb_panelBody {
  flex: 1 1 auto;
  min-height: 0;
  margin-right: 2px;
  padding: 8px 6px 12px 8px;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
}
.dsh_kb_panelRow {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  margin-bottom: 1px;
  padding: 2px 6px 2px calc(6px + var(--kb-depth, 0) * 18px);
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.dsh_kb_panelRow.is-attached {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, transparent);
}
.dsh_kb_panelRow.is-mixed {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 4%, transparent);
}
@media (hover: hover) {
  .dsh_kb_panelRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .dsh_kb_panelRow.is-attached:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 11%, transparent);
  }
  .dsh_kb_panelRow .dsh_kb_panelRowActions {
    opacity: 0;
  }
  .dsh_kb_panelRow:hover .dsh_kb_panelRowActions,
  .dsh_kb_panelRow:focus-within .dsh_kb_panelRowActions {
    opacity: 1;
  }
}
.dsh_kb_panelRowMain {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh_kb_panelRowMain:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_kb_panelFileSpacer {
  display: inline-block;
  flex: 0 0 auto;
  width: 14px;
}
.dsh_kb_panelRowMeta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh_kb_attachDot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-state-business-primary);
}
.dsh_kb_panelRowActions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.dsh_kb_panelRow .dsh_kb_panelRowActions.has-active {
  opacity: 1;
}
.dsh_kb_rowActBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dsh_kb_rowActBtn.is-active {
  color: var(--dsw-alias-state-business-primary);
}
@media (hover: hover) {
  .dsh_kb_rowActBtn:hover {
    background: var(--dsw-alias-interactive-bg-active);
    color: var(--dsw-alias-label-primary);
  }
  .dsh_kb_rowActBtn.is-active:hover {
    color: var(--dsw-alias-state-business-primary);
  }
  .dsh_kb_rowActBtn.is-danger:hover {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
  }
}
.dsh_kb_rowActBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_inlineConfirm {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.dsh_kb_confirmBtn {
  height: 22px;
  padding: 0 7px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  cursor: pointer;
}
.dsh_kb_confirmBtn.is-danger {
  box-shadow: none;
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
}
.dsh_kb_confirmBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh_kb_subList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px;
}
.dsh_kb_subCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-lg);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
}
.dsh_kb_subHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh_kb_subTitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_subActions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}

.dsh_kb_badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_badge.is-err {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.dsh_kb_badge.is-ok {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dsh_kb_muted {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsh_kb_mono {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
}

@media (max-width: 767px) {
  .dsh_kb_modalBackdrop {
    padding: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  }
  .dsh_kb_modalHeader {
    padding: 18px 18px 10px;
  }
  .dsh_kb_modalControls {
    padding: 0 18px 10px;
  }
  .dsh_kb_inlineError {
    margin: 0 18px 10px;
  }
  .dsh_kb_treeScroll {
    padding: 6px 10px 10px;
  }
  .dsh_kb_modalFooter {
    padding: 12px 18px 18px;
    flex-wrap: wrap;
  }
}
.dsh_kb_panelBody.is-dropTarget {
  outline: 1.5px dashed var(--dsw-alias-state-business-primary);
  outline-offset: -4px;
  background: var(--dsw-alias-state-business-tertiary);
}
.dsh_kb_panelRow.is-dropTarget {
  outline: 1px dashed var(--dsw-alias-state-business-primary);
  outline-offset: -1px;
  background: var(--dsw-alias-state-business-tertiary);
}
.dsh_kb_folderForm {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 4px;
}
.dsh_kb_folderInput {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-control, color-mix(in srgb, var(--dsw-alias-label-primary) 47%, var(--dsw-alias-bg-layer-1)));
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  outline: none;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_kb_folderInput:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_folderInput:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
}
@media (pointer: coarse) {
  .dsh_kb_folderInput,
  .dsh_kb_reviewInput,
  .dsh_kb_input,
  .dsh_kb_textarea {
    font-size: 16px;
  }
}
.dsh_kb_reviewTabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px 4px;
}
.dsh_kb_reviewInput {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-control, color-mix(in srgb, var(--dsw-alias-label-primary) 47%, var(--dsw-alias-bg-layer-1)));
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  outline: none;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_kb_reviewInput:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_reviewInput:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
}
.dsh_kb_subPreview {
  margin-top: 4px;
  padding: 8px;
  border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  max-height: 240px;
  overflow: auto;
}
.dsh_kb_subPreviewPre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_subPreviewImg {
  display: block;
  max-width: 100%;
  max-height: 220px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_kb_subPreviewPdf {
  width: 100%;
  height: 220px;
  border: 0;
}
.dsh_kb_sharerCount {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary);
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.dsh_kb_memberList {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh_kb_memberRow {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_kb_memberRow.is-disabled {
  cursor: default;
}
.dsh_kb_memberRow.is-disabled .dsh_kb_checkboxWrap {
  cursor: not-allowed;
}
@media (hover: hover) {
  .dsh_kb_memberRow:not(.is-disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_kb_memberInfo {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh_kb_memberName {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_memberSub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_checkboxInput:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_checkboxInput:disabled + .dsh_kb_checkboxMark {
  opacity: 0.4;
}
.dsh_kb_modalForm {
  flex: 1 1 auto;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 12px 24px 16px;
}
.dsh_kb_field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_kb_fieldLabel {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_fieldHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_input,
.dsh_kb_textarea {
  width: 100%;
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  outline: none;
}
.dsh_kb_input {
  height: 36px;
  padding: 0 12px;
}
.dsh_kb_textarea {
  min-height: 68px;
  padding: 8px 12px;
  resize: vertical;
}
.dsh_kb_input:focus,
.dsh_kb_textarea:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_kb_input:focus-visible,
.dsh_kb_textarea:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_input:disabled,
.dsh_kb_textarea:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_kb_segGroup {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  align-self: flex-start;
}
.dsh_kb_segBtn {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  cursor: pointer;
}
.dsh_kb_segBtn.is-active {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: var(--dsw-elevation-soft);
}
@media (hover: hover) {
  .dsh_kb_segBtn:hover:not(.is-active):not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_kb_segBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsh_kb_segBtn.is-compact {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  line-height: 14px;
}
.dsh_kb_checkLine {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_kb_memberBox {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 210px;
  overflow-y: auto;
  padding: 6px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh_kb_memberGroupTitle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px 2px;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_kb_memberRoleRow {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm);
}
@media (hover: hover) {
  .dsh_kb_memberRoleRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_kb_dangerZone {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
}
.dsh_kb_dangerMeta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh_kb_dangerTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-state-error-primary);
}
.dsh_kb_dangerDesc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_kb_actionBtn.is-danger {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
  font-weight: 500;
}
.dsh_kb_discardBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 20px 12px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
}
.dsh_kb_discardText {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dsh_kb_discardActions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
@media (hover: hover) {
  .dsh_kb_actionBtn.is-danger:hover:not(:disabled) {
    opacity: 0.9;
  }
}
.dsh_kb_confirmHead {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 20px 24px 12px;
}
.dsh_kb_warnIconWrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  corner-shape: round;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh_kb_emptyActions {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.dsh_kb_advanced {
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_kb_advancedSummary {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border: 0;
  background: transparent;
  text-align: left;
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_kb_advancedSummary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
  border-radius: var(--dsw-radius-md);
}
.dsh_kb_advancedBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 0 12px 12px;
}
`

let styleRefCount = 0

export function ensureStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ID)
  if (el === null) {
    el = document.createElement('style')
    el.id = STYLE_ID
    el.textContent = CSS
    document.head.appendChild(el)
  }
  styleRefCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    styleRefCount = Math.max(0, styleRefCount - 1)
    if (styleRefCount === 0) {
      document.getElementById(STYLE_ID)?.remove()
    }
  }
}
