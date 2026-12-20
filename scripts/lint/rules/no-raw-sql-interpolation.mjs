/**
 * `edgekit/no-raw-sql-interpolation`: `sql.raw()` only takes constant SQL.
 *
 * `sql.raw()` bypasses parameterization, so interpolating a value or an
 * identifier into it is the SQL-injection shape. Values belong in a tagged
 * template (`sql`...${value}``); identifiers belong in `sql.identifier()` or
 * must be validated by the table/column guard first.
 *
 * Files that predate the rule get a fixed budget. It may only go down.
 */

import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const EXISTING_RAW_INTERPOLATIONS = new Map([
  ['apps/api/src/server/routes/admin/database.routes.ts', 9],
  ['apps/api/src/server/policies/engine.ts', 3],
  ['apps/api/src/server/db/index.ts', 0],
  ['apps/api/src/server/data/access.ts', 1],
  ['apps/api/src/server/data/relations.ts', 3],
  ['apps/api/src/server/data/sql-exec.ts', 2],
  ['apps/api/src/server/data/handlers/select-rows.ts', 3],
  ['apps/api/src/server/data/handlers/query-rows.ts', 2],
  ['apps/api/src/server/data/handlers/get-row.ts', 1],
  ['apps/api/src/server/data/handlers/insert-rows.ts', 2],
  ['apps/api/src/server/data/handlers/update-row.ts', 2],
  ['apps/api/src/server/data/handlers/delete-row.ts', 1],
  ['apps/api/src/server/data/handlers/batch-mutations.ts', 5],
])

function isSqlRawCall(node) {
  const callee = node.callee
  return (
    callee?.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object?.type === 'Identifier' &&
    callee.object.name === 'sql' &&
    callee.property?.type === 'Identifier' &&
    callee.property.name === 'raw'
  )
}

/** Constant when it is a string literal or a template without expressions. */
function isConstantSql(argument) {
  if (!argument) return false
  if (argument.type === 'Literal') return typeof argument.value === 'string'
  if (argument.type === 'TemplateLiteral') return argument.expressions.length === 0
  return false
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow interpolating into sql.raw(); parameterize values and validate identifiers',
    },
    messages: {
      interpolation:
        'Do not interpolate into sql.raw(). Use a tagged sql template for values, or sql.identifier()/a validated identifier for names.',
      stale:
        'This file now holds {{found}} raw SQL interpolations. Lower its count in scripts/lint/rules/no-raw-sql-interpolation.mjs from {{allowed}} to {{found}}.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          // Replaces the built-in allow-list. Used by the rule's tests.
          existing: { type: 'object', additionalProperties: { type: 'integer' } },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const file = relative(REPO_ROOT, context.filename).replaceAll('\\', '/')
    const existing = context.options[0]?.existing
    const allowed = existing ? (existing[file] ?? 0) : (EXISTING_RAW_INTERPOLATIONS.get(file) ?? 0)
    const found = []

    return {
      CallExpression(node) {
        if (!isSqlRawCall(node)) return
        const argument = node.arguments[0]
        if (!isConstantSql(argument)) found.push({ node, messageId: 'interpolation' })
      },
      'Program:exit'(node) {
        if (found.length > allowed) {
          for (const report of found) context.report(report)
        } else if (found.length < allowed) {
          context.report({
            node,
            messageId: 'stale',
            data: { found: String(found.length), allowed: String(allowed) },
          })
        }
      },
    }
  },
}
