import { Hono } from 'hono'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import type { AppEnv } from '../types'
import { requireAdminRole } from '../auth/middleware'
import { createEdgekitMcpServer } from '../mcp/server'

export const mcpRoutes = new Hono<AppEnv>()

// MCP sobre Streamable HTTP (stateless): um servidor + transporte por requisição.
// Exige sessão administrativa do painel ou service_role_key.
mcpRoutes.all('/', requireAdminRole('viewer'), async (c) => {
  const enabled = String(c.env?.ENABLE_MCP ?? 'true').toLowerCase()
  if (enabled === 'false') {
    return c.json(
      {
        success: false,
        error: { code: 'MCP_DISABLED', message: 'O servidor MCP está desabilitado (ENABLE_MCP=false).' },
      },
      404,
    )
  }

  const admin = c.get('admin')
  const apiKey = c.get('apiKey')
  const isServiceRole = apiKey?.type === 'service_role'
  const canWrite =
    isServiceRole || Boolean(admin && ['owner', 'admin', 'developer'].includes(admin.role))

  const server = createEdgekitMcpServer({
    role: admin?.role ?? (isServiceRole ? 'service_role' : 'viewer'),
    canWrite,
    context: c,
  })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  })

  await server.connect(transport)
  return transport.handleRequest(c.req.raw)
})
