import { Suspense } from '@fictjs/runtime'
import { render, screen } from '@fictjs/testing-library'
import { $state } from 'fict'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cleanupDataUtilities, createResource, query } from '../src/data'

describe('createResource Suspense integration', () => {
  it('renders a fallback until the resource request resolves', async () => {
    let resolveRequest!: (value: string) => void
    const request = new Promise<string>(resolve => {
      resolveRequest = resolve
    })
    const resource = createResource(
      () => 'key',
      () => request,
      { suspense: true },
    )

    function ResourceView() {
      return <span data-testid="resource-value">{resource()}</span>
    }

    render(() => (
      <Suspense fallback={<span data-testid="resource-loading">loading</span>}>
        <ResourceView />
      </Suspense>
    ))

    expect(screen.getByTestId('resource-loading').textContent).toBe('loading')

    resolveRequest('ready')

    await vi.waitFor(() => {
      expect(screen.getByTestId('resource-value').textContent).toBe('ready')
    })
    expect(screen.queryByTestId('resource-loading')).toBeNull()
  })
})

const requests: { id: string; resolve(name: string): void; reject(reason: Error): void }[] = []
const getUser = query(
  (id: string) =>
    new Promise<{ name: string }>((resolve, reject) => {
      requests.push({ id, resolve: name => resolve({ name }), reject })
    }),
  'componentUser',
)
let select!: (id: string) => void

function UserProfile({ id }: { id: string }) {
  const user = getUser(id)
  const status = user.status()

  if (status === 'pending') return <p>Loading...</p>
  if (status === 'error') return <p>Could not load the user.</p>
  return <h1>{user()?.name}</h1>
}

function UserPage() {
  let id = $state('1')
  select = next => {
    id = next
  }
  return <UserProfile id={id} />
}

describe('query in a component', () => {
  afterEach(cleanupDataUtilities)

  it('shows every state of the request and sends one request for each id', async () => {
    const { container } = render(() => <UserPage />)
    const shows = async (text: string, ids: string[]) => {
      await vi.waitFor(() => expect(container.textContent).toBe(text))
      // A component that starts its request again never settles.
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(container.textContent).toBe(text)
      expect(requests.map(request => request.id)).toEqual(ids)
    }

    await shows('Loading...', ['1'])
    requests[0]!.resolve('Ann')
    await shows('Ann', ['1'])
    select('2')
    await shows('Loading...', ['1', '2'])
    requests[1]!.reject(new Error('offline'))
    await shows('Could not load the user.', ['1', '2'])
    select('1')
    await shows('Ann', ['1', '2'])
  })
})
