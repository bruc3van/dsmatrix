export const BANNERS_AND_SELECTS_CSS = `.dsh_wb_collapsibleSummary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 20px;
  cursor: pointer;
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  user-select: none;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_collapsibleSummary::-webkit-details-marker {
  display: none;
}
.dsh_wb_collapsibleSummary::after {
  content: "";
  width: 6px;
  height: 6px;
  border-right: 1.4px solid var(--dsw-alias-label-tertiary);
  border-bottom: 1.4px solid var(--dsw-alias-label-tertiary);
  transform: rotate(45deg);
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_collapsibleCard[open] > .dsh_wb_collapsibleSummary::after {
  transform: rotate(225deg);
}
@media (hover: hover) {
  .dsh_wb_collapsibleSummary:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_collapsibleSummary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_collapsibleBody {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_actionBanner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_actionBanner.is-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_actionBannerMain {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh_wb_actionBanner.is-warn .dsh_wb_pillDot {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh_wb_modelsCol {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_wb_chip.is-default {
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-selected);
  font-weight: 500;
}
.dsh_wb_quotaEmptyInline {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 0;
}
.dsh_wb_quotaFoot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_card.is-highlighted {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_statusGrid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 820px) {
  .dsh_wb_statusGrid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.dsh_wb_statusCard {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 6px;
  padding: 14px 16px;
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  font: inherit;
  color: inherit;
  cursor: pointer;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_statusCard:hover {
    border-color: var(--dsw-alias-border-selected);
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_statusCard:active {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_wb_statusCard:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_statusCardHead {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.dsh_wb_statusCardIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_statusCardTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_statusCardArrow {
  margin-left: auto;
  display: inline-flex;
  color: var(--dsw-alias-label-caption);
}
.dsh_wb_statusCardVal {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh_wb_capBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh_wb_capBarRight {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  max-width: 100%;
}
.dsh_wb_segCount {
  font-size: 11px;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_linkRowBtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_linkRowBtn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_linkRowBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_toolbarLeft {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
}
.dsh_wb_toolbarActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.dsh_wb_featuredNote {
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-state-success-primary);
}
.dsh_wb_skillModal {
  width: min(820px, 100%);
  max-height: calc(100vh - 48px);
}
.dsh_wb_skillModalForm {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.dsh_wb_execStack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.dsh_wb_execNodeGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
  width: 100%;
}
.dsh_wb_execNodeCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_execNodeHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh_wb_execNodeName {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_execItemTitle {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_execMetaRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execFormGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  width: 100%;
}
.dsh_wb_selectTrigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 10px 0 12px;
  border: 0.5px solid var(--dsw-alias-border-control, var(--dsw-alias-border-l4));
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  text-align: left;
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_selectTrigger.is-compact {
  width: auto;
  min-width: 136px;
  max-width: 240px;
  height: 32px;
}
@media (hover: hover) {
  .dsh_wb_selectTrigger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_selectTrigger[aria-expanded='true'] {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_selectTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_selectTrigger:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_selectValue {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_selectChevron {
  flex: none;
  color: var(--dsw-alias-label-secondary);
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_selectTrigger[aria-expanded='true'] .dsh_wb_selectChevron {
  transform: rotate(180deg);
}
.dsh_wb_selectSurface {
  position: fixed;
  z-index: 1150;
  top: var(--wb-sel-top, 0px);
  left: var(--wb-sel-left, 0px);
  min-width: var(--wb-sel-min-w, 160px);
  max-width: min(360px, calc(100vw - 24px));
  padding: 4px;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  box-sizing: border-box;
}
@supports (backdrop-filter: blur(1px)) {
  .dsh_wb_selectSurface {
    background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-2));
    backdrop-filter: var(--dsw-menu-backdrop-filter);
    -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
  }
}
.dsh_wb_selectSurface.is-measuring {
  visibility: hidden;
}
.dsh_wb_selectViewport {
  display: flex;
  flex-direction: column;
  max-height: min(306px, var(--wb-sel-max-h, 306px));
  overflow-y: auto;
}
.dsh_wb_selectOption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  text-align: left;
  cursor: pointer;
}
.dsh_wb_selectOption.is-selected {
  font-weight: 500;
}
.dsh_wb_selectOption.is-active,
.dsh_wb_selectOption:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
  outline: none;
}
@media (hover: hover) {
  .dsh_wb_selectOption:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_selectOption:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_selectOptionLabel {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_selectCheck {
  flex: none;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_execTextarea {
  width: 100%;
  min-height: 76px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  resize: vertical;
}
.dsh_wb_execTextarea::placeholder {
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_execTextarea:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_execTextarea:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_execTextarea:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_execSwitchList {
  display: flex;
  flex-direction: column;
  width: 100%;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_execSwitchRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_execSwitchMain {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.dsh_wb_execSwitchTitle {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_wb_execSwitchDesc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execDetailBox {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  margin-top: 4px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
}
.dsh_wb_execDetailMetrics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dsh_wb_execResultCard {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_execResultCard.is-err {
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
}
.dsh_wb_execResultCard.is-warn {
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}
.dsh_wb_execResultHead {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execResultBody {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 240px;
  overflow-y: auto;
}
.dsh_wb_execApprovalMiniList {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_wb_execApprovalMiniRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execTimelineSection {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh_wb_execTimelineHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_execCompactBtn {
  min-height: 24px;
  height: 24px;
  padding: 0 8px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm);
}
.dsh_wb_execTimeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 420px;
  overflow-y: auto;
}
.dsh_wb_execStepRow {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}
.dsh_wb_execStepRow:first-child {
  padding-top: 0;
  border-top: 0;
}
.dsh_wb_execStepDot {
  flex: none;
  width: 6px;
  height: 6px;
  margin-top: 7px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-caption);
}
.dsh_wb_execStepDot.is-ok {
  background: var(--dsw-alias-state-success-primary);
}
.dsh_wb_execStepDot.is-running {
  background: var(--dsw-alias-state-business-primary);
}
.dsh_wb_execStepDot.is-warn {
  background: var(--dsw-alias-state-warn-primary);
}
.dsh_wb_execStepDot.is-error {
  background: var(--dsw-alias-state-error-primary);
}
.dsh_wb_execStepBody {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dsh_wb_execStepHead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.dsh_wb_execStepTitleGroup {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.dsh_wb_execStepTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_execStepSubMono {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_execStepTime {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.dsh_wb_execStepSummary {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh_wb_execStepDetails {
  margin-top: 2px;
}
.dsh_wb_execStepDetailsSummary {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_wb_execStepDetailsSummary:hover {
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_wb_execStepPreBlock {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 6px;
}
.dsh_wb_wsBannerWrap {
  position: fixed;
  top: var(--dsh-frame-overlay-top, calc(16px + var(--dsh-frame-top-clearance, 0px)));
  left: 50%;
  transform: translateX(-50%);
  z-index: 1210;
  width: min(460px, calc(100vw - 32px));
  pointer-events: none;
}
.dsh_wb_wsBanner {
  pointer-events: auto;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l3);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 16px;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent);
  animation: dsh-wb-toast-in var(--ds-transition-duration) var(--ds-ease-in-out);
}
.dsh_wb_wsBanner.is-info {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, var(--dsw-alias-border-l3));
}
.dsh_wb_wsBanner.is-ok {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, var(--dsw-alias-border-l3));
}
.dsh_wb_wsBanner.is-err {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, var(--dsw-alias-border-l3));
}
.dsh_wb_wsBanner.is-info .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_wsBanner.is-ok .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.dsh_wb_wsBanner.is-err .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_wsBannerHead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_wsBannerElapsed {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.dsh_wb_wsBannerHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  margin-top: 2px;
}
@keyframes dsh-wb-spin {
  to { transform: rotate(360deg); }
}
.dsh_wb_wsSpinner {
  animation: dsh-wb-spin 0.9s linear infinite;
}
.dsh_wb_wsSpinnerTrack {
  opacity: 0.22;
}
@media (prefers-reduced-motion: reduce) {
  .dsh_wb_wsBanner,
  .dsh_wb_wsSpinner {
    animation: none;
  }
}`
