---
'@fictjs/runtime': patch
'fict': patch
---

Isolate eager hydration claims (`hydration-claims.ts`, `hydrate.ts`), SSR marker/form-property reflection (`resumable-host.ts`), and async transition lease tracking (`transition-scope.ts`) behind install-on-use hooks so CSR-only bundles drop unused hydration, SSR, and transition machinery across both Rollup and Rolldown, and deduplicate shared DOM prop/boundary/list/resource runtime paths.
