// A small reader for shell command lines, used by the guard hook. It runs nothing. It splits a command line
// the way a POSIX shell would, far enough to see which programs run with which words, which files are
// redirected into, and which text runs nested inside (bash -c, eval, $(...), backticks, here-documents).
// It is a pattern, not a shell: a command built at run time (a variable holding the program name, a script
// file, an alias) is beyond it. The guard treats anything it cannot read as a reason to refuse a signing
// command, never as a reason to allow one.

const SEPARATORS = new Set([';', '&', '|', '(', ')', '\n'])
const REDIRECT_OP = /^(<<<|<<-|<<|<>|<&|>>|>&|>\||&>>|&>|>|<)/
const NAME_CHAR = /[A-Za-z0-9_]/
const SPECIAL_PARAM = /[@*#?$!0-9-]/
const OCTAL_DIGITS = 3
const HEX_BYTE_DIGITS = 2
const UNICODE_SHORT_DIGITS = 4
const UNICODE_LONG_DIGITS = 8
const ANSI_SIMPLE = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }

const newCommand = () => ({ words: [], redirects: [], heredocs: [], herestrings: [], nested: [], pipedFrom: null })

// Index of the ")" that closes a "(" opened just before `start`, skipping quoted text and escapes.
function closingParen(s, start) {
  let depth = 1
  for (let i = start; i < s.length; i += 1) {
    const c = s[i]
    if (c === '\\') i += 1
    else if (c === "'") {
      const end = s.indexOf("'", i + 1)
      i = end < 0 ? s.length : end
    } else if (c === '"') {
      for (i += 1; i < s.length && s[i] !== '"'; i += 1) if (s[i] === '\\') i += 1
    } else if (c === '(') depth += 1
    else if (c === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return s.length
}

function closingBacktick(s, start) {
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === '\\') i += 1
    else if (s[i] === '`') return i
  }
  return s.length
}

// $'...' quoting: bash decodes escapes, so $'\x73ign' is the word "sign".
function readAnsiC(s, start) {
  let text = ''
  let i = start
  const take = (pattern, max) => {
    let digits = ''
    while (digits.length < max && i < s.length && pattern.test(s[i])) digits += s[(i += 1) - 1]
    return digits
  }
  while (i < s.length && s[i] !== "'") {
    if (s[i] !== '\\') {
      text += s[i]
      i += 1
      continue
    }
    const kind = s[i + 1]
    i += 2
    if (kind in ANSI_SIMPLE) text += ANSI_SIMPLE[kind]
    else if (kind === 'x') {
      const hex = take(/[0-9a-fA-F]/, HEX_BYTE_DIGITS)
      text += hex ? String.fromCharCode(parseInt(hex, 16)) : '\\x'
    } else if (kind === 'u' || kind === 'U') {
      const hex = take(/[0-9a-fA-F]/, kind === 'u' ? UNICODE_SHORT_DIGITS : UNICODE_LONG_DIGITS)
      text += hex ? String.fromCodePoint(parseInt(hex, 16)) : `\\${kind}`
    } else if (/[0-7]/.test(kind ?? '')) {
      i -= 1
      text += String.fromCharCode(parseInt(take(/[0-7]/, OCTAL_DIGITS), 8))
    } else if (kind === 'c') {
      text += String.fromCharCode((s[i] ?? '@').charCodeAt(0) % 32)
      i += 1
    } else text += `\\${kind ?? ''}`
  }
  return { text, end: i + 1 }
}

// Split a command line into simple commands. Each command has its words ({ text, dynamic, quoted }),
// its redirects ({ op, target, dynamic }), here-document bodies, here-strings, the text of command
// substitutions found in it (`nested`), and, for the right side of a pipe, the index of the command
// feeding it (`pipedFrom`). A word is `dynamic` when part of it is only known when the shell runs it.
export function parseShell(source) {
  const s = String(source ?? '')
  const commands = []
  let cmd = newCommand()
  let word = null
  let pendingRedirect = null
  let pendingHeredocs = []

  const startWord = () => {
    if (!word) word = { text: '', dynamic: false, quoted: false }
  }
  const endWord = () => {
    if (!word) return
    if (pendingRedirect) {
      const { op } = pendingRedirect
      cmd.redirects.push({ op, target: word.text, dynamic: word.dynamic })
      if (op === '<<' || op === '<<-') pendingHeredocs.push({ delimiter: word.text, strip: op === '<<-', owner: cmd })
      if (op === '<<<') cmd.herestrings.push(word.text)
      pendingRedirect = null
    } else cmd.words.push(word)
    word = null
  }
  const endCommand = (separator) => {
    endWord()
    pendingRedirect = null
    let pushed = null
    if (cmd.words.length || cmd.redirects.length || cmd.nested.length) {
      commands.push(cmd)
      pushed = commands.length - 1
    }
    cmd = newCommand()
    if ((separator === '|' || separator === '|&') && pushed !== null) cmd.pipedFrom = pushed
  }
  const substitution = (inner, raw) => {
    startWord()
    cmd.nested.push(inner)
    word.dynamic = true
    word.text += raw
  }
  // Here-document bodies start on the line after the operator.
  const readHeredocs = (from) => {
    let i = from
    for (const doc of pendingHeredocs) {
      const lines = []
      while (i < s.length) {
        const end = s.indexOf('\n', i)
        const line = s.slice(i, end < 0 ? s.length : end)
        i = end < 0 ? s.length : end + 1
        if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delimiter) break
        lines.push(line)
      }
      doc.owner.heredocs.push(lines.join('\n'))
    }
    pendingHeredocs = []
    return i
  }
  // Inside double quotes: backslash escapes only $ ` " \ and newline; $ and ` still expand.
  const readDouble = (from) => {
    let i = from
    while (i < s.length && s[i] !== '"') {
      const c = s[i]
      if (c === '\\' && '$`"\\\n'.includes(s[i + 1] ?? '')) {
        if (s[i + 1] !== '\n') word.text += s[i + 1]
        i += 2
      } else if (c === '$' && s[i + 1] === '(') {
        const end = closingParen(s, i + 2)
        substitution(s.slice(i + 2, end), s.slice(i, end + 1))
        i = end + 1
      } else if (c === '`') {
        const end = closingBacktick(s, i + 1)
        substitution(s.slice(i + 1, end), s.slice(i, end + 1))
        i = end + 1
      } else if (c === '$' && (s[i + 1] === '{' || NAME_CHAR.test(s[i + 1] ?? '') || SPECIAL_PARAM.test(s[i + 1] ?? ''))) {
        i = readParameter(i)
      } else {
        word.text += c
        i += 1
      }
    }
    return i + 1
  }
  // $NAME, ${...}, $1, $@ ...: the value is only known at run time.
  const readParameter = (at) => {
    let i = at + 1
    if (s[i] === '{') {
      const end = s.indexOf('}', i)
      i = end < 0 ? s.length : end + 1
    } else if (NAME_CHAR.test(s[i]) && !/[0-9]/.test(s[i])) {
      while (i < s.length && NAME_CHAR.test(s[i])) i += 1
    } else i += 1
    word.text += s.slice(at, i)
    word.dynamic = true
    return i
  }

  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') {
      if (s[i + 1] !== '\n') {
        startWord()
        word.text += s[i + 1] ?? ''
      }
      i += 2
    } else if (c === "'") {
      startWord()
      word.quoted = true
      const end = s.indexOf("'", i + 1)
      const stop = end < 0 ? s.length : end
      word.text += s.slice(i + 1, stop)
      i = stop + 1
    } else if (c === '"') {
      startWord()
      word.quoted = true
      i = readDouble(i + 1)
    } else if (c === '$' && s[i + 1] === "'") {
      startWord()
      word.quoted = true
      const { text, end } = readAnsiC(s, i + 2)
      word.text += text
      i = end
    } else if (c === '$' && s[i + 1] === '(') {
      const end = closingParen(s, i + 2)
      substitution(s.slice(i + 2, end), s.slice(i, end + 1))
      i = end + 1
    } else if (c === '$' && (s[i + 1] === '{' || NAME_CHAR.test(s[i + 1] ?? '') || SPECIAL_PARAM.test(s[i + 1] ?? ''))) {
      startWord()
      i = readParameter(i)
    } else if (c === '`') {
      const end = closingBacktick(s, i + 1)
      substitution(s.slice(i + 1, end), s.slice(i, end + 1))
      i = end + 1
    } else if (c === '#' && !word) {
      const end = s.indexOf('\n', i)
      i = end < 0 ? s.length : end
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i += 1
    } else if ((c === '<' || c === '>') && s[i + 1] === '(') {
      // Process substitution: <(cmd) or >(cmd) runs cmd.
      const end = closingParen(s, i + 2)
      substitution(s.slice(i + 2, end), s.slice(i, end + 1))
      i = end + 1
    } else if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      // A word of digits right before the operator is a file descriptor, not an argument.
      if (word && !word.quoted && !word.dynamic && /^\d+$/.test(word.text)) word = null
      else endWord()
      const op = REDIRECT_OP.exec(s.slice(i))[1]
      pendingRedirect = { op }
      i += op.length
    } else if (SEPARATORS.has(c)) {
      let separator = c
      if ((c === '&' || c === '|' || c === ';') && s[i + 1] === c) separator = c + c
      else if (c === '|' && s[i + 1] === '&') separator = '|&'
      endCommand(separator)
      i += separator.length
      if (c === '\n' && pendingHeredocs.length) i = readHeredocs(i)
    } else {
      startWord()
      word.text += c
      i += 1
    }
  }
  endCommand(null)
  return commands
}

// Split a word list the way the shell would hand it to a program, as plain strings.
export const texts = (words) => words.map((word) => word.text)
