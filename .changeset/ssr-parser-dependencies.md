---
'@fictjs/ssr': patch
---

Ship the SSR DOM implementation with a current HTML parser so fresh installs no longer pull in domutils 3. Keep the optional Node canvas integration and the edge entry free of static Node imports.
