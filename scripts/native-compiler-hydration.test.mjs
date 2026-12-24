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
  entities: '<>Q&amp;A {n}<b>x &lt; {n}</b> &copy; {n}</>',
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
  const pageOf=App=>{
    const view=()=><App/>;
    return {
      server:()=>renderToString(view),
      hydrate:(el, options)=>hydrate(view, el, options),
      render:el=>render(view, el),
    };
  };
  let start=1, sets=[], pages=[];
  export const update=v=>{start=v;for(const set of sets)set(v)};
  export function mount(host){
    pages=Object.entries(apps).map(([name, app])=>{
      const page=typeof app==='function'?pageOf(app):app;
      const el=document.createElement('main'), issues=[];
      host.append(el); el.innerHTML=page.server(); sets=[];
      const server=[...el.querySelectorAll('*')];
      const stop=page.hydrate(el, {onHydrationIssue:i=>issues.push(i.message)});
      if(!server.every(x=>el.contains(x)))issues.push('replaced server elements');
      return {name, page, el, issues, stop, set:page.set??sets};
    });
    sets=pages.flatMap(page=>page.set);
    return ()=>pages.forEach(page=>page.stop());
  }
  export const observe=()=>pages.flatMap(({name, page, el, issues})=>{
    const own=sets, fresh=document.createElement('main'); const stop=page.render(fresh);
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
  return trace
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

// Lists whose items do not come from one JSX expression, and JSX that another function inserts.
// A template of such JSX would claim its server nodes before the content in front of it.
const listed = {
  text: 'items.slice(n - 1).map(i => i === 2 ? <b>{i}</b> : i)',
  elements: 'items.slice(n - 1).map(i => i === 2 ? <b>{i}</b> : <i>{i}</i>)',
  component: 'items.slice(n - 1).map(i => i === 2 ? <b>{i}</b> : <Leaf n={i}/>)',
  call: 'items.slice(n - 1).map(i => i === 2 ? mark(i) : <i>{i}</i>)',
  pairs: 'items.slice(n - 1).flatMap(i => [i, <b>{i}</b>])',
  separated: "items.slice(n - 1).flatMap((i, at) => at ? [', ', <b>{i}</b>] : [<b>{i}</b>])",
  joined: "['-', ...items.slice(n - 1).map(i => <b>{i}</b>), '+']",
  reversed: 'items.slice(n - 1).map(i => <b>{i}</b>).reverse()',
  reduced: 'items.slice(n - 1).reduce((all, i) => [...all, i, <b>{i}</b>], [])',
  swapped: '(o => [o.b, o.a])({a: <b>{n}</b>, b: <i>b</i>})',
  recursive: 'tree(n)',
  passed: 'wrap(<b>{n}</b>)',
  returned: 'both(<b>{n}</b>, <i>i</i>)',
  mapped: 'each(items.slice(n - 1), i => i === 2 ? <b>{i}</b> : i)',
  loop: '(() => {const all=[]; for(const i of items.slice(n - 1)) all.push(i, <b>{i}</b>); return all})()',
}
const helpers = `const items=[1,2,3];
  const Leaf=props=><u>{props.n}</u>;
  const mark=x=><b>{x}</b>;
  const tree=x=>[x, <b>{x}</b>, x > 0 && tree(x - 1)];
  const wrap=child=><p>{child}</p>;
  const both=(a, b)=>[b, a];
  const each=(list, item)=><p>{list.map(x => item(x))}</p>;
`
const holders = {
  child: ['', '<div>x{@}{n}</div>'],
  constant: ['const v=@;', '<div>x{v}{n}</div>'],
  prop: ['', '<div><Card head={@}>{@}</Card></div>'],
  component: ['', '<div>x<Shown n={n}/>{n}</div>'],
  inline: ['', '<div>x{#}{n}</div>'],
}
for (const imported of [false, true]) {
  for (const fineGrainedDom of [true, false]) {
    test(`hydrates lists that mix text and JSX (imported=${imported}, templates=${fineGrainedDom})`, async () => {
      const names = Object.keys(listed)
      const views = names.map(name => `export const list_${name}=n=>${listed[name]};`).join('\n')
      const apps = names.flatMap(name =>
        Object.entries(holders).map(([holder, [setup, jsx]]) => {
          const fill = code =>
            code
              .replaceAll('@', `list_${name}(n)`)
              .replaceAll('#', listed[name])
              .replaceAll('Shown', `Shown_${name}`)
          return [`${name} ${holder}`, fill(setup), fill(jsx)]
        }),
      )
      const code = compile(
        `${lib} ${helpers.slice(helpers.indexOf(';') + 1)}
        ${imported ? `import {${names.map(name => `list_${name}`)}} from './views'` : views}
        ${names.map(name => `function Shown_${name}({n}){return ${listed[name]}}`).join('\n')}
        ${apps.map(([, setup, jsx], i) => `function View${i}({n}){${setup}return ${jsx}} function App${i}(){let n=$state(start);sets.push(v=>{n=v});return <View${i} n={n}/>}`).join('\n')}
        const apps={${apps.map(([name], i) => `${JSON.stringify(name)}:App${i}`).join(',')}};
        ${run}`,
        { fineGrainedDom },
      )
      await expectHydration(code, { './views': compile(helpers + views, { fineGrainedDom }) })
    })
  }
}

// The server and the client have to evaluate the root of a page in the same way.
const roots = {
  inline: ['', '()=>#'],
  helper: ['const page_@=()=>#;', '()=>page_@()'],
  exported: ['export const page_@=()=>#;', '()=>page_@()'],
  reference: ['function page_@(){return #}', 'page_@'],
  constant: ['', '()=>{const v=#;return v}'],
  imported: ['', '()=>view_@(n)', 'export const view_@=n=>#;'],
}
const rootContents = {
  element: '<div>a<b>{n()}</b>c{n()}</div>',
  fragment: '<>a<b>{n()}</b>{n()}</>',
  condition: '<div>{n()>1?<b>{n()}</b>:n()}</div>',
  list: '<div>{items.slice(n()-1).map(i => <b key={i}>{i}</b>)}</div>',
  call: '<div>a{icon(n())}b</div>',
  passed: '<div>a{wrap(<b>{n()}</b>)}</div>',
}
test('hydrates JSX at the root of a page', async () => {
  const pages = Object.entries(roots).flatMap(([root, [declaration, view, imported = '']]) =>
    Object.entries(rootContents).map(([name, jsx]) => {
      const fill = code => code.replaceAll('@', `${root}_${name}`).replaceAll('#', jsx)
      return { name: `${root} ${name}`, code: [declaration, view, imported].map(fill) }
    }),
  )
  const helpers = `export const icon=x=><b>{x}</b>; export const wrap=child=><p>{child}</p>;`
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `${lib} import {createSignal} from 'fict/advanced';
      import {icon,wrap,${Object.keys(rootContents).map(name => `view_imported_${name}`)}} from './views';
      const n=createSignal(1);
      ${pages.map(({ code: [declaration] }) => declaration).join('\n')}
      const apps={${pages
        .map(
          ({ name, code: [, view] }) => `${JSON.stringify(name)}:{
            set:[n], server:()=>renderToString(${view}),
            hydrate:(el, options)=>hydrate(${view}, el, options), render:el=>render(${view}, el)}`,
        )
        .join(',')}};
      ${run}`,
      { fineGrainedDom },
    )
    const views = `const items=[1,2,3]; ${helpers}
      ${pages.map(({ code: [, , imported] }) => imported).join('\n')}`
    await expectHydration(code, { './views': compile(views, { fineGrainedDom }) })
  }
})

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

// HTML parsing moves these nodes, or the way to the page drops or adds some.
const moved = {
  'block in a paragraph': '<div><p>text <Block>{n}</Block> end</p>{n}</div>',
  'list in a paragraph': '<div><p>x<List n={n}/></p><i>{n}</i></div>',
  'rows without a body': '<table><Row n={n}/><Row n={2}/></table>',
  'row without a table': '<div><Row n={n}/>{n}</div>',
  'nested links': '<div><Link>out <Link>{n}</Link></Link>{n}</div>',
  'nested buttons': '<div>{n}<Press>out <Press>{n}</Press></Press></div>',
  'nested forms': '<div><Form><Form><b>{n}</b></Form></Form>{n}</div>',
  'nested items': '<ul><Item>a<Item>{n}</Item></Item></ul>',
  'markup in an option': '<select><Choice>{n}</Choice><Choice>z</Choice></select>',
  'fragment around a paragraph': '<div><Parts n={n}/>{n}</div>',
}
const damages = {
  'no comments': 'html.replace(/<!--.*?-->/g, "")',
  'no content': '""',
  'empty elements': 'html.replace(/<b>.*?<\\/b>/g, "<b></b>")',
  'missing elements': 'html.replace(/<b>.*?<\\/b>/g, "")',
  'other elements': 'html.replace(/<(\\/?)b>/g, "<$1s>")',
  'additional elements': 'html.replace(/<b>/g, "<b><s>x</s>")',
}
const damaged = {
  elements: '<div>x<b>{n}</b>{n}</div>',
  components: '<div>x<b><Leaf n={n}/></b><Leaf n={n}/></div>',
  condition: '<div>{n > 0 ? <b><i>{n}</i></b> : null}{n}</div>',
  list: '<ul>{items.slice(n - 1).map(i => <li key={i}><b>{i}</b>{n}</li>)}</ul>',
  passed: '<div>{wrap(<b>{n}</b>)}</div>',
}
test('rebuilds server content that does not fit the templates', async () => {
  const apps = [
    ...Object.entries(moved).map(([name, jsx]) => [name, jsx, 'html']),
    ...Object.entries(damages).flatMap(([damage, change]) =>
      Object.entries(damaged).map(([name, jsx]) => [`${name} with ${damage}`, jsx, change]),
    ),
  ]
  for (const fineGrainedDom of [true, false]) {
    const code = compile(
      `${lib} ${helpers.slice(helpers.indexOf(';') + 1)}
      function Block(props){return <div>block {props.children}</div>}
      function List(props){return <ul><li>{props.n}</li></ul>}
      function Row(props){return <tr><td>{props.n}</td></tr>}
      function Link(props){return <a>{props.children}</a>}
      function Press(props){return <button>{props.children}</button>}
      function Form(props){return <form><input/>{props.children}</form>}
      function Item(props){return <li>{props.children}</li>}
      function Choice(props){return <option><b>{props.children}</b></option>}
      function Parts(props){return <><p>x<List n={props.n}/></p>{props.n}</>}
      ${apps.map(([, jsx], i) => `function App${i}(){let n=$state(start);sets.push(v=>{n=v});return ${jsx}}`).join('\n')}
      const damage=(App, change)=>{const page=pageOf(App);return {...page, server:()=>change(page.server())}};
      ${run}
      const apps={${apps.map(([name, , change], i) => `${JSON.stringify(name)}:damage(App${i}, html=>${change})`).join(',')}};`,
      { fineGrainedDom },
    )
    const [{ value: reports }] = await expectHydration(
      code,
      undefined,
      /replaced server elements|\[fict\/hydration\]/,
    )
    const silent = apps.filter(([name]) => !reports.some(report => report.startsWith(`${name}: [`)))
    assert.deepEqual(
      silent.map(([name]) => name),
      [],
    )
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
