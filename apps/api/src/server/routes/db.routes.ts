import { Hono } from 'hono'
import type { AppEnv } from '../types'
import { selectRowsHandler } from '../data/handlers/select-rows'
import { queryRowsHandler } from '../data/handlers/query-rows'
import { getRowHandler } from '../data/handlers/get-row'
import { batchMutationsHandler } from '../data/handlers/batch-mutations'
import { insertRowsHandler } from '../data/handlers/insert-rows'
import { updateRowHandler } from '../data/handlers/update-row'
import { deleteRowHandler } from '../data/handlers/delete-row'
import { invalidateTablePoliciesCache } from '../data/access'
import { invalidateSecurityConfigCache } from '../auth/security'

export const dbRoutes = new Hono<AppEnv>()

// Mutações pela Data API em tabelas que alimentam caches de autorização precisam
// invalidar: admin/service_role conseguem escrever em _ek_table_policies e _ek_settings.
dbRoutes.use('*', async (c, next) => {
  await next()

  const method = c.req.method
  if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE' && method !== 'PUT') return

  const path = new URL(c.req.url).pathname
  if (path.endsWith('/query')) return

  const table = (/\/db\/([^/]+)/.exec(path)?.[1] ?? '').toLowerCase()
  if (table === '_ek_table_policies') {
    await invalidateTablePoliciesCache()
  } else if (table === '_ek_settings') {
    await invalidateSecurityConfigCache()
  } else if (table === 'batch') {
    await invalidateTablePoliciesCache()
    await invalidateSecurityConfigCache()
  }
})

// A ordem de registro importa: rotas literais (/batch) antes das parametrizadas.
dbRoutes.get('/:table', selectRowsHandler)
dbRoutes.post('/:table/query', queryRowsHandler)
dbRoutes.get('/:table/:id', getRowHandler)
dbRoutes.post('/batch', batchMutationsHandler)
dbRoutes.post('/:table', insertRowsHandler)
dbRoutes.patch('/:table/:id', updateRowHandler)
dbRoutes.delete('/:table/:id', deleteRowHandler)
