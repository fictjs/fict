import { isReactive } from './binding'
import { createElement, createRenderTeardown, renderOwners } from './dom'
import {
  __fictEnterHydration,
  __fictExitHydration,
  withHydration,
  type HydrationIssueHandler,
} from './hydration'
import { createRootContext, flushOnMount, popRoot, pushRoot } from './lifecycle'
import { runComponentRender } from './render-phase'
import { __fictRegisterResumedScopeTeardown } from './resume-context'
import { tryRollback } from './rollback'
import { untrack } from './scheduler'
import type { FictNode } from './types'

export interface HydrateComponentOptions {
  onHydrationIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

/**
 * Hydrate compiled DOM output into an existing DOM container.
 * Compiled templates claim their DOM while the view runs. Marked reactive root
 * getters are materialized in the same hydration context; other return values
 * are ignored for compatibility with existing compiled entries.
 *
 * @param view - A compiled hydration entry that claims/creates DOM as it runs
 * @param container - The DOM container with existing SSR content
 * @returns A teardown function to unmount the view
 */
export function hydrateComponent(
  view: () => FictNode | void,
  container: HTMLElement,
  options: HydrateComponentOptions = {},
): () => void {
  return hydrateRoot(() => runComponentRender(view), container, options, false)
}

/**
 * Attach a client view to completed server output. For shell streams, wait for
 * the response and its patches before hydrating. Pass the same initial data on
 * both sides, or let an explicitly pending client computation show its fallback.
 * The returned function disposes the client graph and unmounts its container.
 */
export function hydrate(
  view: () => FictNode,
  container: HTMLElement,
  options: HydrateComponentOptions = {},
): () => void {
  return hydrateRoot(() => createElement(view()), container, options, true)
}

function hydrateRoot(
  view: () => FictNode | void,
  container: HTMLElement,
  options: HydrateComponentOptions,
  clearOnDispose: boolean,
): () => void {
  const root = createRootContext()
  root.ownerDocument = container.ownerDocument ?? document
  const prev = pushRoot(root)
  let hydrationEntered = false
  let teardown = createRenderTeardown(root, clearOnDispose ? container : undefined, true)

  try {
    try {
      // Enable hydration flags for bindings that check __fictIsHydrating()
      __fictEnterHydration()
      hydrationEntered = true
      // Run the view inside the hydration frame so template() can claim nodes.
      withHydration(
        container,
        () => {
          untrack(() => {
            const rendered = view()
            if (typeof rendered === 'function' && isReactive(rendered)) createElement(rendered)
          })
        },
        {
          onHydrationIssue: options.onHydrationIssue,
          strictHydration: options.strictHydration,
        },
        false,
      )
    } finally {
      if (hydrationEntered) {
        __fictExitHydration()
      }
      popRoot(prev)
    }

    container.setAttribute('data-fict-fine-grained', '1')
    if (clearOnDispose) renderOwners.set(container, root)
    teardown = __fictRegisterResumedScopeTeardown(container, teardown)
    flushOnMount(root)

    return teardown
  } catch (error) {
    tryRollback(teardown, undefined)
    throw error
  }
}
