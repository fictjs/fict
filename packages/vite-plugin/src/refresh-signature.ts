import { createHash } from 'node:crypto'

import type { ModuleReactiveMetadata } from '@fictjs/compiler'
import type {
  ArrowFunctionExpression,
  CallExpression,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  Identifier,
  Node,
  ObjectExpression,
  Program,
  Statement,
} from 'estree'
import type { Rollup } from 'vite'

export type ParsedProgram = ReturnType<Rollup.PluginContext['parse']>

type View = FunctionDeclaration | FunctionExpression | ArrowFunctionExpression
type Family = 'fict' | '@fictjs/runtime'

interface Boundary {
  name: string
  view: View
  signals: Identifier[]
  version: string
}

export interface RefreshPlan {
  family: Family
  signature: string
  boundaries: Boundary[]
  templates: Expression[]
  mount?: Statement
}

function identifier(node: Node | null | undefined): string | undefined {
  return node?.type === 'Identifier' ? node.name : undefined
}

function callee(node: Node | undefined | null): string | undefined {
  return node?.type === 'CallExpression' ? identifier(node.callee) : undefined
}

function property(node: ObjectExpression, name: string) {
  for (const prop of node.properties) {
    if (prop.type !== 'Property') continue
    if (
      prop.key.type === 'Literal'
        ? prop.key.value === name
        : !prop.computed && identifier(prop.key) === name
    )
      return prop.value
  }
  return undefined
}

function scalar(node: Node | undefined): boolean {
  if (node?.type === 'Literal') return node.value === null || typeof node.value !== 'object'
  return (
    node?.type === 'UnaryExpression' && node.operator === '-' && node.argument.type === 'Literal'
  )
}

// Positions move when an earlier view is edited. Strip the compiler's source
// annotations too, so an unchanged sibling keeps its existing DOM and effects.
function digest(parts: unknown[]): string {
  const positions = new WeakSet<Node>()
  const text = JSON.stringify(parts, (key, value) => {
    if (key === 'start' || key === 'end' || key === 'range' || key === 'loc') return
    if (value?.type === 'ObjectExpression' && property(value, '__fictVNodeScope')) {
      const offset = property(value, '__fictVNodeSlot')
      if (offset?.type === 'Literal') positions.add(offset)
    }
    if (value?.type === 'CallExpression' && callee(value)?.startsWith('__fictUse')) {
      const options = value.arguments[2]
      const source = options?.type === 'ObjectExpression' && property(options, 'devToolsSource')
      if (source && source.type === 'Literal') positions.add(source)
    }
    if (positions.has(value)) return '<source position>'
    return typeof value === 'bigint' ? String(value) : value
  })
  return createHash('sha256').update(text).digest('hex')
}

function visit(node: Node, inspect: (node: Node, depth: number) => void, depth = 0) {
  inspect(node, depth)
  if (node.type === 'ObjectExpression' && property(node, '__fictVNodeScope')) depth++
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) visit(child, inspect, depth)
    } else if (value?.type) visit(value, inspect, depth)
  }
}

// A forwarded child can mount a stateful descendant even when the local
// JSX contains only intrinsic elements. Use the VNode fallback's children
// to check what the corresponding template insertions can render.
function textValue(value: Node | undefined, reads: Set<string>): boolean {
  return (
    scalar(value) ||
    value?.type === 'BinaryExpression' ||
    value?.type === 'UnaryExpression' ||
    value?.type === 'TemplateLiteral' ||
    (value?.type === 'CallExpression' &&
      !value.optional &&
      !value.arguments.length &&
      reads.has(callee(value) ?? ''))
  )
}

function leafChild(node: Node | null, reads: Set<string>): boolean {
  if (!node) return false
  if (node.type === 'ArrayExpression') return node.elements.every(child => leafChild(child, reads))
  // The shape walk checks nested literal tags and their children separately.
  if (node.type === 'ObjectExpression') return !!property(node, '__fictVNodeScope')
  if (node.type === 'CallExpression' && callee(node) === '__fictReactive') {
    const getter = node.arguments[0]
    return (
      getter?.type === 'ArrowFunctionExpression' &&
      !getter.async &&
      !getter.params.length &&
      textValue(getter.body, reads)
    )
  }
  return scalar(node)
}

// The dev compiler keeps a VNode fallback for every namespace-sensitive
// template. Restrict refresh to intrinsic leaves. A parent edit must never
// silently remount a stateful child or change a key or a control-flow arm.
function templateShape(result: Expression, reads: Set<string>): string[] | undefined {
  // An intrinsic element passed into a render callback says nothing about
  // the callback's output. Require the returned tree itself to be visible.
  const root = result.type === 'ConditionalExpression' ? result.alternate : result
  if (root.type !== 'ObjectExpression' || !property(root, '__fictVNodeScope')) return
  const tags: string[] = []
  let unsafe = false
  visit(result, (node, depth) => {
    if (
      node.type === 'ConditionalExpression' &&
      callee(node.test) !== '__fictElementNamespaceMatches'
    )
      unsafe = true
    if (node.type === 'LogicalExpression' || node.type === 'SpreadElement') unsafe = true
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      identifier(node.callee.property) === 'map'
    )
      unsafe = true
    if (node.type !== 'ObjectExpression' || !property(node, '__fictVNodeScope')) return
    const props = property(node, 'props')
    if (props?.type === 'ObjectExpression') {
      if (props.properties.some(prop => prop.type === 'Property' && prop.computed)) unsafe = true
      const children = property(props, 'children')
      if (children && !leafChild(children, reads)) unsafe = true
    } else if (props && !(props.type === 'Literal' && props.value === null)) unsafe = true
    const type = property(node, 'type')
    if (type?.type !== 'Literal' || typeof type.value !== 'string' || property(node, 'key')) {
      unsafe = true
    } else {
      tags.push(depth + '/' + type.value)
    }
  })
  return !unsafe && tags.length ? tags : undefined
}

function stateSignal(call: CallExpression, name: string, context: string | undefined) {
  const [ctx, initial, options] = call.arguments
  if (
    !context ||
    identifier(ctx) !== context ||
    !scalar(initial) ||
    options?.type !== 'ObjectExpression' ||
    call.arguments.length !== 3
  )
    return false
  const label = property(options, 'name')
  return label?.type === 'Literal' && label.value === name
}

// Only direct, named, unconditional slots are restorable. Keep setup order,
// parameters, initializers, declarations and the rendered topology in the
// compatibility key. Changes to callback bodies create a new implementation.
function localSlots(view: View) {
  if (view.async || view.generator) return
  const statements = view.body.type === 'BlockStatement' ? view.body.body : []
  const last = statements[statements.length - 1]
  const result =
    view.body.type !== 'BlockStatement'
      ? view.body
      : last?.type === 'ReturnStatement'
        ? last.argument
        : null
  if (!result) return
  const layout: unknown[] = [view.params]
  const reads = new Set<string>()
  const signals: Identifier[] = []
  const direct = new Set<CallExpression>()
  let context: string | undefined

  for (const statement of statements.slice(0, -1)) {
    if (statement.type === 'VariableDeclaration' && statement.declarations.length === 1) {
      const item = statement.declarations[0]!
      const name = identifier(item.id)
      const call = item.init
      if (!name) return
      if (call?.type === 'ArrowFunctionExpression' || call?.type === 'FunctionExpression') {
        layout.push(['callback', name, call.params])
        continue
      }
      if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier') return
      const helper = call.callee.name
      if (helper === '__fictUseContext' && !context) context = name
      else if (helper === '__fictUseSignal' && stateSignal(call, name, context)) {
        signals.push(call.callee)
        reads.add(name)
      } else if (
        helper === '__fictUseMemo' &&
        context &&
        identifier(call.arguments[0]) === context
      ) {
        const getter = call.arguments[1]
        if (
          getter?.type === 'ArrowFunctionExpression' &&
          !getter.async &&
          textValue(getter.body, reads)
        )
          reads.add(name)
      } else return
      direct.add(call)
      layout.push([helper, name, helper === '__fictUseSignal' ? call.arguments[1] : null])
    } else if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'CallExpression'
    ) {
      const call = statement.expression
      const helper = callee(call)
      if (
        !helper ||
        !['__fictUseEffect', '__fictUsePostEffect', 'onMount', 'onCleanup', 'onDestroy'].includes(
          helper,
        )
      )
        return
      direct.add(call)
      layout.push(helper)
    } else if (statement.type === 'FunctionDeclaration') {
      layout.push(['function', statement.id, statement.params])
    } else return
  }

  // A leaf with no slots is safe only when it returns JSX directly.
  // Refreshing it leaves state in its parent and siblings untouched.
  if (!signals.length && (statements.length > 1 || view.params.some(p => p.type !== 'Identifier')))
    return
  const tags = templateShape(result, reads)
  if (!tags) return
  layout.push(tags)
  let nested = false
  visit(view, node => {
    if (
      node.type === 'CallExpression' &&
      !direct.has(node) &&
      /^(?:__fictUse|use[A-Z])/.test(callee(node) ?? '')
    )
      nested = true
  })
  return nested ? undefined : { signals, layout }
}

function runtimeFamily(program: Program, helper: string): Family | undefined {
  for (const item of program.body) {
    if (item.type !== 'ImportDeclaration') continue
    const source = item.source.value
    if (source !== 'fict/internal' && source !== '@fictjs/runtime/internal') continue
    if (
      item.specifiers.some(
        s =>
          s.type === 'ImportSpecifier' &&
          identifier(s.imported) === helper &&
          s.local.name === helper,
      )
    ) {
      return source === 'fict/internal' ? 'fict' : '@fictjs/runtime'
    }
  }
  return undefined
}

// Work on the emitted JavaScript. This is an acceptance check on existing
// compiler slots, independent of the author's syntax and the type service.
export function planRefresh(
  emitted: ParsedProgram,
  metadata: ModuleReactiveMetadata,
): RefreshPlan | undefined {
  // Vite 8's parser also models TypeScript and CommonJS. The compiler emits
  // JavaScript modules, whose nodes use the ESTree shapes inspected below.
  if (emitted.sourceType !== 'module') return
  const program = emitted as Program
  const signalFamily = runtimeFamily(program, '__fictUseSignal')
  const family = signalFamily ?? runtimeFamily(program, '__fictElementNamespaceMatches')
  if (!family) return
  const boundaries: Boundary[] = []
  const layout: unknown[] = [family, JSON.stringify(metadata)]
  const templates = new Map<string, Expression>()
  const renders = new Set<string>()
  const names = new Set<string>()
  let mount: Statement | undefined

  for (const item of program.body) {
    if (mount) return
    if (item.type === 'ImportDeclaration') {
      if (item.source.value === family) {
        for (const spec of item.specifiers) {
          if (spec.type === 'ImportSpecifier' && identifier(spec.imported) === 'render')
            renders.add(spec.local.name)
        }
      }
      if (item.source.value !== family + '/internal') layout.push(item)
      continue
    }

    let node: Node | null | undefined = item
    if (item.type === 'ExportDefaultDeclaration' || item.type === 'ExportNamedDeclaration') {
      if (
        item.declaration?.type === 'ClassDeclaration' ||
        (item.declaration?.type === 'FunctionDeclaration' && !item.declaration.id)
      )
        return
      node = item.declaration as Node | null
      if (!node || node.type === 'Identifier') {
        if (item.type === 'ExportNamedDeclaration' && item.source) return
        if (node && !names.has(node.name)) return
        layout.push(item)
        continue
      }
    }
    if (node.type === 'ExpressionStatement' && renders.has(callee(node.expression) ?? '')) {
      if (node.expression.type !== 'CallExpression') return
      const [root] = node.expression.arguments
      if (root?.type !== 'ArrowFunctionExpression' || root.body.type !== 'ObjectExpression') return
      const component = identifier(property(root.body, 'type'))
      if (!component || !names.has(component)) return
      mount = node
      layout.push(node)
      continue
    }

    let view: View
    let name: string | undefined
    if (node.type === 'FunctionDeclaration') {
      view = node
      name = identifier(node.id)
    } else if (
      node.type === 'VariableDeclaration' &&
      node.kind === 'const' &&
      node.declarations.length === 1
    ) {
      const variable = node.declarations[0]!
      name = identifier(variable.id)
      const init = variable.init
      if (
        name &&
        /^__fict_tmpl\d+$/.test(name) &&
        init?.type === 'CallExpression' &&
        callee(init) === 'template' &&
        init.arguments.every(scalar)
      ) {
        templates.set(name, init)
        continue
      }
      if (
        name === '__fictVNodeScope' &&
        init?.type === 'ObjectExpression' &&
        !init.properties.length
      )
        continue
      if (init?.type !== 'ArrowFunctionExpression' && init?.type !== 'FunctionExpression') return
      view = init
    } else return

    if (!name || !/^[A-Z]/.test(name) || names.has(name)) return
    names.add(name)
    const content: unknown[] = [view]
    visit(view, child => {
      if (child.type === 'Identifier' && templates.has(child.name))
        content.push(templates.get(child.name))
    })
    const version = digest(content)
    const slots = localSlots(view)
    if (slots?.signals.length && !signalFamily) return
    layout.push([item.type, name, slots?.layout ?? version])
    if (slots) boundaries.push({ name, view, version, signals: slots.signals })
  }
  if (!boundaries.length) return
  let directCall = false
  visit(program, node => {
    if (node.type === 'CallExpression' && names.has(callee(node) ?? '')) directCall = true
  })
  if (directCall) return
  if (templates.size && runtimeFamily(program, 'template') !== family) return
  const plan: RefreshPlan = {
    family,
    signature: digest(layout),
    boundaries,
    templates: Array.from(templates.values()),
  }
  if (mount) plan.mount = mount
  return plan
}
