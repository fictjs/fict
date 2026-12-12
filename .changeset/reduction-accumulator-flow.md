---
'@fictjs/compiler': patch
---

Track returned values that reach the next reduce or reduceRight callback, including implicit seeds, forwarded calls and parameter defaults. This preserves reactive reads and rejects external writes without invoking a final returned function.
