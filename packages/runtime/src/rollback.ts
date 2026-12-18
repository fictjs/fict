// Rollback already has an error to propagate. Even a missing or throwing
// console must let the remaining cleanups run and preserve that error.
export function reportRollbackFailure(message: string, error: unknown): void {
  try {
    console.error(message, error)
  } catch {
    // Diagnostics are best effort.
  }
}

export function tryRollback<T>(
  dispose: (value: T) => void,
  value: T,
  message = '[fict] Failed to roll back a rejected DOM render.',
): void {
  try {
    dispose(value)
  } catch (error) {
    reportRollbackFailure(message, error)
  }
}
