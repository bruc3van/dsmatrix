/**
 * Minimal React 19 & JSX declarations for typechecking the knowledge client
 * bundle without adding `react` / `@types/react` to the root workspace.
 */

declare namespace React {
  type Key = string | number
  type CSSProperties = Record<string, string | number | undefined>
  type ReactNode = ReactElement | string | number | boolean | null | undefined | Iterable<ReactNode>
  interface ReactElement<P = unknown> {
    type: unknown
    props: P
    key: string | null
  }
  interface RefObject<T> {
    current: T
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
    currentTarget: T
    preventDefault(): void
    stopPropagation(): void
  }
  interface PointerEvent<T = Element> {
    target: EventTarget | null
    currentTarget: T
    stopPropagation(): void
  }
  interface FocusEvent<T = Element> {
    target: EventTarget | null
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
  interface DragEvent<T = Element> {
    dataTransfer: { files?: unknown } | null
    target: EventTarget | null
    relatedTarget?: EventTarget | null
    currentTarget: T
    preventDefault(): void
    stopPropagation(): void
  }
  interface HTMLAttributes<T> {
    key?: React.Key
    className?: string
    id?: string
    title?: string
    role?: string
    hidden?: boolean
    tabIndex?: number
    style?: CSSProperties
    children?: ReactNode
    onClick?: (event: MouseEvent<T>) => void
    onPointerDown?: (event: PointerEvent<T>) => void
    onMouseEnter?: (event: MouseEvent<T>) => void
    onMouseLeave?: (event: MouseEvent<T>) => void
    onFocus?: (event: FocusEvent<T>) => void
    onBlur?: (event: FocusEvent<T>) => void
    onKeyDown?: (event: KeyboardEvent<T>) => void
    onDragEnter?: (event: DragEvent<T>) => void
    onDragOver?: (event: DragEvent<T>) => void
    onDragLeave?: (event: DragEvent<T>) => void
    onDragEnd?: (event: DragEvent<T>) => void
    onDrop?: (event: DragEvent<T>) => void
    'aria-label'?: string
    'aria-labelledby'?: string
    'aria-hidden'?: boolean | 'true' | 'false'
    'aria-expanded'?: boolean | 'true' | 'false'
    'aria-checked'?: boolean | 'true' | 'false' | 'mixed'
    'aria-selected'?: boolean | 'true' | 'false'
    'aria-pressed'?: boolean | 'true' | 'false'
    'aria-haspopup'?: boolean | 'true' | 'false' | 'menu' | 'listbox' | 'tree' | 'grid' | 'dialog'
    'aria-modal'?: boolean | 'true' | 'false'
    'aria-busy'?: boolean | 'true' | 'false'
    'aria-disabled'?: boolean | 'true' | 'false'
    [dataAttr: `data-${string}`]: string | number | boolean | undefined
  }
  interface ButtonHTMLAttributes<T> extends HTMLAttributes<T> {
    type?: 'button' | 'submit' | 'reset'
    disabled?: boolean
  }
  interface InputHTMLAttributes<T> extends HTMLAttributes<T> {
    type?: string
    value?: string
    placeholder?: string
    maxLength?: number
    disabled?: boolean
    checked?: boolean
    multiple?: boolean
    onChange?: (event: ChangeEvent<T>) => void
  }
  interface TextareaHTMLAttributes<T> extends HTMLAttributes<T> {
    value?: string
    placeholder?: string
    maxLength?: number
    disabled?: boolean
    rows?: number
    onChange?: (event: ChangeEvent<T>) => void
  }
  interface SelectHTMLAttributes<T> extends HTMLAttributes<T> {
    value?: string
    onChange?: (event: ChangeEvent<T>) => void
  }
  interface OptionHTMLAttributes<T> extends HTMLAttributes<T> {
    value?: string
    disabled?: boolean
  }
  interface SVGAttributes<T> extends HTMLAttributes<T> {
    d?: string
    cx?: number | string
    cy?: number | string
    r?: number | string
    width?: number | string
    height?: number | string
    viewBox?: string
    fill?: string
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
    pre: React.HTMLAttributes<HTMLPreElement>
    img: React.HTMLAttributes<HTMLImageElement> & { src?: string; alt?: string }
    object: React.HTMLAttributes<HTMLObjectElement> & { data?: string; type?: string }
    h2: React.HTMLAttributes<HTMLHeadingElement>
    h3: React.HTMLAttributes<HTMLHeadingElement>
    h4: React.HTMLAttributes<HTMLHeadingElement>
    label: React.HTMLAttributes<HTMLLabelElement>
    form: React.HTMLAttributes<HTMLFormElement> & { onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void }
    button: React.ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.RefObject<HTMLButtonElement | null> }
    input: React.InputHTMLAttributes<HTMLInputElement> & { ref?: React.RefObject<HTMLInputElement | null> | ((element: HTMLInputElement | null) => void) }
    textarea: React.TextareaHTMLAttributes<HTMLTextAreaElement>
    select: React.SelectHTMLAttributes<HTMLSelectElement>
    option: React.OptionHTMLAttributes<HTMLOptionElement>
    svg: React.SVGAttributes<SVGSVGElement>
    path: React.SVGAttributes<SVGPathElement>
    circle: React.SVGAttributes<SVGCircleElement>
    line: React.SVGAttributes<SVGLineElement> & { x1?: number | string; y1?: number | string; x2?: number | string; y2?: number | string }
    polyline: React.SVGAttributes<SVGPolylineElement> & { points?: string }
    rect: React.SVGAttributes<SVGRectElement> & { x?: number | string; y?: number | string; rx?: number | string; ry?: number | string }
  }
}

declare module 'react' {
  export type CSSProperties = React.CSSProperties
  export type KeyboardEvent<T = Element> = React.KeyboardEvent<T>
  export function useId(): string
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
  export function createPortal(children: React.ReactNode, container: Element): React.ReactElement
}

declare module 'react/jsx-runtime' {
  export const jsx: (...args: unknown[]) => JSX.Element
  export const jsxs: (...args: unknown[]) => JSX.Element
  export const Fragment: unknown
}
