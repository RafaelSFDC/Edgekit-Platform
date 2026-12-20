import { Hono } from 'hono'
import type { AppEnv } from '../types'
import { selectRowsHandler } from '../data/handlers/select-rows'
import { queryRowsHandler } from '../data/handlers/query-rows'
import { getRowHandler } from '../data/handlers/get-row'
import { batchMutationsHandler } from '../data/handlers/batch-mutations'
import { insertRowsHandler } from '../data/handlers/insert-rows'
import { updateRowHandler } from '../data/handlers/update-row'
import { deleteRowHandler } from '../data/handlers/delete-row'

export const dbRoutes = new Hono<AppEnv>()

// A ordem de registro importa: rotas literais (/batch) antes das parametrizadas.
dbRoutes.get('/:table', selectRowsHandler)
dbRoutes.post('/:table/query', queryRowsHandler)
dbRoutes.get('/:table/:id', getRowHandler)
dbRoutes.post('/batch', batchMutationsHandler)
dbRoutes.post('/:table', insertRowsHandler)
dbRoutes.patch('/:table/:id', updateRowHandler)
dbRoutes.delete('/:table/:id', deleteRowHandler)
