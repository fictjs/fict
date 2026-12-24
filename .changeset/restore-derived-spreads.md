---
'@fictjs/compiler': patch
---

Restore earlier JSX attributes when a reactive spread stops providing a property. This works both for derived locals such as `<button disabled {...extra} />` and when a child forwards the spread through its props.
