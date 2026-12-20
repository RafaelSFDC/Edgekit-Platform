import { describe, it, expect } from 'vitest'
import { decodeStorageKeyPath, encodeStorageKeyPath } from '../src/server/storage/r2'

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
})
