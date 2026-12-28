import type { RawSourceMap } from '@fictjs/compiler'
import remapping, { type SourceMapInput as RemappingSourceMapInput } from '@jridgewell/remapping'
import type MagicString from 'magic-string'
import type { TransformResult } from 'vite'

/** Trace edits to compiler output back to the original JS or TSX source. */
export function composeEditMap(
  edited: MagicString,
  sourceModule: string,
  inputSourceMap: TransformResult['map'],
): RawSourceMap {
  const editMap = JSON.parse(
    edited
      .generateMap({
        hires: true,
        includeContent: true,
        source: sourceModule,
      })
      .toString(),
  ) as RawSourceMap
  return inputSourceMap
    ? (JSON.parse(
        remapping(
          [
            editMap as unknown as RemappingSourceMapInput,
            inputSourceMap as unknown as RemappingSourceMapInput,
          ],
          () => null,
          { excludeContent: false },
        ).toString(),
      ) as RawSourceMap)
    : editMap
}
