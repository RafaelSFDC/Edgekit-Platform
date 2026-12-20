/**
 * `edgekit/no-unguarded-json-body`: `await request.json()` must be guarded.
 *
 * `Request.json()` throws on an empty or malformed body. Uncaught, Hono turns
 * that into a 500 (server error) for what is a client mistake, and handlers
 * that wrap it in `.catch(() => ({}))` can accidentally continue with an empty
 * object. Require an explicit `.catch(handler)`/`.then(onFulfilled, onRejected)`
 * or a surrounding `try` block that has a `catch`.
 */
function propertyName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal') return String(node.property.value)
  return undefined
}

/** `request.json()`, `req.json()` ou `c.req.json()` (não vale para Response.json()). */
function isRequestJsonCall(node) {
  if (node?.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return false
  if (propertyName(node.callee) !== 'json') return false
  const object = node.callee.object
  if (object.type === 'Identifier') return object.name === 'request' || object.name === 'req'
  if (object.type === 'MemberExpression') return propertyName(object) === 'req'
  return false
}

/** `.catch(handler)` ou `.then(onFulfilled, onRejected)`: a rejeição é tratada. */
function isGuardedCall(node) {
  if (node?.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return false
  const name = propertyName(node.callee)
  const args = node.arguments ?? []
  if (name === 'catch') return args.length >= 1
  if (name === 'then') return args.length >= 2
  return false
}

/** Acha o `request.json()` no início de uma cadeia `json().then(...).catch(...)`. */
function unwrapJsonCall(node) {
  if (isRequestJsonCall(node)) return node
  if (node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const name = propertyName(node.callee)
    if (name === 'then' || name === 'catch') return unwrapJsonCall(node.callee.object)
  }
  return null
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Guard request.json() with .catch(...) or try/catch so invalid JSON is a 400, not a 500',
    },
    messages: {
      unguarded:
        'Guard {{callee}}(): invalid JSON throws and becomes a 500. Use .catch(...) or wrap it in try/catch.',
    },
    schema: [],
  },
  create(context) {
    /** Faixas dos blocos `try` que possuem `catch` (finally/catch não protegem). */
    const guardedBlocks = []

    return {
      TryStatement(node) {
        if (node.handler) guardedBlocks.push([node.block.start, node.block.end])
      },
      'TryStatement:exit'(node) {
        if (node.handler) guardedBlocks.pop()
      },
      AwaitExpression(node) {
        const jsonCall = unwrapJsonCall(node.argument)
        if (!jsonCall) return
        // Só conta como guardado se a cadeia termina em .catch(handler) ou .then(ok, fail).
        if (node.argument !== jsonCall && isGuardedCall(node.argument)) return
        if (guardedBlocks.some(([start, end]) => node.start >= start && node.end <= end)) return
        context.report({
          node,
          messageId: 'unguarded',
          data: { callee: 'request.json' },
        })
      },
    }
  },
}
