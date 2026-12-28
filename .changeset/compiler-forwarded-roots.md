---
'@fictjs/compiler': patch
---

Recognize unkeyed component chains that lead to an HTML template, including named and default exports in the same application build. Shared components keep their namespace checks. Mutable or ambiguous calls and older runtimes keep the general renderer.
