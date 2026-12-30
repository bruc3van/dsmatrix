export const EXECUTION_AND_IM_CSS = `.dsh_wb_execStepPreLabel {
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_execStepPre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-markdown-code-block);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 16px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 200px;
  overflow: auto;
}
.dsh_wb_execRawList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 420px;
  overflow-y: auto;
}
.dsh_wb_execRawItem {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}
.dsh_wb_execRawItem:first-child {
  padding-top: 0;
  border-top: 0;
}
.dsh_wb_execEventRow {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execRunFilters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_execSessionTurns {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_execTurnRow {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_execTurnRow:first-child {
  padding-top: 0;
  border-top: 0;
}
.dsh_wb_execTurnPrompt {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_execApprovalList {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
}
.dsh_wb_execApprovalCard {
  width: 100%;
  padding: 14px 16px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh_wb_execApprovalReason {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_execQuestions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}
.dsh_wb_execQuestionBlock {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_execPayloadKv {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px 10px;
  margin: 0;
  font-size: 12px;
  line-height: 18px;
}
.dsh_wb_execPayloadKv dt {
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execPayloadKv dd {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_execPayloadDetails {
  width: 100%;
}
.dsh_wb_execPayloadSummary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_execPayloadSummary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_execPayload {
  margin: 6px 0 0;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-lg);
  border: 0;
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow: auto;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.dsh_wb_execPayload:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_execShot {
  max-width: 100%;
  max-height: 260px;
  border-radius: var(--dsw-radius-lg);
  border: 0.5px solid var(--dsw-alias-border-l2);
  object-fit: contain;
}
.dsh_wb_execSkeletonList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}
.dsh_wb_execSkeletonGroup {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.dsh_wb_execSkeletonLine {
  height: 12px;
  width: 100%;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-skeleton);
}
.dsh_wb_execSkeletonLine.is-short {
  width: 55%;
}
.dsh_wb_execRunList {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.dsh_wb_execRunRow {
  width: 100%;
  padding: 12px 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_wb_execRunRow:first-child {
  border-top: 0;
  padding-top: 4px;
}
.dsh_wb_execErrorRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
}
.dsh_wb_execEmptyRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
}
.dsh_wb_execLink {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l4);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  text-decoration: none;
}
.dsh_wb_execLink:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_footerText {
  font-variant-numeric: tabular-nums;
}
@media (hover: hover) {
  .dsh_wb_execLink:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
@media (max-width: 767px) {
  .dsh_wb_execFormGrid {
    grid-template-columns: 1fr;
  }
}
@media (pointer: coarse) {
  .dsh_wb_selectTrigger,
  .dsh_wb_execTextarea,
  .dsh_wb_kb_textarea {
    font-size: 16px;
  }
}
.dsh_wb_kb_emptyActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.dsh_wb_kb_sideHeadBtns {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh_wb_kb_field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_wb_kb_fieldLabel {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_kb_fieldHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 68px;
  padding: 8px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  resize: vertical;
  outline: none;
}
.dsh_wb_kb_textarea:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_kb_textarea:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_kb_textarea:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_kb_checkboxWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  cursor: pointer;
}
.dsh_wb_kb_checkboxInput {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.dsh_wb_kb_checkboxMark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border-radius: var(--dsw-radius-xs);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  color: transparent;
  pointer-events: none;
}
.dsh_wb_kb_checkboxInput:checked + .dsh_wb_kb_checkboxMark {
  background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-label-primary-foreground);
}
@media (hover: hover) {
  .dsh_wb_kb_checkboxWrap:hover .dsh_wb_kb_checkboxInput:not(:checked):not(:disabled) + .dsh_wb_kb_checkboxMark {
    border-color: var(--dsw-alias-label-secondary);
  }
}
.dsh_wb_kb_checkboxInput:focus-visible + .dsh_wb_kb_checkboxMark {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_kb_checkboxInput:disabled {
  cursor: not-allowed;
}
.dsh_wb_kb_checkboxInput:disabled + .dsh_wb_kb_checkboxMark {
  opacity: 0.4;
}
@media (forced-colors: active) {
  .dsh_wb_kb_checkboxInput {
    opacity: 1;
    appearance: auto;
  }
  .dsh_wb_kb_checkboxMark {
    display: none;
  }
}
.dsh_wb_kb_segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  align-self: flex-start;
}
.dsh_wb_kb_segBtn {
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
.dsh_wb_kb_segBtn.is-active {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: var(--dsw-elevation-soft);
}
.dsh_wb_kb_segBtn.is-compact {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  line-height: 14px;
}
@media (hover: hover) {
  .dsh_wb_kb_segBtn:hover:not(.is-active):not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_kb_segBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_kb_memberGroupTitle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_memberRoleRow {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
}
@media (hover: hover) {
  .dsh_wb_kb_memberRoleRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_kb_dangerZone {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
}
.dsh_wb_kb_dangerMeta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh_wb_kb_dangerTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_kb_dangerDesc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_kb_confirmHead {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.dsh_wb_kb_warnIconWrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  corner-shape: round;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dsh_wb_kb_discardBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 24px 12px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
}
.dsh_wb_kb_discardText {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_kb_discardActions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.dsh_wb_imGroup {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh_wb_imList {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh_wb_imRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh_wb_imRowMain {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dsh_wb_imRowTitle {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_imRowMeta {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_imRowActions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.dsh_wb_imBindBox {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_imBindCodeRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh_wb_imBindCodeText {
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_imQrWrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 12px 0;
}
.dsh_wb_imQrCanvas {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  border-radius: var(--dsw-radius-lg);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: light-dark(var(--dsw-alias-bg-layer-1), var(--dsw-alias-label-primary));
  color: light-dark(var(--dsw-alias-label-primary), var(--dsw-alias-label-primary-foreground));
}
.dsh_wb_imQrSvg {
  display: block;
  width: 200px;
  height: 200px;
  color: inherit;
}
.dsh_wb_localModeWrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}
.dsh_wb_localModeBlock {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.dsh_wb_segCount.is-warn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary));
}
.dsh_wb_kb_advanced {
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_kb_advancedSummary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  text-align: left;
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_wb_kb_advancedSummary:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_kb_advancedChevron {
  color: var(--dsw-alias-label-secondary);
  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_kb_advancedChevron.is-open {
  transform: rotate(180deg);
}
.dsh_wb_kb_advancedBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 0 12px 12px;
}
`
