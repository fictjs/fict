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

export function sourceRange({ start, end }: { type: string; start?: number; end?: number }) {
  // Both Vite parsers expose UTF-16 source offsets on ESTree nodes.
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start
  ) {
    throw new Error('Missing source range for Fict compiler output')
  }
  return { start, end }
}
