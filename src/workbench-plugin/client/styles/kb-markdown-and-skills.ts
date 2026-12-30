export const KB_MARKDOWN_AND_SKILLS_CSS = `.dsh_wb_kb_rowSub {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_kb_rowActions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dsh_wb_kb_modal {
  width: min(1040px, calc(100vw - 32px));
  max-height: 100dvh;
}
.dsh_wb_kb_modalHead {
  flex-direction: row;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  padding-bottom: 14px;
}
.dsh_wb_kb_modalTitleWrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh_wb_kb_modalSub {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_modalBody {
  padding-top: 14px;
  min-height: 220px;
}
.dsh_wb_kb_iconClose {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-caption);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_kb_iconClose:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_kb_iconClose:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_kb_iconClose:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_kb_csvNote {
  margin-top: 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_markdown {
  font-size: 14px;
  line-height: 1.65;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_kb_markdown h2,
.dsh_wb_kb_markdown h3,
.dsh_wb_kb_markdown h4 {
  margin: 14px 0 6px;
  font-weight: 500;
}
.dsh_wb_kb_markdown p {
  margin: 6px 0;
}
.dsh_wb_kb_markdown ul {
  margin: 6px 0;
  padding-left: 20px;
}
.dsh_wb_kb_markdown code {
  padding: 1px 4px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-module-platform);
  font-family: var(--ds-font-family-code);
  font-size: 12px;
}
.dsh_wb_kb_code {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  overflow-x: auto;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 1.5;
}
.dsh_wb_kb_tableWrap {
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
}
.dsh_wb_kb_table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  line-height: 18px;
}
.dsh_wb_kb_table th,
.dsh_wb_kb_table td {
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  border-right: 0.5px solid var(--dsw-alias-border-l2);
  text-align: left;
  white-space: nowrap;
}
.dsh_wb_kb_table th {
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_kb_sourceWrap {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  overflow: auto;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 1.6;
}
.dsh_wb_kb_sourceLines {
  margin: 0;
  padding: 10px 8px;
  text-align: right;
  user-select: none;
  color: var(--dsw-alias-label-tertiary);
  border-right: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_kb_sourceCode {
  margin: 0;
  padding: 10px 12px;
  color: var(--dsw-alias-label-primary);
  white-space: pre;
}
.dsh_wb_kb_imageWrap {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  background: var(--dsw-alias-bg-module-platform);
  border-radius: var(--dsw-radius-md);
}
.dsh_wb_kb_image {
  max-width: 100%;
  max-height: 65vh;
  object-fit: contain;
}
.dsh_wb_kb_pdf {
  width: 100%;
  height: 65vh;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_kb_spaceTags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
}
.dsh_wb_kb_viewBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_kb_viewTabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh_wb_kb_toolbarBtns {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh_wb_kb_subCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh_wb_kb_subHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh_wb_kb_subTitle {
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_kb_subReviewRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_kb_subReviewRow .dsh_wb_input {
  flex: 1 1 220px;
}
.dsh_wb_kb_dialog {
  width: min(520px, 100%);
  max-height: min(640px, calc(100vh - 48px));
  display: flex;
  flex-direction: column;
}
.dsh_wb_kb_dialog.is-wide {
  width: min(680px, 100%);
  max-height: min(720px, calc(100vh - 48px));
}
.dsh_wb_kb_moveModal {
  width: min(560px, 100%);
  max-height: min(680px, calc(100vh - 48px));
}
.dsh_wb_kb_moveBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}
.dsh_wb_kb_moveSpaceReadonly {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
  line-height: 20px;
}
.dsh_wb_kb_moveLabel {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  flex: none;
}
.dsh_wb_kb_moveSpaceName {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsh_wb_kb_moveTreeTools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh_wb_kb_moveSearch {
  flex: 1 1 auto;
  min-width: 0;
}
.dsh_wb_kb_moveCreateRow {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh_wb_kb_moveCreateRow .dsh_wb_input {
  flex: 1 1 auto;
  min-width: 0;
}
.dsh_wb_kb_moveTreeBox {
  display: flex;
  flex-direction: column;
  min-height: 180px;
  max-height: 280px;
  padding: 8px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  overflow-y: auto;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.dsh_wb_kb_movePreview {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
}
.dsh_wb_kb_memberList {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 300px;
  overflow-y: auto;
  padding: 4px 0;
}
.dsh_wb_kb_dialog.is-wide .dsh_wb_kb_memberList {
  max-height: 380px;
}
.dsh_wb_kb_memberRow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
}
@media (hover: hover) {
  .dsh_wb_kb_memberRow:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_kb_memberInfo {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh_wb_kb_memberName {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_kb_memberSub {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_kb_checkRow {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh_wb_skillModeBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dsh_wb_skillPkgMeta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_skillFileSplit {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  padding: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.dsh_wb_skillFileList {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 280px;
  overflow-y: auto;
}
.dsh_wb_skillFileItem {
  text-align: left;
  border: 0;
  background: transparent;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh_wb_skillFileItem.is-active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
@media (hover: hover) {
  .dsh_wb_skillFileItem:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_skillFileName {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh_wb_skillFilePreview {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh_wb_skillCode {
  margin: 0;
  padding: 10px 12px;
  max-height: 260px;
  overflow: auto;
  border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  white-space: pre;
}
.dsh_wb_hiddenInput {
  display: none;
}
.dsh_wb_subBadges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh_wb_diagPreview {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}
.dsh_wb_diagPreviewMeta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_diagPre {
  margin: 0;
  padding: 12px;
  max-height: 280px;
  overflow: auto;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dsh_wb_tooltipAnchor {
  display: inline-flex;
  align-items: center;
}
.dsh_wb_tooltip {
  position: fixed;
  z-index: 1100;
  top: var(--wb-tip-top, 0px);
  left: var(--wb-tip-left, 0px);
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
.dsh_wb_tooltip.is-measuring {
  visibility: hidden;
}
@media (max-width: 720px) {
  .dsh_wb_skillFileSplit {
    grid-template-columns: minmax(0, 1fr);
  }
  .dsh_wb_skillFileList {
    flex-direction: row;
    overflow-x: auto;
  }
}
@media (max-width: 820px) {
  .dsh_wb_kb_browser {
    grid-template-columns: minmax(0, 1fr);
  }
  .dsh_wb_kb_sidebar {
    border-right: 0;
    border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  }
}
.dsh_wb_metaLink {
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_metaLink:hover {
    color: var(--dsw-alias-link);
    text-decoration: underline;
    text-decoration-style: dotted;
    text-underline-offset: 3px;
  }
}
.dsh_wb_metaLink:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: var(--dsw-radius-xs);
}
.dsh_wb_iconBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-caption);
  cursor: pointer;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_iconBtn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh_wb_iconBtn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_wb_iconBtn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_iconBtn:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh_wb_settingsPillsRow {
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}
.dsh_wb_settingsPills {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 2px 0;
}
.dsh_wb_settingsPills .dsh_wb_filterPill {
  flex: none;
  gap: 6px;
}
.dsh_wb_settingsPills .dsh_wb_filterPill:focus-visible {
  outline-offset: -2px;
}
.dsh_wb_settingsPanel {
  width: 100%;
  min-width: 0;
}
.dsh_wb_navDot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-state-warn-primary);
}
.dsh_wb_navDot.is-info {
  background: var(--dsw-alias-state-business-primary);
}
.dsh_wb_rowTopBorder {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_noticeBottom {
  width: 100%;
  margin-bottom: 10px;
}
.dsh_wb_fullWidth {
  width: 100%;
}
.dsh_wb_runtimeMetaGrid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 16px;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
@media (max-width: 640px) {
  .dsh_wb_runtimeMetaGrid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.dsh_wb_runtimeMetaItem {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
}
.dsh_wb_runtimeMetaLabel {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_runtimeMetaValue {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_runtimeMetaPath {
  grid-column: 1 / -1;
}
.dsh_wb_collapsibleCard {
  overflow: hidden;
}`
