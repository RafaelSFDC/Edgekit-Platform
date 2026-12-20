import fs from 'node:fs'
import path from 'node:path'
import { parseJsonc } from './lib/jsonc'

interface WranglerConfig {
  vars?: Record<string, string>
  d1_databases?: Array<{ database_id?: string }>
  [key: string]: unknown
}

const wranglerConfig = path.join(process.cwd(), 'apps', 'api', 'wrangler.jsonc')

/** URL pública esperada: http(s) e host público (não loopback/privado/.local). */
function isLocalOrInvalidAppUrl(raw: string | undefined): boolean {
  if (!raw) return true
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return true
    const host = url.hostname.toLowerCase()
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(host)) return true
    if (host.endsWith('.local') || host.endsWith('.localhost')) return true
    if (host.startsWith('10.') || host.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
      return true
    }
    return false
  } catch {
    return true
  }
}

if (!fs.existsSync(wranglerConfig)) {
  console.error(`❌ wrangler.jsonc não encontrado em ${wranglerConfig}`)
  process.exitCode = 1
} else {
  let config: WranglerConfig
  try {
    config = parseJsonc<WranglerConfig>(fs.readFileSync(wranglerConfig, 'utf8'))
  } catch (error) {
    console.error(
      `❌ Não foi possível interpretar ${wranglerConfig}: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }

  // D1 remoto: database_id placeholder (ou ausente) bloqueia o deploy.
  const d1Ids = (config.d1_databases ?? []).map((item) => String(item.database_id ?? ''))
  const hasUnconfiguredD1 =
    d1Ids.length === 0 ||
    d1Ids.some((id) => !id || /placeholder|local-edgekit-platform-d1-id/i.test(id))

  if (hasUnconfiguredD1) {
    console.error('\n=================================================================')
    console.error('❌  O banco D1 remoto ainda não foi configurado (database_id ausente/placeholder).')
    console.error('   Se você for fazer o deploy pela 1ª vez, execute primeiro:')
    console.error('   👉 pnpm setup:cf')
    console.error('   Isso cria o banco D1, o bucket R2 e aplica as migrações na Cloudflare,')
    console.error('   e atualiza o database_id em apps/api/wrangler.jsonc.')
    console.error('   Para forçar mesmo assim:')
    console.error("     PowerShell: $env:ALLOW_PLACEHOLDER_D1_ID='true'; pnpm deploy")
    console.error('     bash:       ALLOW_PLACEHOLDER_D1_ID=true pnpm deploy')
    console.error('=================================================================\n')

    if (process.env.ALLOW_PLACEHOLDER_D1_ID !== 'true') {
      process.exitCode = 1
    }
  }

  // APP_URL: sem ela o Better Auth e as URLs assinadas de storage caem em
  // localhost, o que produz callbacks errados e links de download inválidos.
  const appUrl = config.vars?.APP_URL

  if (isLocalOrInvalidAppUrl(appUrl)) {
    console.error('\n=================================================================')
    console.error('❌  APP_URL não está configurada (ou aponta para localhost/endereço privado).')
    console.error('   Defina a URL pública da instância nas vars de apps/api/wrangler.jsonc, ex.:')
    console.error('   "APP_URL": "https://edgekit-platform.SEU-SUBDOMINIO.workers.dev"')
    console.error('   Sem isso, callbacks de auth e URLs assinadas de storage ficam quebrados.')
    console.error('   Para forçar mesmo assim:')
    console.error("     PowerShell: $env:ALLOW_MISSING_APP_URL='true'; pnpm deploy")
    console.error('     bash:       ALLOW_MISSING_APP_URL=true pnpm deploy')
    console.error('=================================================================\n')

    if (process.env.ALLOW_MISSING_APP_URL !== 'true') {
      process.exitCode = 1
    }
  }
}
