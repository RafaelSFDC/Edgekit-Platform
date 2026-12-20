import { describe, expect, it } from 'vitest'
import { resolveUploadMimeType, sniffMimeType } from '../src/server/storage/mime'

const bytes = (...values: number[]) => new Uint8Array(values)
const text = (value: string) => new TextEncoder().encode(value)

describe('Decisão de MIME de upload pelos bytes', () => {
  it('reconhece assinaturas binárias conhecidas', () => {
    expect(sniffMimeType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png')
    expect(sniffMimeType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg')
    expect(sniffMimeType(text('GIF89a...'))).toBe('image/gif')
    expect(sniffMimeType(text('RIFF....WEBP'))).toBe('image/webp')
    expect(sniffMimeType(text('RIFF....WAVE'))).toBe('audio/wav')
    expect(sniffMimeType(text('%PDF-1.7'))).toBe('application/pdf')
    expect(sniffMimeType(bytes(0x50, 0x4b, 0x03, 0x04))).toBe('application/zip')
    expect(sniffMimeType(bytes(0x1f, 0x8b))).toBe('application/gzip')
    expect(sniffMimeType(text('....ftypisom'))).toBe('video/mp4')
  })

  it('retorna null para bytes curtos ou sem assinatura', () => {
    expect(sniffMimeType(bytes())).toBeNull()
    expect(sniffMimeType(text('apenas um texto comum'))).toBeNull()
    expect(sniffMimeType(bytes(0x89))).toBeNull()
  })

  it('detecta marcação e diferencia HTML de SVG', () => {
    expect(sniffMimeType(text('  <!doctype html><html></html>'))).toBe('text/html')
    expect(sniffMimeType(text('<html><svg></svg></html>'))).toBe('text/html')
    expect(sniffMimeType(text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">'))).toBe('image/svg+xml')
    expect(sniffMimeType(text('<?xml version="1.0"?>\n  <svg xmlns="http://www.w3.org/2000/svg">'))).toBe('image/svg+xml')
    expect(sniffMimeType(text('<svg/>'))).toBe('image/svg+xml')
  })

  it('enxerga marcação após BOM UTF-8 e UTF-16', () => {
    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...text('<html><body>x</body></html>')])
    expect(sniffMimeType(utf8Bom)).toBe('text/html')

    const utf16le = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x68, 0x00, 0x74, 0x00, 0x6d, 0x00, 0x6c, 0x00])
    expect(sniffMimeType(utf16le)).toBe('text/html')

    const utf16be = new Uint8Array([0xfe, 0xff, 0x00, 0x20, 0x00, 0x3c, 0x00, 0x68, 0x00, 0x74, 0x00, 0x6d, 0x00, 0x6c, 0x00, 0x3e])
    expect(sniffMimeType(utf16be)).toBe('text/html')
  })

  it('marcação não vira SVG só por conter <svg> inline', () => {
    expect(sniffMimeType(text('<!-- c --><div><svg></svg></div>'))).toBe('text/html')
  })

  it('áudio webm e svgz preservam o tipo declarado', () => {
    const webm = bytes(0x1a, 0x45, 0xdf, 0xa3)
    expect(resolveUploadMimeType('audio/webm', webm)).toBe('audio/webm')
    expect(resolveUploadMimeType('image/svg+xml', bytes(0x1f, 0x8b))).toBe('image/svg+xml')
  })

  it('aliases legados comparam pelo tipo canônico e são preservados', () => {
    expect(resolveUploadMimeType('application/x-pdf', text('%PDF-1.7'))).toBe('application/x-pdf')
    expect(resolveUploadMimeType('image/jpg', bytes(0xff, 0xd8, 0xff))).toBe('image/jpg')
  })

  it('ignora parâmetros no tipo declarado', () => {
    expect(resolveUploadMimeType('text/plain; charset=utf-8', text('conteúdo'))).toBe('text/plain')
    expect(resolveUploadMimeType('application/pdf; charset=binary', text('%PDF-1.7'))).toBe('application/pdf')
  })

  it('HTML rotulado como imagem é reclassificado', () => {
    expect(resolveUploadMimeType('image/png', text('<html><script>alert(1)</script></html>'))).toBe('text/html')
    expect(resolveUploadMimeType('image/png', new Uint8Array([0xef, 0xbb, 0xbf, ...text('<html>')]))).toBe('text/html')
  })

  it('marcação declarada como texto/XML permanece', () => {
    expect(resolveUploadMimeType('application/xml', text('<?xml version="1.0"?><root/>'))).toBe('application/xml')
    expect(resolveUploadMimeType('text/plain', text('<nota>texto</nota>'))).toBe('text/plain')
  })

  it('application/* não herda o declarado quando os bytes discordam', () => {
    expect(resolveUploadMimeType('application/pdf', bytes(0x50, 0x4b, 0x03, 0x04))).toBe('application/zip')
    expect(resolveUploadMimeType('application/json', bytes(0x1f, 0x8b))).toBe('application/gzip')
  })

  it('contêineres genéricos são compatíveis com formatos específicos', () => {
    const zip = bytes(0x50, 0x4b, 0x03, 0x04)
    expect(
      resolveUploadMimeType('application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip),
    ).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')

    const ftyp = text('....ftypheic')
    expect(resolveUploadMimeType('image/heic', ftyp)).toBe('image/heic')
    expect(resolveUploadMimeType('audio/mp4', ftyp)).toBe('audio/mp4')

    expect(resolveUploadMimeType('audio/ogg', text('OggS....'))).toBe('audio/ogg')
  })

  it('mantém o declarado quando não há assinatura conhecida', () => {
    expect(resolveUploadMimeType('text/csv', text('a,b,c'))).toBe('text/csv')
    expect(resolveUploadMimeType('image/png', text('sem assinatura'))).toBe('image/png')
    expect(resolveUploadMimeType('', text('sem assinatura'))).toBe('application/octet-stream')
  })
})
