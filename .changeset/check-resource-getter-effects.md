---
'@fictjs/compiler': patch
---

Check synchronous getters passed to known resources for side effects. Strict builds report `FICT-R006` for `users.read(reactive(() => id++))`, which can repeatedly trigger its own request.
