/**
 * Comparação de strings em tempo (aproximadamente) constante para segredos,
 * hashes e assinaturas: percorre o comprimento máximo sem curto-circuito por
 * conteúdo (apenas o comprimento é comparado de imediato) e acumula as
 * diferenças byte a byte com XOR.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)

  const length = Math.max(aBytes.length, bBytes.length)
  let diff = aBytes.length ^ bBytes.length

  for (let i = 0; i < length; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0)
  }

  return diff === 0
}
