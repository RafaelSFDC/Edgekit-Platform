/**
 * Parser mínimo de JSONC (JSON com comentários e vírgula final), usado pelos
 * scripts que leem o wrangler.jsonc. Feito para ser tolerante a strings que
 * contêm `//` (URLs), aspas escapadas e comentários de bloco.
 */

/** Remove comentários de linha e de bloco respeitando o conteúdo de strings. */
export function stripJsonComments(input: string): string {
  let output = ''
  let inString = false
  let escaped = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < input.length; i++) {
    const char = input[i]
    const next = input[i + 1]

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false
        output += char
      }
      continue
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      output += char
      continue
    }
    if (char === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (char === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    output += char
  }

  return output
}

/** Remove vírgulas antes de `}`/`]` sem tocar em vírgulas dentro de strings. */
function removeTrailingCommas(input: string): string {
  let output = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const char = input[i]

    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }

    if (char === '"') {
      inString = true
      output += char
      continue
    }

    if (char === ',') {
      let j = i + 1
      while (j < input.length && /\s/.test(input[j])) j++
      if (input[j] === '}' || input[j] === ']') continue
    }

    output += char
  }

  return output
}

export function parseJsonc<T = unknown>(input: string): T {
  return JSON.parse(removeTrailingCommas(stripJsonComments(input))) as T
}
