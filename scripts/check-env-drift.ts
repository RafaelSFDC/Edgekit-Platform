import fs from 'node:fs'
import path from 'node:path'
import { APP_BINDING_KEYS } from '../apps/api/src/server/env'
import { parseJsonc } from './lib/jsonc'

/**
 * Drift-check entre os bindings declarados no wrangler.jsonc e os que o código
 * conhece (APP_BINDING_KEYS em apps/api/src/server/env.ts).
 *
 * Um binding adicionado no wrangler e esquecido no código compila e sobe, mas
 * fica invisível em runtime (ou vira `any` silencioso) — é exatamente o tipo de
 * erro que só aparece em produção. Falha nessa direção; a direção inversa
 * (chave no código sem wrangler) é só aviso, pois segredos são configurados
 * fora do arquivo (wrangler secret / dashboard).
 */

interface WranglerConfig {
  vars?: Record<string, unknown>
  durable_objects?: { bindings?: Array<{ name?: string }> }
  send_email?: Array<{ name?: string }>
  [key: string]: unknown
}

/** Qualquer chave "binding" em qualquer nível do config vira uma chave de env. */
function collectBindingValues(value: unknown, keys: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectBindingValues(item, keys)
    return
  }
  if (!value || typeof value !== 'object') return

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'binding' && typeof child === 'string' && child.trim()) {
      keys.add(child.trim())
    } else {
      collectBindingValues(child, keys)
    }
  }
}

function collectWranglerBindings(config: WranglerConfig): Set<string> {
  const keys = new Set<string>()
  collectBindingValues(config, keys)

  // Locais em que o nome do binding não usa a chave "binding".
  for (const item of config.durable_objects?.bindings ?? []) {
    if (item?.name) keys.add(item.name)
  }
  for (const item of config.send_email ?? []) {
    if (item?.name) keys.add(item.name)
  }
  for (const key of Object.keys(config.vars ?? {})) keys.add(key)

  return keys
}

const wranglerPath = path.join(process.cwd(), 'apps', 'api', 'wrangler.jsonc')

if (!fs.existsSync(wranglerPath)) {
  console.error(`❌ wrangler.jsonc não encontrado em ${wranglerPath}`)
  process.exitCode = 1
} else {
  let config: WranglerConfig
  try {
    config = parseJsonc<WranglerConfig>(fs.readFileSync(wranglerPath, 'utf8'))
  } catch (error) {
    console.error(
      `❌ Não foi possível interpretar ${wranglerPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }

  const declared = collectWranglerBindings(config)
  const known = new Set<string>(APP_BINDING_KEYS)

  const missingInCode = [...declared].filter((key) => !known.has(key)).sort()
  const notInWrangler = [...known].filter((key) => !declared.has(key)).sort()

  if (missingInCode.length > 0) {
    console.error('\n❌ Bindings declarados no wrangler.jsonc mas ausentes em APP_BINDING_KEYS:')
    for (const key of missingInCode) console.error(`   - ${key}`)
    console.error('   Adicione-os em apps/api/src/server/env.ts (AppBindings + APP_BINDING_KEYS).\n')
    process.exitCode = 1
  }

  if (notInWrangler.length > 0) {
    console.info('ℹ️  Chaves conhecidas pelo código e não declaradas no wrangler.jsonc (segredos/opcionais):')
    console.info(`   ${notInWrangler.join(', ')}`)
  }

  if (missingInCode.length === 0) {
    console.info(`✅ Bindings em sincronia (${declared.size} declarados no wrangler).`)
  }
}
