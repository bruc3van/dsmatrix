import { releaseNotesCss } from '../shared/release-notes.ts'

export const LAYOUT_BASE_CSS = `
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
}`
