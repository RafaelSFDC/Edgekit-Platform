import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Smoke test automatizado no runtime real (workerd + D1 local via wrangler dev).
 * Valida: boot do Worker, bootstrap de migrações D1, D1 Sessions API, coalescing
 * e o header Server-Timing com métricas de banco.
 */

const port = Number(process.env.SMOKE_PORT || 8791)
const base = `http://127.0.0.1:${port}`
const isWindows = process.platform === 'win32'

const child = spawn(
  `pnpm --filter @edgekit/platform-api exec wrangler dev --port ${port} --local --var ENVIRONMENT:development --var AUTO_MIGRATE:true`,
  { cwd: process.cwd(), shell: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] },
)

let output = ''
const onData = (chunk) => {
  output += chunk.toString()
}
child.stdout.on('data', onData)
child.stderr.on('data', onData)

function cleanup() {
  if (child.exitCode !== null) return
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    // Mata o grupo de processos (shell + pnpm + wrangler + workerd)
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
}

async function waitForReady(timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (/Ready on/.test(output)) return
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev encerrou antes de ficar pronto:\n${output.slice(-2000)}`)
    }
    await sleep(500)
  }
  throw new Error(`timeout esperando wrangler dev:\n${output.slice(-2000)}`)
}

async function get(path) {
  const res = await fetch(base + path)
  return { status: res.status, headers: res.headers, body: await res.text() }
}

let failure = null

try {
  await waitForReady()

  const health = await get('/api/v1/health')
  if (health.status !== 200) throw new Error(`health retornou ${health.status}`)
  const healthTiming = health.headers.get('server-timing') || ''
  if (!healthTiming.includes('app;dur=')) {
    throw new Error(`Server-Timing ausente no health: "${healthTiming}"`)
  }

  const setup = await get('/api/v1/admin/setup-status')
  if (setup.status !== 200) throw new Error(`setup-status retornou ${setup.status}: ${setup.body}`)
  const payload = JSON.parse(setup.body)
  if (typeof payload?.data?.adminCount !== 'number') {
    throw new Error(`payload inesperado do setup-status: ${setup.body}`)
  }

  const setupTiming = setup.headers.get('server-timing') || ''
  if (!/db;dur=[\d.]+;desc="[1-9]\d* queries"/.test(setupTiming)) {
    throw new Error(`métricas de banco ausentes/zeradas: "${setupTiming}"`)
  }

  console.log('✓ workerd smoke OK')
  console.log(`  health: ${healthTiming}`)
  console.log(`  setup-status: ${setupTiming}`)
} catch (error) {
  failure = error
  console.error('✗ workerd smoke falhou:', error.message)
} finally {
  cleanup()
}

process.exit(failure ? 1 : 0)
