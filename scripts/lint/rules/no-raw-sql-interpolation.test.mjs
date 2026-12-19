import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const OXLINT = join(REPO_ROOT, 'node_modules/oxlint/bin/oxlint')
const PLUGIN = join(REPO_ROOT, 'scripts/lint/edgekit-plugin.mjs')
const FLAGGED = /route\.ts:(\d+):\d+: (.*)$/gm

/**
 * Lints `source` with only `edgekit/no-raw-sql-interpolation` enabled and
 * returns the flagged lines with their messages. `existing` gives the file's
 * allowed count.
 */
function lint(source, { existing } = {}) {
  const dir = mkdtempSync(join(REPO_ROOT, '.tmp-lint-'))
  try {
    const file = join(dir, 'route.ts')
    const path = relative(REPO_ROOT, file).replaceAll('\\', '/')
    const options = existing === undefined ? {} : { existing: { [path]: existing } }
    const config = join(dir, 'oxlintrc.json')
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [PLUGIN],
        categories: { correctness: 'off', suspicious: 'off', perf: 'off' },
        rules: { 'edgekit/no-raw-sql-interpolation': ['error', options] },
      }),
    )
    writeFileSync(file, source)
    let output
    try {
      output = execFileSync(process.execPath, [OXLINT, '-c', config, '--format', 'unix', file], {
        encoding: 'utf8',
      })
    } catch (error) {
      output = error.stdout
    }
    return Array.from(output.matchAll(FLAGGED), (match) => ({
      line: Number(match[1]),
      message: match[2],
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function lines(results) {
  return results.map((result) => result.line)
}

const TWO_INTERPOLATIONS = [
  'export function build(sql: any, table: string, value: unknown) {',
  '  const a = sql.raw(`SELECT * FROM ${table}`);',
  '  const b = sql.raw(`WHERE id = ${value}`);',
  '  return [a, b];',
  '}',
].join('\n')

await test('flags interpolated and non-literal sql.raw arguments', () => {
  const source = [
    'export function build(sql: any, table: string, migrationSql: string) {',
    '  const a = sql.raw(`SELECT * FROM ${table}`);',
    '  const b = sql.raw(migrationSql);',
    "  const c = sql.raw(' AND ');",
    '  const d = sql.raw(`ORDER BY id`);',
    '  return [a, b, c, d];',
    '}',
  ].join('\n')

  assert.deepEqual(lines(lint(source)), [2, 3])
})

await test('accepts an allowed file that holds exactly its count', () => {
  assert.deepEqual(lint(TWO_INTERPOLATIONS, { existing: 2 }), [])
})

await test('flags every interpolation when a file exceeds its count', () => {
  assert.deepEqual(lines(lint(TWO_INTERPOLATIONS, { existing: 1 })), [2, 3])
})

await test('asks for a lower count when a file holds fewer interpolations', () => {
  const results = lint(TWO_INTERPOLATIONS, { existing: 3 })
  assert.equal(results.length, 1)
  assert.ok(results[0].message.includes('from 3 to 2'), results[0].message)
})
