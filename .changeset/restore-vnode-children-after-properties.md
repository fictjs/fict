---
'@fictjs/runtime': patch
---

Restore child content and its reactive updates when a reused element switches back from textContent, innerHTML or dangerouslySetInnerHTML. Dispose the previous child bindings when ownership changes.
