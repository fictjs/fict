import { Fragment, jsx, jsxs } from 'fict/jsx-runtime'
import { jsxDEV } from 'fict/jsx-dev-runtime'

function Row(props: { name: string }) {
  return <li>{props.name}</li>
}

function Card(props: { title: string } = { title: 'Default' }) {
  return props.title
}

export const defaultedFactory = jsx(Card, { title: 'Card' })
// @ts-expect-error The component also checks supplied props when it has a default parameter.
export const invalidDefaultedFactory = jsx(Card, { typo: true })
export const rows = [<Row key="header" name="Header" />, <Row key={1} name="First row" />]
export const automatic = [jsx('li', {}, 1), jsxs('ul', {}, 'list'), jsxDEV('li', {}, 2)]
export const componentCalls = [
  jsx(Row, { name: 'First' }, 1),
  jsxs(Row, { name: 'Second' }, 2),
  jsxDEV(Row, { name: 'Third' }, 'third'),
]
export const intrinsic = (
  <>
    <li key={1} />
    <svg key="icon" />
  </>
)
export const group = jsxs(Fragment, { children: rows }, 1)

// @ts-expect-error Component keys must be strings or numbers.
export const invalidKey = <Row key={{ id: 1 }} name="Invalid" />
// @ts-expect-error A key does not satisfy a required component prop.
export const missingName = <Row key={1} />
// @ts-expect-error Direct factory calls also require the component's props.
export const missingFactoryName = jsx(Row, {}, 1)
// @ts-expect-error A component factory call checks unknown literal props.
export const unknownFactoryProp = jsx(Row, { name: 'Extra', extra: true }, 1)
// @ts-expect-error The factory key is independent of the component props.
export const invalidFactoryKey = jsxDEV(Row, { name: 'Row' }, {})
