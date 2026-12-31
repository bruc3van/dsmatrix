export const DRAWER_AND_NAV_CSS = `
.dsh_wb_container.is-wide {
  max-width: calc(1280px + 2 * var(--wb-page-inset));
}
.dsh_wb_settingsBtn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dsh_wb_settingsBtn.is-active {
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l4);
}
.dsh_wb_subTabsRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  padding-bottom: 0;
  width: 100%;
}
.dsh_wb_subTabs {
  display: inline-flex;
  align-items: center;
  gap: 20px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.dsh_wb_subTabs::-webkit-scrollbar {
  display: none;
}
.dsh_wb_subTab {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_subTab:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_subTab.is-active {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.dsh_wb_subTab.is-active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-label-primary);
}
.dsh_wb_subTab:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_subTabActions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding-bottom: 6px;
}
.dsh_wb_execEmergencyBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_execEmergencyBar.is-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_execEmergencyText {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.dsh_wb_execEmergencyTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_execEmergencyHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execStatusSelect {
  min-width: 112px;
}
.dsh_wb_execStatusSelect .dsh_wb_selectTrigger {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
}
.dsh_wb_execRunRowInteractive {
  width: auto;
  padding: 12px 10px;
  margin: 0 -10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_execRunRowInteractive:first-child {
  border-top: 0;
}
.dsh_wb_execRunRowInteractive.is-selected {
  background: var(--dsw-alias-bg-module-platform);
}
@media (hover: hover) {
  .dsh_wb_execRunRowInteractive:hover:not(.is-selected) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_execRunPromptBtn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  margin: 0;
  text-align: left;
  cursor: pointer;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  overflow-wrap: anywhere;
  min-width: 0;
  flex: 1;
}
.dsh_wb_execRunPromptBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_execRunTime {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh_wb_execDispatchModal {
  width: min(560px, 100%);
}
.dsh_wb_execDrawer {
  width: min(640px, calc(100vw - 32px));
}
.dsh_wb_drawerHeadRow {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 24px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  flex-shrink: 0;
}
.dsh_wb_drawerHeadMeta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.dsh_wb_drawerTitle {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_drawerBodyScroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 24px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dsh_wb_drawerSectionTitle {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_imTurnCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_imTurnHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_loadMoreRow {
  display: flex;
  align-items: center;
  justify-content: center;
  padding-top: 12px;
}
.dsh_wb_approvalBanner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: var(--dsw-radius-xl);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_countdownTag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_countdownTag.is-urgent {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary));
}
.dsh_wb_execModalFooter {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 24px 20px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  flex-shrink: 0;
}
.dsh_wb_modalBackdrop.is-confirm {
  z-index: 1050;
}
@media (max-width: 767px) {
  .dsh_wb_execDrawer {
    width: 100vw;
  }
  .dsh_wb_subTabsRow {
    border-bottom: 0;
    gap: 8px;
  }
  .dsh_wb_subTabs {
    width: 100%;
    border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  }
  .dsh_wb_subTabActions {
    padding-bottom: 0;
  }
}
`
