import { ApiError } from '../errors'

/**
 * Transformação de imagem sob demanda para objetos do storage.
 *
 * A execução usa o binding `IMAGES` do Cloudflare (Workers Images API), que só
 * existe quando o produto está habilitado no deployment. Sem o binding, a rota
 * responde 501 em vez de fingir que transformou.
 */

export interface ImageTransformOptions {
  width?: number
  height?: number
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad' | 'squeeze'
  gravity?: 'auto' | 'center' | 'top' | 'bottom' | 'left' | 'right' | 'face' | 'entropy'
  rotate?: 0 | 90 | 180 | 270
  blur?: number
  sharpen?: number
  quality?: number
  format?: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif' | 'image/gif'
}

const TRANSFORM_PARAMS = new Set([
  'w', 'width',
  'h', 'height',
  'fit', 'gravity',
  'rotate', 'blur', 'sharpen',
  'q', 'quality',
  'format',
])

const FITS = ['scale-down', 'contain', 'cover', 'crop', 'pad', 'squeeze'] as const
const GRAVITIES = ['auto', 'center', 'top', 'bottom', 'left', 'right', 'face', 'entropy'] as const
const ROTATIONS = [0, 90, 180, 270] as const

// Map (não objeto literal): evita que entradas como "constructor"/"__proto__"
// resolvam pela cadeia de protótipos e passem pela validação.
const FORMAT_ALIASES = new Map<string, ImageTransformOptions['format']>([
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['image/jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['image/png', 'image/png'],
  ['webp', 'image/webp'],
  ['image/webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['image/avif', 'image/avif'],
  ['gif', 'image/gif'],
  ['image/gif', 'image/gif'],
])

const SUPPORTED_SOURCE_FORMATS = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])

export function hasImageTransformParams(params: URLSearchParams): boolean {
  for (const key of params.keys()) {
    if (TRANSFORM_PARAMS.has(key)) return true
  }
  return false
}

function parseInteger(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw === '') return undefined
  if (!/^\d+$/.test(raw)) {
    throw new ApiError(`Parâmetro "${name}" inválido: informe um inteiro entre ${min} e ${max}.`, 400, 'INVALID_IMAGE_TRANSFORM')
  }
  const value = Number(raw)
  if (value < min || value > max) {
    throw new ApiError(`Parâmetro "${name}" fora do intervalo permitido (${min}-${max}).`, 400, 'INVALID_IMAGE_TRANSFORM')
  }
  return value
}

function parseEnum<T extends string>(
  raw: string | null,
  name: string,
  allowed: readonly T[],
): T | undefined {
  if (raw === null || raw === '') return undefined
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new ApiError(
      `Parâmetro "${name}" inválido. Valores aceitos: ${allowed.join(', ')}.`,
      400,
      'INVALID_IMAGE_TRANSFORM',
    )
  }
  return raw as T
}

/** Valida e normaliza os parâmetros de transformação da query string. */
export function parseImageTransform(params: URLSearchParams): ImageTransformOptions {
  const width = parseInteger(params.get('w') ?? params.get('width'), 'w', 1, 4096)
  const height = parseInteger(params.get('h') ?? params.get('height'), 'h', 1, 4096)
  const quality = parseInteger(params.get('q') ?? params.get('quality'), 'q', 1, 100)
  const blur = parseInteger(params.get('blur'), 'blur', 1, 250)
  const sharpen = parseInteger(params.get('sharpen'), 'sharpen', 0, 10)

  let rotate: ImageTransformOptions['rotate']
  const rawRotate = params.get('rotate')
  if (rawRotate !== null && rawRotate !== '') {
    const parsed = parseInteger(rawRotate, 'rotate', 0, 270)
    if (!(ROTATIONS as readonly number[]).includes(parsed!)) {
      throw new ApiError('Parâmetro "rotate" inválido. Valores aceitos: 0, 90, 180, 270.', 400, 'INVALID_IMAGE_TRANSFORM')
    }
    rotate = parsed as ImageTransformOptions['rotate']
  }

  let format: ImageTransformOptions['format']
  const rawFormat = params.get('format')
  if (rawFormat !== null && rawFormat !== '') {
    format = FORMAT_ALIASES.get(rawFormat.toLowerCase())
    if (!format) {
      throw new ApiError(
        'Parâmetro "format" inválido. Valores aceitos: jpeg, png, webp, avif, gif.',
        400,
        'INVALID_IMAGE_TRANSFORM',
      )
    }
  }

  return {
    width,
    height,
    fit: parseEnum(params.get('fit'), 'fit', FITS),
    gravity: parseEnum(params.get('gravity'), 'gravity', GRAVITIES),
    rotate,
    blur,
    sharpen,
    quality,
    format,
  }
}

/** Formato de saída: o pedido, senão o suportado mais próximo da origem, senão webp. */
export function resolveOutputFormat(
  options: ImageTransformOptions,
  sourceContentType: string,
): NonNullable<ImageTransformOptions['format']> {
  if (options.format) return options.format
  const source = sourceContentType.split(';')[0].trim().toLowerCase()
  return SUPPORTED_SOURCE_FORMATS.has(source)
    ? (source as NonNullable<ImageTransformOptions['format']>)
    : 'image/webp'
}

export interface TransformedImage {
  body: ReadableStream<Uint8Array>
  contentType: string
}

/** Formatos de saída que aceitam `quality` (os lossless ignoram). */
const LOSSY_FORMATS = new Set(['image/jpeg', 'image/webp', 'image/avif'])

type ImageInput = ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array

function toStream(input: ImageInput): ReadableStream<Uint8Array> {
  if (input instanceof ReadableStream) return input
  return new Blob([input]).stream()
}

/**
 * Aplica a transformação via binding IMAGES. `images` ausente → 501 (o
 * deployment não tem o produto Cloudflare Images habilitado).
 */
export async function transformImage(
  images: ImagesBinding | undefined,
  input: ImageInput,
  options: ImageTransformOptions,
  sourceContentType: string,
): Promise<TransformedImage> {
  if (!images) {
    throw new ApiError(
      'Transformação de imagem não está disponível neste ambiente (binding IMAGES ausente).',
      501,
      'IMAGE_TRANSFORM_UNAVAILABLE',
    )
  }

  let transformer = images.input(toStream(input))

  const transform: ImageTransform = {
    width: options.width,
    height: options.height,
    fit: options.fit,
    gravity: options.gravity,
    rotate: options.rotate,
    blur: options.blur,
    sharpen: options.sharpen,
  }
  if (Object.values(transform).some((value) => value !== undefined)) {
    transformer = transformer.transform(transform)
  }

  const format = resolveOutputFormat(options, sourceContentType)
  const output = await transformer.output({
    format,
    // PNG/GIF não aceitam quality; só envia nos formatos lossy.
    quality: LOSSY_FORMATS.has(format) ? options.quality : undefined,
  })

  return { body: output.image(), contentType: output.contentType() }
}
