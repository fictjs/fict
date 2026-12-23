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
const lib = `import {$state, Fragment, createContext, hydrate, render, useContext} from 'fict';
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

async function expectHydration(code, modules, ignored = /^$/) {
  const steps = [{ kind: 'record', label: 'hydrated' }]
  for (const n of [2, 0, 3, 1])
    steps.push(
      { kind: 'call', exportName: 'update', arguments: [n] },
      { kind: 'record', label: `n=${n}` },
    )
  const trace = await executeDomCommonJs(code, {
    modules,
    mountExport: 'mount',
    observeExport: 'observe',
    steps,
  })
  assert.deepEqual(
    trace.flatMap(({ label, value }) =>
      value.filter(failure => !ignored.test(failure)).map(failure => `${label} ${failure}`),
    ),
    [],
  )
}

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
        await expectHydration(code, { './views': compile(views, { fineGrainedDom }) })
      })
    }
  }
}

// JSX that setup gets from a function and inserts later. Only the caller of the function knows that.
const functions = `const Tag=props=><b>{props.n}</b>;
  export const icon=x=><b>{x}</b>;
  export const text=x=><>{x}<i>{x}</i></>;
  export const make=()=>x=><b>{x}</b>;
  export const set={icon:x=><b>{x}</b>, tag:x=><Tag n={x}/>};
  export const Icons=createContext(set);
  export function useIcon(x){return <b>{x}</b>}
`
const sources = {
  helper: 'icon',
  fragment: 'text',
  curried: 'make()',
  member: 'set.icon',
  component: 'set.tag',
  prop: 'props.icon',
  context: 'useContext(Icons).icon',
  hook: 'useIcon',
}
const kept = {
  constant: ['const v=@;', 'v'],
  choice: ['const v=props.n>0?@:null;', 'v'],
  object: ['const o={v:@,w:1};', 'o.v'],
  array: ['const v=[@,<i>s</i>];', 'v'],
  list: ['const v=[1,2].map(()=>@);', 'v'],
  variable: ['let v=null;if(props.n>0)v=@;', 'v'],
}
const insertions = {
  child: '<div>x{@}</div>',
  guarded: '<div>{props.n}{@&&<p>{@}</p>}</div>',
  prop: '<div>{props.n}<Card head={@}>x</Card></div>',
  children: '<div><Card>{props.n}{@}</Card></div>',
  rest: '<div><Rest head={@} title="t"/></div>',
  forwarded: '<div><Pass><Card>{@}</Card></Pass></div>',
  item: '<div>{[@, <i>z</i>]}</div>',
}
for (const [source, call] of Object.entries(sources)) {
  for (const imported of [false, true]) {
    test(`hydrates JSX that setup keeps for later (${source}, imported=${imported})`, async () => {
      // Hooks take plain values here and cannot run in a branch or a callback.
      const hook = source === 'hook'
      const apps = Object.entries(kept)
        .filter(([keep]) => !hook || ['constant', 'object', 'array'].includes(keep))
        .flatMap(([keep, [setup, value]]) =>
          Object.entries(insertions).flatMap(([place, jsx]) =>
            (hook ? ['1'] : ['1', 'props.n']).map(argument => [
              `${argument} ${keep} ${place}`,
              setup.replaceAll('@', `${call}(${argument})`),
              jsx.replaceAll('@', value),
            ]),
          ),
        )
      const views = `import {createContext} from 'fict'; ${functions}`
      for (const fineGrainedDom of [true, false]) {
        const code = compile(
          `${lib}
          function Rest(props){const {head, ...rest}=props;return <section {...rest}>{head&&<h1>{head}</h1>}</section>}
          ${imported ? `import {icon,text,make,set,Icons,useIcon} from './views'` : functions}
          ${apps.map(([, setup, jsx], i) => `function View${i}(props){${setup}return ${jsx}}`).join('\n')}
          ${apps.map((_, i) => `function App${i}(){let n=$state(start);sets.push(v=>{n=v});return <Icons.Provider value={set}><View${i} n={n} icon={x=><b>{x}</b>}/></Icons.Provider>}`).join('\n')}
          const apps={${apps.map(([name], i) => `${JSON.stringify(name)}:App${i}`).join(',')}};
          ${run}`,
          { fineGrainedDom },
        )
        await expectHydration(code, { './views': compile(views, { fineGrainedDom }) })
      }
    })
  }
}

test('hydrates props that a component passes on as one object', async () => {
  const apps = [
    ['element', 'function W(props){return <section {...props}/>}'],
    ['rest', 'function W({head, ...rest}){return <div><h1>{head}</h1><section {...rest}/></div>}'],
    [
      'component',
      'function Inner(p){return <section>{p.head}{p.children}</section>} function W(props){return <Inner {...props}/>}',
    ],
  ]
  for (const fineGrainedDom of [true, false]) {
    for (const [name, wrapper] of apps) {
      const head = name === 'element' ? '' : ' head={icon(n)}'
      const code = compile(
        `${lib} ${functions} ${wrapper}
        function App(){let n=$state(start);sets.push(v=>{n=v});
          return <main>{n}<W${head}>{items.slice(0, n).map(i => <i key={i}>{i}</i>)}{icon(n)}</W></main>}
        const apps={App}; ${run}`,
        { fineGrainedDom },
      )
      await expectHydration(code)
    }
  }
})

test('hydrates JSX in an object that is spread into a component', async () => {
  const objects = {
    property: '{head:icon(n)}',
    choice: '{head:n>0&&icon(n)}',
    children: '{children:text(n)}',
    member: '{head:set.icon(n)}',
  }
  const apps = Object.entries(objects).flatMap(([name, object]) => [
    [name, `<Card {...${object}}/>`],
    [`${name} in a branch`, `{n<3&&<Card {...${object}}/>}`],
  ])
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `${lib} ${functions}
      ${apps.map(([, jsx], i) => `function App${i}(){let n=$state(start);sets.push(v=>{n=v});return <div>{n}${jsx}</div>}`).join('\n')}
      const apps={${apps.map(([name], i) => `${JSON.stringify(name)}:App${i}`).join(',')}};
      ${run}`,
      { fineGrainedDom },
    )
    await expectHydration(code)
  }
})

test('hydrates JSX that setup uses as an element', async () => {
  const uses = {
    method: 'badge.classList.add("new");',
    property: 'badge.title="new";',
    text: 'const text=badge.textContent; badge.title=text;',
    helper: 'mark(badge);',
  }
  const sources = { imported: 'icon(1)', member: 'set.icon(1)', prop: 'props.icon(1)' }
  const apps = Object.entries(sources).flatMap(([source, call]) =>
    Object.entries(uses).map(([use, statement]) => [`${source} ${use}`, call, statement]),
  )
  const code = compile(
    `${lib} import {icon,set} from './views'; const mark=el=>{el.title='marked'};
    ${apps.map(([, call, statement], i) => `function View${i}(props){const badge=${call};${statement}return <div>{props.n}{badge}</div>}`).join('\n')}
    ${apps.map((_, i) => `function App${i}(){let n=$state(start);sets.push(v=>{n=v});return <View${i} n={n} icon={icon}/>}`).join('\n')}
    const apps={${apps.map(([name], i) => `${JSON.stringify(name)}:App${i}`).join(',')}};
    ${run}`,
  )
  // Such an element exists before its place in the page, so it replaces the one from the server.
  await expectHydration(
    code,
    { './views': compile(`import {createContext} from 'fict'; ${functions}`) },
    /replaced server elements|\[fict\/hydration\]/,
  )
})
