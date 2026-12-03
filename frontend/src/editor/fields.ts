/** Fill in ${name} the way gLabels does when it prints a record, for the
 *  canvas: a barcode with a field in it is drawn with real data.
 *
 *  gLabels' syntax: ${name}, optionally followed by modifiers, each starting
 *  with a colon: `:=default` (used when the field is empty or unknown),
 *  `:%format` (printf style) and `:n` (a new line after a non-empty value).
 *  A format is not applied here; the value is used as it is. */
export function fillFields(text: string, values: Record<string, string>): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    if (text.startsWith('${', index)) {
      const parsed = parseField(text, index + 2)
      if (parsed) {
        let value = values[parsed.name] ?? ''
        if (value === '' && parsed.fallback !== null) value = parsed.fallback
        if (parsed.newLine && value !== '') value += '\n'
        out += value
        index = parsed.end
        continue
      }
    }
    out += text[index]
    index += 1
  }
  return out
}

function parseField(
  text: string,
  start: number,
): { name: string; fallback: string | null; newLine: boolean; end: number } | null {
  let index = start
  let name = ''
  while (index < text.length && text[index] !== ':' && text[index] !== '}') name += text[index++]
  if (!name) return null
  let fallback: string | null = null
  let newLine = false
  while (index < text.length && text[index] === ':') {
    index += 1
    const kind = text[index]
    if (kind === '=') {
      index += 1
      let value = ''
      while (index < text.length && text[index] !== ':' && text[index] !== '}') value += text[index++]
      fallback = value
    } else if (kind === '%') {
      while (index < text.length && text[index] !== ':' && text[index] !== '}') index += 1
    } else if (kind === 'n') {
      newLine = true
      index += 1
    } else {
      return null
    }
  }
  if (text[index] !== '}') return null
  return { name, fallback, newLine, end: index + 1 }
}
