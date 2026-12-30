import { releaseNotesCss } from './shared/release-notes.ts'

const STYLE_ID = 'dsmatrix-workbench-style'

const CSS = `
.dsh_wb_page, .dsh_wb_page * {
  box-sizing: border-box;
}
.dsh_wb_page {
  --wb-page-inset: clamp(24px, 4vw, 48px);
  --choice-text: var(--dsw-alias-label-primary);
  --choice-muted: var(--dsw-alias-label-secondary);
  --choice-border: var(--dsw-alias-border-l3);
  --choice-surface: var(--dsw-alias-bg-module-platform);
  --choice-inverse: var(--dsw-alias-button-elevated-fill);
  --choice-hover: var(--dsw-alias-interactive-bg-hover);
  --choice-check-fg: var(--dsw-alias-label-primary-foreground);
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
@media (max-width: 767px) {
  .dsh_wb_page {
    --wb-page-inset: 20px;
  }
}
.dsh_wb_scroll {
  flex: 1;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
}
.dsh_wb_container {
  width: 100%;
  max-width: calc(960px + 2 * var(--wb-page-inset));
  margin: 0 auto;
  padding: 0 var(--wb-page-inset) 24px;
  display: flex;
  flex-direction: column;
  min-height: 100%;
}
.dsh_wb_pageFooter {
  margin-top: auto;
  padding-top: 16px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_footerRight {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh_wb_footerLink {
  appearance: none;
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  border: 0;
  background: transparent;
  padding: 2px 4px;
  margin: -2px -4px;
  border-radius: var(--dsw-radius-xs);
  color: inherit;
  font: inherit;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_footerLink:hover {
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_footerLink:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_navIconWrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
}
.dsh_wb_header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  padding: 28px 0 0;
}
[data-platform='darwin'] .dsh_wb_header {
  padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
}
.dsh_wb_heading {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh_wb_title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_metaSep {
  color: var(--dsw-alias-label-caption);
}
.dsh_wb_pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_pillDot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: currentColor;
}
.dsh_wb_pill.is-ok {
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 48%, var(--dsw-alias-label-primary));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dsh_wb_pill.is-warn {
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.dsh_wb_pill.is-err {
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.dsh_wb_headerActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
  max-width: 100%;
}
.dsh_wb_tabsRow {
  display: flex;
  align-items: center;
  margin-top: 16px;
  min-width: 0;
  max-width: 100%;
}
.dsh_wb_tabs {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  gap: 0;
  padding: 2px;
  border-radius: calc(var(--dsw-radius-md) + 2px);
  background: var(--dsw-alias-bg-module-platform);
  overflow-x: auto;
  scrollbar-width: none;
}
.dsh_wb_tabs::-webkit-scrollbar {
  display: none;
}
.dsh_wb_tab {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--ds-transition-duration) var(--ds-ease-in-out), background var(--ds-transition-duration) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_tab:hover:not(:disabled) {
    background: transparent;
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_tab.is-active {
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
}
.dsh_wb_tab:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: -2px;
}
.dsh_wb_tabCount {
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  padding: 0 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_tabCount.is-warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary));
}
.dsh_wb_tabDot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-state-warn-primary);
  flex: none;
}
.dsh_wb_filterPill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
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
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_filterPill:hover:not(:disabled):not(.is-active) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh_wb_filterPill.is-active {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-bg-module-platform));
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-button-ghost-active-border, var(--dsw-alias-border-l3));
}
.dsh_wb_filterPill:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.dsh_wb_content {
  margin-top: 32px;
  padding-bottom: 32px;
  display: flex;
  flex-direction: column;
  gap: 24px;
  width: 100%;
  min-width: 0;
}
.dsh_wb_inner {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.dsh_wb_settingsInner {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 32px;
}
.dsh_wb_splitGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  align-items: stretch;
}
@media (max-width: 860px) {
  .dsh_wb_splitGrid { grid-template-columns: minmax(0, 1fr); }
}
.dsh_wb_chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh_wb_chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_chip.is-warn {
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.dsh_wb_group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh_wb_groupTitleRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh_wb_heroCard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 20px;
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_heroCard.is-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 5%, var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2)));
}
.dsh_wb_heroCard.is-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 5%, var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2)));
}
.dsh_wb_heroHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.dsh_wb_heroText {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 220px;
}
.dsh_wb_heroTitle {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_capPills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh_wb_capPill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_capPill.is-ok {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dsh_wb_confirmRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 20px;
  border-radius: 0 0 var(--dsw-radius-xl) var(--dsw-radius-xl);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent);
  border-top: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, transparent);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_groupTitle {
  margin: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_groupCard {
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_groupRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 16px 20px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh_wb_groupRow:last-child {
  border-bottom: 0;
}
.dsh_wb_groupRow.is-col {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
}
.dsh_wb_groupRowInner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  width: 100%;
}
.dsh_wb_groupMain {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 220px;
}
.dsh_wb_groupLabel {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_groupHint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh_wb_progressLabel {
  margin-bottom: 6px;
}
.dsh_wb_groupControl {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
${releaseNotesCss('.dsh_wb_updateNotes', {
  text: 'var(--dsw-alias-label-secondary)',
  strong: 'var(--dsw-alias-label-primary)',
  border: 'var(--dsw-alias-border-l2)',
  surface: 'var(--dsw-alias-bg-module-platform)',
})}
.dsh_wb_updateNotesTitle {
  margin: 0 0 8px;
}
.dsh_wb_updateNotes {
  max-height: 300px;
  margin: 0;
  padding: 2px 8px 3px 2px;
  overflow-wrap: anywhere;
  scrollbar-gutter: stable;
}
.dsh_wb_updateNotes:focus-visible {
  outline-offset: -2px;
}
.dsh_wb_toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh_wb_filters {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh_wb_searchWrap {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 220px;
  flex: 1;
  max-width: 340px;
}
.dsh_wb_searchIcon {
  position: absolute;
  left: 10px;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
  display: inline-flex;
}
.dsh_wb_input {
  width: 100%;
  height: 34px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-control, color-mix(in srgb, var(--dsw-alias-label-primary) 47%, var(--dsw-alias-bg-layer-1)));
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  outline: none;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out), box-shadow var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
.dsh_wb_input.has-icon {
  padding-left: 32px;
}
.dsh_wb_input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}
.dsh_wb_input:focus {
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh_wb_input:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);
}
.dsh_wb_textarea {
  height: auto;
  min-height: 130px;
  padding: 8px 12px;
  resize: vertical;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
}
@media (pointer: coarse) {
  .dsh_wb_input {
    font-size: 16px;
  }
}
.dsh_wb_grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}
.dsh_wb_card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 20px;
  border-radius: var(--dsw-radius-xl);
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4));
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
}
.dsh_wb_cardHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.dsh_wb_cardTitle {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh_wb_cardDesc {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh_wb_cardFoot {
  margin-top: auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
}
.dsh_wb_badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
.dsh_wb_badge.is-ok {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dsh_wb_badge.is-warn {
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.dsh_wb_badge.is-err {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.dsh_wb_btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  border: 0;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--ds-transition-duration-fast) var(--ds-ease-in-out), opacity var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
@media (hover: hover) {
  .dsh_wb_btn:hover:not(:disabled):not([aria-disabled='true']) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh_wb_btn:active:not(:disabled):not([aria-disabled='true']) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh_wb_btn:disabled,
.dsh_wb_btn[aria-disabled='true'] {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh_wb_btn:focus-visible {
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
}
@media (hover: hover) {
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
}
.dsh_wb_kb_rowSub {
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
}
.dsh_wb_collapsibleSummary {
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
.dsh_wb_execStepPreLabel {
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

export function adoptStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (el === null) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }
  el.textContent = CSS
  return () => {
    document.getElementById(STYLE_ID)?.remove()
  }
}
