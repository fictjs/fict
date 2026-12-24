import { renderToStream, renderToString } from '@fictjs/ssr'
import type {} from '@fictjs/ssr/experimental'
import type {} from '@fictjs/ssr/stream-runtime'

const html: string = renderToString(() => 'hello')
const stream: ReadableStream<Uint8Array> = renderToStream(() => html, { mode: 'shell' })
new Response(stream)

// @ts-expect-error The Web consumer must not pick up ambient Node globals.
void process
