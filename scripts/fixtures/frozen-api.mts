import { $async, $effect, $state, createElement, createSuspenseToken, keyed, prop } from 'fict'
import { createShow, createTextBinding } from 'fict/advanced'
import { createKeyedList } from 'fict/internal/list'
import * as slim from 'fict/slim'
import {
  __fictPopContext,
  __fictProp,
  __fictPropsRest,
  __fictPushContext,
  __fictRender,
  __fictUseEffect,
  __fictUseMemo,
  __fictUsePostEffect,
  __fictUseSignal,
  bindText,
  createConditional,
  createPostEffect,
  getPropAlias,
  insertNodesBefore,
  moveNodesBefore,
  SVGNamespace,
} from 'fict/internal'

const slimMacros: [typeof $async, typeof $effect, typeof $state] = [
  slim.$async,
  slim.$effect,
  slim.$state,
]
const value: number = slimMacros[0](() => Promise.resolve(1))
const handle = createSuspenseToken()
handle.token.then(() => value)
handle.resolve()
handle.reject(new Error('cancelled'))
const ctx = __fictPushContext()
const signal = __fictUseSignal(ctx, value, 0)
const memo = __fictUseMemo(ctx, () => signal(), {}, 1)
__fictUseEffect(
  ctx,
  () => {
    memo()
  },
  2,
)
__fictUsePostEffect(ctx, () => void memo(), 3)
const stop: () => void = createPostEffect(() => () => void memo())
stop()
const result: number = __fictRender(ctx, () => __fictProp(memo, true)())
void __fictPropsRest({ result }, ['result'])
__fictPopContext()

// Check the documented call shapes through the installed package subpaths.
const getLabel: () => unknown = keyed(
  prop(() => ({ label: 'row' })),
  () => 'label',
)
const text: Text = createTextBinding(getLabel, document)
const unbind: () => void = bindText(text, getLabel)
unbind()
createShow(document.body, () => true)
createConditional(
  () => true,
  () => text,
  createElement,
  () => null,
).dispose()
const list = createKeyedList(
  () => [{ id: 1 }],
  item => item.id,
  (item, index, key) => [item().id, index(), key],
)
const inserted: Node[] = insertNodesBefore(document.body, [list.startMarker, list.endMarker], null)
moveNodesBefore(document.body, inserted, null)
list.dispose()
const alias: string | undefined = getPropAlias('class', 'div')
const namespaces: Record<string, string> = SVGNamespace
void [alias, namespaces]
