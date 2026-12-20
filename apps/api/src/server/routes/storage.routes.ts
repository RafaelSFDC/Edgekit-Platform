import { Hono, type Context } from 'hono'
import { asc, count, desc, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AppEnv } from '../types'
import { getDb } from '../db'
import { ekStorageObjects, ekStorageBuckets } from '../db/schema'
import {
  deleteFile,
  getFile,
  uploadFile,
  createSignedStorageUrl,
  verifySignedStorageUrl,
  validateBucketPolicy,
  decodeStorageKeyPath,
  InvalidStoragePathError,
  MAX_SIGNED_URL_EXPIRES_SECONDS,
  DEFAULT_MAX_UPLOAD_BYTES,
  buildContentDisposition,
} from '../storage/r2'
import {
  canCreateObject,
  canListBucket,
  canReadObject,
  canWriteObject,
  resolveBucketConfig,
  UNREGISTERED_BUCKET_CONFIG,
  type BucketConfig,
} from '../storage/access'
import { resolveUploadMimeType } from '../storage/mime'
import {
  hasImageTransformParams,
  parseImageTransform,
  transformImage,
} from '../storage/image-transform'
import { getBindings } from '../env'
import { isUniqueConstraintError } from '../db/constraint-errors'
import { getRequestCaller } from '../auth/caller'
import { requireAuth, requireAdmin, requireAdminRole } from '../auth/middleware'
import { CreateBucketSchema, UpdateBucketSchema } from '../schemas'
import { publicErrorMessage, ApiError } from '../errors'

export const storageRoutes = new Hono<AppEnv>()

interface ByteRange {
  offset: number
  length?: number
}

/** Sinaliza que o corpo do upload excedeu o limite durante o streaming. */
class UploadTooLargeError extends Error {}

/**
 * Interpreta um único Range `bytes=...` contra o tamanho conhecido do objeto.
 * - Retorna undefined para formato inválido/múltiplos ranges (o servidor ignora e envia 200).
 * - Retorna 'unsatisfiable' quando o range não pode ser atendido (responde 416).
 */
function parseByteRange(
  header: string | undefined,
  size: number | undefined,
): ByteRange | 'unsatisfiable' | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return undefined

  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return 'unsatisfiable'
  if (size !== undefined && size <= 0) return 'unsatisfiable'

  // Sufixo: bytes=-N (últimos N bytes)
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    if (size === undefined) return undefined
    const length = Math.min(suffix, size)
    return { offset: size - length, length }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start)) return 'unsatisfiable'
  if (size !== undefined && start >= size) return 'unsatisfiable'

  // Aberto: bytes=N-
  if (rawEnd === '') {
    return size === undefined ? { offset: start } : { offset: start, length: size - start }
  }

  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable'
  const clampedEnd = size !== undefined ? Math.min(end, size - 1) : end
  if (clampedEnd < start) return 'unsatisfiable'
  return { offset: start, length: clampedEnd - start + 1 }
}

async function loadBucketConfig(
  bucketName: string,
): Promise<BucketConfig & { maxSizeBytes: number }> {
  const db = await getDb()
  const bucket = await db
    .select()
    .from(ekStorageBuckets)
    .where(eq(ekStorageBuckets.name, bucketName))
    .get()
  return {
    ...resolveBucketConfig(bucket),
    maxSizeBytes:
      bucket?.maxSizeBytes && bucket.maxSizeBytes > 0
        ? bucket.maxSizeBytes
        : DEFAULT_MAX_UPLOAD_BYTES,
  }
}

/** Inteiro dentro de [min, max]; valores ausentes, não finitos ou fracionários são truncados/limitados. */
function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (Number.isNaN(value)) return fallback
  // Infinity é clampeado ao extremo (1e999 com offset vira o máximo, não 0)
  return Math.min(Math.max(Math.trunc(value), min), max)
}

function payloadTooLarge(c: Context<AppEnv>, maxSizeBytes: number) {
  return c.json(
    {
      success: false,
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: `Upload excede o limite do bucket (${Math.round(maxSizeBytes / (1024 * 1024))}MB).`,
      },
    },
    413,
  )
}

async function loadObjectMetadata(bucket: string, key: string) {
  const db = await getDb()
  return db
    .select()
    .from(ekStorageObjects)
    .where(sql`${ekStorageObjects.bucket} = ${bucket} AND ${ekStorageObjects.key} = ${key}`)
    .get()
}

function forbiddenBucket(c: any, action: 'read' | 'write') {
  return c.json(
    {
      success: false,
      error: {
        code: 'FORBIDDEN_BUCKET',
        message: `Acesso negado: as regras do bucket não permitem ${action === 'read' ? 'leitura' : 'escrita'} para este chamador.`,
      },
    },
    403,
  )
}

// =========================================================================
// 1. GESTÃO DE BUCKETS (Admin / Service Role)
// =========================================================================

// Listar buckets cadastrados
storageRoutes.get('/buckets', requireAdmin(), async (c) => {
  const db = await getDb()
  const buckets = await db.select().from(ekStorageBuckets).all()

  // Se nenhum bucket cadastrado, retorna lista padrão
  if (buckets.length === 0) {
    return c.json({
      success: true,
      data: [
        {
          id: 'default',
          name: 'default',
          isPublic: UNREGISTERED_BUCKET_CONFIG.isPublic,
          readRule: UNREGISTERED_BUCKET_CONFIG.readRule,
          writeRule: UNREGISTERED_BUCKET_CONFIG.writeRule,
          maxSizeBytes: 10485760, // 10MB
          allowedMimeTypes: '["*"]',
        },
      ],
    })
  }

  return c.json({ success: true, data: buckets })
})

// Criar novo bucket
storageRoutes.post('/buckets', requireAdminRole('admin'), async (c) => {
  const parsed = CreateBucketSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_BUCKET_CONFIG',
          message: parsed.error.errors[0]?.message || 'Configuração de bucket inválida.',
        },
      },
      400,
    )
  }

  const { name, isPublic, allowedMimeTypes, maxSizeBytes, readRule, writeRule } = parsed.data
  const cleanName = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  const db = await getDb()

  const existing = await db
    .select()
    .from(ekStorageBuckets)
    .where(eq(ekStorageBuckets.name, cleanName))
    .get()

  if (existing) {
    return c.json({ success: false, error: { message: 'Já existe um bucket com este nome.' } }, 400)
  }

  const now = new Date()
  const newBucket = {
    id: nanoid(),
    name: cleanName,
    isPublic: isPublic ?? false,
    allowedMimeTypes: JSON.stringify(allowedMimeTypes ?? ['*']),
    maxSizeBytes: maxSizeBytes ?? 10485760,
    readRule: readRule ?? (isPublic ? 'public' : 'authenticated'),
    writeRule: writeRule ?? 'authenticated',
    createdAt: now,
    updatedAt: now,
  }

  try {
    await db.insert(ekStorageBuckets).values(newBucket)
  } catch (error) {
    // Corrida entre a checagem acima e o insert: o nome é único no banco.
    // Qualquer outra falha (D1 indisponível, etc.) não pode virar 409.
    if (!isUniqueConstraintError(error)) throw error
    return c.json(
      { success: false, error: { code: 'CONFLICT', message: 'Já existe um bucket com este nome.' } },
      409,
    )
  }
  return c.json({ success: true, data: newBucket }, 201)
})

// Atualizar políticas do bucket
storageRoutes.put('/buckets/:name', requireAdminRole('admin'), async (c) => {
  const name = c.req.param('name').trim()
  const parsed = UpdateBucketSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: 'INVALID_BUCKET_CONFIG',
          message: parsed.error.errors[0]?.message || 'Configuração de bucket inválida.',
        },
      },
      400,
    )
  }

  const body = parsed.data
  const db = await getDb()

  const existing = await db
    .select()
    .from(ekStorageBuckets)
    .where(eq(ekStorageBuckets.name, name))
    .get()

  if (!existing) {
    return c.json({ success: false, error: { message: 'Bucket não encontrado.' } }, 404)
  }

  const updated = {
    isPublic: body.isPublic !== undefined ? body.isPublic : existing.isPublic,
    readRule: body.readRule ?? existing.readRule,
    writeRule: body.writeRule ?? existing.writeRule,
    maxSizeBytes: body.maxSizeBytes ?? existing.maxSizeBytes,
    allowedMimeTypes: body.allowedMimeTypes
      ? JSON.stringify(body.allowedMimeTypes)
      : existing.allowedMimeTypes,
    updatedAt: new Date(),
  }

  await db.update(ekStorageBuckets).set(updated).where(eq(ekStorageBuckets.name, name))
  return c.json({ success: true, data: { ...existing, ...updated } })
})

// =========================================================================
// 2. OPERAÇÕES DE ARQUIVOS (Upload, List, Download, Signed URLs)
// =========================================================================

// Listar arquivos de um bucket (exige autenticação; regras do bucket aplicadas na etapa de políticas)
storageRoutes.get('/:bucket/list', requireAuth(), async (c) => {
  const bucket = c.req.param('bucket')
  const caller = getRequestCaller(c)
  const config = await loadBucketConfig(bucket)

  if (!canListBucket(config, caller)) {
    return forbiddenBucket(c, 'read')
  }

  // SQLite exige LIMIT/OFFSET inteiros: frações, NaN e Infinity caem no limite.
  const limit = parseBoundedInt(c.req.query('limit'), 100, 1, 1000)
  const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER)

  const db = await getDb()

  // Filtro de dono aplicado no SQL (não depois de carregar o bucket inteiro)
  const where =
    config.readRule === 'owner' && !caller.isPrivileged
      ? sql`${ekStorageObjects.bucket} = ${bucket} AND ${ekStorageObjects.userId} = ${caller.userId}`
      : eq(ekStorageObjects.bucket, bucket)

  const [files, totalRow] = await Promise.all([
    db
      .select()
      .from(ekStorageObjects)
      .where(where)
      .orderBy(desc(ekStorageObjects.createdAt), asc(ekStorageObjects.key))
      .limit(limit)
      .offset(offset)
      .all(),
    db.select({ total: count() }).from(ekStorageObjects).where(where).get(),
  ])

  const total = Number(totalRow?.total ?? files.length)

  return c.json({
    success: true,
    data: files,
    meta: { total, limit, offset, hasMore: offset + files.length < total },
  })
})

// Gerar URL pré-assinada segura para um arquivo
storageRoutes.post('/:bucket/signed-url', requireAuth(), async (c) => {
  const bucket = c.req.param('bucket')
  const body = await c.req.json().catch(() => ({}))
  const { key, action, expiresInSeconds } = body

  if (!key) {
    return c.json({ success: false, error: { message: 'Informe a chave (key) do arquivo.' } }, 400)
  }

  const objectMeta = await loadObjectMetadata(bucket, key)
  if (!objectMeta) {
    return c.json(
      { success: false, error: { code: 'FILE_NOT_FOUND', message: 'Arquivo não encontrado.' } },
      404,
    )
  }

  // Apenas URLs assinadas de leitura são aceitas no download; não existe endpoint
  // que consuma uma URL assinada de escrita.
  if (action && action !== 'read') {
    return c.json(
      {
        success: false,
        error: { code: 'INVALID_ACTION', message: 'Apenas URLs assinadas de leitura ("read") são suportadas.' },
      },
      400,
    )
  }

  const config = await loadBucketConfig(bucket)
  const caller = getRequestCaller(c)
  if (!canReadObject(config, objectMeta, caller)) {
    return forbiddenBucket(c, 'read')
  }

  const requestedTtl = Number(expiresInSeconds)
  const ttl = Number.isFinite(requestedTtl) && requestedTtl > 0
    ? Math.min(Math.floor(requestedTtl), MAX_SIGNED_URL_EXPIRES_SECONDS)
    : 3600

  const signed = await createSignedStorageUrl({
    bucket,
    key,
    action: 'read',
    expiresInSeconds: ttl,
  })

  return c.json({ success: true, data: signed })
})

// Upload de arquivo com validação de políticas do bucket
storageRoutes.post('/:bucket/upload', requireAuth(), async (c) => {
  const bucket = c.req.param('bucket')
  const user: any = c.get('user')
  const admin = c.get('admin')

  try {
    // Regras de escrita do bucket antes de consumir o corpo
    const config = await loadBucketConfig(bucket)
    if (!canCreateObject(config, getRequestCaller(c))) {
      return forbiddenBucket(c, 'write')
    }

    // Guarda de tamanho antes do parse: Content-Length é só um atalho (pode faltar
    // ou mentir), então o corpo é lido com contagem real e no máximo maxBodyBytes.
    const MULTIPART_OVERHEAD_SLACK = 1024 * 1024
    const maxBodyBytes = config.maxSizeBytes + MULTIPART_OVERHEAD_SLACK

    const declaredLength = Number(c.req.header('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return payloadTooLarge(c, config.maxSizeBytes)
    }

    const contentType = c.req.header('content-type') || ''
    const bodyStream = c.req.raw.body
    if (!bodyStream) {
      return c.json({ success: false, error: { message: 'Corpo da requisição ausente.' } }, 400)
    }

    // O corpo é entregue ao parser por um stream que aborta ao exceder o limite:
    // nada do payload inteiro precisa ser copiado para um buffer intermediário.
    let received = 0
    const limitedStream = bodyStream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength
          if (received > maxBodyBytes) {
            controller.error(new UploadTooLargeError())
            return
          }
          controller.enqueue(chunk)
        },
      }),
    )

    let formData: FormData
    try {
      formData = await new Response(limitedStream, {
        headers: { 'content-type': contentType },
      }).formData()
    } catch (err) {
      if (err instanceof UploadTooLargeError) {
        return payloadTooLarge(c, config.maxSizeBytes)
      }
      throw err
    }
    const file = formData.get('file') as File | null

    if (!file || !(file instanceof File)) {
      return c.json(
        { success: false, error: { message: 'Envie um arquivo válido no campo "file".' } },
        400,
      )
    }

    // O content-type da parte multipart vem do cliente: decide pelos magic bytes.
    const fileBytes = await file.arrayBuffer()
    const mimeType = resolveUploadMimeType(file.type, new Uint8Array(fileBytes))

    // Validação de Política do Bucket (tamanho máximo e MIME types permitidos)
    const policyCheck = await validateBucketPolicy(bucket, file.size, mimeType)
    if (!policyCheck.allowed) {
      return c.json(
        { success: false, error: { code: 'POLICY_VIOLATION', message: policyCheck.error } },
        403,
      )
    }

    const pathPrefix = (formData.get('path') as string) || ''
    const prefixSegments = pathPrefix
      .replace(/\\/g, '/')
      .split('/')
      .filter((segment) => segment && segment !== '.')

    if (prefixSegments.includes('..')) {
      return c.json(
        {
          success: false,
          error: {
            code: 'INVALID_PATH',
            message: 'O caminho do arquivo não pode conter segmentos "..".',
          },
        },
        400,
      )
    }

    const cleanPrefix = prefixSegments.join('/')
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
    const key = cleanPrefix ? `${cleanPrefix}/${Date.now()}-${safeName}` : `${Date.now()}-${safeName}`

    // Visibilidade herdada do bucket: o flag por objeto não é controlado pelo cliente
    const isPublic = config.readRule === 'public'

    const metadata = await uploadFile({
      bucket,
      key,
      fileData: fileBytes,
      mimeType,
      fileName: file.name,
      size: file.size,
      userId: user?.id || admin?.id || null,
      isPublic,
    })

    return c.json({ success: true, data: metadata }, 201)
  } catch (err: any) {
    if (err instanceof InvalidStoragePathError) {
      return c.json(
        { success: false, error: { code: 'INVALID_PATH', message: err.message } },
        400,
      )
    }
    return c.json(
      { success: false, error: { code: 'UPLOAD_FAILED', message: await publicErrorMessage(err, 'Falha ao processar o upload.') } },
      500,
    )
  }
})

// Download ou streaming de arquivo com Range header e suporte a Signed URL
storageRoutes.get('/:bucket/file/*', async (c) => {
  const bucket = c.req.param('bucket')
  const url = new URL(c.req.url)
  // Marcador pelo path cru, com o bucket re-codificado: comparar com o bucket
  // decodificado falhava para nomes percent-encoded, e um bucket chamado "file"
  // faria o primeiro "/file/" encontrado ser o do próprio bucket.
  const marker = `/storage/${encodeURIComponent(bucket)}/file/`
  const markerIndex = url.pathname.indexOf(marker)
  const key = decodeStorageKeyPath(
    markerIndex >= 0 ? url.pathname.slice(markerIndex + marker.length) : '',
  )

  const objectMeta = await loadObjectMetadata(bucket, key)
  if (!objectMeta) {
    return c.json(
      { success: false, error: { code: 'FILE_NOT_FOUND', message: 'Arquivo não encontrado' } },
      404,
    )
  }

  const config = await loadBucketConfig(bucket)

  // Signed URL válida concede acesso; caso contrário as regras do bucket decidem
  const sig = url.searchParams.get('sig')
  const expires = url.searchParams.get('expires')
  const isSignedValid = await verifySignedStorageUrl(bucket, key, 'read', expires, sig)

  if (!isSignedValid && !canReadObject(config, objectMeta, getRequestCaller(c))) {
    return c.json(
      {
        success: false,
        error: {
          code: 'FORBIDDEN_FILE',
          message: 'Acesso restrito: este arquivo é privado e requer autenticação ou URL assinada válida.',
        },
      },
      403,
    )
  }

  // Transformação de imagem: parâmetros e tipo validados antes de ler o
  // arquivo; não combina com Range (a saída é recomprimida inteira).
  const transformOptions = hasImageTransformParams(url.searchParams)
    ? parseImageTransform(url.searchParams)
    : null

  if (transformOptions && !(objectMeta.mimeType || '').startsWith('image/')) {
    return c.json(
      {
        success: false,
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Transformações de imagem só se aplicam a arquivos de imagem.',
        },
      },
      415,
    )
  }

  // Checa o binding antes de ler o objeto: sem IMAGES não há o que transformar.
  const images = ((c.env as any)?.IMAGES ?? (await getBindings()).IMAGES) as
    | ImagesBinding
    | undefined
  if (transformOptions && !images) {
    return c.json(
      {
        success: false,
        error: {
          code: 'IMAGE_TRANSFORM_UNAVAILABLE',
          message: 'Transformação de imagem não está disponível neste ambiente (binding IMAGES ausente).',
        },
      },
      501,
    )
  }

  // Suporte a HTTP Range requests (Streaming de vídeo e áudio)
  const rangeHeader = transformOptions ? undefined : c.req.header('range')
  const parsedRange = parseByteRange(rangeHeader, objectMeta.size ?? undefined)

  if (parsedRange === 'unsatisfiable') {
    const rangeHeaders: Record<string, string> = { 'Accept-Ranges': 'bytes' }
    if (typeof objectMeta.size === 'number') {
      rangeHeaders['Content-Range'] = `bytes */${objectMeta.size}`
    }
    return c.json(
      {
        success: false,
        error: { code: 'RANGE_NOT_SATISFIABLE', message: 'O intervalo solicitado não pode ser atendido.' },
      },
      416,
      rangeHeaders,
    )
  }

  const rangeParam: ByteRange | undefined = parsedRange

  const result = await getFile(bucket, key, rangeParam)
  if (!result) {
    return c.json(
      {
        success: false,
        error: {
          code: 'FILE_NOT_FOUND',
          message: 'Arquivo não encontrado',
        },
      },
      404,
    )
  }

  if (transformOptions) {
    // Stream direto para o binding (sem bufferizar a imagem inteira no Worker)
    const input =
      result.stream instanceof ReadableStream
        ? (result.stream as ReadableStream<Uint8Array>)
        : result.stream instanceof ArrayBuffer
          ? result.stream
          : new Uint8Array(
              result.stream.buffer,
              result.stream.byteOffset,
              result.stream.byteLength,
            )

    let transformed
    try {
      transformed = await transformImage(
        images,
        input,
        transformOptions,
        objectMeta.mimeType || result.mimeType,
      )
    } catch (err) {
      // Erro do binding (imagem corrompida, formato não suportado) é culpa do
      // arquivo de entrada, não do servidor: 422 em vez de 500.
      if (err instanceof ApiError) throw err
      console.error('[Storage] Falha ao transformar imagem:', err)
      return c.json(
        {
          success: false,
          error: {
            code: 'IMAGE_TRANSFORM_FAILED',
            message: 'Não foi possível transformar a imagem (formato inválido ou corrompido).',
          },
        },
        422,
      )
    }

    return new Response(transformed.body as any, {
      status: 200,
      headers: {
        'Content-Type': transformed.contentType,
        'X-Content-Type-Options': 'nosniff',
        // A saída é sempre raster (JPEG/PNG/WebP/AVIF/GIF): inline é seguro e é o
        // caso de uso (embutir em <img src>). Nunca SVG/HTML.
        'Content-Disposition': buildContentDisposition(
          objectMeta.name || key.split('/').pop() || 'download',
          'inline',
        ),
        'Cache-Control':
          config.readRule === 'public' ? 'public, max-age=86400' : 'private, max-age=300',
        Vary: 'Cookie, Authorization, Accept',
      },
    })
  }

  const headers: Record<string, string> = {
    'Content-Type': result.mimeType,
    'Accept-Ranges': 'bytes',
    // Nunca renderiza o arquivo inline: evita XSS armazenado via HTML/SVG enviado ao bucket.
    'Content-Disposition': buildContentDisposition(objectMeta.name || key.split('/').pop() || 'download'),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control':
      config.readRule === 'public' ? 'public, max-age=31536000, immutable' : 'private, no-cache',
  }

  if (result.contentRange) {
    headers['Content-Range'] = result.contentRange
    if (rangeParam?.length) {
      headers['Content-Length'] = String(rangeParam.length)
    }
    return new Response(result.stream as any, {
      status: 206, // Partial Content
      headers,
    })
  }

  if (result.size) {
    headers['Content-Length'] = String(result.size)
  }

  return new Response(result.stream as any, {
    status: 200,
    headers,
  })
})

// Excluir arquivo (exige permissão de escrita do bucket e posse do objeto, salvo admin/service_role)
storageRoutes.delete('/:bucket/file/*', requireAuth(), async (c) => {
  const bucket = c.req.param('bucket')
  const url = new URL(c.req.url)
  const marker = `/storage/${encodeURIComponent(bucket)}/file/`
  const markerIndex = url.pathname.indexOf(marker)
  const key = decodeStorageKeyPath(
    markerIndex >= 0 ? url.pathname.slice(markerIndex + marker.length) : '',
  )

  const objectMeta = await loadObjectMetadata(bucket, key)
  if (!objectMeta) {
    return c.json(
      { success: false, error: { code: 'FILE_NOT_FOUND', message: 'Arquivo não encontrado.' } },
      404,
    )
  }

  const config = await loadBucketConfig(bucket)
  if (!canWriteObject(config, objectMeta, getRequestCaller(c))) {
    return forbiddenBucket(c, 'write')
  }

  await deleteFile(bucket, key)
  return c.json({ success: true, message: 'Arquivo excluído com sucesso.' })
})
