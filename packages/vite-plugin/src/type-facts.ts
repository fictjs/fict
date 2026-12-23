import type * as TS from 'typescript'

type Span = [number, number]

/** What the TypeScript project knows about the expressions of one module. */
export interface TypeFacts {
  /** Method receivers and indexed objects that are standard arrays. */
  arrayReceiverSpans: Span[]
  /** Arguments, method receivers and indexed values that are primitives. */
  primitiveValueSpans: Span[]
}

// The project can resolve imported generic prop types that are unavailable to a
// single-file parser. Send only the expressions whose type the compiler asks for.
export function typeFacts(
  ts: typeof TS,
  program: TS.Program,
  filename: string,
  code: string,
): TypeFacts {
  const source = program.getSourceFile(filename)
  if (!source || source.text !== code) return { arrayReceiverSpans: [], primitiveValueSpans: [] }
  const checker = program.getTypeChecker()
  const arrays: Span[] = []
  const primitives: Span[] = []
  const primitiveFlags =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.VoidLike |
    ts.TypeFlags.Null

  function primitiveType(type: TS.Type): boolean {
    if (type.isUnion()) return type.types.every(primitiveType)
    // A branded primitive: `string & { readonly brand: 'UserId' }`.
    if (type.isIntersection()) return type.types.some(primitiveType)
    if (type.flags & ts.TypeFlags.Instantiable) {
      const constraint = checker.getBaseConstraintOfType(type)
      if (constraint && constraint !== type) return primitiveType(constraint)
    }
    return (type.flags & primitiveFlags) !== 0
  }

  function inspectValue(node: TS.Expression): void {
    // The compiler ignores wrappers that disappear from the output.
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      node = node.expression
    if (
      ts.isFunctionLike(node) ||
      ts.isLiteralExpression(node) ||
      ts.isObjectLiteralExpression(node) ||
      ts.isArrayLiteralExpression(node) ||
      ts.isSpreadElement(node)
    )
      return
    if (primitiveType(checker.getTypeAtLocation(node)))
      primitives.push([node.getStart(source), node.end])
  }

  function arrayType(type: TS.Type): boolean {
    const present = checker.getNonNullableType(type)
    return present.isUnion()
      ? present.types.every(arrayType)
      : checker.isArrayType(present) || checker.isTupleType(present)
  }

  function declaredInput(node: TS.Expression, depth = 0): boolean {
    if (depth > 32) return false
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node))
      return declaredInput(node.expression, depth + 1)
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))
      return (
        arrayType(checker.getTypeAtLocation(node.expression)) &&
        declaredInput(node.expression, depth + 1)
      )
    if (ts.isPropertyAccessExpression(node)) return declaredInput(node.expression, depth + 1)
    if (ts.isBinaryExpression(node))
      return (
        (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) &&
        ts.isArrayLiteralExpression(node.right) &&
        declaredInput(node.left, depth + 1)
      )
    if (ts.isCallExpression(node))
      return (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'read' &&
        checker.getTypeAtLocation(node).getSymbol()?.name === 'ResourceResult'
      )
    if (!ts.isIdentifier(node)) return false
    let declaration = checker.getSymbolAtLocation(node)?.valueDeclaration
    while (declaration && ts.isBindingElement(declaration))
      declaration = declaration.parent.parent as TS.Declaration
    if (!declaration) return false
    // A JavaScript file declares a parameter type with a JSDoc @param tag,
    // which checkJs enforces like a TypeScript annotation.
    if (ts.isParameter(declaration))
      return (
        declaration.type !== undefined ||
        ((declaration.getSourceFile().flags & ts.NodeFlags.JavaScriptFile) !== 0 &&
          ts.getJSDocType(declaration) !== undefined)
      )
    return (
      ts.isVariableDeclaration(declaration) &&
      !!declaration.initializer &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
      declaredInput(declaration.initializer, depth + 1)
    )
  }

  function declaredArray(node: TS.Expression): boolean {
    return (
      (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) &&
      arrayType(checker.getTypeAtLocation(node)) &&
      declaredInput(node)
    )
  }

  function visit(node: TS.Node): void {
    if (ts.isCallExpression(node)) {
      node.arguments.forEach(inspectValue)
      if (ts.isPropertyAccessExpression(node.expression)) {
        const { expression: receiver, name } = node.expression
        inspectValue(receiver)
        if (node.arguments.length && declaredArray(receiver)) {
          const declarations = checker.getSymbolAtLocation(name)?.declarations
          if (
            declarations?.length &&
            declarations.every(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))
          )
            arrays.push([receiver.getStart(source), receiver.end])
        }
      }
    } else if (ts.isNewExpression(node)) {
      node.arguments?.forEach(inspectValue)
    } else if (ts.isElementAccessExpression(node)) {
      inspectValue(node.expression)
      if (declaredArray(node.expression))
        arrays.push([node.expression.getStart(source), node.expression.end])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  // TypeScript reports UTF-16 offsets, while OXC indexes source bytes.
  const offsets = [...new Set([...arrays, ...primitives].flat())].sort(
    (left, right) => left - right,
  )
  const bytes = new Map<number, number>()
  let previous = 0
  let offset = 0
  for (const position of offsets) {
    offset += Buffer.byteLength(code.slice(previous, position))
    bytes.set(position, offset)
    previous = position
  }
  const inBytes = ([start, end]: Span): Span => [bytes.get(start)!, bytes.get(end)!]
  return { arrayReceiverSpans: arrays.map(inBytes), primitiveValueSpans: primitives.map(inBytes) }
}
