/**
 * File-read housekeeping for dsh's `read` tool (dsh-tool-fs), whose output is
 * `N: text` lines plus a footer such as
 * `(Showing lines 1-200 of 900. Use offset=201 to continue.)`.
 *
 * - `capReadText`: a lower, configurable byte cap than dsh's 51,200, cut at a
 *   line boundary with the same kind of footer, so the model pages on with
 *   `offset` instead of losing anything (the file is still on disk). DORMANT
 *   since v0.5.0: the delivery-time cap applies to bash/job_output only, and
 *   `read` results are left to dsh's own cap. Kept (and still unit-tested) in
 *   case the read cap is ever re-wired.
 * - `supersededReads`: older reads of a file that a later read covers, or a
 *   later `write` replaced. Their content is outdated, and an outdated copy
 *   is exactly what makes a model "remember" code that is no longer there.
 *
 * Pure over a session-shaped object; index.js wires them up.
 */

/** Line-number range shown by a read result, from its `N: text` lines. */
export function readRange(text) {
  let first
  let last
  for (const line of String(text).split('\n')) {
    const match = /^(\d+): /.exec(line)
    if (match === null) continue
    const n = Number(match[1])
    if (first === undefined) first = n
    last = n
  }
  return first === undefined ? undefined : { first, last }
}

/**
 * Cut a read result to at most `maxChars`, at a line boundary, with a
 * continuation footer. Returns undefined when it already fits.
 * @param {string} text
 * @param {number} maxChars
 */
export function capReadText(text, maxChars) {
  if (text.length <= maxChars) return undefined
  const lines = text.split('\n')
  const kept = []
  let size = 0
  let lastNumber
  for (const line of lines) {
    const match = /^(\d+): /.exec(line)
    if (match === null) continue // drop dsh's own footer; ours replaces it
    if (size + line.length + 1 > maxChars && kept.length > 0) break
    kept.push(line)
    size += line.length + 1
    lastNumber = Number(match[1])
  }
  if (lastNumber === undefined) return undefined
  const firstNumber = Number(/^(\d+): /.exec(kept[0])[1])
  return `${kept.join('\n')}\n\n(Output capped by smart-compaction to save context. Showing lines `
    + `${firstNumber}-${lastNumber}. Use offset=${lastNumber + 1} to continue.)`
}

/** `{ name, args }` for every tool call on the surface, by call id. */
export function toolCallsById(session) {
  const calls = new Map()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const message = session.deriveEventMessage(event)
    for (const block of message?.content ?? []) {
      if (block?.type !== 'tool-call') continue
      let args
      try {
        args = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
      } catch {
        args = undefined
      }
      calls.set(block.id, { name: block.name, args })
    }
  }
  return calls
}

function callIdOf(message) {
  return message?.toolCallId ?? message?.source?.callId
}

/**
 * The tool name a tool-result message belongs to, resolved through its tool
 * call (a result message does not carry the name reliably; its `toolCallId`
 * does). `undefined` when the call is not on the surface.
 * @param {any} session - `{ surface: { nodes }, eventAt, deriveEventMessage }`.
 * @param {any} message - the tool-result message.
 */
export function toolNameFor(session, message) {
  const id = callIdOf(message)
  return id === undefined ? undefined : toolCallsById(session).get(id)?.name
}

/**
 * Same lookup as `toolNameFor`, but against a `toolCallsById` map you already
 * built — call this inside a loop so the surface is not re-scanned per result.
 * @param {Map<string, { name?: string }>} calls - result of `toolCallsById`.
 * @param {any} message - the tool-result message.
 */
export function toolNameForCalls(calls, message) {
  const id = callIdOf(message)
  return id === undefined ? undefined : calls.get(id)?.name
}

function textOf(message) {
  return (message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
}

/**
 * Read results whose content a later read (covering the same lines) or a
 * later `write` of the same path has made outdated, oldest first.
 * @param {any} session - `{ surface: { nodes }, eventAt, deriveEventMessage }`.
 * @param {{ minChars: number, readTool?: string, writeTool?: string, isMasked: (blocks: any[]) => boolean }} options
 * @returns {{ seq: number, event: any, message: any, path: string, range: { first: number, last: number } | undefined, reason: 'reread' | 'rewritten' }[]}
 */
export function supersededReads(session, { minChars, readTool = 'read', writeTool = 'write', isMasked }) {
  const calls = toolCallsById(session)
  const nodes = [...session.surface.nodes]
  // Walk newest -> oldest, remembering what later reads/writes covered.
  const laterReads = new Map() // path -> ranges seen later
  const laterWrite = new Set() // paths written later
  const found = []
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || message.isError) continue
    const call = calls.get(callIdOf(message))
    const path = call?.args?.file_path
    if (typeof path !== 'string') continue
    if (call.name === writeTool) {
      laterWrite.add(path)
      continue
    }
    if (call.name !== readTool) continue
    const text = textOf(message)
    const range = readRange(text)
    const covered = range !== undefined
      && (laterReads.get(path) ?? []).some(r => r.first <= range.first && r.last >= range.last)
    const rewritten = laterWrite.has(path)
    if (range !== undefined) laterReads.set(path, [...(laterReads.get(path) ?? []), range])
    if (!covered && !rewritten) continue
    if (isMasked(message.content) || text.length < minChars) continue
    found.push({ seq: nodes[i], event, message, path, range, reason: covered ? 'reread' : 'rewritten' })
  }
  return found.reverse()
}

/**
 * T8: the error-line pattern for `bashCap: "errors"`. Matches the usual
 * failure markers case-insensitively. Configurable via `bashCapPatterns`.
 */
export const BASH_ERROR_LINE_PATTERN = /error|fail|fatal|exception|traceback|✘/i

/** T8: in errors mode the last N lines are always kept (exit code lands there). */
export const BASH_ERROR_TAIL_LINES = 50

/**
 * The explicit full-log override: the marker names the file the untouched
 * output was saved to and tells the model to page it or grep it instead of
 * re-running the command.
 * @param {string} [fullPath] @param {number} [totalChars]
 */
function fullLogMarker(fullPath, totalChars) {
  if (!fullPath) return 'Narrow the command (grep, head, a smaller range) to see the middle.'
  const size = typeof totalChars === 'number' ? ` (${totalChars} chars)` : ''
  return `Full output${size} saved to ${fullPath} — use the read or grep tool on that path (not bash, its /tmp is separate; read takes offset to page) when you need more; don't re-run the command.`
}

/** Keep the head and the tail (errors and exit codes land at the end), drop the middle. */
function headTailCap(text, maxChars, fullPath) {
  const headSize = Math.floor(maxChars * 0.6)
  const tailSize = maxChars - headSize
  let head = text.slice(0, headSize)
  let tail = text.slice(-tailSize)
  // line-align so no half lines reach the model
  if (head.lastIndexOf('\n') > headSize / 2) head = head.slice(0, head.lastIndexOf('\n'))
  if (tail.indexOf('\n') !== -1 && tail.indexOf('\n') < tailSize / 2) tail = tail.slice(tail.indexOf('\n') + 1)
  const dropped = text.length - head.length - tail.length
  return `${head}\n\n[… smart-compaction cut ${dropped} chars from the middle of this output. `
    + `${fullLogMarker(fullPath, text.length)}]\n\n${tail}`
}

/**
 * T8: errors mode. Keep the lines that look like failures plus the last N
 * lines, drop the rest. NOT bounded by `maxChars`; the caller compares the
 * result length against head-tail and uses whichever is smaller.
 * @param {string} text @param {string} [fullPath]
 * @param {{ patterns?: RegExp, tailLines?: number }} options
 */
function errorsCap(text, fullPath, { patterns = BASH_ERROR_LINE_PATTERN, tailLines = BASH_ERROR_TAIL_LINES } = {}) {
  const lines = text.split('\n')
  const keep = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    if (patterns.test(lines[i])) keep.add(i)
  }
  for (let i = Math.max(0, lines.length - tailLines); i < lines.length; i += 1) keep.add(i)
  const kept = lines.filter((_line, i) => keep.has(i))
  const droppedLines = lines.length - kept.length
  if (droppedLines === 0) return undefined // nothing to cut
  return `[… smart-compaction kept ${kept.length} of ${lines.length} lines (error lines + last ${tailLines}). `
    + `${fullLogMarker(fullPath, text.length)}]\n\n${kept.join('\n')}`
}

/**
 * Cap one `bash` result. `mode` is `"head-tail"` (default: keep head + tail,
 * drop the middle) or `"errors"` (keep error lines + last N; fall back to
 * head-tail when that is smaller). `fullPath` is where the untouched text was
 * saved so the model can grep/read it instead of re-running the command.
 * Returns `undefined` when the text already fits.
 * @param {string} text @param {number} maxChars @param {string} [fullPath]
 * @param {{ mode?: 'head-tail' | 'errors', patterns?: RegExp, tailLines?: number }} [options]
 */
export function capBashText(text, maxChars, fullPath, options = {}) {
  if (text.length <= maxChars) return undefined
  const headTail = headTailCap(text, maxChars, fullPath)
  if (options.mode !== 'errors') return headTail
  const errors = errorsCap(text, fullPath, options)
  // Use errors-only only when it is actually smaller; otherwise head-tail.
  return errors !== undefined && errors.length < headTail.length ? errors : headTail
}
