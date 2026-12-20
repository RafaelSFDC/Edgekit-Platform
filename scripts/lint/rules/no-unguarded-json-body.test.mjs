import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const OXLINT = join(REPO_ROOT, 'node_modules/oxlint/bin/oxlint')
const PLUGIN = join(REPO_ROOT, 'scripts/lint/edgekit-plugin.mjs')
const FLAGGED = /route\.ts:(\d+):\d+: (.*)$/gm

/** Lints `source` with only this rule enabled and returns flagged line numbers. */
function lint(source) {
  const dir = mkdtempSync(join(REPO_ROOT, '.tmp-lint-'))
  try {
    const file = join(dir, 'route.ts')
    const config = join(dir, 'oxlintrc.json')
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [PLUGIN],
        categories: { correctness: 'off', suspicious: 'off', perf: 'off' },
        rules: { 'edgekit/no-unguarded-json-body': 'error' },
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
    return Array.from(output.matchAll(FLAGGED), (match) => Number(match[1]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('flags an awaited request.json() without a guard', () => {
  const source = [
    'export async function handler(c: any) {',
    '  const body = await c.req.json()',
    '  return body',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [2])
})

test('accepts .catch(), .then() with a rejection handler and try/catch', () => {
  const source = [
    'export async function handler(c: any) {',
    '  const a = await c.req.json().catch(() => ({}))',
    '  const b = await c.req.json().then((v: any) => v, () => ({}))',
    '  try {',
    '    const d = await c.req.json()',
    '    return [a, b, d]',
    '  } catch {',
    '    return null',
    '  }',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [])
})

test('does not flag non-JSON awaits', () => {
  const source = [
    'export async function handler(c: any, db: any) {',
    '  const text = await c.req.text()',
    '  const row = await db.get()',
    '  return [text, row]',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [])
})

test('flags json() in finally and catch blocks (only the try block is protected)', () => {
  const source = [
    'export async function handler(c: any) {',
    '  try {',
    '    return 1',
    '  } finally {',
    '    const a = await c.req.json()',
    '  }',
    '}',
    'export async function other(c: any) {',
    '  try {',
    '    return 1',
    '  } catch {',
    '    const b = await c.req.json()',
    '  }',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [5, 12])
})

test('flags .then with only a fulfillment handler', () => {
  const source = [
    'export async function handler(c: any) {',
    '  const a = await c.req.json().then((v: any) => v)',
    '  return a',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [2])
})

test('does not flag Response.json() (fora do escopo de request body)', () => {
  const source = [
    'export async function handler(response: any) {',
    '  const a = await response.json()',
    '  return a',
    '}',
  ].join('\n')
  assert.deepEqual(lint(source), [])
})
