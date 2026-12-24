---
'@fictjs/runtime': patch
---

Render dynamic content behind text with `&`, `<` or `>` in the right place on the server. `<p>Q&A {name}</p>` became `<p>QAlice&A </p>` in the HTML of `renderToString` and of streams, and the browser kept that order after hydration. The server's DOM splits text at entities, but the compiled code counted it as one node.
