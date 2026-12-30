export const TREE_AND_BUTTONS_CSS = `.dsh_kb_checkboxDash {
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
}`
