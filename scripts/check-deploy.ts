import fs from 'node:fs'
import path from 'node:path'

const wranglerConfig = path.join(process.cwd(), 'apps', 'api', 'wrangler.jsonc')

if (fs.existsSync(wranglerConfig)) {
  const content = fs.readFileSync(wranglerConfig, 'utf8')
  if (content.includes('local-edgekit-platform-d1-id')) {
    console.error('\n=================================================================')
    console.error('❌  O banco D1 remoto ainda não foi configurado (database_id placeholder).')
    console.error('   Se você for fazer o deploy pela 1ª vez, execute primeiro:')
    console.error('   👉 pnpm setup:cf')
    console.error('   Isso cria o banco D1, o bucket R2 e aplica as migrações na Cloudflare,')
    console.error('   e atualiza o database_id em apps/api/wrangler.jsonc.')
    console.error('   Para forçar mesmo assim: ALLOW_PLACEHOLDER_D1_ID=true pnpm deploy')
    console.error('=================================================================\n')

    if (process.env.ALLOW_PLACEHOLDER_D1_ID !== 'true') {
      process.exitCode = 1
    }
  }
}
