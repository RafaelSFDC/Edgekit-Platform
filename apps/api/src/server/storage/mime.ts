/**
 * Decisão de MIME no servidor para uploads.
 *
 * O `content-type` de cada parte do multipart vem do cliente e pode mentir para
 * furar a política `allowedMimeTypes` do bucket (ex.: enviar HTML rotulado como
 * image/png). Aqui o tipo efetivo é derivado dos magic bytes quando conhecidos.
 */

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false
  }
  return true
}

function ascii(bytes: Uint8Array, text: string, offset = 0): boolean {
  return startsWith(bytes, Array.from(text, (ch) => ch.charCodeAt(0)), offset)
}

/** Tipos declarados que são, na verdade, contêineres ZIP. */
function isZipBasedType(type: string): boolean {
  return (
    type === 'application/zip' ||
    type === 'application/x-zip-compressed' ||
    type.startsWith('application/vnd.openxmlformats-officedocument.') ||
    type.startsWith('application/vnd.oasis.opendocument.') ||
    type === 'application/epub+zip' ||
    type === 'application/java-archive'
  )
}

/** Decodifica o início do arquivo respeitando o BOM (UTF-8/UTF-16). */
function decodeHead(bytes: Uint8Array, max = 1024): string {
  const slice = bytes.subarray(0, max)
  if (startsWith(bytes, [0xff, 0xfe])) return new TextDecoder('utf-16le').decode(slice)
  if (startsWith(bytes, [0xfe, 0xff])) {
    // UTF-16BE trocando os pares de bytes: utf-16le é universalmente suportado
    const swapped = new Uint8Array(slice.length)
    for (let i = 0; i + 1 < slice.length; i += 2) {
      swapped[i] = slice[i + 1]
      swapped[i + 1] = slice[i]
    }
    return new TextDecoder('utf-16le').decode(swapped)
  }
  // UTF-8: o TextDecoder remove o BOM por padrão
  return new TextDecoder('utf-8').decode(slice)
}

/** Conteúdo de marcação (HTML/XML/SVG): primeiro token relevante é '<'. */
function sniffMarkup(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null
  const head = decodeHead(bytes)
  if (!head.replace(/^\s+/, '').startsWith('<')) return null

  // Ignora prólogo XML, comentários e doctype para olhar a primeira tag real
  const firstTag = head
    .replace(/^[\s\uFEFF]+/, '')
    .replace(/^<\?xml[^>]*\?>\s*/i, '')
    .replace(/^(<!--[\s\S]*?-->\s*)+/, '')
    .replace(/^<!doctype[^>]*>\s*/i, '')

  if (/^<!doctype\s+html/i.test(head.trimStart()) || /^<html[\s>]/i.test(firstTag)) return 'text/html'
  return /^<svg[\s/>]/i.test(firstTag) ? 'image/svg+xml' : 'text/html'
}

/** MIME inferido dos bytes; null quando não há assinatura conhecida. */
export function sniffMimeType(bytes: Uint8Array): string | null {
  const markup = sniffMarkup(bytes)
  if (markup) return markup

  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (ascii(bytes, 'GIF87a') || ascii(bytes, 'GIF89a')) return 'image/gif'
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WEBP', 8)) return 'image/webp'
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WAVE', 8)) return 'audio/wav'
  if (ascii(bytes, '%PDF-')) return 'application/pdf'
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) || startsWith(bytes, [0x50, 0x4b, 0x07, 0x08])) {
    return 'application/zip'
  }
  if (startsWith(bytes, [0x1f, 0x8b])) return 'application/gzip'
  if (ascii(bytes, 'OggS')) return 'application/ogg'
  if (ascii(bytes, 'fLaC')) return 'audio/flac'
  if (ascii(bytes, 'ID3')) return 'audio/mpeg'
  if (ascii(bytes, 'ftyp', 4)) return 'video/mp4'
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm'

  return null
}

/**
 * Tipos declarados que são compatíveis com a assinatura detectada: contêineres
 * genéricos (ZIP, MP4/ftyp, OGG) carregam vários formatos específicos, e dentro
 * de imagem/áudio/vídeo o declarado prevalece. `application/*` fora disso (ex.:
 * PDF declarado para um ZIP) NÃO é compatível.
 */
function isCompatibleDeclared(declaredType: string, sniffed: string): boolean {
  if (sniffed === 'application/zip') return isZipBasedType(declaredType)
  if (sniffed === 'application/gzip') return declaredType === 'image/svg+xml' // .svgz
  if (sniffed === 'video/mp4') {
    return /^(video|audio)\//.test(declaredType) || /^image\/(heic|heif|avif)$/.test(declaredType)
  }
  if (sniffed === 'video/webm') return /^(audio|video)\//.test(declaredType)
  if (sniffed === 'application/ogg') return /^(audio|video)\//.test(declaredType)

  const family = sniffed.split('/')[0]
  // Só imagem/áudio/vídeo herdam o declarado; application/* (PDF, gzip, JSON...)
  // precisa bater exatamente com os bytes.
  if (family === 'application') return false
  return family === declaredType.split('/')[0]
}

/**
 * Tipo efetivo de um upload: os bytes vencem quando a assinatura existe, salvo
 * quando o tipo declarado é compatível com o contêiner detectado. Marcação
 * (HTML/SVG) nunca herda o tipo declarado de imagem. Sem assinatura conhecida,
 * mantém o tipo declarado.
 */
const MIME_ALIASES: Record<string, string> = {
  'application/x-pdf': 'application/pdf',
  'application/x-gzip': 'application/gzip',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
}

export function resolveUploadMimeType(declared: string, bytes: Uint8Array): string {
  // Parâmetros (ex.: "; charset=binary") não fazem parte do tipo comparado
  const declaredType = (declared || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream'
  const canonicalType = MIME_ALIASES[declaredType] ?? declaredType
  const sniffed = sniffMimeType(bytes)

  if (!sniffed || sniffed === canonicalType) return declaredType
  if (sniffed === 'image/svg+xml') return sniffed
  if (sniffed === 'text/html') {
    // Marcação declarada como texto/XML permanece; nunca como imagem.
    const isTextual =
      declaredType.startsWith('text/') ||
      declaredType === 'application/xml' ||
      (declaredType.startsWith('application/') && declaredType.endsWith('+xml'))
    if (isTextual) return declaredType
    return 'text/html'
  }
  if (isCompatibleDeclared(canonicalType, sniffed)) return declaredType
  return sniffed
}
