# @fictjs/eslint-plugin

![Node CI](https://github.com/fictjs/fict/workflows/CI/badge.svg)
![npm](https://img.shields.io/npm/v/%40fictjs%2Feslint-plugin.svg)
![license](https://img.shields.io/npm/l/%40fictjs%2Feslint-plugin)

ESLint 9+ flat-config plugin for Fict that mirrors compiler reactivity guardrails in your editor.

## Usage

```bash
npm install -D eslint @fictjs/eslint-plugin
# or
pnpm add -D eslint @fictjs/eslint-plugin
```

See the [tooling guide](https://github.com/fictjs/fict/blob/main/packages/docs-site/docs/guide/tooling.md) for setup and the [ESLint rule reference](https://github.com/fictjs/fict/blob/main/docs/eslint-rules.md) for details.

## Flat config (ESLint 9+)

```js
// eslint.config.js
import fict from '@fictjs/eslint-plugin'

export default [fict.configs.recommended]
```

The recommended config registers the plugin itself, enables JSX parsing, and
turns on the supported Fict rules. To customize it, spread the config and
override individual rules:

```js
import fict from '@fictjs/eslint-plugin'

export default [
  {
    ...fict.configs.recommended,
    rules: {
      ...fict.configs.recommended.rules,
      'fict/no-inline-functions': 'off',
    },
  },
]
```

## Included rules

- `fict/no-state-in-loop`, `fict/no-state-outside-component`, `fict/no-state-destructure-write`
- `fict/no-nested-components`, `fict/require-component-return`, `fict/require-list-key`
- `fict/no-direct-mutation`, `fict/no-empty-effect`, `fict/no-memo-side-effects`, `fict/no-inline-functions`
- `fict/no-unsafe-props-spread`, `fict/no-unsupported-props-destructure`, `fict/no-computed-props-key`, `fict/no-third-party-props-spread`
