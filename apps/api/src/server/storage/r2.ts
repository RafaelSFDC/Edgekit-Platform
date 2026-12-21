import { and, eq, ne } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { getDb } from '../db'
import { ekStorageObjects, ekStorageBuckets } from '../db/schema'
import { isUniqueConstraintError } from '../db/constraint-errors'
import { ApiError } from '../errors'
import { getBindings } from '../env'
import { getAuthSecret } from '../auth/secrets'
import { timingSafeEqualString } from '../auth/timing'

export interface StorageObjectMetadata {
  id: string
  bucket: string
  key: string
  name: string
  size: number
  mimeType: string
  isPublic: boolean
  url: string
  createdAt: Date
}

export interface SignedUrlOptions {
  bucket: string
  key: string
  action?: 'read'
  expiresInSeconds?: number
}

/** Limite padrão de upload quando o bucket não tem política própria (10MB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024
/** TTL máximo de uma URL assinada (7 dias). */
export const MAX_SIGNED_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60
const DEFAULT_SIGNED_URL_TTL_SECONDS = 3600

/**
 * Codifica a key inteira para uso em URLs. A barra vira %2F, então o parser de URL
 * nunca enxerga segmentos "." ou ".." e não remove nada do caminho.
 * decodeStorageKeyPath desfaz isso (inclusive URLs antigas segmento-a-segmento).
 */
export function encodeStorageKeyPath(key: string): string {
  return encodeURIComponent(key)
}

/** Decodifica a key vinda da URL, tolerando segmentos com escape inválido
 *  (aceita tanto a codificação integral quanto a antiga, por segmento). */
export function decodeStorageKeyPath(rawKey: string): string {
  return rawKey
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    .join('/')
}

export class InvalidStoragePathError extends Error {
  constructor() {
    super('Caminho de storage inválido.')
    this.name = 'InvalidStoragePathError'
  }
}

async function resolveLocalStoragePath(
  basePath: string,
  bucket: string,
  key: string,
): Promise<string | null> {
  const { resolve, sep } = await import('node:path')
  const base = resolve(process.cwd(), basePath)
  const full = resolve(base, bucket, key)
  if (full !== base && !full.startsWith(base + sep)) {
    return null
  }
  return full
}

async function signHmacSha256(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Gera URL temporária pré-assinada com HMAC-SHA256 para leitura ou escrita segura no Storage
 */
export async function createSignedStorageUrl(options: SignedUrlOptions): Promise<{
  url: string
  expiresAt: Date
}> {
  const bindings = await getBindings()
  const secret = await getAuthSecret()
  const baseUrl = bindings.APP_URL || 'http://localhost:3000'
  const action = options.action || 'read'
  const requestedTtl = Math.floor(options.expiresInSeconds ?? DEFAULT_SIGNED_URL_TTL_SECONDS)
  const expiresInSeconds = Math.min(
    Math.max(1, Number.isFinite(requestedTtl) ? requestedTtl : DEFAULT_SIGNED_URL_TTL_SECONDS),
    MAX_SIGNED_URL_EXPIRES_SECONDS,
  )
  const expiresAtMs = Date.now() + expiresInSeconds * 1000

  const message = JSON.stringify([options.bucket, options.key, action, expiresAtMs])
  const signature = await signHmacSha256(secret, message)

  const publicUrl = `${baseUrl}/api/v1/storage/${options.bucket}/file/${encodeStorageKeyPath(options.key)}?action=${action}&expires=${expiresAtMs}&sig=${signature}`

  return {
    url: publicUrl,
    expiresAt: new Date(expiresAtMs),
  }
}

/**
 * Valida a integridade e expiração de uma URL assinada
 */
export async function verifySignedStorageUrl(
  bucket: string,
  key: string,
  action: 'read' | 'write',
  expires: string | null,
  signature: string | null,
): Promise<boolean> {
  if (!expires || !signature) return false

  const expiresMs = Number(expires)
  if (isNaN(expiresMs) || Date.now() > expiresMs) {
    return false // Expirada
  }

  const secret = await getAuthSecret()
  const message = JSON.stringify([bucket, key, action, expiresMs])
  const expectedSig = await signHmacSha256(secret, message)

  return timingSafeEqualString(signature, expectedSig)
}

/**
 * Valida políticas de bucket antes de autorizar upload
 */
export async function validateBucketPolicy(
  bucketName: string,
  fileSize: number,
  mimeType: string,
): Promise<{ allowed: boolean; error?: string }> {
  const db = await getDb()
  const bucket = await db
    .select()
    .from(ekStorageBuckets)
    .where(eq(ekStorageBuckets.name, bucketName))
    .get()

  if (!bucket) {
    // Bucket não cadastrado: aplica o limite padrão (nunca "sem limite")
    if (fileSize > DEFAULT_MAX_UPLOAD_BYTES) {
      const maxMb = Math.round(DEFAULT_MAX_UPLOAD_BYTES / (1024 * 1024))
      return {
        allowed: false,
        error: `Tamanho do arquivo excede o limite padrão de upload (${maxMb}MB). Cadastre o bucket para configurar um limite próprio.`,
      }
    }
    return { allowed: true }
  }

  // Validação de Tamanho Máximo (0/null herdam o limite padrão: nunca "sem limite")
  const maxSizeBytes =
    bucket.maxSizeBytes && bucket.maxSizeBytes > 0
      ? bucket.maxSizeBytes
      : DEFAULT_MAX_UPLOAD_BYTES

  if (fileSize > maxSizeBytes) {
    const maxMb = Math.round(maxSizeBytes / (1024 * 1024))
    return {
      allowed: false,
      error: `Tamanho do arquivo excede o limite permitido para o bucket "${bucketName}" (${maxMb}MB).`,
    }
  }

  // Validação de MIME Types
  if (bucket.allowedMimeTypes) {
    try {
      const allowed: string[] = JSON.parse(bucket.allowedMimeTypes)
      if (!allowed.includes('*') && !allowed.includes('*/*')) {
        const matches = allowed.some((pat) => {
          if (pat.endsWith('/*')) {
            const prefix = pat.slice(0, -2)
            return mimeType.startsWith(prefix)
          }
          return pat.toLowerCase() === mimeType.toLowerCase()
        })
        if (!matches) {
          return {
            allowed: false,
            error: `O tipo de arquivo "${mimeType}" não é permitido no bucket "${bucketName}".`,
          }
        }
      }
    } catch {
      // Ignora erro de parse de JSON
    }
  }

  return { allowed: true }
}

/** Chave real no R2: prefixada pelo bucket para que buckets irmãos não colidam. */
export function r2ObjectKey(bucket: string, key: string): string {
  return `${bucket}/${key}`
}

/** Content-Disposition de download com nome seguro (RFC 6266/5987). */
export function buildContentDisposition(
  fileName: string,
  disposition: 'attachment' | 'inline' = 'attachment',
): string {
  const safeName = (fileName || 'download').slice(0, 200)
  const fallback = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  const encoded = encodeURIComponent(safeName) || 'download'
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export async function uploadFile(options: {
  bucket: string
  key: string
  fileData: ArrayBuffer | ReadableStream
  mimeType: string
  fileName: string
  size: number
  userId?: string | null
  isPublic?: boolean
}): Promise<StorageObjectMetadata> {
  const bindings = await getBindings()
  const db = await getDb()
  const now = new Date()
  let localPath: string | null = null

  // Nunca sobrescreve silenciosamente: um put no mesmo key destruiria os bytes
  // antigos e o insert falharia no índice único, deixando metadado inconsistente.
  const existing = await db
    .select({ id: ekStorageObjects.id })
    .from(ekStorageObjects)
    .where(and(eq(ekStorageObjects.bucket, options.bucket), eq(ekStorageObjects.key, options.key)))
    .get()
  if (existing) {
    throw new ApiError('Já existe um arquivo com essa chave neste bucket.', 409, 'CONFLICT')
  }

  // 1. Armazenar no R2 se disponível (streaming direto, sem bufferizar o arquivo)
  if (bindings.STORAGE_BUCKET) {
    await bindings.STORAGE_BUCKET.put(r2ObjectKey(options.bucket, options.key), options.fileData as any, {
      httpMetadata: {
        contentType: options.mimeType,
      },
      customMetadata: {
        fileName: options.fileName,
        userId: options.userId || '',
      },
    })
  } else {
    // Fallback para disco local em dev
    const { mkdir, writeFile } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    const basePath = bindings.LOCAL_STORAGE_PATH || '.local/storage'
    const fullPath = await resolveLocalStoragePath(basePath, options.bucket, options.key)

    if (!fullPath) {
      throw new InvalidStoragePathError()
    }

    await mkdir(dirname(fullPath), { recursive: true })
    const bytes =
      options.fileData instanceof ArrayBuffer
        ? options.fileData
        : await new Response(options.fileData).arrayBuffer()
    // Registra o caminho antes de escrever: uma escrita parcial também precisa
    // ser limpável pela compensação.
    localPath = fullPath
    await writeFile(fullPath, Buffer.from(bytes))
  }

  // 2. Gravar metadados na tabela _ek_storage_objects
  const id = nanoid()
  const isPublic = options.isPublic ?? false
  try {
    await db.insert(ekStorageObjects).values({
      id,
      bucket: options.bucket,
      key: options.key,
      name: options.fileName,
      size: options.size,
      mimeType: options.mimeType,
      userId: options.userId || null,
      isPublic,
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      // Corrida: outro upload registrou a mesma chave. Apagar aqui destruiria o
      // objeto que a linha vencedora referencia.
      throw new ApiError('Já existe um arquivo com essa chave neste bucket.', 409, 'CONFLICT')
    }
    // Compensação: sem metadado o objeto é órfão e invisível. Desfaz o storage.
    try {
      if (bindings.STORAGE_BUCKET) {
        await bindings.STORAGE_BUCKET.delete(r2ObjectKey(options.bucket, options.key))
      } else if (localPath) {
        const { unlink } = await import('node:fs/promises')
        await unlink(localPath)
      }
    } catch (cleanupError) {
      console.error('[Storage] Falha ao desfazer upload após erro de metadados:', cleanupError)
    }
    throw error
  }

  const baseUrl = bindings.APP_URL || 'http://localhost:3000'
  const publicUrl = `${baseUrl}/api/v1/storage/${options.bucket}/file/${encodeStorageKeyPath(options.key)}`

  return {
    id,
    bucket: options.bucket,
    key: options.key,
    name: options.fileName,
    size: options.size,
    mimeType: options.mimeType,
    isPublic,
    url: publicUrl,
    createdAt: now,
  }
}

export async function getFile(
  bucket: string,
  key: string,
  range?: { offset?: number; length?: number },
): Promise<{
  stream: ReadableStream | ArrayBuffer | Uint8Array
  mimeType: string
  size?: number
  contentRange?: string
} | null> {
  const bindings = await getBindings()

  if (bindings.STORAGE_BUCKET) {
    let r2Options: any = undefined
    if (range) {
      if (range.offset !== undefined && range.length !== undefined) {
        r2Options = { range: { offset: range.offset, length: range.length } }
      } else if (range.offset !== undefined) {
        r2Options = { range: { offset: range.offset } }
      }
    }
    const object: any =
      (await bindings.STORAGE_BUCKET.get(r2ObjectKey(bucket, key), r2Options)) ??
      // Compatibilidade de leitura com objetos gravados antes do prefixo por bucket.
      (await bindings.STORAGE_BUCKET.get(key, r2Options))
    if (!object || !object.body) return null

    let contentRange: string | undefined
    if (range && range.offset !== undefined) {
      const start = range.offset
      const end = range.length ? start + range.length - 1 : object.size - 1
      contentRange = `bytes ${start}-${end}/${object.size}`
    }

    return {
      stream: object.body,
      mimeType: object.httpMetadata?.contentType || 'application/octet-stream',
      size: object.size,
      contentRange,
    }
  }

  // Fallback local
  try {
    const { readFile, stat } = await import('node:fs/promises')
    const basePath = bindings.LOCAL_STORAGE_PATH || '.local/storage'
    const fullPath = await resolveLocalStoragePath(basePath, bucket, key)

    if (!fullPath) {
      return null
    }

    const fileStat = await stat(fullPath)
    const buffer = await readFile(fullPath)

    if (range && range.offset !== undefined) {
      const start = Math.min(Math.max(range.offset, 0), buffer.length)
      const end = range.length ? Math.min(start + range.length, buffer.length) : buffer.length
      const sliced = new Uint8Array(buffer.buffer, buffer.byteOffset + start, end - start)
      return {
        stream: sliced,
        mimeType: 'application/octet-stream',
        size: fileStat.size,
        contentRange: `bytes ${start}-${Math.max(start, end - 1)}/${fileStat.size}`,
      }
    }

    return {
      stream: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      mimeType: 'application/octet-stream',
      size: fileStat.size,
    }
  } catch {
    return null
  }
}

export async function deleteFile(bucket: string, key: string): Promise<boolean> {
  const bindings = await getBindings()
  const db = await getDb()

  // 1. Metadados primeiro: se falhar, nada foi perdido e o retry pela rota funciona.
  await db
    .delete(ekStorageObjects)
    .where(and(eq(ekStorageObjects.bucket, bucket), eq(ekStorageObjects.key, key)))

  // 2. Objeto físico depois. Uma falha aqui não deve virar erro para o usuário:
  // o metadado já saiu e o retry da rota responderia 404 (objeto "fantasma").
  try {
    if (bindings.STORAGE_BUCKET) {
      await bindings.STORAGE_BUCKET.delete(r2ObjectKey(bucket, key))

      // Objetos gravados antes do prefixo por bucket só são removidos quando nenhum
      // outro bucket referencia a mesma key (o legado era compartilhado).
      const otherBucket = await db
        .select({ id: ekStorageObjects.id })
        .from(ekStorageObjects)
        .where(and(eq(ekStorageObjects.key, key), ne(ekStorageObjects.bucket, bucket)))
        .get()
      if (!otherBucket) {
        await bindings.STORAGE_BUCKET.delete(key)
      }
    } else {
      const { unlink } = await import('node:fs/promises')
      const basePath = bindings.LOCAL_STORAGE_PATH || '.local/storage'
      const fullPath = await resolveLocalStoragePath(basePath, bucket, key)
      if (fullPath) {
        await unlink(fullPath)
      }
    }
  } catch (error) {
    // Objeto físico pode já não existir (delete idempotente): não é erro.
    if ((error as { code?: string } | null)?.code === 'ENOENT') return true

    console.error(
      '[Storage] Falha ao remover o objeto físico após excluir o metadado (pode sobrar storage órfão):',
      error,
    )
  }

  return true
}
