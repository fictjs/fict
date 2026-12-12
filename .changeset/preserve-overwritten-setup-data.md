---
'@fictjs/compiler': patch
---

Keep an earlier plain local property write from undoing a later setup overwrite on every update. Continue tracking observable calls, setters and external writes.
