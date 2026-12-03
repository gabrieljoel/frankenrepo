// Text that reaches a terminal. A control character (an escape code, a carriage return) or a Unicode bidi
// control can redraw or reorder what a person reads, so a signer could be shown other words than the ones
// recorded. Free text is refused on write when it holds one (lib/events.mjs names the fields), and stored text
// is printed through visible(), which shows any such character as <U+XXXX>. Records written before the check
// still verify; they just print escaped.

// C0 controls, DEL and the C1 controls. Newline and tab are kept apart: a field that allows several lines
// allows them.
const C0_C1 = '\\u0000-\\u001f\\u007f-\\u009f'
const C0_C1_BUT_LINES = '\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f'
// The Unicode bidi controls: embeddings and overrides (U+202A to U+202E), isolates (U+2066 to U+2069), the
// left-to-right and right-to-left marks (U+200E, U+200F) and the Arabic letter mark (U+061C). Unicode TR9.
const BIDI = '\\u202a-\\u202e\\u2066-\\u2069\\u200e\\u200f\\u061c'

const REFUSED_LINE = new RegExp(`[${C0_C1}${BIDI}]`, 'u')
const REFUSED_LINES = new RegExp(`[${C0_C1_BUT_LINES}${BIDI}]`, 'u')
// Shown escaped: everything refused above, newline and tab too (a stored line break could fake a line of a
// prompt), and every other invisible format character (Unicode category Cf, such as U+FEFF or U+200B).
const SHOWN_ESCAPED = new RegExp(`[${C0_C1}${BIDI}]|\\p{Cf}`, 'gu')
const SHOWN_ESCAPED_BUT_LINES = new RegExp(`[${C0_C1_BUT_LINES}${BIDI}]|\\p{Cf}`, 'gu')
const CODE_POINT_DIGITS = 4 // the usual U+XXXX notation

// Plain names for the characters people meet most, so an error says what it found.
const NAMES = { 0x1b: 'escape', 0x0d: 'carriage return', 0x0a: 'line break', 0x09: 'tab', 0x08: 'backspace', 0x07: 'bell', 0x00: 'null', 0x7f: 'delete', 0x9b: 'control sequence introducer', 0x202e: 'right-to-left override', 0x202d: 'left-to-right override', 0x202b: 'right-to-left embedding', 0x202a: 'left-to-right embedding', 0x202c: 'pop directional formatting', 0x2066: 'left-to-right isolate', 0x2067: 'right-to-left isolate', 0x2068: 'first strong isolate', 0x2069: 'pop directional isolate', 0x200e: 'left-to-right mark', 0x200f: 'right-to-left mark', 0x061c: 'Arabic letter mark' }

export const codePoint = (char) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(CODE_POINT_DIGITS, '0')}`

// What a person sees in place of the character.
const escape = (char) => `<${codePoint(char)}>`

// Stored text, safe to print. With `lines`, newlines and tabs pass (for output that is meant to span lines,
// such as a whole command's text); everything else that could redraw a terminal is shown as <U+XXXX>.
export function visible(value, { lines = false } = {}) {
  return String(value ?? '').replace(lines ? SHOWN_ESCAPED_BUT_LINES : SHOWN_ESCAPED, escape)
}

// The first refused character in `value`, as { char, code, name, position } (position counts from 1), or null.
// `lines` allows newline and tab.
export function refusedCharacter(value, { lines = false } = {}) {
  if (typeof value !== 'string') return null
  const pattern = lines ? REFUSED_LINES : REFUSED_LINE
  const match = pattern.exec(value)
  if (!match) return null
  const code = match[0].codePointAt(0)
  const bidi = code > 0x9f
  const name = NAMES[code] ? `${NAMES[code]}, ${bidi ? 'a bidi control' : 'a control character'}` : bidi ? 'a bidi control' : 'a control character'
  return { char: match[0], code: codePoint(match[0]), name, position: [...value.slice(0, match.index)].length + 1 }
}

// The refusal for a field, or null when the text is plain. `label` names the field as a person knows it.
export function textProblem(label, value, { lines = false } = {}) {
  const found = refusedCharacter(value, { lines })
  if (!found) return null
  const allowed = lines ? ' Line breaks and tabs are fine.' : ''
  return `The ${label} contains ${found.code} (${found.name}) at character ${found.position}. Such a character can redraw or reorder what a person reads in a terminal, so a signer could see other words than the ones recorded. Write it as plain text.${allowed}`
}

// JSON for a terminal: the same value, with every character visible() would escape written as a \uXXXX escape.
// JSON.stringify already escapes the C0 controls inside strings, so the line breaks and indentation left are
// its own layout and stay. A JSON reader gets the same text back.
const JSON_HEX_DIGITS = 4
export const jsonVisible = (jsonText) =>
  String(jsonText).replace(SHOWN_ESCAPED_BUT_LINES, (char) => char.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(JSON_HEX_DIGITS, '0')}`).join(''))
