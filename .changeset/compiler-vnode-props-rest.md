---
'@fictjs/compiler': patch
---

Keep destructured props rest objects live in VNode output. Reads such as `rest.title` and forwarding with `{...rest}` now update with the parent prop when a component renders with `fineGrainedDom: false` or inside an `<svg>` or `<math>` foreign-namespace fallback.
