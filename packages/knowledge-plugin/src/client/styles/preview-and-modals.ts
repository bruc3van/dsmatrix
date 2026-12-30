export const PREVIEW_AND_MODALS_CSS = `.dsh_kb_panelRowMain {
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
