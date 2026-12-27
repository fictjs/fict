import { isCanonicalArrayPropIndex } from './metadata-indices'
import { MAX_METADATA_NAMESPACE_DEPTH, MODULE_REACTIVE_METADATA_VERSION } from './types'
import type { ModuleReactiveMetadata } from './types'

const MODULE_METADATA_KEYS = new Set(['version', 'exports', 'hooks', 'namespaces', 'origins'])
const HOOK_RETURN_KEYS = new Set(['objectProps', 'arrayProps', 'directAccessor'])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key))
}

const legacyKinds = new Set<unknown>(['signal', 'memo', 'store', 'async', 'asyncAccessor'])

function isReactiveExportKind(value: unknown, version: number): boolean {
  return (
    legacyKinds.has(value) ||
    (version >= 2 && value === 'resource') ||
    (version >= 3 && value === 'reader')
  )
}

function isRecordOf(
  value: unknown,
  check: (entry: unknown) => boolean,
): value is Record<string, unknown> {
  return isPlainObject(value) && Object.values(value).every(check)
}

function isKindRecord(value: unknown, version: number): value is Record<string, unknown> {
  return isRecordOf(value, kind => isReactiveExportKind(kind, version))
}

function isHookReturnInfo(value: unknown, version: number): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, HOOK_RETURN_KEYS)) return false
  return (
    (!('directAccessor' in value) || isReactiveExportKind(value.directAccessor, version)) &&
    (!('objectProps' in value) || isKindRecord(value.objectProps, version)) &&
    (!('arrayProps' in value) ||
      (isKindRecord(value.arrayProps, version) &&
        Object.keys(value.arrayProps).every(isCanonicalArrayPropIndex)))
  )
}

export function isModuleReactiveMetadata(
  value: unknown,
  depth = 0,
  maxVersion: number = MODULE_REACTIVE_METADATA_VERSION,
): value is ModuleReactiveMetadata {
  if (
    depth > MAX_METADATA_NAMESPACE_DEPTH ||
    !isPlainObject(value) ||
    !hasOnlyKeys(value, MODULE_METADATA_KEYS) ||
    typeof value.version !== 'number' ||
    !Number.isInteger(value.version) ||
    value.version < 1 ||
    value.version > maxVersion ||
    !isKindRecord(value.exports, value.version)
  ) {
    return false
  }

  const version = value.version
  if (
    'origins' in value &&
    (version < 2 ||
      !isRecordOf(
        value.origins,
        v =>
          v === null || (Array.isArray(v) && v.length === 2 && v.every(x => typeof x === 'string')),
      ))
  )
    return false
  if ('hooks' in value && !isRecordOf(value.hooks, hook => isHookReturnInfo(hook, version)))
    return false
  return (
    !('namespaces' in value) ||
    isRecordOf(value.namespaces, child => isModuleReactiveMetadata(child, depth + 1, version))
  )
}

/** Serialize a package entry for readers of an older metadata schema ABI. */
export function serializeCompatibleMetadata(
  metadata: ModuleReactiveMetadata,
  maxVersion: 1 | 2,
): string {
  if (metadata.version <= maxVersion) return JSON.stringify(metadata)
  return JSON.stringify(metadata, function (key, value: unknown) {
    // Strings in origin tuples are module and export names. Only object
    // fields can hold reactive kinds, including in nested namespaces.
    if (Array.isArray(this)) return value
    if (maxVersion < 2 && key === 'origins' && typeof this.version === 'number') return undefined
    if (key === 'version' && typeof value === 'number') return Math.min(value, maxVersion)
    return value === 'reader' || (maxVersion < 2 && value === 'resource') ? undefined : value
  })
}

/** Serialize a package entry for readers of the original v1 ABI. */
export const serializeModuleReactiveMetadataV1 = (metadata: ModuleReactiveMetadata): string =>
  serializeCompatibleMetadata(metadata, 1)

/** Parse the versioned Rust metadata protocol. Unversioned and unknown-schema payloads fail closed. */
export function parseModuleReactiveMetadata(raw: string): ModuleReactiveMetadata | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    return isModuleReactiveMetadata(parsed) ? parsed : null
  } catch {
    return null
  }
}
