export const FORMS_CONTROLS_CSS = `.dsh_wb_btn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_btn.is-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 500;
  box-shadow: none;
}
@media (hover: hover) {
  .dsh_wb_btn.is-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
}
.dsh_wb_btn.is-primary:active:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
  opacity: 0.9;
}
.dsh_wb_btn.is-danger {
  color: var(--dsw-alias-state-error-primary);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}
@media (hover: hover) {
  .dsh_wb_btn.is-danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
  }
}
.dsh_wb_btn.is-dangerSolid {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
  font-weight: 500;
  box-shadow: none;
}
@media (hover: hover) {
  .dsh_wb_btn.is-dangerSolid:hover:not(:disabled) {
    background: var(--dsw-alias-state-error-primary);
    opacity: 0.9;
  }
}
.dsh_wb_btn.is-dangerSolid:active:not(:disabled) {
  background: var(--dsw-alias-state-error-primary);
  opacity: 0.82;
}
.dsh_wb_btn.is-ghost {
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  box-shadow: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
@media (hover: hover) {
  .dsh_wb_btn.is-ghost:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 8px 16px;
  margin: 0;
  font-size: 13px;
  line-height: 20px;
}
.dsh_wb_facts dt {
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_facts dd {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_facts .is-err {
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_details {
  margin-top: 8px;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_detailsSummary {
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_detailsSummary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_details .dsh_wb_facts {
  margin-top: 10px;
}
.dsh_wb_subList {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.dsh_wb_subRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_subRow:first-child {
  padding-top: 2px;
}
.dsh_wb_subRow:last-child {
  border-bottom: 0;
  padding-bottom: 2px;
}
.dsh_wb_subRowMain {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh_wb_subRowTitle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_quotaList {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh_wb_quotaItem {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh_wb_quotaTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_quotaPct {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_formStack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh_wb_fieldCol {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_progressTrack {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l2);
  overflow: hidden;
}
.dsh_wb_progressFill {
  height: 100%;
  border-radius: inherit;
  corner-shape: round;
  background: var(--dsw-alias-brand-primary);
  transition: width var(--ds-transition-duration) var(--ds-ease-in-out);
}
.dsh_wb_progressTrack.is-indeterminate .dsh_wb_progressFill {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 30% !important;
  animation: dsh-wb-progress-slide 1.2s ease-in-out infinite;
}
@keyframes dsh-wb-progress-slide {
  from { transform: translateX(-100%); }
  to { transform: translateX(340%); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh_wb_progressTrack.is-indeterminate .dsh_wb_progressFill {
    animation: none;
    width: 100% !important;
    opacity: .35;
  }
}
.dsh_wb_progressFill.is-warn { background: var(--dsw-alias-state-warn-primary); }
.dsh_wb_progressFill.is-err { background: var(--dsw-alias-state-error-primary); }
.dsh_wb_notice {
  padding: 12px 14px;
  border-radius: var(--dsw-radius-lg);
  font-size: 13px;
  line-height: 20px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_notice.is-err {
  color: var(--dsw-alias-state-error-primary);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dsh_wb_notice.is-warn {
  color: var(--dsw-alias-state-warn-label);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
}
.dsh_wb_notice.is-ok {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dsh_wb_notice.is-compact {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  font-size: 12px;
  line-height: 18px;
}
.dsh_wb_groupCard .dsh_wb_notice:not(.is-err):not(.is-warn):not(.is-ok) {
  padding: 10px 0 0;
  border-radius: 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_groupCard .dsh_wb_notice.is-err,
.dsh_wb_groupCard .dsh_wb_notice.is-warn,
.dsh_wb_groupCard .dsh_wb_notice.is-ok {
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md);
  font-size: 12px;
  line-height: 18px;
}
.dsh_wb_restartNotice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh_wb_empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
  border-radius: var(--dsw-radius-xl);
  border: 1px dashed var(--dsw-alias-border-l3);
}
.dsh_wb_row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_mono {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh_wb_monoItem {
  margin-top: 6px;
}
.dsh_wb_toggle {
  position: relative;
  flex: none;
  width: 36px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-switch-track-off, var(--dsw-alias-border-l3));
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_toggle[aria-checked="true"] {
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary));
}
.dsh_wb_toggle:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_toggle:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_toggle::before {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-switch-thumb);
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_toggle[aria-checked="true"]::before {
  transform: translateX(16px);
  background: var(--dsw-alias-label-primary-foreground);
}
/* DSH SegmentedControl & monochrome Checkbox styling matching src/main/choice-controls.ts */
.dsh_wb_seg {
  display: inline-flex;
  align-self: flex-start;
  flex-wrap: wrap;
  max-width: 100%;
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--choice-surface);
  border: 0;
}
.dsh_wb_segBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  min-height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--choice-muted);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: none;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_segBtn:hover:not(:disabled) {
    background: transparent;
    color: var(--choice-text);
  }
}
.dsh_wb_segBtn.is-selected {
  background: var(--choice-inverse);
  color: var(--choice-text);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--choice-border);
}
@media (hover: hover) {
  .dsh_wb_segBtn.is-selected:hover:not(:disabled) {
    background: var(--choice-inverse);
    color: var(--choice-text);
  }
}
.dsh_wb_segBtn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_segBtn:focus-visible,
.dsh_wb_check:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-top: 8px;
}
.dsh_wb_check {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--choice-text);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  cursor: pointer;
  box-shadow: none;
}
@media (hover: hover) {
  .dsh_wb_check:hover:not(:disabled) {
    background: var(--choice-hover);
  }
}
.dsh_wb_check::before {
  content: "";
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  border: 0.5px solid var(--choice-border);
  border-radius: var(--dsw-radius-xs);
  background: transparent;
}
.dsh_wb_check.is-selected::before {
  background: var(--choice-text);
  border-color: var(--choice-text);
}
.dsh_wb_check.is-selected::after {
  content: "";
  position: absolute;
  left: 14px;
  top: 50%;
  width: 4px;
  height: 8px;
  border: solid var(--choice-check-fg);
  border-width: 0 1.5px 1.5px 0;
  transform: translateY(-65%) rotate(45deg);
}
.dsh_wb_check.is-radio::before {
  border-radius: 50%;
  corner-shape: round;
}
.dsh_wb_check.is-radio.is-selected::after {
  left: 13px;
  width: 6px;
  height: 6px;
  border: 0;
  border-radius: 50%;
  corner-shape: round;
  background: var(--choice-check-fg);
  transform: translateY(-50%);
}
.dsh_wb_checkContent {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 2px;
}
.dsh_wb_checkDesc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_check:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_cardSection {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
}
.dsh_wb_caption {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh_wb_captionLead {
  margin: 0 0 10px;
}
.dsh_wb_captionLeadSm {
  margin: 0 0 8px;
}
.dsh_wb_captionFlat {
  margin-top: 0;
}
.dsh_wb_caption.is-err {
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_actionRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.dsh_wb_sectionDivider {
  width: 100%;
  margin: 20px 0 16px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_subhead {
  margin: 0 0 8px;
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_fieldRow {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 520px;
  margin-top: 10px;
}
.dsh_wb_fieldRowFull {
  max-width: 100%;
  margin-top: 4px;
}
.dsh_wb_fieldRow .dsh_wb_input {
  flex: 1;
  min-width: 0;
  height: 34px;
  border-radius: var(--dsw-radius-md);
  font-size: 13px;
  line-height: 20px;
}
.dsh_wb_fieldRow .dsh_wb_btn {
  height: 34px;
  padding: 0 14px;
  border-radius: var(--dsw-radius-md);
}
@media (pointer: coarse) {
  .dsh_wb_fieldRow .dsh_wb_input {
    font-size: 16px;
  }
}
.dsh_wb_flatRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  flex-wrap: wrap;
}
.dsh_wb_tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-bg-layer-2);
  border: 0.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
}
.dsh_wb_tag.is-ok {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 48%, var(--dsw-alias-label-primary));
}
.dsh_wb_tag.is-warn {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary));
}
.dsh_wb_tag.is-err {
  border-color: transparent;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary));
}
.dsh_wb_toastStack {
  position: fixed;
  top: var(--dsh-frame-overlay-top, calc(16px + var(--dsh-frame-top-clearance, 0px)));
  right: 16px;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(390px, calc(100vw - 32px));
  pointer-events: none;
}
.dsh_wb_toast {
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
.dsh_wb_toast.is-err {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, var(--dsw-alias-border-l3));
}
.dsh_wb_toast.is-warn {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 32%, var(--dsw-alias-border-l3));
}
.dsh_wb_toast.is-info {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, var(--dsw-alias-border-l3));
}
.dsh_wb_toast.is-ok {
  --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, var(--dsw-alias-border-l3));
}
.dsh_wb_toastIcon {
  width: 28px;
  height: 28px;
  border-radius: var(--dsw-radius-sm);
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_toast.is-err .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_toast.is-warn .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.dsh_wb_toast.is-info .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
  color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_toast.is-ok .dsh_wb_toastIcon {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.dsh_wb_toastBody {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh_wb_toastTitle {
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_toastDesc {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh_wb_toastProgress {
  margin-top: 4px;
}
.dsh_wb_toastActions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.dsh_wb_toastClose {
  width: 28px;
  height: 28px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin: -2px -6px 0 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-caption);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}`
