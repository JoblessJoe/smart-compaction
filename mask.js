/**
 * Model-free masking of stale tool output ("observation masking").
 *
 * Tool output is most of an agent's context (~84% in JetBrains' SWE-agent
 * study, arXiv 2508.21433), and hiding old output cuts cost about as well as
 * an LLM summary while keeping the conversation itself verbatim. Idea from
 * `@maskpoint/dsh`; the in-place replacement follows dsh's own
 * `tool-result-pruner` protocol exactly: per result, a `compaction/prune`
 * shadow price immediately followed by a content-only `tool/result`
 * replacement citing the original, so the token meter stays exact and the
 * full original stays in the append-only log (see recall.js).
 *
 * Masking runs in batches, not every step: each rewrite of old history makes
 * a local model re-read the prompt from that point (llama.cpp only reuses
 * the KV cache up to the first changed token).
 *
 * The scanning and content helpers are pure over a session-shaped object, so
 * test.js can drive them without a running harness.
 */

import { originalToolResult, parseSeq } from './recall.js'
import { toolCallsById, toolNameForCalls } from './reads.js'

/** Opening of the stale-output marker. */
export const MASK_TAG = '[smart-compaction: older tool output hidden'
/** Present in every marker this plugin writes; how a hidden result is recognised. */
export const RECALL_HINT = 'Call recall_output with id "'

export const MASK_DEFAULTS = Object.freeze({
  /** A result is stale once this many later model steps exist. */
  afterSteps: 4,
  /** Results with less text than this are left alone (not worth a cache miss). */
  minChars: 2000,
  /** Leading characters of the original kept visible in the mask. */
  previewChars: 300,
  /** Mask in one batch once stale output adds up to this share of the window. */
  batchRatio: 0.1,
  /** Also hide file reads made outdated by a later read or write of the same file. */
  dedupeReads: true,
  /** Outdated reads smaller than this are left alone. */
  dedupeMinChars: 500,
  /**
   * Tool names that are never masked: their results carry user-authored state
   * that cannot be re-obtained (an `ask_user_question` answer is gone once the
   * model moves on). Configurable; the default covers the one we know is
   * unreproducible.
   */
  neverMask: ['ask_user_question'],
})

/**
 * T5: re-obtainability weight per tool. Higher = cheaper to get back, so mask
 * it SOONER; lower = possibly unreproducible, so keep it longer. A `read` is
 * nearly free to re-run, `glob`/`grep` a cheap re-run, `bash`/`job_output`
 * possibly one-off state, and an unknown tool is treated cautiously (like
 * bash). `ask_user_question` is excluded via `neverMask`, not here.
 */
const RESTORE_WEIGHT = {
  read: 3,
  glob: 2,
  grep: 2,
  bash: 1,
  job_output: 1,
}
const DEFAULT_WEIGHT = 1

/** The re-obtainability weight for a resolved tool name (unknown = cautious). */
export function weightForName(name) {
  return name === undefined ? DEFAULT_WEIGHT : (RESTORE_WEIGHT[name] ?? DEFAULT_WEIGHT)
}

/** Text characters across a tool result's content blocks. */
export function textChars(blocks) {
  let chars = 0
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') chars += block.text.length
  }
  return chars
}

/** Whether a tool result's content already carries one of our markers. */
export function isMasked(blocks) {
  return (blocks ?? []).some(b => b?.type === 'text' && typeof b.text === 'string'
    && /\[smart-compaction: [^\]]*Call recall_output with id "\d+"/.test(b.text))
}

/**
 * T4: the recall ids still live on the surface — i.e. the original seqs of the
 * results that are currently masked. Each masked result stands in as a
 * replacement whose marker cites its original seq, and `recall_output` restores
 * from there. Scanning the surface therefore yields exactly the ids the model
 * can still rehydrate. Oldest first, capped at `max`.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {{ max?: number }} [options]
 * @returns {string[]} recall ids (original seqs) as strings.
 */
export function liveRecallIds(session, { max = 10 } = {}) {
  const ids = []
  const seen = new Set()
  for (const nodeSeq of session.surface.nodes) {
    const event = session.eventAt(nodeSeq)
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      const match = /Call recall_output with id "(\d+)"/.exec(block.text)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      ids.push(match[1])
      if (ids.length >= max) return ids
    }
  }
  return ids
}

/** The stale-output marker for the result at `seq`. */
export function staleMarker(text, seq) {
  return `${MASK_TAG} to save context (${text.length.toLocaleString('en-US')} chars). `
    + `${RECALL_HINT}${seq}" to get the full original back.]`
}

/** The marker for an outdated file read at `seq`. */
export function outdatedReadMarker({ path, range, reason }, seq) {
  const lines = range ? ` lines ${range.first}-${range.last}` : ''
  const why = reason === 'rewritten'
    ? 'the file was rewritten later, so this copy is outdated'
    : 'a newer read of the same lines comes later'
  return `[smart-compaction: old read of ${path}${lines} hidden: ${why}. `
    + `${RECALL_HINT}${seq}" only if you need this exact old copy.]`
}

/**
 * Tool results on the current surface that are at least `afterSteps` model
 * steps old and big enough to be worth masking. T5: ordered cheapest-to-restore
 * first — (re-obtainability weight DESC, then size DESC, then oldest first) —
 * so a `read` is hidden before an equally large `bash` that may be
 * unreproducible. Tools on `neverMask` are never candidates. Age counts the
 * `assistant/message` nodes after a result: each model step lands one.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {{ afterSteps: number, minChars: number, neverMask?: string[],
 *   afterStepsByName?: Record<string, number>, weightBonus?: Record<string, number> }} options
 *   `afterStepsByName`/`weightBonus` are the T6 adaptive per-class overrides.
 * @returns {{ seq: number, event: any, message: any, chars: number, weight: number }[]}
 */
export function staleToolResults(session, {
  afterSteps, minChars, neverMask, afterStepsByName, weightBonus,
}) {
  const excluded = new Set(neverMask ?? [])
  const calls = toolCallsById(session)
  const nodes = [...session.surface.nodes]
  const found = []
  let laterSteps = 0
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      laterSteps += 1
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content) || isMasked(message.content)) continue
    const name = toolNameForCalls(calls, message)
    if (name !== undefined && excluded.has(name)) continue
    // T6: a recalled-often class is kept visible longer (its age gate is raised).
    const gate = name !== undefined && afterStepsByName?.[name] !== undefined
      ? afterStepsByName[name]
      : afterSteps
    if (laterSteps < gate) continue
    const chars = textChars(message.content)
    if (chars < minChars) continue
    const bonus = name !== undefined ? (weightBonus?.[name] ?? 0) : 0
    found.push({ seq: nodes[i], event, message, chars, name, weight: weightForName(name) + bonus })
  }
  // Cheapest to restore first (weight DESC); within a weight, the bigger result
  // frees more for the same re-obtain cost (chars DESC); oldest first in ties
  // (seq ASC) so the batch stays stable and cache-friendly.
  found.sort((a, b) => b.weight - a.weight || b.chars - a.chars || a.seq - b.seq)
  return found
}

/**
 * The tool-result event `seq` currently lives on as, if any: either the seq
 * itself (unmasked, directly on the surface) or the replacement that stands
 * in for it (masked). Walks each surface tool result's `sourceEventSeqs` chain
 * back, the same way recall does, so a masked id still resolves to the live
 * message — the one the model actually sees.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq) }`.
 * @param {number} seq
 */
export function currentSurfaceResult(session, seq) {
  const nodes = session.surface.nodes
  if (nodes.includes(seq)) return session.eventAt(seq)
  for (const nodeSeq of nodes) {
    let cur = session.eventAt(nodeSeq)
    for (let hops = 0; hops < 32 && cur?.type === 'tool/result'; hops += 1) {
      if (cur.seq === seq) return session.eventAt(nodeSeq)
      const sources = cur.sourceEventSeqs
      if (!Array.isArray(sources) || sources.length !== 1) break
      cur = session.eventAt(sources[0])
    }
  }
  return undefined
}

/**
 * Whether a recall id still names a real tool result in the append-only log —
 * i.e. whether `recall_output` could restore it. Resolves the id the way
 * recall does: `originalToolResult` walks the `sourceEventSeqs` chain back
 * through every replacement to the first original, so an id from an OLDER
 * marker (masked, then replaced/compacted again) still resolves as long as its
 * original is in the log — even when it is no longer live on the surface.
 * This is what `curateCandidates` uses to tell "the id is valid but not on the
 * surface right now" (skip with a reason) apart from "the id is truly gone"
 * (unknown id).
 * @param {any} session - `{ eventAt(seq) }`.
 * @param {number} seq
 */
export function resolveRecallId(session, seq) {
  return originalToolResult(session, seq) !== undefined
}

/**
 * Resolve explicit recall ids to the tool results the `curate` tool should
 * drop. Unlike `staleToolResults` there is no age gate: the model names what
 * it has consumed, so a result that is still fresh on the surface is a valid
 * target. The size floor (`minChars`) applies to what is still visible — a
 * result that is already masked is already gone (its original stays in the
 * append-only log for `recall_output`), so there is nothing left to free.
 *
 * Resolution is two-part so an id from an older marker is never reported as
 * unknown just because it left the surface:
 *   1. `resolveRecallId` (transitive, like recall) — if the original is gone
 *      from the log entirely, the id is unknown ("no tool result at seq X").
 *   2. `currentSurfaceResult` — the live surface node the id resolves to, if
 *      any; when the id is valid but no longer on the surface (its replacement
 *      was compacted away) it is skipped as "not on the surface anymore", not
 *      unknown — `recall_output` still restores it.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {unknown[]} ids - recall ids, one per id visible in a marker.
 * @param {{ minChars?: number }} [options]
 * @returns {{ found: { seq: number, event: any, message: any, chars: number }[],
 *   skipped: { id: string, reason: string }[] }}
 */
export function curateCandidates(session, ids, { minChars = 0 } = {}) {
  const found = []
  const skipped = []
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = String(raw)
    const seq = parseSeq(raw)
    if (seq === undefined) {
      skipped.push({ id, reason: 'not a recall id' })
      continue
    }
    // An id whose original is gone from the log entirely is unknown — recall
    // could not restore it either, so curate has nothing to act on.
    if (!resolveRecallId(session, seq)) {
      skipped.push({ id, reason: `no tool result at seq ${seq}` })
      continue
    }
    const event = currentSurfaceResult(session, seq)
    if (event === undefined) {
      // Valid id (recallable) but its replacement is no longer on the surface —
      // it was compacted away. Nothing left to drop; recall_output still works.
      skipped.push({ id, reason: `not on the surface anymore (compacted); recall_output still restores id "${id}"` })
      continue
    }
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content) || message.isError) {
      skipped.push({ id, reason: 'not a restorable tool result' })
      continue
    }
    if (isMasked(message.content)) {
      skipped.push({ id, reason: 'already hidden' })
      continue
    }
    const chars = textChars(message.content)
    if (chars < minChars) {
      skipped.push({ id, reason: 'below minChars' })
      continue
    }
    found.push({ seq: event.seq, event, message, chars })
  }
  return { found, skipped }
}

/**
 * The anti-thrashing gate for `curate`: a mid-task drop re-prefills the prompt
 * from the first changed byte, so it is only worth it when the freed payload is
 * large. Per the spec a candidate is dropped when it is big enough on its own
 * (`tokens >= batch`) or when the whole call frees enough at once
 * (`total >= batch`); otherwise it is gated out as "not worth a cache break".
 *
 * The gate compares **tokens to tokens**: `batch` is `batchRatio` × window
 * (tokens) and each candidate's `tokens` is its estimated token cost, so the
 * threshold is not silently loosened ~4× by a chars-vs-tokens unit mismatch
 * (that was the bug — `maskStale` always compared token estimates to the same
 * threshold).
 * @param {{ seq: number, tokens: number }[]} found - curateCandidates() `found`,
 *   each candidate sized in tokens by the caller's estimate.
 * @param {{ batch: number }} options - `batchRatio` × window (tokens; or the 8k fallback).
 * @returns {{ toDrop: { seq: number, tokens: number }[], gated: number[] }} - `gated` is the
 *   seqs kept out of the drop, in input order.
 */
export function gateCurate(found, { batch }) {
  const total = found.reduce((sum, c) => sum + c.tokens, 0)
  const batchCleared = total >= batch
  const toDrop = found.filter(c => batchCleared || c.tokens >= batch)
  const gated = found.filter(c => !batchCleared && c.tokens < batch).map(c => c.seq)
  return { toDrop, gated }
}

/**
 * Replacement content: a short preview plus a marker telling the model how
 * to get the rest back. Non-text blocks (images) keep their place.
 * @param {any[]} blocks - original tool-result content.
 * @param {number} seq - seq of the node being masked; recall walks back from it.
 * @param {number} previewChars
 * @param {(text: string, seq: number) => string} [markerFor]
 */
export function maskedContent(blocks, seq, previewChars, markerFor = staleMarker) {
  const text = blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  const head = text.slice(0, previewChars).trimEnd()
  const marker = markerFor(text, seq)
  const out = []
  let placed = false
  for (const block of blocks) {
    if (block?.type !== 'text') {
      out.push(block)
      continue
    }
    if (placed) continue
    placed = true
    out.push({ ...block, text: head.length > 0 ? `${head}\n…\n${marker}` : marker })
  }
  return out
}

/**
 * Mask `candidates` in place through dsh's prune protocol.
 * @param {any} session - live dsh session (`append`).
 * @param {{ seq: number, event: any, message: any, reason?: string }[]} candidates - a `reason`
 *   marks an outdated file read (reads.js): no preview, a different marker.
 * @param {{ previewChars: number, estimate: (message: any) => number, freeze: (message: any) => any }} deps
 * @returns {{ masked: number, tokensSaved: number }}
 */
export function maskResults(session, candidates, { previewChars, estimate, freeze }) {
  let masked = 0
  let tokensSaved = 0
  for (const candidate of candidates) {
    const { seq, event, message } = candidate
    const markerFor = candidate.reason === undefined
      ? staleMarker
      : (_text, at) => outdatedReadMarker(candidate, at)
    const preview = candidate.reason === undefined ? previewChars : 0
    const replacement = freeze({ ...message, content: maskedContent(message.content, seq, preview, markerFor) })
    const before = estimate(message)
    const after = estimate(replacement)
    if (after >= before) continue
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: before,
    })
    session.append('tool/result', { ...event.data, message: replacement }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    masked += 1
    tokensSaved += before - after
  }
  return { masked, tokensSaved }
}

/**
 * The biggest tool results still visible on the surface, largest first — the
 * ids a model can hand to `curate` (it cannot see an id until a result is
 * masked, so `context_status` surfaces them). No age gate: "consumed or not"
 * is the model's call; this only names candidates.
 * @param {any} session
 * @param {{ n?: number, minChars: number, neverMask?: string[] }} options
 * @returns {{ id: string, name?: string, tokens: number }[]}
 */
export function biggestVisible(session, { n = 3, minChars, neverMask }) {
  return staleToolResults(session, { afterSteps: 0, minChars, neverMask })
    .sort((a, b) => b.chars - a.chars || a.seq - b.seq)
    .slice(0, n)
    // ponytail: chars/4 estimate; swap for the token meter if it drifts.
    .map(c => ({ id: String(c.seq), name: c.name, tokens: Math.round(c.chars / 4) }))
}
