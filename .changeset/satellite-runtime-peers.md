---
'@fictjs/ssr': minor
'@fictjs/router': minor
'@fictjs/webpack-plugin': minor
'@fictjs/testing-library': patch
---

Require a shared Core 1 runtime for SSR and the router. Both expose the application
runtime as a peer and accept standalone runtime consumers. The webpack adapter
moves its compiler dependency to Core 1 in the new companion line. The testing
library retains its existing supported range and also accepts Core 1 candidates. The application and its companions select the same runtime when multiple compatible candidates are available.
