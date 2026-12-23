import { $async, $effect, $state, createSuspenseToken } from 'fict'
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
  createPostEffect,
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
