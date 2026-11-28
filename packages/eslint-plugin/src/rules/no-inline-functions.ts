import type { Rule } from 'eslint'
import { resolveVariable } from '../scope-utils'

/**
 * ESLint rule to detect inline functions passed to JSX props.
 *
 * This integrates with the compiler's validation module (FICT-X003).
 * Some receiving components compare the identity of non-event callback props.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Identify non-event JSX callback props whose identity may matter to their receiver',
      recommended: true,
    },
    messages: {
      // Message matches DiagnosticCode.FICT_X003
      inlineFunction:
        'The receiving component may compare this callback by identity. Use a named function if it needs a stable reference.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allowEventHandlers: {
            type: 'boolean',
            description: 'Allow inline functions for event handlers (onClick, onChange, etc.)',
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const options = context.options[0] || {}
    const allowEventHandlers = options.allowEventHandlers ?? true

    const eventHandlerPattern = /^on[A-Z]/

    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSX node type not available in base ESLint types
      JSXAttribute(node: any) {
        // Check if attribute value is an expression container with a function
        if (
          node.value &&
          node.value.type === 'JSXExpressionContainer' &&
          node.value.expression.type !== 'JSXEmptyExpression'
        ) {
          const expr = node.value.expression

          // Check for arrow functions and function expressions
          if (expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression') {
            if (node.name.name === 'ref') return
            if (node.name.name === 'fallback') {
              const tag = node.parent?.name
              const namespace =
                tag?.type === 'JSXMemberExpression' && tag.property?.name === 'ErrorBoundary'
              const local = namespace ? tag.object : tag
              if (local?.type === 'JSXIdentifier') {
                const definition = resolveVariable(context, local)?.defs[0]
                if (
                  definition?.type === 'ImportBinding' &&
                  ['fict', '@fictjs/runtime'].includes(String(definition.parent?.source.value)) &&
                  (namespace
                    ? definition.node.type === 'ImportNamespaceSpecifier'
                    : definition.node.type === 'ImportSpecifier' &&
                      definition.node.imported.type === 'Identifier' &&
                      definition.node.imported.name === 'ErrorBoundary')
                )
                  return
              }
            }
            // Skip event handlers if allowed
            if (allowEventHandlers && node.name.type === 'JSXIdentifier') {
              const attrName = node.name.name
              if (eventHandlerPattern.test(attrName)) {
                return
              }
            }

            context.report({
              node: expr as any,
              messageId: 'inlineFunction',
            })
          }
        }
      },
    }
  },
}

export default rule
