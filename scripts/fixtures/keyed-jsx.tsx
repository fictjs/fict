import { Fragment, jsx, jsxs } from 'fict/jsx-runtime'
import { jsxDEV } from 'fict/jsx-dev-runtime'

function Row(props: { name: string }) {
  return <li>{props.name}</li>
}

export const rows = [<Row key="header" name="Header" />, <Row key={1} name="First row" />]
export const automatic = [jsx('li', {}, 1), jsxs('ul', {}, 'list'), jsxDEV('li', {}, 2)]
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
