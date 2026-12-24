import type { ClassProp, FictNode, FictVNode, Ref, StyleProp } from './types'

// The value is a symbol. The call signature only lets TypeScript accept
// `<Fragment key={id}>` as a JSX tag.
type FictFragmentSymbol = symbol & { readonly __fictFragmentBrand: 'fict:fragment' } & ((props: {
    children?: FictNode | FictNode[]
  }) => FictNode)

export const Fragment = /* @__PURE__ */ Symbol.for('fict:fragment') as FictFragmentSymbol

// Defer inference from the props argument so the component defines its accepted props.
type FactoryProps<Props> = [Props][Props extends unknown ? 0 : never] & object

export function jsx<Props extends object | undefined>(
  type: string | typeof Fragment | ((props: Props) => FictNode),
  props: FactoryProps<Props>,
  key?: FictVNode['key'],
): FictNode
export function jsx(
  type: string | typeof Fragment | ((props: Record<string, unknown>) => FictNode),
  props: Record<string, unknown>,
  key?: FictVNode['key'],
): FictNode {
  return { type, props, key }
}

export const jsxs = jsx
export const jsxDEV = jsx

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace JSX {
  export type Element = FictNode

  /**
   * The event that a handler attribute receives: `currentTarget` is the element
   * that has the handler, for example
   * `(event: JSX.TargetedEvent<HTMLInputElement, KeyboardEvent>) => void`.
   */
  export type TargetedEvent<
    CurrentTarget extends EventTarget,
    E = Event,
    Target = TargetWithin<CurrentTarget>,
  > = E & { readonly currentTarget: CurrentTarget; readonly target: Target }

  export interface IntrinsicAttributes {
    key?: FictVNode['key']
  }

  export interface IntrinsicElements {
    // Document structure
    html: HTMLAttributes<HTMLHtmlElement>
    head: HTMLAttributes<HTMLHeadElement>
    body: HTMLAttributes<HTMLBodyElement>
    title: HTMLAttributes<HTMLTitleElement>
    base: BaseHTMLAttributes<HTMLBaseElement>
    meta: MetaHTMLAttributes<HTMLMetaElement>
    link: LinkHTMLAttributes<HTMLLinkElement>
    style: StyleHTMLAttributes<HTMLStyleElement>
    script: ScriptHTMLAttributes<HTMLScriptElement>
    noscript: HTMLAttributes<HTMLElement>

    // Layout & Semantic
    div: HTMLAttributes<HTMLDivElement>
    span: HTMLAttributes<HTMLSpanElement>
    main: HTMLAttributes<HTMLElement>
    header: HTMLAttributes<HTMLElement>
    footer: HTMLAttributes<HTMLElement>
    section: HTMLAttributes<HTMLElement>
    article: HTMLAttributes<HTMLElement>
    aside: HTMLAttributes<HTMLElement>
    nav: HTMLAttributes<HTMLElement>
    address: HTMLAttributes<HTMLElement>
    search: HTMLAttributes<HTMLElement>

    // Headings
    h1: HTMLAttributes<HTMLHeadingElement>
    h2: HTMLAttributes<HTMLHeadingElement>
    h3: HTMLAttributes<HTMLHeadingElement>
    h4: HTMLAttributes<HTMLHeadingElement>
    h5: HTMLAttributes<HTMLHeadingElement>
    h6: HTMLAttributes<HTMLHeadingElement>
    hgroup: HTMLAttributes<HTMLElement>

    // Text content
    p: HTMLAttributes<HTMLParagraphElement>
    blockquote: BlockquoteHTMLAttributes<HTMLQuoteElement>
    pre: HTMLAttributes<HTMLPreElement>
    figure: HTMLAttributes<HTMLElement>
    figcaption: HTMLAttributes<HTMLElement>
    hr: HTMLAttributes<HTMLHRElement>
    br: HTMLAttributes<HTMLBRElement>
    wbr: HTMLAttributes<HTMLElement>

    // Inline text semantics
    a: AnchorHTMLAttributes<HTMLAnchorElement>
    abbr: HTMLAttributes<HTMLElement>
    b: HTMLAttributes<HTMLElement>
    bdi: HTMLAttributes<HTMLElement>
    bdo: HTMLAttributes<HTMLElement>
    cite: HTMLAttributes<HTMLElement>
    code: HTMLAttributes<HTMLElement>
    data: DataHTMLAttributes<HTMLDataElement>
    del: EditHTMLAttributes<HTMLModElement>
    dfn: HTMLAttributes<HTMLElement>
    em: HTMLAttributes<HTMLElement>
    i: HTMLAttributes<HTMLElement>
    ins: EditHTMLAttributes<HTMLModElement>
    kbd: HTMLAttributes<HTMLElement>
    mark: HTMLAttributes<HTMLElement>
    q: QuoteHTMLAttributes<HTMLQuoteElement>
    rp: HTMLAttributes<HTMLElement>
    rt: HTMLAttributes<HTMLElement>
    ruby: HTMLAttributes<HTMLElement>
    s: HTMLAttributes<HTMLElement>
    samp: HTMLAttributes<HTMLElement>
    small: HTMLAttributes<HTMLElement>
    strong: HTMLAttributes<HTMLElement>
    sub: HTMLAttributes<HTMLElement>
    sup: HTMLAttributes<HTMLElement>
    time: TimeHTMLAttributes<HTMLTimeElement>
    u: HTMLAttributes<HTMLElement>
    var: HTMLAttributes<HTMLElement>

    // Lists
    ul: HTMLAttributes<HTMLUListElement>
    ol: OlHTMLAttributes<HTMLOListElement>
    li: LiHTMLAttributes<HTMLLIElement>
    dl: HTMLAttributes<HTMLDListElement>
    dt: HTMLAttributes<HTMLElement>
    dd: HTMLAttributes<HTMLElement>
    menu: HTMLAttributes<HTMLMenuElement>

    // Tables
    table: TableHTMLAttributes<HTMLTableElement>
    caption: HTMLAttributes<HTMLTableCaptionElement>
    colgroup: ColgroupHTMLAttributes<HTMLTableColElement>
    col: ColHTMLAttributes<HTMLTableColElement>
    thead: HTMLAttributes<HTMLTableSectionElement>
    tbody: HTMLAttributes<HTMLTableSectionElement>
    tfoot: HTMLAttributes<HTMLTableSectionElement>
    tr: HTMLAttributes<HTMLTableRowElement>
    th: ThHTMLAttributes<HTMLTableCellElement>
    td: TdHTMLAttributes<HTMLTableCellElement>

    // Forms
    form: FormHTMLAttributes<HTMLFormElement>
    fieldset: FieldsetHTMLAttributes<HTMLFieldSetElement>
    legend: HTMLAttributes<HTMLLegendElement>
    label: LabelHTMLAttributes<HTMLLabelElement>
    input: InputHTMLAttributes<HTMLInputElement>
    button: ButtonHTMLAttributes<HTMLButtonElement>
    select: SelectHTMLAttributes<HTMLSelectElement>
    datalist: HTMLAttributes<HTMLDataListElement>
    optgroup: OptgroupHTMLAttributes<HTMLOptGroupElement>
    option: OptionHTMLAttributes<HTMLOptionElement>
    textarea: TextareaHTMLAttributes<HTMLTextAreaElement>
    output: OutputHTMLAttributes<HTMLOutputElement>
    progress: ProgressHTMLAttributes<HTMLProgressElement>
    meter: MeterHTMLAttributes<HTMLMeterElement>

    // Interactive
    details: DetailsHTMLAttributes<HTMLDetailsElement>
    summary: HTMLAttributes<HTMLElement>
    dialog: DialogHTMLAttributes<HTMLDialogElement>

    // Media
    img: ImgHTMLAttributes<HTMLImageElement>
    picture: HTMLAttributes<HTMLPictureElement>
    source: SourceHTMLAttributes<HTMLSourceElement>
    audio: MediaHTMLAttributes<HTMLAudioElement>
    video: MediaHTMLAttributes<HTMLVideoElement>
    track: TrackHTMLAttributes<HTMLTrackElement>
    map: MapHTMLAttributes<HTMLMapElement>
    area: AreaHTMLAttributes<HTMLAreaElement>

    // Embedded content
    iframe: IframeHTMLAttributes<HTMLIFrameElement>
    embed: EmbedHTMLAttributes<HTMLEmbedElement>
    object: ObjectHTMLAttributes<HTMLObjectElement>
    param: ParamHTMLAttributes<HTMLParamElement>
    canvas: CanvasHTMLAttributes<HTMLCanvasElement>

    // SVG: containers
    svg: SVGAttributes<SVGSVGElement>
    g: SVGAttributes<SVGGElement>
    defs: SVGAttributes<SVGDefsElement>
    symbol: SVGContainerAttributes<SVGSymbolElement>
    use: SVGAttributes<SVGUseElement>
    switch: SVGAttributes<SVGSwitchElement>
    view: SVGAttributes<SVGViewElement>
    foreignObject: SVGAttributes<SVGForeignObjectElement>
    image: SVGImageAttributes<SVGImageElement>
    desc: SVGAttributes<SVGDescElement>
    metadata: SVGAttributes<SVGMetadataElement>

    // SVG: shapes
    path: SVGAttributes<SVGPathElement>
    circle: SVGAttributes<SVGCircleElement>
    rect: SVGAttributes<SVGRectElement>
    line: SVGAttributes<SVGLineElement>
    polyline: SVGAttributes<SVGPolylineElement>
    polygon: SVGAttributes<SVGPolygonElement>
    ellipse: SVGAttributes<SVGEllipseElement>

    // SVG: text
    text: SVGTextAttributes<SVGTextElement>
    tspan: SVGTextAttributes<SVGTSpanElement>
    textPath: SVGTextAttributes<SVGTextPathElement>

    // SVG: paint servers, clipping and markers
    linearGradient: SVGGradientAttributes<SVGLinearGradientElement>
    radialGradient: SVGGradientAttributes<SVGRadialGradientElement>
    stop: SVGGradientAttributes<SVGStopElement>
    pattern: SVGContainerAttributes<SVGPatternElement>
    clipPath: SVGContainerAttributes<SVGClipPathElement>
    mask: SVGContainerAttributes<SVGMaskElement>
    marker: SVGContainerAttributes<SVGMarkerElement>

    // SVG: animation
    animate: SVGAnimationAttributes<SVGAnimateElement>
    animateMotion: SVGAnimationAttributes<SVGAnimateMotionElement>
    animateTransform: SVGAnimationAttributes<SVGAnimateTransformElement>
    mpath: SVGAnimationAttributes<SVGMPathElement>
    set: SVGAnimationAttributes<SVGSetElement>

    // SVG: filters
    filter: SVGFilterAttributes<SVGFilterElement>
    feBlend: SVGFilterAttributes<SVGFEBlendElement>
    feColorMatrix: SVGFilterAttributes<SVGFEColorMatrixElement>
    feComponentTransfer: SVGFilterAttributes<SVGFEComponentTransferElement>
    feComposite: SVGFilterAttributes<SVGFECompositeElement>
    feConvolveMatrix: SVGFilterAttributes<SVGFEConvolveMatrixElement>
    feDiffuseLighting: SVGFilterAttributes<SVGFEDiffuseLightingElement>
    feDisplacementMap: SVGFilterAttributes<SVGFEDisplacementMapElement>
    feDistantLight: SVGFilterAttributes<SVGFEDistantLightElement>
    feDropShadow: SVGFilterAttributes<SVGFEDropShadowElement>
    feFlood: SVGFilterAttributes<SVGFEFloodElement>
    feFuncA: SVGFilterAttributes<SVGFEFuncAElement>
    feFuncB: SVGFilterAttributes<SVGFEFuncBElement>
    feFuncG: SVGFilterAttributes<SVGFEFuncGElement>
    feFuncR: SVGFilterAttributes<SVGFEFuncRElement>
    feGaussianBlur: SVGFilterAttributes<SVGFEGaussianBlurElement>
    feImage: SVGFilterAttributes<SVGFEImageElement>
    feMerge: SVGFilterAttributes<SVGFEMergeElement>
    feMergeNode: SVGFilterAttributes<SVGFEMergeNodeElement>
    feMorphology: SVGFilterAttributes<SVGFEMorphologyElement>
    feOffset: SVGFilterAttributes<SVGFEOffsetElement>
    fePointLight: SVGFilterAttributes<SVGFEPointLightElement>
    feSpecularLighting: SVGFilterAttributes<SVGFESpecularLightingElement>
    feSpotLight: SVGFilterAttributes<SVGFESpotLightElement>
    feTile: SVGFilterAttributes<SVGFETileElement>
    feTurbulence: SVGFilterAttributes<SVGFETurbulenceElement>

    // MathML
    math: MathMLAttributes<MathMLElement>
    annotation: MathMLAttributes<MathMLElement>
    'annotation-xml': MathMLAttributes<MathMLElement>
    maction: MathMLAttributes<MathMLElement>
    merror: MathMLAttributes<MathMLElement>
    mfrac: MathMLAttributes<MathMLElement>
    mi: MathMLAttributes<MathMLElement>
    mmultiscripts: MathMLAttributes<MathMLElement>
    mn: MathMLAttributes<MathMLElement>
    mo: MathMLAttributes<MathMLElement>
    mover: MathMLAttributes<MathMLElement>
    mpadded: MathMLAttributes<MathMLElement>
    mphantom: MathMLAttributes<MathMLElement>
    mprescripts: MathMLAttributes<MathMLElement>
    mroot: MathMLAttributes<MathMLElement>
    mrow: MathMLAttributes<MathMLElement>
    ms: MathMLAttributes<MathMLElement>
    mspace: MathMLAttributes<MathMLElement>
    msqrt: MathMLAttributes<MathMLElement>
    mstyle: MathMLAttributes<MathMLElement>
    msub: MathMLAttributes<MathMLElement>
    msubsup: MathMLAttributes<MathMLElement>
    msup: MathMLAttributes<MathMLElement>
    mtable: MathMLAttributes<MathMLElement>
    mtd: MathMLAttributes<MathMLElement>
    mtext: MathMLAttributes<MathMLElement>
    mtr: MathMLAttributes<MathMLElement>
    munder: MathMLAttributes<MathMLElement>
    munderover: MathMLAttributes<MathMLElement>
    semantics: MathMLAttributes<MathMLElement>

    // Web components / other
    template: TemplateHTMLAttributes<HTMLTemplateElement>
    slot: SlotHTMLAttributes<HTMLSlotElement>
  }

  export interface ElementChildrenAttribute {
    children: unknown
  }
}

// ============================================================================
// Events
// ============================================================================

// An element also handles the events of its descendants. Text controls have no
// child elements, so they are the target of every event that they receive.
type TargetWithin<T> = T extends HTMLInputElement | HTMLTextAreaElement ? T : Element

// Input and change events of a select target the select and not its options.
type ValueTargetWithin<T> = T extends HTMLSelectElement ? T : TargetWithin<T>

/**
 * Handler attributes for a map of events. `onClick$` marks a resumable handler,
 * `onClickCapture` listens in the capture phase.
 */
type EventHandlers<T extends Element, Events, Target, Suffix extends string = ''> = {
  [Name in keyof Events & string as `on${Name}${Suffix}`]?:
    | ((event: JSX.TargetedEvent<T, Events[Name], Target>) => void)
    | undefined
}

/** Events that also reach the ancestors of the element they happen to. */
interface BubblingEvents {
  // Mouse
  Click: MouseEvent
  DblClick: MouseEvent
  ContextMenu: MouseEvent
  MouseDown: MouseEvent
  MouseUp: MouseEvent
  MouseMove: MouseEvent
  MouseOver: MouseEvent
  MouseOut: MouseEvent
  Wheel: WheelEvent

  // Pointer
  PointerDown: PointerEvent
  PointerUp: PointerEvent
  PointerMove: PointerEvent
  PointerOver: PointerEvent
  PointerOut: PointerEvent
  PointerCancel: PointerEvent

  // Touch
  TouchStart: TouchEvent
  TouchMove: TouchEvent
  TouchEnd: TouchEvent
  TouchCancel: TouchEvent

  // Drag
  Drag: DragEvent
  DragStart: DragEvent
  DragEnd: DragEvent
  DragEnter: DragEvent
  DragLeave: DragEvent
  DragOver: DragEvent
  Drop: DragEvent

  // Keyboard
  KeyDown: KeyboardEvent
  KeyUp: KeyboardEvent
  KeyPress: KeyboardEvent

  // Forms
  Submit: SubmitEvent
  Reset: Event

  // Animation and transition
  AnimationStart: AnimationEvent
  AnimationEnd: AnimationEvent
  AnimationIteration: AnimationEvent
  TransitionEnd: TransitionEvent
}

/** Bubbling events that are typed without suffix only. */
interface OtherBubblingEvents {
  AuxClick: MouseEvent
  /** The React spelling of `DblClick`. */
  DoubleClick: MouseEvent
  GotPointerCapture: PointerEvent
  LostPointerCapture: PointerEvent
  BeforeInput: InputEvent
  CompositionStart: CompositionEvent
  CompositionUpdate: CompositionEvent
  CompositionEnd: CompositionEvent
  Copy: ClipboardEvent
  Cut: ClipboardEvent
  Paste: ClipboardEvent
  FocusIn: FocusEvent
  FocusOut: FocusEvent
  Select: Event
  SelectStart: Event
  SelectionChange: Event
  FormData: FormDataEvent
  AnimationCancel: AnimationEvent
  TransitionStart: TransitionEvent
  TransitionRun: TransitionEvent
  TransitionCancel: TransitionEvent
  BeforeMatch: Event
  FullscreenChange: Event
  FullscreenError: Event
}

interface ValueEvents {
  Input: InputEvent
  Change: Event
}

/** Events that do not bubble: the element with the handler is their target. */
interface OwnEvents {
  Focus: FocusEvent
  Blur: FocusEvent
  MouseEnter: MouseEvent
  MouseLeave: MouseEvent
  PointerEnter: PointerEvent
  PointerLeave: PointerEvent
  Scroll: Event
  Load: Event
  Error: Event
}

/** Events that do not bubble and are typed without suffix only. */
interface OtherOwnEvents {
  ScrollEnd: Event
  Abort: Event
  Invalid: Event
  // TypeScript 5.9's DOM library does not declare CommandEvent.
  Command: Event & { readonly command: string; readonly source: Element | null }
  BeforeToggle: ToggleEvent
  Toggle: ToggleEvent
}

interface MediaEvents {
  LoadStart: Event
  Progress: Event
  Suspend: Event
  Emptied: Event
  Stalled: Event
  LoadedMetadata: Event
  LoadedData: Event
  CanPlay: Event
  CanPlayThrough: Event
  Playing: Event
  Waiting: Event
  Seeking: Event
  Seeked: Event
  Ended: Event
  DurationChange: Event
  TimeUpdate: Event
  Play: Event
  Pause: Event
  RateChange: Event
  VolumeChange: Event
  Resize: Event
  Encrypted: MediaEncryptedEvent
  EnterPictureInPicture: PictureInPictureEvent
  LeavePictureInPicture: PictureInPictureEvent
}

interface EventAttributes<T extends Element>
  extends
    EventHandlers<T, BubblingEvents, TargetWithin<T>, '' | '$'>,
    EventHandlers<T, ValueEvents, ValueTargetWithin<T>, '' | '$'>,
    EventHandlers<T, OwnEvents, T, '' | '$'>,
    EventHandlers<T, OtherBubblingEvents, TargetWithin<T>>,
    EventHandlers<T, OtherOwnEvents, T> {}

// ============================================================================
// Base Attributes
// ============================================================================

// Wrapper components use types such as `Omit<JSX.IntrinsicElements[Tag], 'ref'>`.
// TypeScript cannot compute them for a union of tags when the numbers of names
// of two elements multiply to 100,000 or more, so no element should have more
// than about 310 names. Attributes of a few elements belong to those elements.

type CrossOrigin = 'anonymous' | 'use-credentials' | ''

interface CommonAttributes<T extends Element> extends EventAttributes<T> {
  // Children
  children?: FictNode | FictNode[]
  /** Raw markup. It replaces the children and is not escaped. */
  innerHTML?: string | undefined
  /** The React spelling of `innerHTML`. */
  dangerouslySetInnerHTML?: { __html: string } | null | undefined
  textContent?: string | number | null | undefined

  // JSX special attributes
  key?: string | number | undefined
  ref?: Ref<T> | null | undefined

  // Core attributes
  id?: string | undefined
  class?: ClassProp | false
  /** The React spelling of `class`. */
  className?: string | undefined
  style?: StyleProp | false
  title?: string | undefined
  lang?: string | undefined
  dir?: 'ltr' | 'rtl' | 'auto' | undefined
  hidden?: boolean | '' | 'hidden' | 'until-found' | undefined
  tabIndex?: number | undefined
  draggable?: boolean | 'true' | 'false' | undefined
  contentEditable?: boolean | 'true' | 'false' | 'inherit' | 'plaintext-only' | undefined
  spellCheck?: boolean | 'true' | 'false' | undefined
  translate?: 'yes' | 'no' | undefined
  inert?: boolean | undefined
  popover?: boolean | '' | 'auto' | 'manual' | 'hint' | undefined
  accessKey?: string | undefined
  autoFocus?: boolean | undefined
  autofocus?: boolean | undefined
  nonce?: string | undefined

  // Shadow DOM
  part?: string | undefined
  slot?: string | undefined

  // ARIA
  role?: string | undefined
  'aria-activedescendant'?: string | undefined
  'aria-atomic'?: boolean | 'true' | 'false' | undefined
  'aria-autocomplete'?: 'none' | 'inline' | 'list' | 'both' | undefined
  'aria-braillelabel'?: string | undefined
  'aria-brailleroledescription'?: string | undefined
  'aria-busy'?: boolean | 'true' | 'false' | undefined
  'aria-checked'?: boolean | 'true' | 'false' | 'mixed' | undefined
  'aria-colcount'?: number | undefined
  'aria-colindex'?: number | undefined
  'aria-colindextext'?: string | undefined
  'aria-colspan'?: number | undefined
  'aria-controls'?: string | undefined
  'aria-current'?:
    | boolean
    | 'true'
    | 'false'
    | 'page'
    | 'step'
    | 'location'
    | 'date'
    | 'time'
    | undefined
  'aria-describedby'?: string | undefined
  'aria-description'?: string | undefined
  'aria-details'?: string | undefined
  'aria-disabled'?: boolean | 'true' | 'false' | undefined
  'aria-errormessage'?: string | undefined
  'aria-expanded'?: boolean | 'true' | 'false' | undefined
  'aria-flowto'?: string | undefined
  'aria-haspopup'?:
    | boolean
    | 'true'
    | 'false'
    | 'menu'
    | 'listbox'
    | 'tree'
    | 'grid'
    | 'dialog'
    | undefined
  'aria-hidden'?: boolean | 'true' | 'false' | undefined
  'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling' | undefined
  'aria-keyshortcuts'?: string | undefined
  'aria-label'?: string | undefined
  'aria-labelledby'?: string | undefined
  'aria-level'?: number | undefined
  'aria-live'?: 'off' | 'polite' | 'assertive' | undefined
  'aria-modal'?: boolean | 'true' | 'false' | undefined
  'aria-multiline'?: boolean | 'true' | 'false' | undefined
  'aria-multiselectable'?: boolean | 'true' | 'false' | undefined
  'aria-orientation'?: 'horizontal' | 'vertical' | undefined
  'aria-owns'?: string | undefined
  'aria-placeholder'?: string | undefined
  'aria-posinset'?: number | undefined
  'aria-pressed'?: boolean | 'true' | 'false' | 'mixed' | undefined
  'aria-readonly'?: boolean | 'true' | 'false' | undefined
  'aria-relevant'?: string | undefined
  'aria-required'?: boolean | 'true' | 'false' | undefined
  'aria-roledescription'?: string | undefined
  'aria-rowcount'?: number | undefined
  'aria-rowindex'?: number | undefined
  'aria-rowindextext'?: string | undefined
  'aria-rowspan'?: number | undefined
  'aria-selected'?: boolean | 'true' | 'false' | undefined
  'aria-setsize'?: number | undefined
  'aria-sort'?: 'none' | 'ascending' | 'descending' | 'other' | undefined
  'aria-valuemax'?: number | undefined
  'aria-valuemin'?: number | undefined
  'aria-valuenow'?: number | undefined
  'aria-valuetext'?: string | undefined

  // Data attributes via index signature
  [key: `data-${string}`]: string | number | boolean | undefined
}

interface HTMLAttributes<T extends Element>
  extends
    CommonAttributes<T>,
    // A capturing listener also sees the events of descendants that do not bubble.
    EventHandlers<T, BubblingEvents & OwnEvents, TargetWithin<T>, 'Capture'>,
    EventHandlers<T, ValueEvents, ValueTargetWithin<T>, 'Capture'>,
    EventHandlers<
      T,
      Pick<BubblingEvents, 'TouchMove' | 'TouchStart' | 'Wheel'>,
      TargetWithin<T>,
      'Passive'
    > {
  // Text input
  autoCapitalize?: string | undefined
  autoCorrect?: string | undefined
  enterKeyHint?: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send' | undefined
  inputMode?:
    | 'none'
    | 'text'
    | 'decimal'
    | 'numeric'
    | 'tel'
    | 'search'
    | 'email'
    | 'url'
    | undefined

  // Microdata
  itemID?: string | undefined
  itemProp?: string | undefined
  itemRef?: string | undefined
  itemScope?: boolean | undefined
  itemType?: string | undefined

  // Shadow DOM
  exportParts?: string | undefined
}

// ============================================================================
// Specialized Attribute Interfaces
// ============================================================================

interface AnchorHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  href?: string | undefined
  target?: '_self' | '_blank' | '_parent' | '_top' | (string & {}) | undefined
  rel?: string | undefined
  download?: boolean | string | undefined
  hrefLang?: string | undefined
  hreflang?: string | undefined
  type?: string | undefined
  referrerPolicy?: ReferrerPolicy | undefined
  ping?: string | undefined
}

interface BaseHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  href?: string | undefined
  target?: string | undefined
}

/** Form attributes that a submit button can override. */
interface SubmitterHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  form?: string | undefined
  formAction?: string | undefined
  formEncType?: string | undefined
  formMethod?: string | undefined
  formNoValidate?: boolean | undefined
  formTarget?: string | undefined
  popoverTarget?: string | undefined
  popovertarget?: string | undefined
  popoverTargetAction?: 'show' | 'hide' | 'toggle' | undefined
  popovertargetaction?: 'show' | 'hide' | 'toggle' | undefined
}

interface ButtonHTMLAttributes<T extends Element> extends SubmitterHTMLAttributes<T> {
  type?: 'button' | 'submit' | 'reset' | undefined
  disabled?: boolean | undefined
  name?: string | undefined
  value?: string | undefined
  command?: string | undefined
  commandFor?: string | undefined
}

interface InputHTMLAttributes<T extends Element>
  extends SubmitterHTMLAttributes<T>, EventHandlers<T, { Cancel: Event }, T> {
  type?: string | undefined
  value?: string | number | readonly string[] | undefined
  defaultValue?: string | number | readonly string[] | undefined
  checked?: boolean | undefined
  defaultChecked?: boolean | undefined
  /** Shows a checkbox as neither checked nor unchecked. */
  indeterminate?: boolean | undefined
  disabled?: boolean | undefined
  placeholder?: string | undefined
  name?: string | undefined
  required?: boolean | undefined
  readOnly?: boolean | undefined
  readonly?: boolean | undefined
  multiple?: boolean | undefined
  min?: number | string | undefined
  max?: number | string | undefined
  minLength?: number | undefined
  maxLength?: number | undefined
  step?: number | string | undefined
  pattern?: string | undefined
  size?: number | undefined
  accept?: string | undefined
  capture?: boolean | 'user' | 'environment' | undefined
  webkitdirectory?: boolean | undefined
  list?: string | undefined
  autoComplete?: string | undefined
  dirName?: string | undefined
  height?: number | string | undefined
  width?: number | string | undefined
  alt?: string | undefined
  src?: string | undefined
}

interface FormHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  action?: string | undefined
  method?: 'get' | 'post' | 'dialog' | 'GET' | 'POST' | undefined
  encType?: string | undefined
  target?: string | undefined
  name?: string | undefined
  noValidate?: boolean | undefined
  autoComplete?: 'on' | 'off' | undefined
  acceptCharset?: string | undefined
  rel?: string | undefined
}

interface ImgHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  src?: string | undefined
  alt?: string | undefined
  width?: number | string | undefined
  height?: number | string | undefined
  srcSet?: string | undefined
  sizes?: string | undefined
  loading?: 'eager' | 'lazy' | undefined
  decoding?: 'async' | 'auto' | 'sync' | undefined
  crossOrigin?: CrossOrigin | undefined
  referrerPolicy?: ReferrerPolicy | undefined
  useMap?: string | undefined
  isMap?: boolean | undefined
  fetchPriority?: 'auto' | 'high' | 'low' | undefined
}

interface TextareaHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: string | number | undefined
  defaultValue?: string | undefined
  disabled?: boolean | undefined
  placeholder?: string | undefined
  name?: string | undefined
  form?: string | undefined
  required?: boolean | undefined
  readOnly?: boolean | undefined
  readonly?: boolean | undefined
  rows?: number | undefined
  cols?: number | undefined
  minLength?: number | undefined
  maxLength?: number | undefined
  wrap?: 'hard' | 'soft' | 'off' | undefined
  autoComplete?: string | undefined
  dirName?: string | undefined
}

interface SelectHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: string | number | readonly string[] | undefined
  defaultValue?: string | number | readonly string[] | undefined
  disabled?: boolean | undefined
  name?: string | undefined
  form?: string | undefined
  required?: boolean | undefined
  multiple?: boolean | undefined
  size?: number | undefined
  autoComplete?: string | undefined
}

interface OptionHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: string | number | undefined
  disabled?: boolean | undefined
  selected?: boolean | undefined
  label?: string | undefined
}

interface OptgroupHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  disabled?: boolean | undefined
  label?: string | undefined
}

interface LabelHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  for?: string | undefined
  htmlFor?: string | undefined
  form?: string | undefined
}

interface FieldsetHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  disabled?: boolean | undefined
  name?: string | undefined
  form?: string | undefined
}

interface OutputHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  for?: string | undefined
  htmlFor?: string | undefined
  form?: string | undefined
  name?: string | undefined
}

interface ProgressHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: number | string | undefined
  max?: number | string | undefined
}

interface MeterHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: number | string | undefined
  min?: number | string | undefined
  max?: number | string | undefined
  low?: number | string | undefined
  high?: number | string | undefined
  optimum?: number | string | undefined
}

// Table elements
interface TableHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  cellPadding?: number | string | undefined
  cellSpacing?: number | string | undefined
  border?: number | string | undefined
  summary?: string | undefined
}

interface ThHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  colSpan?: number | undefined
  rowSpan?: number | undefined
  scope?: 'row' | 'col' | 'rowgroup' | 'colgroup' | undefined
  abbr?: string | undefined
  headers?: string | undefined
}

interface TdHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  colSpan?: number | undefined
  rowSpan?: number | undefined
  headers?: string | undefined
}

interface ColHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  span?: number | undefined
}

interface ColgroupHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  span?: number | undefined
}

// List elements
interface OlHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  start?: number | undefined
  reversed?: boolean | undefined
  type?: '1' | 'a' | 'A' | 'i' | 'I' | undefined
}

interface LiHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: number | undefined
}

// Media elements
interface MediaHTMLAttributes<T extends Element>
  extends HTMLAttributes<T>, EventHandlers<T, MediaEvents, T> {
  src?: string | undefined
  controls?: boolean | undefined
  controlsList?: string | undefined
  autoPlay?: boolean | undefined
  loop?: boolean | undefined
  muted?: boolean | undefined
  defaultMuted?: boolean | undefined
  preload?: 'none' | 'metadata' | 'auto' | undefined
  crossOrigin?: CrossOrigin | undefined
  disableRemotePlayback?: boolean | undefined
  poster?: string | undefined // video only
  width?: number | string | undefined // video only
  height?: number | string | undefined // video only
  playsInline?: boolean | undefined // video only
  disablePictureInPicture?: boolean | undefined // video only
}

interface SourceHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  src?: string | undefined
  srcSet?: string | undefined
  sizes?: string | undefined
  type?: string | undefined
  media?: string | undefined
  width?: number | string | undefined
  height?: number | string | undefined
}

interface TrackHTMLAttributes<T extends Element>
  extends HTMLAttributes<T>, EventHandlers<T, { CueChange: Event }, T> {
  src?: string | undefined
  srcLang?: string | undefined
  label?: string | undefined
  kind?: 'subtitles' | 'captions' | 'descriptions' | 'chapters' | 'metadata' | undefined
  default?: boolean | undefined
}

// Embedded content
interface IframeHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  src?: string | undefined
  srcDoc?: string | undefined
  name?: string | undefined
  width?: number | string | undefined
  height?: number | string | undefined
  allow?: string | undefined
  allowFullScreen?: boolean | undefined
  frameBorder?: number | string | undefined
  scrolling?: string | undefined
  sandbox?: string | undefined
  loading?: 'eager' | 'lazy' | undefined
  referrerPolicy?: ReferrerPolicy | undefined
}

interface EmbedHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  src?: string | undefined
  type?: string | undefined
  width?: number | string | undefined
  height?: number | string | undefined
}

interface ObjectHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  data?: string | undefined
  type?: string | undefined
  name?: string | undefined
  width?: number | string | undefined
  height?: number | string | undefined
  form?: string | undefined
  useMap?: string | undefined
}

interface ParamHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  name?: string | undefined
  value?: string | undefined
}

interface CanvasHTMLAttributes<T extends Element>
  extends HTMLAttributes<T>, EventHandlers<T, { ContextLost: Event; ContextRestored: Event }, T> {
  width?: number | string | undefined
  height?: number | string | undefined
}

interface MapHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  name?: string | undefined
}

interface AreaHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  alt?: string | undefined
  coords?: string | undefined
  href?: string | undefined
  hrefLang?: string | undefined
  hreflang?: string | undefined
  download?: boolean | string | undefined
  rel?: string | undefined
  shape?: 'rect' | 'circle' | 'poly' | 'default' | undefined
  target?: string | undefined
  referrerPolicy?: ReferrerPolicy | undefined
  ping?: string | undefined
}

// Interactive elements
interface DetailsHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  open?: boolean | undefined
  name?: string | undefined
}

// A file input inside the dialog also sends it `cancel` events.
interface DialogHTMLAttributes<T extends Element>
  extends
    HTMLAttributes<T>,
    EventHandlers<T, { Close: Event }, T>,
    EventHandlers<T, { Cancel: Event }, Element> {
  open?: boolean | undefined
  closedBy?: 'any' | 'closerequest' | 'none' | undefined
}

// Other elements
interface BlockquoteHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  cite?: string | undefined
}

interface EditHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  cite?: string | undefined
  dateTime?: string | undefined
}

interface QuoteHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  cite?: string | undefined
}

interface TimeHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  dateTime?: string | undefined
}

interface DataHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  value?: string | undefined
}

interface MetaHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  name?: string | undefined
  content?: string | undefined
  httpEquiv?: string | undefined
  charSet?: string | undefined
  media?: string | undefined
  property?: string | undefined
}

interface LinkHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  href?: string | undefined
  rel?: string | undefined
  type?: string | undefined
  media?: string | undefined
  as?: string | undefined
  crossOrigin?: CrossOrigin | undefined
  referrerPolicy?: ReferrerPolicy | undefined
  sizes?: string | undefined
  imageSizes?: string | undefined
  imageSrcSet?: string | undefined
  hrefLang?: string | undefined
  hreflang?: string | undefined
  integrity?: string | undefined
  fetchPriority?: 'auto' | 'high' | 'low' | undefined
  disabled?: boolean | undefined
  blocking?: string | undefined
  color?: string | undefined
}

interface StyleHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  media?: string | undefined
  blocking?: string | undefined
}

interface ScriptHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  src?: string | undefined
  type?: string | undefined
  async?: boolean | undefined
  defer?: boolean | undefined
  crossOrigin?: CrossOrigin | undefined
  integrity?: string | undefined
  noModule?: boolean | undefined
  referrerPolicy?: ReferrerPolicy | undefined
  fetchPriority?: 'auto' | 'high' | 'low' | undefined
  blocking?: string | undefined
}

interface TemplateHTMLAttributes<T extends Element> extends HTMLAttributes<T> {
  shadowRootMode?: 'open' | 'closed' | undefined
  shadowRootClonable?: boolean | undefined
  shadowRootDelegatesFocus?: boolean | undefined
  shadowRootSerializable?: boolean | undefined
}

interface SlotHTMLAttributes<T extends Element>
  extends
    HTMLAttributes<T>,
    EventHandlers<T, { SlotChange: Event; Slotchange: Event }, TargetWithin<T>> {
  name?: string | undefined
}

// SVG attributes. Presentation attributes accept the camelCase names of React
// besides their own names.
interface SVGAttributes<T extends Element> extends CommonAttributes<T> {
  // Document
  viewBox?: string | undefined
  preserveAspectRatio?: string | undefined
  version?: string | undefined
  xmlns?: string | undefined
  xmlnsXlink?: string | undefined
  'xmlns:xlink'?: string | undefined
  'xml:lang'?: string | undefined
  'xml:space'?: 'default' | 'preserve' | undefined
  focusable?: 'true' | 'false' | 'auto' | undefined
  requiredExtensions?: string | undefined
  systemLanguage?: string | undefined

  // References
  href?: string | undefined
  xlinkHref?: string | undefined
  'xlink:href'?: string | undefined

  // Presentation
  alignmentBaseline?: string | undefined
  baselineShift?: string | number | undefined
  clipPath?: string | undefined
  clipRule?: 'nonzero' | 'evenodd' | 'inherit' | undefined
  color?: string | undefined
  colorInterpolation?: string | undefined
  colorInterpolationFilters?: string | undefined
  cursor?: string | undefined
  direction?: string | undefined
  display?: string | undefined
  dominantBaseline?: string | undefined
  fill?: string | undefined
  fillOpacity?: string | number | undefined
  fillRule?: 'nonzero' | 'evenodd' | 'inherit' | undefined
  filter?: string | undefined
  fontFamily?: string | undefined
  fontSize?: string | number | undefined
  fontSizeAdjust?: string | number | undefined
  fontStretch?: string | undefined
  fontStyle?: string | undefined
  fontVariant?: string | undefined
  fontWeight?: string | number | undefined
  imageRendering?: string | undefined
  letterSpacing?: string | number | undefined
  markerEnd?: string | undefined
  markerMid?: string | undefined
  markerStart?: string | undefined
  mask?: string | undefined
  opacity?: string | number | undefined
  overflow?: string | undefined
  paintOrder?: string | undefined
  pointerEvents?: string | undefined
  shapeRendering?: string | undefined
  stroke?: string | undefined
  strokeDasharray?: string | number | undefined
  strokeDashoffset?: string | number | undefined
  strokeLinecap?: 'butt' | 'round' | 'square' | 'inherit' | undefined
  strokeLinejoin?: 'miter' | 'round' | 'bevel' | 'inherit' | undefined
  strokeMiterlimit?: string | number | undefined
  strokeOpacity?: string | number | undefined
  strokeWidth?: string | number | undefined
  textAnchor?: 'start' | 'middle' | 'end' | 'inherit' | undefined
  textDecoration?: string | undefined
  textRendering?: string | undefined
  transform?: string | undefined
  transformOrigin?: string | undefined
  unicodeBidi?: string | undefined
  vectorEffect?: string | undefined
  visibility?: string | undefined
  wordSpacing?: string | number | undefined
  writingMode?: string | undefined

  // Geometry
  d?: string | undefined
  points?: string | undefined
  cx?: string | number | undefined
  cy?: string | number | undefined
  r?: string | number | undefined
  rx?: string | number | undefined
  ry?: string | number | undefined
  x?: string | number | undefined
  y?: string | number | undefined
  x1?: string | number | undefined
  y1?: string | number | undefined
  x2?: string | number | undefined
  y2?: string | number | undefined
  dx?: string | number | undefined
  dy?: string | number | undefined
  width?: string | number | undefined
  height?: string | number | undefined
  pathLength?: string | number | undefined
}

interface SVGImageAttributes<T extends Element> extends SVGAttributes<T> {
  crossOrigin?: CrossOrigin | undefined
  decoding?: 'async' | 'auto' | 'sync' | undefined
}

interface SVGTextAttributes<T extends Element> extends SVGAttributes<T> {
  rotate?: string | number | undefined
  textLength?: string | number | undefined
  lengthAdjust?: 'spacing' | 'spacingAndGlyphs' | undefined
  startOffset?: string | number | undefined
  method?: 'align' | 'stretch' | undefined
  spacing?: 'auto' | 'exact' | undefined
  side?: 'left' | 'right' | undefined
  path?: string | undefined
}

/** `linearGradient`, `radialGradient` and `stop`. */
interface SVGGradientAttributes<T extends Element> extends SVGAttributes<T> {
  fr?: string | number | undefined
  fx?: string | number | undefined
  fy?: string | number | undefined
  gradientUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  gradientTransform?: string | undefined
  spreadMethod?: 'pad' | 'reflect' | 'repeat' | undefined
  offset?: string | number | undefined
  stopColor?: string | undefined
  stopOpacity?: string | number | undefined
}

/** `clipPath`, `marker`, `mask`, `pattern` and `symbol`. */
interface SVGContainerAttributes<T extends Element> extends SVGAttributes<T> {
  clipPathUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  maskUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  maskContentUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  maskType?: string | undefined
  markerUnits?: 'userSpaceOnUse' | 'strokeWidth' | undefined
  markerWidth?: string | number | undefined
  markerHeight?: string | number | undefined
  orient?: string | number | undefined
  refX?: string | number | undefined
  refY?: string | number | undefined
  patternUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  patternContentUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  patternTransform?: string | undefined
}

/** `animate`, `animateMotion`, `animateTransform`, `mpath` and `set`. */
interface SVGAnimationAttributes<T extends Element> extends CommonAttributes<T> {
  href?: string | undefined
  xlinkHref?: string | undefined
  attributeName?: string | undefined
  attributeType?: string | undefined
  begin?: string | undefined
  dur?: string | undefined
  end?: string | undefined
  min?: string | undefined
  max?: string | undefined
  restart?: 'always' | 'whenNotActive' | 'never' | undefined
  repeatCount?: number | 'indefinite' | (string & {}) | undefined
  repeatDur?: string | undefined
  calcMode?: 'discrete' | 'linear' | 'paced' | 'spline' | undefined
  values?: string | undefined
  keyTimes?: string | undefined
  keySplines?: string | undefined
  keyPoints?: string | undefined
  path?: string | undefined
  rotate?: string | number | undefined
  from?: string | number | undefined
  to?: string | number | undefined
  by?: string | number | undefined
  additive?: 'replace' | 'sum' | undefined
  accumulate?: 'none' | 'sum' | undefined
  fill?: 'freeze' | 'remove' | undefined
  origin?: string | undefined
  type?: 'translate' | 'scale' | 'rotate' | 'skewX' | 'skewY' | undefined
}

/** `filter` and the filter primitives. */
interface SVGFilterAttributes<T extends Element> extends CommonAttributes<T> {
  filterUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  primitiveUnits?: 'userSpaceOnUse' | 'objectBoundingBox' | undefined
  x?: string | number | undefined
  y?: string | number | undefined
  width?: string | number | undefined
  height?: string | number | undefined
  in?: string | undefined
  in2?: string | undefined
  result?: string | undefined
  colorInterpolationFilters?: string | undefined

  // Colors, blending and transfer functions
  type?: string | undefined
  values?: string | undefined
  mode?: string | undefined
  operator?: string | undefined
  k1?: string | number | undefined
  k2?: string | number | undefined
  k3?: string | number | undefined
  k4?: string | number | undefined
  tableValues?: string | undefined
  amplitude?: string | number | undefined
  exponent?: string | number | undefined
  intercept?: string | number | undefined
  slope?: string | number | undefined
  offset?: string | number | undefined
  floodColor?: string | undefined
  floodOpacity?: string | number | undefined

  // Images, blur, displacement, morphology and turbulence
  href?: string | undefined
  xlinkHref?: string | undefined
  crossOrigin?: CrossOrigin | undefined
  preserveAspectRatio?: string | undefined
  dx?: string | number | undefined
  dy?: string | number | undefined
  stdDeviation?: string | number | undefined
  radius?: string | number | undefined
  scale?: string | number | undefined
  xChannelSelector?: string | undefined
  yChannelSelector?: string | undefined
  baseFrequency?: string | number | undefined
  numOctaves?: string | number | undefined
  seed?: string | number | undefined
  stitchTiles?: 'stitch' | 'noStitch' | undefined

  // Convolution
  order?: string | number | undefined
  kernelMatrix?: string | undefined
  divisor?: string | number | undefined
  bias?: string | number | undefined
  targetX?: string | number | undefined
  targetY?: string | number | undefined
  edgeMode?: string | undefined
  preserveAlpha?: 'true' | 'false' | undefined
  kernelUnitLength?: string | number | undefined

  // Lighting
  lightingColor?: string | undefined
  surfaceScale?: string | number | undefined
  diffuseConstant?: string | number | undefined
  specularConstant?: string | number | undefined
  specularExponent?: string | number | undefined
  azimuth?: string | number | undefined
  elevation?: string | number | undefined
  z?: string | number | undefined
  pointsAtX?: string | number | undefined
  pointsAtY?: string | number | undefined
  pointsAtZ?: string | number | undefined
  limitingConeAngle?: string | number | undefined
}

interface MathMLAttributes<T extends Element> extends CommonAttributes<T> {
  display?: 'block' | 'inline' | undefined
  displaystyle?: 'true' | 'false' | undefined
  scriptlevel?: string | number | undefined
  mathbackground?: string | undefined
  mathcolor?: string | undefined
  mathsize?: string | number | undefined
  mathvariant?: string | undefined
  encoding?: string | undefined
  xmlns?: string | undefined

  // Operators
  accent?: 'true' | 'false' | undefined
  accentunder?: 'true' | 'false' | undefined
  fence?: 'true' | 'false' | undefined
  form?: 'prefix' | 'infix' | 'postfix' | undefined
  largeop?: 'true' | 'false' | undefined
  movablelimits?: 'true' | 'false' | undefined
  separator?: 'true' | 'false' | undefined
  stretchy?: 'true' | 'false' | undefined
  symmetric?: 'true' | 'false' | undefined
  lspace?: string | number | undefined
  rspace?: string | number | undefined
  minsize?: string | number | undefined
  maxsize?: string | number | undefined

  // Layout
  width?: string | number | undefined
  height?: string | number | undefined
  depth?: string | number | undefined
  voffset?: string | number | undefined
  linethickness?: string | number | undefined
  columnspan?: string | number | undefined
  rowspan?: string | number | undefined
}
