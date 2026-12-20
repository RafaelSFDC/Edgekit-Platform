import { describe, it, expect } from 'vitest'
import { eq } from 'drizzle-orm'
import { decodeStorageKeyPath, encodeStorageKeyPath, r2ObjectKey, buildContentDisposition } from '../src/server/storage/r2'
import { getDb } from '../src/server/db'
import { ekStorageObjects } from '../src/server/db/schema'

// Isola este arquivo do dev.db real (getBindings lê DATABASE_URL na primeira chamada).
process.env.DATABASE_URL = ':memory:'

const MARKER = '/api/v1/storage/bkt/file/'

function roundTrip(key: string): string {
  const url = new URL(`http://localhost${MARKER}${encodeStorageKeyPath(key)}`)
  const raw = url.pathname.slice(url.pathname.indexOf(MARKER) + MARKER.length)
  return decodeStorageKeyPath(raw)
}

describe('Storage key encoding', () => {
  it('faz roundtrip pela URL sem perder segmentos "." ou ".."', () => {
    expect(roundTrip('a/../b/x.txt')).toBe('a/../b/x.txt')
    expect(roundTrip('./a/b.txt')).toBe('./a/b.txt')
    expect(roundTrip('pasta/./sub/f.txt')).toBe('pasta/./sub/f.txt')
  })

  it('faz roundtrip de caracteres especiais', () => {
    for (const key of [
      'pasta com espaço/arquivo teste.txt',
      '100%/a+b#c?.txt',
      'unicode/ção.txt',
      'dupla//barra/',
    ]) {
      expect(roundTrip(key)).toBe(key)
    }
  })

  it('prefixa a chave do R2 com o bucket', () => {
    expect(r2ObjectKey('bucket-a', 'docs/a.txt')).toBe('bucket-a/docs/a.txt')
    expect(r2ObjectKey('bucket-a', 'x')).not.toBe(r2ObjectKey('bucket-b', 'x'))
  })

  it('força download com nome de arquivo sanitizado', () => {
    const value = buildContentDisposition('relatório "final".html')
    expect(value.startsWith('attachment;')).toBe(true)
    expect(value).not.toContain('"final"')
    expect(value).toContain("filename*=UTF-8''")
    expect(value).toContain(encodeURIComponent('relatório "final".html'))

    // Nenhum CR/LF pode chegar ao header (header injection)
    const injected = buildContentDisposition('a\r\nX-Evil: 1')
    expect(injected).not.toMatch(/[\r\n]/)
    expect(buildContentDisposition('')).toContain('filename="download"')
  })

  it('permite a mesma key em buckets diferentes, mas não duplicada no mesmo bucket', async () => {
    const db = await getDb()
    const base = {
      name: 'dup.txt',
      size: 1,
      mimeType: 'text/plain',
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    await db.delete(ekStorageObjects).where(eq(ekStorageObjects.key, 'shared/dup.txt'))
    try {
      await db.insert(ekStorageObjects).values({ id: 'dup-a', bucket: 'bucket-a', key: 'shared/dup.txt', ...base })
      await db.insert(ekStorageObjects).values({ id: 'dup-b', bucket: 'bucket-b', key: 'shared/dup.txt', ...base })

      await expect(
        db.insert(ekStorageObjects).values({ id: 'dup-c', bucket: 'bucket-a', key: 'shared/dup.txt', ...base }),
      ).rejects.toThrow(/UNIQUE/)
    } finally {
      await db.delete(ekStorageObjects).where(eq(ekStorageObjects.key, 'shared/dup.txt'))
    }
  })
})
