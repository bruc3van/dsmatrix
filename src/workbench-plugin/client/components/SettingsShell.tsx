import type { KeyboardEvent, ReactNode } from 'react'
import type { SettingsSectionId } from '../bridge.ts'

export interface SettingsNavItem {
  id: SettingsSectionId
  label: string
  attention?: 'warn' | 'info'
}

export interface SettingsShellProps {
  variant: 'tabs' | 'pills' | 'underline'
  navLabel: string
  items: readonly SettingsNavItem[]
  activeSection: SettingsSectionId
  onSelectSection: (section: SettingsSectionId) => void
  children: ReactNode
}

export function SettingsShell({
  variant,
  navLabel,
  items,
  activeSection,
  onSelectSection,
  children,
}: SettingsShellProps) {
  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const count = items.length
    if (count === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % count
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + count) % count
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = count - 1
    }
    if (nextIndex === null) return
    const nextItem = items[nextIndex]
    if (nextItem === undefined) return
    event.preventDefault()
    onSelectSection(nextItem.id)
    if (typeof document !== 'undefined') {
      const nextEl = document.getElementById(`dsh-wb-settings-tab-${nextItem.id}`)
      if (nextEl instanceof HTMLElement) nextEl.focus()
    }
  }

  const activeTabId = `dsh-wb-settings-tab-${activeSection}`
  const panelId = `dsh-wb-settings-panel-${activeSection}`
  const isTabs = variant === 'tabs'
  const isUnderline = variant === 'underline'
  const rowClass = isTabs ? 'dsh_wb_tabsRow' : isUnderline ? 'dsh_wb_subTabsRow' : 'dsh_wb_settingsPillsRow'
  const listClass = isTabs ? 'dsh_wb_tabs' : isUnderline ? 'dsh_wb_subTabs' : 'dsh_wb_settingsPills'
  const itemClass = isTabs ? 'dsh_wb_tab' : isUnderline ? 'dsh_wb_subTab' : 'dsh_wb_filterPill'

  return (
    <>
      <div className={rowClass}>
        <div
          className={listClass}
          role="tablist"
          aria-label={navLabel}
        >
          {items.map((item, index) => {
            const selected = item.id === activeSection
            const tabId = `dsh-wb-settings-tab-${item.id}`
            return (
              <button
                key={item.id}
                id={tabId}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected ? 'true' : 'false'}
                aria-controls={selected ? panelId : undefined}
                className={`${itemClass} ${selected ? 'is-active' : ''}`}
                onClick={() => { onSelectSection(item.id) }}
                onKeyDown={(event) => { handleKeyDown(index, event) }}
              >
                <span>{item.label}</span>
                {item.attention !== undefined && (
                  <span
                    className={`dsh_wb_navDot ${item.attention === 'info' ? 'is-info' : 'is-warn'}`}
                    aria-hidden="true"
                  />
                )}
              </button>
            )
          })}
        </div>
      </div>
      <div
        id={panelId}
        className={isTabs ? 'dsh_wb_content' : 'dsh_wb_settingsPanel'}
        role="tabpanel"
        aria-labelledby={activeTabId}
      >
        {children}
      </div>
    </>
  )
}
