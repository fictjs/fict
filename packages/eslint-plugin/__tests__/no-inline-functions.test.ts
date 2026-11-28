import { RuleTester } from 'eslint'
import rule from '../src/rules/no-inline-functions'
const tester = new RuleTester({
  languageOptions: { sourceType: 'module', parserOptions: { ecmaFeatures: { jsx: true } } },
})
tester.run('no-inline-functions', rule, {
  valid: [
    "import {ErrorBoundary as Catch} from 'fict'; const a=<Catch fallback={e=><p>{e}</p>}/>",
    "import * as UI from 'fict'; const a=<UI.ErrorBoundary fallback={e=><p>{e}</p>}/>",
    'const a=<input ref={n=>n.focus()}/>',
  ],
  invalid: [
    {
      code: "import {ErrorBoundary} from 'another-library'; const a=<ErrorBoundary fallback={e=>e}/>",
      errors: [{ messageId: 'inlineFunction' }],
    },
    {
      code: "import {ErrorBoundary} from 'fict'; function App(ErrorBoundary){return <ErrorBoundary fallback={e=>e}/>}",
      errors: [{ messageId: 'inlineFunction' }],
    },
  ],
})
