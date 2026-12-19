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
 * Lints `source` with only `edgekit/no-role-comparison` enabled and returns the
 * flagged lines with their messages. `existing` gives the file's allowed count.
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
        rules: { 'edgekit/no-role-comparison': ['error', options] },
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

const THREE_COMPARISONS = [
  'export function check(role: string) {',
  "  if (role === 'owner') return 'owner';",
  "  if (role !== 'admin') return 'admin';",
  "  if (role >= 'viewer') return 'viewer';",
  "  return 'other';",
  '}',
].join('\n')

await test('flags role comparisons', () => {
  const source = [
    'export function check(caller: { role: string }, target: { role: string }, age: number) {',
    "  if (caller.role !== 'owner') return 1;",
    "  if (target.role === 'owner') return 2;",
    '  if (age >= 18) return 3;',
    '  return 4;',
    '}',
  ].join('\n')

  assert.deepEqual(lines(lint(source)), [2, 3])
})

await test('leaves unrelated comparisons alone', () => {
  const source = [
    'export function check(items: unknown[], roles: string[]) {',
    '  if (items.length > 0) return 1;',
    '  if (roles.length > 1) return 2;',
    '  const label = "role: " + roles.join(", ");',
    '  return label;',
    '}',
  ].join('\n')

  assert.deepEqual(lint(source), [])
})

await test('accepts an allowed file that holds exactly its count', () => {
  assert.deepEqual(lint(THREE_COMPARISONS, { existing: 3 }), [])
})

await test('flags every comparison when a file exceeds its count', () => {
  assert.deepEqual(lines(lint(THREE_COMPARISONS, { existing: 2 })), [2, 3, 4])
})

await test('asks for a lower count when a file holds fewer comparisons', () => {
  const results = lint(THREE_COMPARISONS, { existing: 4 })
  assert.equal(results.length, 1)
  assert.ok(results[0].message.includes('from 4 to 3'), results[0].message)
})
