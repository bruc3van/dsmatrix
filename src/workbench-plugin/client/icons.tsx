import { useEffect, useRef } from 'react'
import { logoToSafeImageUrl } from '../../../packages/protocol/src/svg-sanitize.ts'
import { PRO_BRAND_MARK_DOTS, PRO_BRAND_WHALE_PATH } from '../../pro/brand-mark.ts'
import type { WorkbenchStoreState } from './bridge.ts'

export function PinIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  )
}

export function TrackedNavIcon({
  onNavPresenceChange,
  children,
}: {
  onNavPresenceChange: (inNav: boolean) => void
  children?: React.ReactNode
}) {
  const spanRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    const inNav = spanRef.current?.closest('nav') !== null
    if (!inNav) return
    onNavPresenceChange(true)
    return () => {
      onNavPresenceChange(false)
    }
  }, [onNavPresenceChange])
  return <span ref={spanRef} className="dsh_wb_navIconWrap">{children}</span>
}

export function createTrackedNavIcon(
  kind: 'enterprise' | 'personal',
  onNavPresenceChange: (inNav: boolean) => void,
) {
  return function SidebarNavIcon({ size = 18 }: { size?: number }) {
    return (
      <TrackedNavIcon onNavPresenceChange={onNavPresenceChange}>
        {kind === 'enterprise' ? <WorkbenchNavIcon size={size} /> : <DesktopMonitorIcon size={size} />}
      </TrackedNavIcon>
    )
  }
}

export function WorkbenchNavIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 21h18" />
      <path d="M5 21V7l7-4 7 4v14" />
      <path d="M9 9h1" />
      <path d="M14 9h1" />
      <path d="M9 13h1" />
      <path d="M14 13h1" />
      <path d="M10 21v-4h4v4" />
    </svg>
  )
}

export function DesktopMonitorIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  )
}

export function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

export function RefreshIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  )
}

export function ShieldIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l7 3v5c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-3z" />
    </svg>
  )
}

export function TerminalBoxIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="m8 9 3 3-3 3M13 15h4" />
    </svg>
  )
}

export function AccountOrgIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </svg>
  )
}

export function ChevronRightIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  )
}

export function ChevronDownIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

export function CheckIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12.5 10 17.5 19 7.5" />
    </svg>
  )
}

export function SafeSvgBox({ svg, size = 24 }: { svg: string; size?: number }) {
  const safeSrc = logoToSafeImageUrl(svg)
  if (safeSrc === null) return null
  return (
    <img
      src={safeSrc}
      width={size}
      height={size}
      alt=""
      className="dsh_wb_brandMarkImg"
      style={{ width: size, height: size }}
    />
  )
}

function monogramText(name: string): string {
  const cleaned = name.trim()
  if (cleaned === '') return 'E'
  return cleaned.slice(0, 1).toUpperCase()
}

export type UseWorkbenchHook = <R>(selector: (state: WorkbenchStoreState) => R) => R

export function ProBrandMarkIcon({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 50 50"
      fill="none"
      className="dsh_wb_brandMark"
      aria-hidden="true"
    >
      {PRO_BRAND_MARK_DOTS.map((dot, index) => (
        <rect
          key={index}
          x={dot.x}
          y={dot.y}
          width={dot.size}
          height={dot.size}
          rx={dot.rx}
          fill="currentColor"
          fillOpacity={dot.opacity < 1 ? dot.opacity : undefined}
        />
      ))}
      <path d={PRO_BRAND_WHALE_PATH} fill="currentColor" fillRule="nonzero" />
    </svg>
  )
}

export function EnterpriseBrandMark({
  size = 24,
  useWorkbench,
}: {
  size?: number
  useWorkbench: UseWorkbenchHook
}) {
  const status = useWorkbench(s => s.status)
  const enterprise = status?.enterprise
  const isEnterprise = enterprise !== undefined && enterprise.mode !== 'personal'
  const branding = isEnterprise ? enterprise.branding : undefined
  const rawLogo = typeof branding?.logoSvg === 'string' ? branding.logoSvg.trim() : ''
  const safeSrc = rawLogo !== '' ? logoToSafeImageUrl(rawLogo) : null
  if (safeSrc !== null) {
    return (
      <img
        src={safeSrc}
        width={size}
        height={size}
        alt=""
        className="dsh_wb_brandMarkImg"
        style={{ width: size, height: size }}
      />
    )
  }
  const customAppName = typeof branding?.appName === 'string' ? branding.appName.trim() : ''
  if (isEnterprise && customAppName !== '') {
    return (
      <span
        className="dsh_wb_brandMarkBadge"
        style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.52)) }}
        aria-hidden="true"
      >
        {monogramText(customAppName)}
      </span>
    )
  }
  return <ProBrandMarkIcon size={size} />
}

export function CloudForwardIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 11.5H11.5C13 11.5 14 10.5 14 9.1C14 7.8 13.1 6.8 11.8 6.6C11.4 4.8 9.8 3.5 7.9 3.5C5.9 3.5 4.2 5 4 7C2.8 7.2 2 8.2 2 9.4C2 10.6 3 11.5 4.5 11.5Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8 9.75V6.25M8 6.25L6.5 7.75M8 6.25L9.5 7.75"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function SettingsGearIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}

export function PlusIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

export function CloseIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  )
}

export function EnterpriseBrandName({
  useWorkbench,
}: {
  useWorkbench: UseWorkbenchHook
}) {
  const status = useWorkbench(s => s.status)
  const enterprise = status?.enterprise
  const isEnterprise = enterprise !== undefined && enterprise.mode !== 'personal'
  const customAppName = isEnterprise && typeof enterprise.branding?.appName === 'string'
    ? enterprise.branding.appName.trim()
    : ''
  const name = customAppName !== '' ? customAppName : 'DSMatrix'
  return <span className="dsh_wb_brandName">{name}</span>
}
