# Collection receiver proof contract

These normative examples specify the caller-owned TypeScript receiver contract
in [compiler spec §15.5](./compiler-spec.md#155-ambiguity-resolution) and the
[guarantee matrix](./reactivity-guarantee-matrix.md). The native compiler test
reads these exact snippets under disabled, safe and full optimization with both
DOM and VNode output. `guaranteed` means no diagnostics. A `hint-` label names an
`info` diagnostic: the compiler assumes something that it cannot prove, and the
build succeeds. An `error-` label names a required strict build error, for which
compilation must emit no code.

A direct `T[]`, tuple, or unshadowed built-in family annotation proves that
binding's receiver family. It does not add runtime validation, prove arbitrary
nested properties, permit deep mutation, or establish purity for custom methods.
Immutable aliases retain the established family. The `any` inputs below represent
external values whose family the caller must validate or otherwise ensure.

Without a proof, the name of the method decides. A name that only reads in every
built-in family that has it, such as `map`, `trim` or `has`, is assumed to read,
and the call is a hint. Any other name could change the receiver in place, which
`$state` does not notice, so the call stays an error. A file that replaces a
method, as in `rows.map = custom`, loses the assumption for that method.

## Type argument

<!-- receiver-proof: type-argument guaranteed -->

```tsx
import { $state } from 'fict'

declare const value: any
export function Example() {
  let rows = $state<number[]>(value)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Binding annotation

<!-- receiver-proof: binding-annotation guaranteed -->

```tsx
import { $state } from 'fict'

declare const value: any
export function Example() {
  let rows: number[] = $state(value)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Parameter annotation

<!-- receiver-proof: parameter-annotation guaranteed -->

```tsx
import { $state } from 'fict'

export function Example(rows: number[]) {
  let count = $state(0)
  return <p>{rows.map(x => x + count).join(',')}</p>
}
```

## Rhs assertion

<!-- receiver-proof: rhs-assertion hint-FICT-M -->

```tsx
import { $state } from 'fict'

declare const value: any
export function Example() {
  let rows = $state(value as number[])
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Type alias

<!-- receiver-proof: type-alias hint-FICT-M -->

```tsx
import { $state } from 'fict'

declare const value: any
type Rows = number[]
export function Example() {
  let rows = $state<Rows>(value)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Shadowed builtin

<!-- receiver-proof: shadowed-builtin hint-FICT-M -->

```tsx
import { $state } from 'fict'

declare const value: any
type Array<T> = { map: (fn: (x: T) => T) => T[] }
export function Example() {
  let rows = $state<Array<number>>(value)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Custom method

`Rows.add` is not a method that only reads in the built-in families, so the
compiler cannot tell that this class keeps its receiver unchanged.

<!-- receiver-proof: custom-method error-FICT-M -->

```tsx
import { $state } from 'fict'
import { Rows } from './rows'

export function Example() {
  let rows = $state(new Rows())
  return <p>{rows.add(1).size}</p>
}
```

## Parameter through state

The parameter proof applies to `seed` itself. Add a direct `$state<number[]>`
or binding annotation to establish the new state receiver contract.

<!-- receiver-proof: parameter-through-state hint-FICT-M -->

```tsx
import { $state } from 'fict'

export function Example(seed: number[]) {
  let rows = $state(seed)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Unknown parameter

An unknown `.map` method cannot certify that a callback capturing state runs
synchronously; `FICT-R005` may accompany `FICT-R002`. JSX calls the method again
when `count` changes.

<!-- receiver-proof: unknown-parameter hint-FICT-R002 -->

```tsx
import { $state } from 'fict'

export function Example(rows: any) {
  let count = $state(0)
  return <p>{rows.map(x => x + count).join(',')}</p>
}
```

## Prop aliases in callbacks

The parameter's declared array property supplies the receiver contract, including
when the callback captures a second prop through an alias. A Vite TypeScript
project also resolves imported prop types and the element type of a resource
result. The plugin passes on in the same way which expressions are strings, numbers,
booleans or other primitives. A primitive cannot be kept or changed by the function that
receives it, so `format(props.price)` and `props.title.trim()` compile without a hint.
In a JavaScript module, a JSDoc `@param` type is the parameter's
declaration, such as `/** @param {{ items: string[] }} props */`. TypeScript
must load the module, so set `allowJs` in the `tsconfig.json` the plugin finds,
or point the plugin's `tsconfigPath` at a `jsconfig.json` that sets `allowJs`.
An untyped or custom method stays a hint, because the compiler does not know when
it runs the callback.

<!-- receiver-proof: prop-alias-callback guaranteed -->

```tsx
export function Example(props: { items: string[]; prefix: string }) {
  const prefix = props.prefix
  return (
    <ul>
      {props.items.map(item => (
        <li key={item}>
          {prefix}
          {item}
        </li>
      ))}
    </ul>
  )
}
```

An explicitly typed local is also supported. It can declare a read-only array
without copying the input.

<!-- receiver-proof: prop-array-callback guaranteed -->

```tsx
export function Example(props: { items: readonly string[]; prefix: string }) {
  const items: readonly string[] = props.items
  const prefix = props.prefix
  return (
    <ul>
      {items.map(item => (
        <li key={item}>
          {prefix}
          {item}
        </li>
      ))}
    </ul>
  )
}
```

## Map and Set copies

Intact built-in `Map` and `Set` constructors synchronously copy their input into a
fresh container. Updating that container before replacing the state is supported.
The copy remains shallow: objects returned by `get`, iteration, or callbacks can
still belong to the original state and must not be mutated. Replaced constructors
or insertion methods cannot certify a fresh built-in copy.

<!-- receiver-proof: map-set-copies guaranteed -->

```tsx
import { $state } from 'fict'

export function Example() {
  let scores = $state(new Map([['first', 1]]))
  let tags = $state(new Set(['first']))
  return (
    <button
      onClick={() => {
        const next = new Map(scores)
        next.set('second', 2)
        scores = next
        tags = new Set(tags).add('second')
      }}
    >
      {scores.size}:{tags.size}
    </button>
  )
}
```

## Row values

A proven outer list proves nothing about its rows' fields. DOM output keeps keyed
rows for a nested `.map` on a row value only while that value is a plain `Array`
that inherits `Array.prototype.map`, including a `$store` array. Any other value,
such as an `Array` subclass or an object with its own `map`, runs that method with
the row callback and renders the result as an ordinary child.

The same runtime check applies to a direct `.map` on a call of an unreassigned
`createSignal` getter, such as `rows().map(row => <li key={row.id}>…</li>)`. The
getter can be read, exported or written with any value elsewhere: keyed rows keep
their DOM nodes while it holds a plain `Array`, and any other value runs its own
`map`.
