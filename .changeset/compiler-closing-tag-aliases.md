---
'@fictjs/compiler': patch
---

Compile JSX elements whose tag is a local reactive alias, such as `const Tag = props.as ?? 'div'`, when the element has a closing tag and dynamic attributes or children. A closing tag name is no longer planned as a separate reactive read.
