import { reactive } from '../src/advanced'
import type { BindingHandle } from '../src/binding'
import type { FictNode } from '../src/types'

// These tests supply the values emitted by the compiler directly. Keep the
// conversion here so the public JSX type still rejects arbitrary functions
// and binding handles. The renderer must see the original object and markers.
export function compiledChild(value: FictNode | BindingHandle | (() => FictNode)): FictNode {
  return value as FictNode
}

export function dynamic(read: () => FictNode): FictNode {
  return compiledChild(reactive(read))
}
