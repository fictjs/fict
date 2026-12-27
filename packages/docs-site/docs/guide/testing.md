---
type: guide
title: Testing
description: Test Fict components, hooks, effects, ErrorBoundary, and Suspense with @fictjs/testing-library and Vitest.
owner: Fict maintainers
status: active
tags: [guide, testing, vitest]
---

# Testing

`@fictjs/testing-library` pairs Fict's reactive root lifecycle with `@testing-library/dom` queries and automatic cleanup between tests.

## Install

```bash
npm install --save-dev @fictjs/testing-library @testing-library/dom vitest jsdom
```

## Configure Vitest

Use `@fictjs/vite-plugin` in `vitest.config.ts` so test files compile `$state`, `$effect`, and `$async` identically to production builds:

```ts
import fict from '@fictjs/vite-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [fict()],
  test: {
    environment: 'jsdom',
  },
})
```

## Component tests

```tsx
import { fireEvent, render } from '@fictjs/testing-library'
import { describe, expect, it } from 'vitest'
import { Counter } from './Counter'

describe('Counter', () => {
  it('increments on click', () => {
    const { getByRole, getByText } = render(() => <Counter />)
    fireEvent.click(getByRole('button', { name: '+' }))
    expect(getByText('Doubled: 2')).toBeTruthy()
  })
})
```

## Testing hooks and effects

Pass the hook directly to `renderHook` and supply its arguments through `initialProps`. Use `act` to flush updates before asserting the result.

```tsx
import { act, renderHook } from '@fictjs/testing-library'
import { $state } from 'fict'
import { expect, it } from 'vitest'

function useCounter(initial = 0) {
  let count = $state(initial)
  return { count: () => count, inc: () => count++ }
}

it('updates state inside hooks', async () => {
  const { result } = renderHook(useCounter, { initialProps: [1] })
  await act(() => result.current.inc())
  expect(result.current.count()).toBe(2)
})
```

## Testing boundaries

`@fictjs/testing-library` also ships `renderWithErrorBoundary`, `renderWithSuspense`, and `createTestSuspenseToken` for deterministic boundary assertions. See the [`@fictjs/testing-library` README](https://github.com/fictjs/fict/blob/main/packages/testing-library/README.md) for the full API.
