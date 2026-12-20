import { describe, expect, it } from 'vitest'
import { ApiError } from '../src/server/errors'
import {
  hasImageTransformParams,
  parseImageTransform,
  resolveOutputFormat,
  transformImage,
} from '../src/server/storage/image-transform'

const params = (query: string) => new URLSearchParams(query)

describe('Transformação de imagem no storage', () => {
  it('detecta apenas parâmetros de transformação', () => {
    expect(hasImageTransformParams(params('w=100&format=webp'))).toBe(true)
    expect(hasImageTransformParams(params('sig=abc&expires=123'))).toBe(false)
    expect(hasImageTransformParams(params(''))).toBe(false)
  })

  it('normaliza parâmetros válidos (com aliases)', () => {
    const options = parseImageTransform(
      params('width=320&h=200&fit=cover&gravity=face&rotate=90&blur=5&sharpen=2&quality=75&format=webp'),
    )
    expect(options).toEqual({
      width: 320,
      height: 200,
      fit: 'cover',
      gravity: 'face',
      rotate: 90,
      blur: 5,
      sharpen: 2,
      quality: 75,
      format: 'image/webp',
    })
  })

  it('rejeita valores inválidos com 400 tipado', () => {
    const invalid = [
      'w=abc',
      'w=0',
      'w=5000',
      'h=-10',
      'q=101',
      'rotate=45',
      'fit=bogus',
      'gravity=bogus',
      'format=xml',
      // Não pode resolver pela cadeia de protótipos de um objeto literal
      'format=constructor',
      'format=__proto__',
    ]
    for (const query of invalid) {
      expect(() => parseImageTransform(params(query))).toThrow(ApiError)
      try {
        parseImageTransform(params(query))
      } catch (err) {
        expect((err as ApiError).status).toBe(400)
        expect((err as ApiError).code).toBe('INVALID_IMAGE_TRANSFORM')
      }
    }
  })

  it('resolve o formato de saída a partir do pedido ou da origem', () => {
    expect(resolveOutputFormat({ format: 'image/avif' }, 'image/png')).toBe('image/avif')
    expect(resolveOutputFormat({}, 'image/png')).toBe('image/png')
    expect(resolveOutputFormat({}, 'image/svg+xml')).toBe('image/webp')
    expect(resolveOutputFormat({}, 'image/jpeg; charset=binary')).toBe('image/jpeg')
  })

  it('sem binding IMAGES responde 501 em vez de fingir transformação', async () => {
    await expect(
      transformImage(undefined, new ArrayBuffer(4), { width: 10 }, 'image/png'),
    ).rejects.toMatchObject({ status: 501, code: 'IMAGE_TRANSFORM_UNAVAILABLE' })
  })

  const fakeImages = (calls: { transform?: any; output?: any; transformCount: number }) => {
    const transformer: any = {
      transform(options: any) {
        calls.transformCount++
        calls.transform = options
        return transformer
      },
      async output(options: any) {
        calls.output = options
        return {
          image: () => new Blob(['ok']).stream(),
          contentType: () => 'image/webp',
        }
      },
    }
    return { input: () => transformer } as unknown as ImagesBinding
  }

  it('aplica transform() e output() no binding quando presente', async () => {
    const calls = { transform: undefined as any, output: undefined as any, transformCount: 0 }

    const result = await transformImage(
      fakeImages(calls),
      new TextEncoder().encode('bytes').buffer as ArrayBuffer,
      { width: 120, height: 80, fit: 'cover', gravity: 'face', rotate: 90, blur: 2, sharpen: 1, quality: 60 },
      'image/webp',
    )

    expect(result.contentType).toBe('image/webp')
    expect(calls.transform).toMatchObject({
      width: 120,
      height: 80,
      fit: 'cover',
      gravity: 'face',
      rotate: 90,
      blur: 2,
      sharpen: 1,
    })
    expect(calls.output).toEqual({ format: 'image/webp', quality: 60 })
  })

  it('não envia quality para formatos lossless e não transforma quando só há format', async () => {
    const pngCalls = { transform: undefined as any, output: undefined as any, transformCount: 0 }
    await transformImage(fakeImages(pngCalls), new ArrayBuffer(4), { width: 10, quality: 50 }, 'image/png')
    expect(pngCalls.output).toEqual({ format: 'image/png', quality: undefined })

    const formatOnly = { transform: undefined as any, output: undefined as any, transformCount: 0 }
    await transformImage(fakeImages(formatOnly), new ArrayBuffer(4), { format: 'image/avif' }, 'image/png')
    expect(formatOnly.transformCount).toBe(0)
    expect(formatOnly.output).toEqual({ format: 'image/avif', quality: undefined })
  })
})
