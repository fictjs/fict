---
'@fictjs/compiler': patch
---

Stop expanding a cursor assignment such as `node = node.next` once its binding cycle repeats. Adding unrelated variables no longer makes the compiler walk more links in that cycle.
