import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { executeDomCommonJs } from './lib/compiler-dom-semantic-harness.mjs'

const require = createRequire(import.meta.url)
const native = require(
  require.resolve(
    process.env.FICT_COMPILER_NATIVE_PATH ?? '../target/release/fict_compiler_napi.node',
  ),
)

function compile(code, options = {}) {
  const result = native.transformSync({
    filename: '/hydration.tsx',
    moduleKind: 'commonjs',
    code,
    options: { dev: false, strictGuarantee: true, ...options },
  })
  assert.deepEqual(
    result.diagnostics.filter(d => d.severity === 'error'),
    [],
  )
  return result.code
}

// JSX without a single root element. Its nodes are siblings of the content around it.
const contents = {
  element: '<><b>{n}</b></>',
  elements: '<><b>{n}</b><i>s</i></>',
  text: '<>a{n}b</>',
  leading: '<>{n}<b>{n}</b></>',
  trailing: '<><b>s</b>{n}</>',
  condition: '<>{n > 1 ? <b>{n}</b> : n}</>',
  empty: '<>{n > 1 && <b>{n}</b>}</>',
  list: '<>{items.slice(0, n).map(i => <i key={i}>{i}</i>)}</>',
  nested: '<><><b>{n}</b>{n}</>{n}</>',
  component: '<><Leaf n={n}/>{n}</>',
}
// `#` is the content as a child and `@` is the content as an expression.
const places = {
  alone: '<div>#</div>',
  text: '<div>x#y{n}</div>',
  twice: '<div>#{n}#</div>',
  child: '<div><Card>#</Card></div>',
  children: '<div><Card>x{n}#{n}<u>z</u></Card></div>',
  transparent: '<div>{n}<Pass>#</Pass>{n}</div>',
  prop: '<div><Card head={@}>{n}</Card></div>',
  condition: '<div>{n}{n < 2 ? @ : n}</div>',
  list: '<div>{items.slice(0, n).map(i => <Fragment key={i}>#{i}</Fragment>)}</div>',
  array: '<div>{[n, @, "z", @]}</div>',
  keyed: '<div><Card><p>{n}#</p>{items.slice(0, n).map(i => <i key={i}>{i}</i>)}</Card></div>',
  callback: '<div>{n}<Call n={n} render={n => @}/></div>',
}
const uses = {
  component: {
    declare: (name, jsx) => `export function View_${name}({n}){return ${jsx}}`,
    child: name => `<View_${name} n={n}/>`,
    expression: name => `<View_${name} n={n}/>`,
  },
  helper: {
    declare: (name, jsx) => `export const view_${name}=n=>${jsx};`,
    child: name => `{view_${name}(n)}`,
    expression: name => `view_${name}(n)`,
  },
}
const lib = `import {$state, Fragment, hydrate, render} from 'fict';
  import {renderToString} from '@fictjs/ssr';
  const items=[1,2,3];
  function Card(props){return <section>{props.head}{props.children}</section>}
  function Pass(props){return <>{props.children}</>}
  function Call(props){return <section>{[props.n, props.render(props.n), 'z']}{props.n}</section>}
`
// Each state of a hydrated page must equal a client render that starts in that state.
const run = `
  const html=el=>el.innerHTML.replace(/<!--.*?-->/g, '');
  let start=1, sets=[], pages=[];
  export const update=v=>{start=v;for(const set of sets)set(v)};
  export function mount(host){
    pages=Object.entries(apps).map(([name, App])=>{
      const view=()=><App/>, el=document.createElement('main'), issues=[];
      host.append(el); el.innerHTML=renderToString(view); sets=[];
      const server=[...el.querySelectorAll('*')];
      const stop=hydrate(view, el, {onHydrationIssue:i=>issues.push(i.message)});
      if(!server.every(x=>el.contains(x)))issues.push('replaced server elements');
      return {name, view, el, issues, stop, set:sets};
    });
    sets=pages.flatMap(page=>page.set);
    return ()=>pages.forEach(page=>page.stop());
  }
  export const observe=()=>pages.flatMap(({name, view, el, issues})=>{
    const own=sets, fresh=document.createElement('main'); const stop=render(view, fresh);
    const want=html(fresh), got=html(el); stop(); sets=own;
    return [
      ...(got===want?[]:[name+': '+got+' instead of '+want]),
      ...issues.splice(0).map(x=>name+': '+x),
    ];
  });
`

for (const [use, { declare, child, expression }] of Object.entries(uses)) {
  for (const imported of [false, true]) {
    for (const fineGrainedDom of [true, false]) {
      test(`hydrates ${imported ? 'an imported' : 'a'} ${use} without a root element between other content (templates=${fineGrainedDom})`, async () => {
        const names = Object.keys(contents)
        const views = `import {Fragment} from 'fict'; const items=[1,2,3];
          function Leaf({n}){return <u>{n}</u>}
          ${names.map(name => declare(name, contents[name])).join('\n')}`
        const apps = names.flatMap(name =>
          Object.entries(places).map(([place, jsx]) => [
            `${name} in ${place}`,
            jsx.replaceAll('#', child(name)).replaceAll('@', expression(name)),
          ]),
        )
        const exported = names.map(name => (use === 'component' ? 'View_' : 'view_') + name)
        const code = compile(
          `${lib}
          ${imported ? `import {${exported}} from './views'` : views.slice(views.indexOf('function'))}
          ${apps.map(([, jsx], i) => `function App${i}(){let n=$state(start);sets.push(v=>{n=v});return ${jsx}}`).join('\n')}
          const apps={${apps.map(([name], i) => `${JSON.stringify(name)}:App${i}`).join(',')}};
          ${run}`,
          { fineGrainedDom },
        )
        const steps = [{ kind: 'record', label: 'hydrated' }]
        for (const n of [2, 0, 3, 1])
          steps.push(
            { kind: 'call', exportName: 'update', arguments: [n] },
            { kind: 'record', label: `n=${n}` },
          )
        const trace = await executeDomCommonJs(code, {
          modules: { './views': compile(views, { fineGrainedDom }) },
          mountExport: 'mount',
          observeExport: 'observe',
          steps,
        })
        assert.deepEqual(
          trace.flatMap(({ label, value }) => value.map(failure => `${label} ${failure}`)),
          [],
        )
      })
    }
  }
}
