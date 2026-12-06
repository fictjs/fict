---
'@fictjs/runtime': patch
---

Resolve reactive array entries before keyed VNode reconciliation in `insert()`. Lists whose elements are wrapped in `__fictReactive` for reactive keys—such as child prop arrays, reassigned `$store` arrays and imported signal lists—now preserve DOM identity, component state and uncontrolled input drafts across updates and strict SSR hydration.
