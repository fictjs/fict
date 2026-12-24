import type { ServerResponse } from 'node:http'
import { PassThrough } from 'node:stream'
import { resolveNativeTarget, type NativeLoaderOptions } from '@fictjs/compiler/native'
import { renderToPipeableStream, type PipeableStream } from '@fictjs/ssr'

const options: NativeLoaderOptions = { platform: process.platform }
const platform: NodeJS.Platform | undefined = options.platform
resolveNativeTarget(platform)
// @ts-expect-error Node projects still check platform names.
resolveNativeTarget('linuz')

declare const response: ServerResponse
declare const writable: NodeJS.WritableStream
const { pipe } = renderToPipeableStream(() => 'hello')
pipe(response)
pipe(writable)
pipe(new PassThrough())

// Existing wrappers can still implement the Node signature.
const wrapped: PipeableStream['pipe'] = (target: NodeJS.WritableStream) => pipe(target)
wrapped(response)

// @ts-expect-error A Web WritableStream does not implement the Node stream protocol.
pipe(new WritableStream())
