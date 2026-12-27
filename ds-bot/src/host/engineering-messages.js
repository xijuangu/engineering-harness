import { cleanText } from './diagnostics.js'
import { looksSecret } from './memory-entries.js'

// Check compatibility forms without rewriting the project's public text.
function safeText(text, redact, plain = text.normalize('NFKC')) {
  const safe = value => !looksSecret(value) && cleanText(value, { redact }) === value
  return safe(text) && (plain === text || safe(plain))
}

export function publicLine(line, max, redact) {
  if (typeof line !== 'string' || !line.trim() || line.length > max) return false
  const plain = line.normalize('NFKC')
  // A complete parameter inside a path (pages/[status].tsx) is not a log
  // prefix. A slash after a log prefix can itself begin a private path.
  const prose = plain.replace(/[\\/]\[\w+\]/gu, '/segment')
  if (/[\p{Cc}\p{Zl}\p{Zp}]|\[(?:stdout|stderr|exit code|status)\b/iu.test(prose)) return false
  if (/(?:^|[^\p{L}\p{M}\p{N}\p{Pe}_.-])(?:~?\/|[a-z]:[\\/]|\\\\)/iu.test(plain)) return false
  return safeText(line, redact, plain)
}

// Check the original identifier before changing its spelling for a fallback.
// The tool result can predate a change to the set of registered secrets.
export function ticketMessage(id, note, redact) {
  const fallback = 'Implement the project change'
  const named = publicLine(id, 40, redact)
  const trailer = named ? '\n\nTicket: ' + id : ''
  const title = named ? 'Implement ' + id.replaceAll('-', ' ') : fallback
  const message = (note ?? title) + trailer
  if (safeText(message, redact)) return message
  return safeText(fallback + trailer, redact) ? fallback + trailer : fallback
}

// A contributor's existing subject may contain local details. Never copy a
// truncated prefix before checking the whole subject.
export function mergeMessage({ subject, id, redact }, title) {
  const named = publicLine(id, 40, redact) ? subject + ' ' + id : subject
  const heading = publicLine(named, 100, redact) ? named : 'Merge verified change'
  if (!publicLine(title, 200, redact)) return heading
  const message = heading + '\n\n' + title
  return safeText(message, redact) ? message : heading
}
