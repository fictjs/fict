---
'@fictjs/runtime': patch
---

Render a reactive `dangerouslySetInnerHTML` also where JSX runs without a DOM template, for example with `fineGrainedDom: false` or beside an element whose attributes a later spread can replace. `<div dangerouslySetInnerHTML={{ __html: open ? html : '' }} />` stayed empty there.
