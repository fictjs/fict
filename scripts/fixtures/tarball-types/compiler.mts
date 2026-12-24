// Type-only users of the compiler should not need global Node declarations.
import type { CompileRequest } from '@fictjs/compiler'
import type { CompileRequest as CommonJSRequest } from '@fictjs/compiler' with {
  'resolution-mode': 'require',
}
import type { NativeLoaderOptions } from '@fictjs/compiler/native'

const request: CompileRequest & CommonJSRequest = {
  filename: 'file.ts',
  code: 'export const n = 1',
}
const options: NativeLoaderOptions = { platform: 'linux', arch: 'x64' }
void [request, options]
