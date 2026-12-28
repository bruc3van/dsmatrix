export interface IconProps {
  size?: number
  className?: string
}

export function BookIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.75 3.25A1.5 1.5 0 0 1 4.25 1.75H12.5v11H4.25a1.5 1.5 0 0 0-1.5 1.5v-11Z" />
      <path vectorEffect="non-scaling-stroke" d="M2.75 13.75a1.5 1.5 0 0 1 1.5-1.5H12.5v1.5a.5.5 0 0 1-.5.5H4.25a1.5 1.5 0 0 1-1.5-1.5Z" />
      <path vectorEffect="non-scaling-stroke" d="M5.5 5.25h4.25" />
      <path vectorEffect="non-scaling-stroke" d="M5.5 7.75h3" />
    </svg>
  )
}

export function FolderIcon({ size = 16, open = false, className }: IconProps & { open?: boolean }) {
  if (open) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        <path vectorEffect="non-scaling-stroke" d="M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.55a1 1 0 0 1 .76.35l.88 1.03a1 1 0 0 0 .76.35h4.55a1.5 1.5 0 0 1 1.5 1.5v.77" />
        <path vectorEffect="non-scaling-stroke" d="M1.75 12.25V7.5a1 1 0 0 1 1-1h10.5a1 1 0 0 1 .96 1.27l-1.14 4a1.5 1.5 0 0 1-1.44 1.08H3.25a1.5 1.5 0 0 1-1.5-1.5Z" />
      </svg>
    )
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.55a1 1 0 0 1 .76.35l.88 1.03a1 1 0 0 0 .76.35h4.55a1.5 1.5 0 0 1 1.5 1.5v5.77a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5V4.25Z" />
    </svg>
  )
}

export function FileIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M3.5 2.75a1 1 0 0 1 1-1h4.65l3.35 3.35v8.15a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10.5Z" />
      <path vectorEffect="non-scaling-stroke" d="M9 1.75v3.5h3.5" />
    </svg>
  )
}

export function ChevronRightIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M6.25 4.25 10 8l-3.75 3.75" />
    </svg>
  )
}

export function SearchIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle vectorEffect="non-scaling-stroke" cx="7.25" cy="7.25" r="4.5" />
      <path vectorEffect="non-scaling-stroke" d="m10.75 10.75 2.75 2.75" />
    </svg>
  )
}

export function CloseIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M4.25 4.25 11.75 11.75" />
      <path vectorEffect="non-scaling-stroke" d="M11.75 4.25 4.25 11.75" />
    </svg>
  )
}

export function CheckIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.5 6.2 4.85 8.5 9.5 3.5" />
    </svg>
  )
}

export function RefreshIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M13.25 8a5.25 5.25 0 1 1-1.54-3.71L13.25 5.8" />
      <path vectorEffect="non-scaling-stroke" d="M13.25 2.75v3.05h-3.05" />
    </svg>
  )
}

export function UploadIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M8 10.75V2.75" />
      <path vectorEffect="non-scaling-stroke" d="m4.75 6 3.25-3.25L11.25 6" />
      <path vectorEffect="non-scaling-stroke" d="M2.75 10.25v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2" />
    </svg>
  )
}

export function InboxIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.25 9.25 3.6 3.8a1.25 1.25 0 0 1 1.21-.95h6.38a1.25 1.25 0 0 1 1.21.95l1.35 5.45v2.75a1.25 1.25 0 0 1-1.25 1.25h-9a1.25 1.25 0 0 1-1.25-1.25V9.25Z" />
      <path vectorEffect="non-scaling-stroke" d="M2.25 9.25h3.25l1 1.75h3l1-1.75h3.25" />
    </svg>
  )
}

export function PinIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M8 10.5v3.25" />
      <path vectorEffect="non-scaling-stroke" d="M5.75 2.75h4.5l-.6 3.35 1.85 2.15v1.25h-7V8.25l1.85-2.15-.6-3.35Z" />
    </svg>
  )
}

export function TrashIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.75 4.25h10.5" />
      <path vectorEffect="non-scaling-stroke" d="M6 4.25V3a.75.75 0 0 1 .75-.75h2.5A.75.75 0 0 1 10 3v1.25" />
      <path vectorEffect="non-scaling-stroke" d="M4.25 4.25 4.8 12.6a1.1 1.1 0 0 0 1.1 1.03h4.2a1.1 1.1 0 0 0 1.1-1.03l.55-8.35" />
    </svg>
  )
}

export function SlidersIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.75 4.5h4.25" />
      <path vectorEffect="non-scaling-stroke" d="M10.5 4.5h2.75" />
      <circle vectorEffect="non-scaling-stroke" cx="8.75" cy="4.5" r="1.5" />
      <path vectorEffect="non-scaling-stroke" d="M2.75 11.5h2.75" />
      <path vectorEffect="non-scaling-stroke" d="M9 11.5h4.25" />
      <circle vectorEffect="non-scaling-stroke" cx="7.25" cy="11.5" r="1.5" />
    </svg>
  )
}

export function FolderPlusIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.55a1 1 0 0 1 .76.35l.88 1.03a1 1 0 0 0 .76.35h4.55a1.5 1.5 0 0 1 1.5 1.5v5.77a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5V4.25Z" />
      <path vectorEffect="non-scaling-stroke" d="M8 7v3.5" />
      <path vectorEffect="non-scaling-stroke" d="M6.25 8.75h3.5" />
    </svg>
  )
}

export function EyeIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" />
      <circle vectorEffect="non-scaling-stroke" cx="8" cy="8" r="1.75" />
    </svg>
  )
}

export function UsersIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle vectorEffect="non-scaling-stroke" cx="6" cy="5.25" r="2.25" />
      <path vectorEffect="non-scaling-stroke" d="M1.75 13c.45-2.1 2.05-3.25 4.25-3.25S9.8 10.9 10.25 13" />
      <circle vectorEffect="non-scaling-stroke" cx="11.25" cy="6" r="1.65" />
      <path vectorEffect="non-scaling-stroke" d="M11.25 9.75c1.55.15 2.65 1.15 3 2.75" />
    </svg>
  )
}

export function PlusIcon({ size = 15, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M8 3.25v9.5" />
      <path vectorEffect="non-scaling-stroke" d="M3.25 8h9.5" />
    </svg>
  )
}

export function SettingsIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle vectorEffect="non-scaling-stroke" cx="8" cy="8" r="2.25" />
      <path vectorEffect="non-scaling-stroke" d="M13.25 8a5.25 5.25 0 0 0-.08-.9l1.18-.92-1.15-2-1.42.5a5.3 5.3 0 0 0-1.56-.9L9.95 2.3H7.65l-.27 1.48a5.3 5.3 0 0 0-1.56.9l-1.42-.5-1.15 2 1.18.92a5.25 5.25 0 0 0 0 1.8l-1.18.92 1.15 2 1.42-.5c.47.38 1 .69 1.56.9l.27 1.48h2.3l.27-1.48c.56-.21 1.09-.52 1.56-.9l1.42.5 1.15-2-1.18-.92c.05-.3.08-.6.08-.9Z" />
    </svg>
  )
}

export function AlertTriangleIcon({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M6.86 2.86 1.82 11.6A1.32 1.32 0 0 0 2.96 13.6h10.08a1.32 1.32 0 0 0 1.14-2L9.14 2.86a1.32 1.32 0 0 0-2.28 0Z" />
      <path vectorEffect="non-scaling-stroke" d="M8 6v3.25" />
      <circle cx="8" cy="11.25" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function LockIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect vectorEffect="non-scaling-stroke" x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
      <path vectorEffect="non-scaling-stroke" d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  )
}
