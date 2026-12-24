// Type checked against the sources by `pnpm typecheck:tests` and against the
// packed packages by `pnpm test:package-tarballs`. It never runs.
import {
  $async,
  $state,
  ErrorBoundary,
  Fragment,
  Suspense,
  createMemo,
  createRef,
  createSelector,
  render,
  useTransition,
  type CSSStyleObject,
  type ClassObject,
  type ClassProp,
  type Component,
  type FictNode,
  type JSX,
  type Ref,
  type RefCallback,
  type StyleProp,
  type StyleValue,
} from 'fict'
import { createAsyncMemo, createSignal, nonReactive, type AsyncContext } from 'fict/advanced'
import type {} from 'fict/jsx-dev-runtime'
import type {} from 'fict/jsx-runtime'
import { lazy, resource, type Resource, type ResourceOptions, type ResourceResult } from 'fict/plus'
import { $async as slimAsync } from 'fict/slim'

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const expectTrue = <_T extends true>() => {}

// ============================================================================
// Names
// ============================================================================

type Tag = keyof JSX.IntrinsicElements
type DOMElements = SVGElementTagNameMap & MathMLElementTagNameMap & HTMLElementTagNameMap

/** Tags of the DOM library without attribute types. */
type MissingTag = Exclude<keyof DOMElements, Tag>
expectTrue<Equal<MissingTag, never>>()

/** Tags whose handlers do not receive the element that the DOM library declares. */
type CurrentTarget<T extends Tag> = Parameters<
  NonNullable<JSX.IntrinsicElements[T]['onClick']>
>[0]['currentTarget']
type WrongElement = {
  [T in keyof DOMElements & Tag]: [CurrentTarget<T>, HTMLElementTagNameMap] extends [
    T extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[T] : DOMElements[T],
    unknown,
  ]
    ? never
    : T
}[keyof DOMElements & Tag]
expectTrue<Equal<WrongElement, never>>()

/** Events of the DOM library without a handler attribute on any element. */
type Handler = {
  [T in Tag]: Extract<keyof JSX.IntrinsicElements[T], `on${string}`>
}[Tag]
type MissingEvent = Exclude<
  `on${keyof HTMLVideoElementEventMap | keyof SVGElementEventMap}`,
  | Lowercase<Handler>
  | `onwebkit${string}`
  | 'onpointerrawupdate'
  | 'onsecuritypolicyviolation'
  | 'onwaitingforkey'
>
expectTrue<Equal<MissingEvent, never>>()

// ============================================================================
// Events
// ============================================================================

export function Events() {
  let text = $state('')
  let count = $state(0)
  let open = $state(false)

  const onKeyDown = (event: JSX.TargetedEvent<HTMLInputElement, KeyboardEvent>) => {
    if (event.key === 'Enter') text = event.currentTarget.value
  }
  const plain = (event: MouseEvent) => {
    count = event.clientX
  }

  return (
    <main onClick={plain} onClickCapture={plain} onClick$={event => (count = event.clientX)}>
      <input
        value={text}
        onInput={event => (text = event.currentTarget.value)}
        onChange={event => (text = event.target.value)}
        onBlur={({ currentTarget }) => (text = currentTarget.value)}
        onBeforeInput={event => (text = event.data ?? '')}
        onPaste={event => (text = event.clipboardData?.getData('text') ?? '')}
        onKeyDown={onKeyDown}
      />
      <textarea onInput={event => (text = event.target.value)} />
      <select
        value={text}
        onChange={event => (text = event.target.value)}
        onInput={event => (count = event.currentTarget.selectedIndex)}
      />
      <form
        onSubmit={event => {
          event.preventDefault()
          text = String(new FormData(event.currentTarget, event.submitter).get('name'))
        }}
        // The event can come from any control of the form.
        onInput={event => (text = event.target.tagName)}
      />
      <ul onClick={event => (text = event.target.closest('li')?.textContent ?? '')} />
      <button onDoubleClick={plain} onDblClick={event => (count = event.detail)} />
      <div
        onScroll={event => (count = event.target.scrollTop)}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onFocusCapture={event => (text = event.target.id)}
        onWheelPassive={event => (count = event.deltaY)}
        onTransitionEnd={event => (text = event.propertyName)}
      />
      <img alt="" src="a.png" onError={event => (event.target.src = 'b.png')} />
      <video onTimeUpdate={event => (count = event.currentTarget.currentTime)} />
      <button command="--save" commandFor="editor" />
      <div
        id="editor"
        onCommand={event => {
          expectTrue<Equal<typeof event.source, Element | null>>()
          const target: HTMLDivElement = event.target
          text = event.command + event.source?.id + target.id + event.currentTarget.id
        }}
      />
      <dialog onClose={event => (text = event.currentTarget.returnValue)} />
      <details open={open} onToggle={event => (open = event.newState === 'open')} />
      <path onClick={event => (count = event.currentTarget.getTotalLength())} />
    </main>
  )
}

export const invalidEvents = [
  // @ts-expect-error A div has no value.
  <div onInput={event => event.currentTarget.value} />,
  // @ts-expect-error The target of a bubbling event can be any element.
  <form onChange={event => event.target.value} />,
  // @ts-expect-error The handler expects another element.
  <button onClick={(event: JSX.TargetedEvent<HTMLInputElement, MouseEvent>) => event.target} />,
  // @ts-expect-error The handler expects another event.
  <button onClick={(event: KeyboardEvent) => event.key} />,
  // @ts-expect-error Misspelled handler.
  <button onClik={() => {}} />,
  // @ts-expect-error A handler is a function.
  <button onClick="save()" />,
]

// ============================================================================
// Attributes
// ============================================================================

declare const maybeClass: ClassProp
declare const maybeStyle: StyleProp
declare const active: boolean
declare const label: string | undefined

const size: StyleValue = active ? 'auto' : 12
const styles: CSSStyleObject = { '--size': 2, width: size, height: null }
const classes: ClassObject = { active, disabled: undefined }
expectTrue<Equal<StyleValue, import('@fictjs/runtime').StyleValue>>()
expectTrue<Equal<CSSStyleObject, import('@fictjs/runtime').CSSStyleObject>>()
expectTrue<Equal<ClassObject, import('@fictjs/runtime').ClassObject>>()
// @ts-expect-error Style values must be strings, numbers or nullish.
styles.width = false
// @ts-expect-error Class entries are booleans or nullish.
classes.active = 1

export const attributes = [
  <div class={classes} style={styles} />,
  <div innerHTML="<b>raw</b>" />,
  <div dangerouslySetInnerHTML={{ __html: '<b>raw</b>' }} />,
  <p textContent={1} />,
  <div class="a" />,
  <div class={maybeClass} style={maybeStyle} />,
  <div class={active && 'on'} style={active && { color: 'red' }} />,
  <div class={{ on: active, off: !active }} className="a" />,
  <div style={{ '--size': 2, color: active ? 'red' : undefined, width: null }} />,
  <div id={label} title={label} hidden={undefined} data-state={active} aria-expanded={active} />,
  <input readOnly autoFocus indeterminate enterKeyHint="search" popoverTarget="menu" />,
  <input readonly autofocus inputMode="numeric" />,
  <video autoPlay muted playsInline crossOrigin="" />,
  <label for="a" htmlFor="a" />,
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeMiterlimit={10} tabIndex={0}>
    <path fillRule="evenodd" clipRule="evenodd" stroke-width={2} d="M0 0" />
    <text fontStyle="italic" letterSpacing={1} pointerEvents="none" textLength={10} />
    <use href="#a" xlinkHref="#a" xlink:href="#a" />
    <filter id="blur" filterUnits="userSpaceOnUse">
      <feGaussianBlur in="SourceGraphic" stdDeviation={2} />
    </filter>
    <circle r={1}>
      <animate attributeName="r" values="1;2" dur="1s" repeatCount="indefinite" />
    </circle>
  </svg>,
  <math display="block">
    <mfrac linethickness={2}>
      <mi mathvariant="normal">a</mi>
      <mn>2</mn>
    </mfrac>
  </math>,
]

export const invalidAttributes = [
  // @ts-expect-error Unknown attribute.
  <div foo="a" />,
  // @ts-expect-error An attribute of another element.
  <div href="/" />,
  // @ts-expect-error Raw markup is a string.
  <div innerHTML={<b />} />,
  // @ts-expect-error The React spelling takes an object.
  <div dangerouslySetInnerHTML="<b />" />,
  // @ts-expect-error A class is no number.
  <div class={1} />,
]

// An object with attributes, and a component that accepts every element.
export const divAttributes: JSX.IntrinsicElements['div'] = { 'data-state': 'open', role: 'menu' }
export const divState = divAttributes['data-state']

type AnyElementProps = Omit<JSX.IntrinsicElements[Tag], 'ref'>
export const AnyElement = (props: AnyElementProps) => <span {...(props as object)} />

type ElementProps<T extends Tag> = { as: T } & Omit<JSX.IntrinsicElements[T], 'as'>
declare function Element<T extends Tag>(props: ElementProps<T>): FictNode
export const polymorphic = [
  <Element as="input" onInput={event => event.currentTarget.value} />,
  <Element as="path" d="M0 0" />,
  // @ts-expect-error A path has no value.
  <Element as="path" value="a" />,
]

type UserCardProps = JSX.IntrinsicElements['div'] & { name: string }
declare module 'fict/jsx-runtime' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'user-card': UserCardProps
    }
  }
}
// The JSX types of the `react-jsxdev` mode.
declare module 'fict/jsx-dev-runtime' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'user-card': UserCardProps
    }
  }
}
export const customElement = <user-card name="Ada" class="wide" onClick={e => e.currentTarget.id} />
// @ts-expect-error The declared attribute is required.
export const invalidCustomElement = <user-card />

// ============================================================================
// Components and refs
// ============================================================================

interface CardProps {
  title: string
  children?: FictNode
}

export const Card: Component<CardProps> = props => <h2>{props.title}</h2>
export const LazyCard = lazy(async () => ({ default: Card }))
export const cards = [
  <Card key={1} title="A" />,
  <LazyCard title="A" />,
  // @ts-expect-error The lazy component keeps its props.
  <LazyCard />,
]

const callbackRef: RefCallback<HTMLInputElement> = element => element?.focus()
declare const anyRef: Ref<HTMLInputElement>
export const refs = [
  <input ref={createRef<HTMLInputElement>()} />,
  <input ref={callbackRef} />,
  <input ref={anyRef} />,
  // @ts-expect-error A ref of another element.
  <input ref={createRef<HTMLDivElement>()} />,
]
// @ts-expect-error The element is null when it is removed.
export const invalidCallbackRef: RefCallback<HTMLInputElement> = element => element.focus()

export const boundaries = (
  <ErrorBoundary fallback={(error, reset) => <p onClick={() => reset()}>{String(error)}</p>}>
    <Suspense>
      <LazyCard title="A" />
    </Suspense>
  </ErrorBoundary>
)

export const definitions = [1, 2].map(id => (
  <Fragment key={id}>
    <dt>{id}</dt>
    <dd />
  </Fragment>
))

// ============================================================================
// Reactive API
// ============================================================================

interface User {
  name: string
}

export function resourceTypes(staticKey: unknown) {
  const users = resource({
    fetch: async (_, id: number) => ({ name: String(id) }),
    key: id => {
      expectTrue<Equal<typeof id, number>>()
      return id.toFixed()
    },
  })
  const query: Resource<User, number> = users
  const result: ResourceResult<User> = query.read(1)
  expectTrue<Equal<typeof result.data, User | undefined>>()
  // @ts-expect-error A parameterized resource needs its argument.
  users.read()

  const options: ResourceOptions<User, number> = {
    key: id => id.toFixed(),
    fetch: async (_, id) => ({ name: String(id) }),
  }
  resource<User, number>({
    // @ts-expect-error The key callback receives a number, not a string.
    key: id => id.toUpperCase(),
    fetch: options.fetch,
  })
  for (const key of [null, undefined, 0, false, '', { id: 1 }, staticKey]) {
    resource({ ...options, key })
  }
  const fixedKey = resource({ key: () => 1, fetch: async (_, id: number) => id })
  fixedKey.read(2)
  const health = resource(async () => true)
  health.prefetch()
  return health.read().data
}

// The next invocation receives this invocation's result as its previous value.
export function previousValues() {
  const wrong = (ctx: AsyncContext<string>) => (ctx.hasValue ? ctx.previous.trim().length : 7)
  // @ts-expect-error A number cannot be passed back as a string.
  createAsyncMemo(wrong)
  // @ts-expect-error The resolved value must also be a valid previous value.
  $async(async (ctx: AsyncContext<string>) => wrong(ctx))
  // @ts-expect-error The slim macro has the same producer contract.
  slimAsync(wrong)
  // @ts-expect-error An explicit previous type cannot contradict the yielded type.
  createAsyncMemo<number, string>(async function* () {
    yield 1
  })
  const next = (ctx: AsyncContext<number | string>) => Number(ctx.previous ?? 0) + 1
  const wider = createAsyncMemo(next)
  const value = $async(next)
  expectTrue<Equal<ReturnType<typeof wider>, number>>()
  expectTrue<Equal<typeof value, number>>()
}

export function Reactive(props: { id: number }) {
  const user = $async(async ({ signal }) => {
    const response = await fetch(`/api/users/${props.id}`, { signal })
    return (await response.json()) as User
  })
  const total = $async<number>(async ({ previous }) => (previous ?? 0) + props.id)
  const ticks = $async(async function* ({ signal }) {
    for (let tick = 0; !signal.aborted; tick++) yield tick
  })
  expectTrue<Equal<typeof user, User>>()
  expectTrue<Equal<typeof total, number>>()
  expectTrue<Equal<typeof ticks, number>>()

  const selected = createSignal<number | null>(null)
  const isSelected = createSelector(selected)
  const doubled = createMemo(() => props.id * 2)
  const copy = createMemo(selected)
  const saved = createAsyncMemo(async ({ signal }) => !signal.aborted)
  expectTrue<Equal<Parameters<typeof isSelected>[0], number | null>>()
  expectTrue<Equal<ReturnType<typeof copy>, number | null>>()
  expectTrue<Equal<ReturnType<typeof saved>, boolean>>()

  let count = 0
  const [isPending, start] = useTransition()
  start(() => count++)
  start(async () => {
    await Promise.resolve()
  })
  const format = nonReactive((value: number) => value.toFixed(1))

  return (
    <p class={{ pending: isPending(), selected: isSelected(props.id) }}>
      {user.name} {total} {ticks} {format(doubled())}
    </p>
  )
}

export const dispose: () => void = render(() => <Reactive id={1} />, document.body)
