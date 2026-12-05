---
'@fictjs/compiler': patch
---

Stop reporting `FICT-R-ALIAS-WRITE` when a local declared with another value later stores state from a closure, such as `let latest = 0` followed by `latest = count` in an event handler. Only a local declared from state is a read-only alias; projected mutations of stored state, such as `stored.push(item)`, still report `FICT-M`.
