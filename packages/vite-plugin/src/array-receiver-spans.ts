import type * as TS from 'typescript'

// The project can resolve imported generic prop types that are unavailable to a
// single-file parser. Send only actual method receivers backed by lib.d.ts.
export function arrayReceiverSpans(
  ts: typeof TS,
  program: TS.Program,
  filename: string,
  code: string,
): [number, number][] {
  const source = program.getSourceFile(filename)
  if (!source || source.text !== code) return []
  const checker = program.getTypeChecker()
  const ranges: [number, number][] = []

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

  function visit(node: TS.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression
      if (
        node.arguments.length &&
        (ts.isIdentifier(method.expression) || ts.isPropertyAccessExpression(method.expression)) &&
        arrayType(checker.getTypeAtLocation(method.expression)) &&
        declaredInput(method.expression)
      ) {
        const declarations = checker.getSymbolAtLocation(method.name)?.declarations
        if (
          declarations?.length &&
          declarations.every(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))
        )
          ranges.push([method.expression.getStart(source), method.expression.end])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  // TypeScript reports UTF-16 offsets, while OXC indexes source bytes.
  const offsets = [...new Set(ranges.flat())].sort((left, right) => left - right)
  const bytes = new Map<number, number>()
  let previous = 0
  let offset = 0
  for (const position of offsets) {
    offset += Buffer.byteLength(code.slice(previous, position))
    bytes.set(position, offset)
    previous = position
  }
  return ranges.map(([start, end]) => [bytes.get(start)!, bytes.get(end)!])
}
