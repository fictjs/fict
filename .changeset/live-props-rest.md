---
'@fictjs/runtime': patch
'fict': patch
---

Keep destructured rest props in sync when a JSX spread adds or drops keys or changes which source supplies a prop. Forwarding the rest continues to omit the destructured keys, including in server snapshots.
