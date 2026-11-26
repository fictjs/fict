# Collection receiver proof contract

These normative examples specify the caller-owned TypeScript receiver contract
in [compiler spec §15.5](./compiler-spec.md#155-ambiguity-resolution) and the
[guarantee matrix](./reactivity-guarantee-matrix.md). The native compiler test
reads these exact snippets under disabled, safe and full optimization with both
DOM and VNode output. `guaranteed` means no diagnostics; the other labels name a
required strict build error and compilation must emit no code.

A direct `T[]`, tuple, or unshadowed built-in family annotation proves that
binding's receiver family. It does not add runtime validation, prove arbitrary
nested properties, permit deep mutation, or establish purity for custom methods.
Immutable aliases retain the established family. The `any` inputs below represent
external values whose family the caller must validate or otherwise ensure.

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

<!-- receiver-proof: rhs-assertion FICT-M -->

```tsx
import { $state } from 'fict'

declare const value: any
export function Example() {
  let rows = $state(value as number[])
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Type alias

<!-- receiver-proof: type-alias FICT-M -->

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

<!-- receiver-proof: shadowed-builtin FICT-M -->

```tsx
import { $state } from 'fict'

declare const value: any
type Array<T> = { map: (fn: (x: T) => T) => T[] }
export function Example() {
  let rows = $state<Array<number>>(value)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Parameter through state

The parameter proof applies to `seed` itself. Add a direct `$state<number[]>`
or binding annotation to establish the new state receiver contract.

<!-- receiver-proof: parameter-through-state FICT-M -->

```tsx
import { $state } from 'fict'

export function Example(seed: number[]) {
  let rows = $state(seed)
  return <p>{rows.map(x => x + 1).join(',')}</p>
}
```

## Unknown parameter

An unknown `.map` method cannot certify that a callback capturing state runs
synchronously; `FICT-R005` may accompany `FICT-R002`.

<!-- receiver-proof: unknown-parameter FICT-R002 -->

```tsx
import { $state } from 'fict'

export function Example(rows: any) {
  let count = $state(0)
  return <p>{rows.map(x => x + count).join(',')}</p>
}
```

## Prop aliases in callbacks

A prop-derived alias remains reactive when captured by a callback. Extracting or
renaming a prop does not certify that an unknown collection method owns that
callback. Direct prop reads and their aliases both require `FICT-R005`; `FICT-R002`
may accompany it. Ordinary value arguments keep their existing snapshot boundary.

<!-- receiver-proof: prop-alias-callback FICT-R005 -->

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

When the component accepts a built-in array, bind the collection to a directly
annotated local before calling `map`. This preserves the prop-derived prefix
and lets the compiler verify which method receives the callback. The annotation
also works for a read-only array and does not copy the input.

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
