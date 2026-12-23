---
'@fictjs/runtime': patch
'@fictjs/compiler': patch
---

Hydrate JSX that follows other content in a list, and JSX that a function receives. After hydration, their content was missing, appeared twice or stood in the wrong order:

- Lists that mix text and JSX, or JSX from several places, when a function returns them: `const highlight = text => split(text).map(part => part.hit ? <mark>{part.text}</mark> : part.text)`. This also applies to `flatMap`, `reduce`, `concat`, `reverse`, spreads and loops that call `push`.
- JSX that is passed to a function: `quote(<em>{name}</em>)`, `join(<b>{a}</b>, <i>{b}</i>)`, `each(rows, row => <li>{row.name}</li>)`.
- JSX from exported functions, which the compiler cannot follow to where it is inserted.

Such JSX claims its server nodes when it is inserted. The server's HTML contains more comments for that, so deploy the server and the client build together.
