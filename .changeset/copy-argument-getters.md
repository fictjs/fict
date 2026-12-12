---
'@fictjs/compiler': patch
---

Account for getters invoked by spreading, copying, enumerating or reflecting a helper argument. Preserve reactive reads on default receivers and reject memo side effects even through forwarding helpers.
