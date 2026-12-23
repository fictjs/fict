---
'@fictjs/runtime': patch
---

Let the cleanup of an effect read what its last run saw. When one change ran an effect twice, every cleanup got the values from before the change, so `$effect(() => { join(room); return () => leave(room) })` could leave the wrong room. When the change also removed the component, the cleanup got the new values: closing `{selected && <Detail item={selected} />}` threw "Cannot read properties of null" in a cleanup that reads `item.id`.
