import { eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AppDatabase } from '../db'
import { ekAdmins, ekAdminSessions, type ekAdmins as ekAdminsTable } from '../db/schema'
import type { AdminUser } from '../types'
import { timingSafeEqualString } from './timing'

export type AdminRow = typeof ekAdminsTable.$inferSelect

/**
 * Cria o primeiro admin de forma atômica: a linha só é inserida se `_ek_admins`
 * ainda estiver vazia. Retorna false quando outra requisição concorrente já
 * criou o proprietário (evita dois owners em um setup simultâneo).
 */
export async function claimInitialAdmin(
  db: AppDatabase,
  admin: { id: string; name: string; email: string; password: string; createdAt: Date },
): Promise<boolean> {
  const nowSeconds = Math.floor(admin.createdAt.getTime() / 1000)
  const rows: unknown[] = await db.all(sql`
    INSERT INTO _ek_admins (id, name, email, password, role, created_at, updated_at)
    SELECT ${admin.id}, ${admin.name}, ${admin.email}, ${admin.password}, 'owner', ${nowSeconds}, ${nowSeconds}
    WHERE NOT EXISTS (SELECT 1 FROM _ek_admins)
    RETURNING id
  `)
  return Array.isArray(rows) && rows.length > 0
}

// OWASP recomenda 600k iterações para PBKDF2-HMAC-SHA256. Hashes antigos com
// menos iterações continuam válidos: verifyPassword lê o custo gravado no hash.
export const PBKDF2_ITERATIONS = 600_000
const KEY_LENGTH = 256 // bits

/**
 * Converte Uint8Array em string hexadecimal
 */
function bufferToHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Converte string hexadecimal em Uint8Array
 */
function hexToBuffer(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16)
  }
  return bytes
}

/**
 * Gera hash seguro de senha utilizando PBKDF2 com SHA-256 nativo de WebCrypto
 */
export async function hashPassword(
  password: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const enc = new TextEncoder()
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  )

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    passwordKey,
    KEY_LENGTH,
  )

  const saltHex = bufferToHex(salt)
  const hashHex = bufferToHex(derivedBits)
  return `pbkdf2:${iterations}:${saltHex}:${hashHex}`
}

/** Custo gravado no hash; null quando o formato não é canônico. */
function storedIterations(storedHash: string): number | null {
  const parts = storedHash.split(':')
  if (parts.length !== 4 || parts[0] !== 'pbkdf2' || !/^\d+$/.test(parts[1])) return null
  return Number(parts[1])
}

/**
 * Verifica se a senha informada corresponde ao hash PBKDF2 gravado
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    const iterations = storedIterations(storedHash)
    const parts = storedHash.split(':')
    if (iterations === null || iterations <= 0) {
      return false
    }

    const salt = hexToBuffer(parts[2])
    const expectedHashHex = parts[3]

    const enc = new TextEncoder()
    const passwordKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits'],
    )

    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt,
        iterations,
        hash: 'SHA-256',
      },
      passwordKey,
      KEY_LENGTH,
    )

    const derivedHashHex = bufferToHex(derivedBits)
    return timingSafeEqualString(derivedHashHex, expectedHashHex)
  } catch {
    return false
  }
}

/**
 * Indica se o hash gravado usa um custo abaixo do atual e deve ser regravado
 * no próximo login bem-sucedido (upgrade transparente).
 */
export function passwordHashNeedsRehash(storedHash: string): boolean {
  const iterations = storedIterations(storedHash)
  return iterations === null || iterations < PBKDF2_ITERATIONS
}

// Hash descartável por custo, memoizado para a equalização de tempo.
const dummyHashes = new Map<number, Promise<string>>()

function getDummyHash(iterations: number): Promise<string> {
  let pending = dummyHashes.get(iterations)
  if (!pending) {
    pending = hashPassword('edgekit-timing-equalizer', iterations).catch((err) => {
      dummyHashes.delete(iterations)
      throw err
    })
    dummyHashes.set(iterations, pending)
  }
  return pending
}

/**
 * Consome `iterations` de PBKDF2 (padrão: o custo atual) quando o e-mail não
 * existe, evitando enumerar contas pelo tempo de resposta do login.
 */
export async function burnPasswordVerificationTime(
  password: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<void> {
  if (iterations <= 0) return
  try {
    await verifyPassword(password, await getDummyHash(iterations))
  } catch {
    // Equalização é best-effort: uma falha transitória não pode derrubar o login
  }
}

/**
 * Verifica a senha e, em caso de falha com hash legado, consome apenas a
 * diferença de custo para que o tempo de resposta não revele a existência da
 * conta. Em caso de sucesso o rehash no login já eleva o custo.
 */
export async function verifyPasswordAtCurrentCost(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const isValid = await verifyPassword(password, storedHash)
  if (!isValid) {
    const iterations = storedIterations(storedHash)
    if (iterations !== null && iterations < PBKDF2_ITERATIONS) {
      await burnPasswordVerificationTime(password, PBKDF2_ITERATIONS - iterations)
    }
  }
  return isValid
}

/**
 * Gera um SHA-256 de uma string para busca e comparação segura
 */
export async function hashToken(token: string): Promise<string> {
  const enc = new TextEncoder()
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token))
  return bufferToHex(digest)
}

export const ADMIN_COOKIE_NAME = 'edgekit_admin_session'
export const HOST_ADMIN_COOKIE_NAME = '__Host-edgekit_admin_session'

/**
 * Cria uma nova sessão administrativa para o membro da equipe
 */
export async function createAdminSession(
  db: AppDatabase,
  adminId: string,
  meta?: { ipAddress?: string; userAgent?: string; maxAgeDays?: number },
): Promise<{ token: string; expiresAt: Date }> {
  const rawToken = `ek_sess_${nanoid(32)}`
  const tokenHash = await hashToken(rawToken)
  const maxAgeDays = meta?.maxAgeDays ?? 7
  const expiresAt = new Date(Date.now() + maxAgeDays * 24 * 60 * 60 * 1000)

  await db.insert(ekAdminSessions).values({
    id: nanoid(),
    token: tokenHash,
    adminId,
    expiresAt,
    ipAddress: meta?.ipAddress,
    userAgent: meta?.userAgent,
    createdAt: new Date(),
  })

  return { token: rawToken, expiresAt }
}

/**
 * Valida o token de sessão do cookie contra _ek_admin_sessions e retorna os dados do Admin
 */
export async function validateAdminSession(
  db: AppDatabase,
  rawToken: string,
): Promise<AdminUser | null> {
  if (!rawToken || !rawToken.trim()) return null

  try {
    const tokenHash = await hashToken(rawToken.trim())
    const session = await db
      .select({
        sessionId: ekAdminSessions.id,
        expiresAt: ekAdminSessions.expiresAt,
        adminId: ekAdminSessions.adminId,
        adminName: ekAdmins.name,
        adminEmail: ekAdmins.email,
        adminRole: ekAdmins.role,
      })
      .from(ekAdminSessions)
      .innerJoin(ekAdmins, eq(ekAdminSessions.adminId, ekAdmins.id))
      .where(eq(ekAdminSessions.token, tokenHash))
      .get()

    if (!session) return null

    if (session.expiresAt.getTime() < Date.now()) {
      // Sessão expirada, remove do banco
      await db.delete(ekAdminSessions).where(eq(ekAdminSessions.id, session.sessionId)).catch(() => {})
      return null
    }

    return {
      id: session.adminId,
      name: session.adminName,
      email: session.adminEmail,
      role: session.adminRole as AdminUser['role'],
    }
  } catch {
    return null
  }
}

/**
 * Encerra uma sessão administrativa
 */
export async function revokeAdminSession(db: AppDatabase, rawToken: string): Promise<void> {
  if (!rawToken) return
  try {
    const tokenHash = await hashToken(rawToken.trim())
    await db.delete(ekAdminSessions).where(eq(ekAdminSessions.token, tokenHash))
  } catch {}
}
