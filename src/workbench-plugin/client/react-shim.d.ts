/**
 * Minimal React 19 & JSX declarations for typechecking the workbench client
 * bundle without adding `react` / `@types/react` to the root Electron workspace.
 */

declare namespace React {
  type Key = string | number
  type ReactNode = ReactElement | string | number | boolean | null | undefined | Iterable<ReactNode>
  interface ReactElement<P = unknown> {
    type: unknown
    props: P
    key: string | null
  }
  interface RefObject<T> {
    current: T | null
  }
  interface ChangeEvent<T = Element> {
    target: T
    currentTarget: T
  }
  interface FormEvent<T = Element> {
    preventDefault(): void
    currentTarget: T
  }
  interface MouseEvent<T = Element> {
    target: EventTarget | null
    preventDefault(): void
    stopPropagation(): void
    currentTarget: T
  }
  interface KeyboardEvent<T = Element> {
    key: string
    shiftKey?: boolean
    metaKey?: boolean
    ctrlKey?: boolean
    target: EventTarget | null
    currentTarget: T
    preventDefault(): void
    stopPropagation(): void
  }
  interface FocusEvent<T = Element> {
    target: EventTarget | null
    currentTarget: T
  }
  interface PointerEvent<T = Element> {
    target: EventTarget | null
    currentTarget: T
  }
  interface HTMLAttributes<T> {
    key?: React.Key
    ref?: RefObject<T | null>
    className?: string
    id?: string
    title?: string
    role?: string
    hidden?: boolean
    draggable?: boolean
    tabIndex?: number
    dangerouslySetInnerHTML?: { __html: string }
    style?: Record<string, string | number | undefined>
    children?: ReactNode
    onClick?: (event: MouseEvent<T>) => void
    onContextMenu?: (event: MouseEvent<T>) => void
    onKeyDown?: (event: KeyboardEvent<T>) => void
    onMouseEnter?: (event: MouseEvent<T>) => void
    onMouseLeave?: (event: MouseEvent<T>) => void
    onFocus?: (event: FocusEvent<T>) => void
    onBlur?: (event: FocusEvent<T>) => void
    onPointerDown?: (event: PointerEvent<T>) => void
    'data-side'?: 'top' | 'bottom'
    'aria-label'?: string
    'aria-hidden'?: boolean | 'true' | 'false'
    'aria-selected'?: boolean | 'true' | 'false'
    'aria-expanded'?: boolean | 'true' | 'false'
    'aria-checked'?: boolean | 'true' | 'false'
    'aria-pressed'?: boolean | 'true' | 'false'
    'aria-current'?: string | boolean
    'aria-live'?: 'off' | 'polite' | 'assertive'
    'aria-labelledby'?: string
    'aria-controls'?: string
    'aria-haspopup'?: boolean | 'true' | 'false' | 'menu' | 'listbox' | 'tree' | 'grid' | 'dialog'
    'aria-activedescendant'?: string
    'aria-modal'?: boolean | 'true' | 'false'
    'aria-disabled'?: boolean | 'true' | 'false'
  }
  interface ButtonHTMLAttributes<T> extends HTMLAttributes<T> {
    type?: 'button' | 'submit' | 'reset'
    disabled?: boolean
  }
  interface InputHTMLAttributes<T> extends HTMLAttributes<T> {
    type?: string
    name?: string
    value?: string
    placeholder?: string
    disabled?: boolean
    checked?: boolean
    required?: boolean
    accept?: string
    multiple?: boolean
    maxLength?: number
    autoComplete?: string
    inputMode?: string
    spellCheck?: boolean
    onChange?: (event: ChangeEvent<T>) => void
  }
  interface TextareaHTMLAttributes<T> extends HTMLAttributes<T> {
    value?: string
    placeholder?: string
    disabled?: boolean
    required?: boolean
    rows?: number
    maxLength?: number
    spellCheck?: boolean
    onChange?: (event: ChangeEvent<T>) => void
  }
  interface SVGAttributes<T> extends HTMLAttributes<T> {
    d?: string
    x?: number | string
    y?: number | string
    rx?: number | string
    cx?: number | string
    cy?: number | string
    r?: number | string
    width?: number | string
    height?: number | string
    viewBox?: string
    fill?: string
    fillOpacity?: number | string
    fillRule?: 'nonzero' | 'evenodd' | 'inherit'
    stroke?: string
    strokeWidth?: number | string
    strokeLinecap?: 'butt' | 'round' | 'square' | 'inherit'
    strokeLinejoin?: 'miter' | 'round' | 'bevel' | 'inherit'
    vectorEffect?: 'none' | 'non-scaling-stroke'
  }
}

declare namespace JSX {
  type Element = React.ReactElement
  interface IntrinsicAttributes {
    key?: React.Key
  }
  interface IntrinsicElements {
    div: React.HTMLAttributes<HTMLDivElement> & { ref?: React.RefObject<HTMLDivElement | null> }
    span: React.HTMLAttributes<HTMLSpanElement> & { ref?: React.RefObject<HTMLSpanElement | null> }
    p: React.HTMLAttributes<HTMLParagraphElement>
    h1: React.HTMLAttributes<HTMLHeadingElement>
    h2: React.HTMLAttributes<HTMLHeadingElement>
    h3: React.HTMLAttributes<HTMLHeadingElement>
    h4: React.HTMLAttributes<HTMLHeadingElement>
    header: React.HTMLAttributes<HTMLElement>
    section: React.HTMLAttributes<HTMLElement>
    aside: React.HTMLAttributes<HTMLElement>
    nav: React.HTMLAttributes<HTMLElement>
    footer: React.HTMLAttributes<HTMLElement>
    ul: React.HTMLAttributes<HTMLUListElement>
    li: React.HTMLAttributes<HTMLLIElement>
    code: React.HTMLAttributes<HTMLElement>
    strong: React.HTMLAttributes<HTMLElement>
    pre: React.HTMLAttributes<HTMLPreElement>
    table: React.HTMLAttributes<HTMLTableElement>
    thead: React.HTMLAttributes<HTMLTableSectionElement>
    tbody: React.HTMLAttributes<HTMLTableSectionElement>
    tr: React.HTMLAttributes<HTMLTableRowElement>
    th: React.HTMLAttributes<HTMLTableCellElement>
    td: React.HTMLAttributes<HTMLTableCellElement>
    iframe: React.HTMLAttributes<HTMLIFrameElement> & { src?: string }
    form: React.HTMLAttributes<HTMLFormElement> & { onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void }
    label: React.HTMLAttributes<HTMLLabelElement> & { htmlFor?: string }
    button: React.ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.RefObject<HTMLButtonElement | null> }
    input: React.InputHTMLAttributes<HTMLInputElement>
    textarea: React.TextareaHTMLAttributes<HTMLTextAreaElement>
    select: React.HTMLAttributes<HTMLSelectElement> & { value?: string; disabled?: boolean; onChange?: (event: React.ChangeEvent<HTMLSelectElement>) => void }
    option: React.HTMLAttributes<HTMLOptionElement> & { value?: string; disabled?: boolean }
    a: React.HTMLAttributes<HTMLAnchorElement> & { href?: string; target?: string; rel?: string; download?: string | boolean }
    details: React.HTMLAttributes<HTMLDetailsElement> & { open?: boolean; onToggle?: (event: { currentTarget: HTMLDetailsElement }) => void }
    summary: React.HTMLAttributes<HTMLElement>
    img: React.HTMLAttributes<HTMLImageElement> & { src?: string; alt?: string; width?: number | string; height?: number | string }
    dl: React.HTMLAttributes<HTMLDListElement>
    dt: React.HTMLAttributes<HTMLElement>
    dd: React.HTMLAttributes<HTMLElement>
    svg: React.SVGAttributes<SVGSVGElement>
    path: React.SVGAttributes<SVGPathElement>
    rect: React.SVGAttributes<SVGRectElement>
    circle: React.SVGAttributes<SVGCircleElement>
    line: React.SVGAttributes<SVGLineElement>
    polyline: React.SVGAttributes<SVGPolylineElement>
  }
}

declare module 'react' {
  export type ReactNode = React.ReactNode
  export type KeyboardEvent<T = Element> = React.KeyboardEvent<T>
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  export function useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]): T
  export function useRef<T>(initial: T): React.RefObject<T>
  export function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T
}

declare module 'react-dom' {
  export function createPortal(children: React.ReactNode, container: Element, key?: string | null): React.ReactNode
}

declare module 'react/jsx-runtime' {
  export const jsx: (...args: unknown[]) => JSX.Element
  export const jsxs: (...args: unknown[]) => JSX.Element
  export const Fragment: unknown
}
