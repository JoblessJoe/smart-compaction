// Pure unit tests for the smart-compaction plugin — no live dsh/Ollama session
// needed, since every function under test only takes a session-shaped object
// and a tool-pairing predicate, both faked here.
//
//   node test.js

import assert from 'node:assert/strict'
import { mkdtempSync, utimesSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { summarizeContextUsage } from './context-status.js'
import { selectCompactableRange } from './select-range.js'
import { findStale } from './trim.js'
import { completedCount, finishedStep, overSafePointRatio } from './safe-point.js'
import { corePolicy, headroomCappedTrigger } from './headroom.js'
import { tunedConfig } from './engine-tune.js'
import { curateCandidates, gateCurate, isMasked, liveRecallIds, MASK_DEFAULTS, MASK_TAG, maskResults, staleToolResults, textChars } from './mask.js'
import { capReadText, readRange, supersededReads } from './reads.js'
import { DEFAULT_SUMMARY_HINTS, SUMMARY_HINTS_SECTION_NAME, trimAssembly, withSummaryHints } from './prompt-trim.js'
import { originalToolResult, recallToolOutput } from './recall.js'
import { compactRange } from './compact.js'
import { snapshot } from './index.js'
import { nextNudge } from './nudge.js'
import { poolPressure, sharedWindow, withWindow } from './shared-pool.js'
import { bigOutputsLine, contextStatusAction, rehydrationHint, splitCurateIds, CURATE_MAX_IDS, pruneRecallLog, RECALL_LOG_MAX_ENTRIES, reapFullOutputDir, FULL_OUTPUT_MAX_AGE_MS, capBashDecision } from './index.js'

/**
 * A tiny append-only session double: events by seq, a surface of seqs, and
 * `append` honouring `surfaceOp: replace` the way dsh does.
 */
function makeLiveSession(specs) {
  const events = []
  const surface = { nodes: [] }
  const push = (type, data, opts = {}) => {
    const event = { seq: events.length, type, data, ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
    events.push(event)
    const op = opts.surfaceOp
    if (op && op.op === 'replace') {
      const i = surface.nodes.indexOf(op.startSeq)
      surface.nodes.splice(i, 1, event.seq)
    } else if (type !== 'compaction/prune') {
      surface.nodes.push(event.seq)
    }
    return event
  }
  for (const spec of specs) push(spec.type, spec.data ?? {})
  return {
    surface,
    events,
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data.message,
    append: push,
  }
}
const toolResult = text => ({ type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text }] } } })
const step = { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }

/**
 * @param {{ type: string }[]} events - event at index i has seq i.
 * @returns {{ surface: { nodes: number[] }, eventAt: (seq: number) => { type: string } | undefined }}
 */
function makeSession(events) {
  return {
    surface: { nodes: events.map((_, seq) => seq) },
    eventAt: seq => events[seq],
  }
}

const alwaysBalanced = () => true
const neverBalanced = () => false

async function main() {
  console.log('1) empty surface -> null...')
  assert.equal(selectCompactableRange(makeSession([]), alwaysBalanced), null)

  console.log('2) system head only, nothing else -> null...')
  assert.equal(
    selectCompactableRange(makeSession([{ type: 'system/message' }]), alwaysBalanced),
    null,
  )

  console.log('3) system head + 4 messages, always balanced -> excludes head and last node...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
    ])
    const range = selectCompactableRange(session, alwaysBalanced)
    assert.deepEqual(range, { start: 1, end: 3 }, 'keeps seq 0 (system head) and seq 4 (last node) out')
  }

  console.log('4) no system head -> range can start at seq 0...')
  {
    const session = makeSession([
      { type: 'user/message' },
      { type: 'assistant/message' },
      { type: 'user/message' },
    ])
    const range = selectCompactableRange(session, alwaysBalanced)
    assert.deepEqual(range, { start: 0, end: 1 })
  }

  console.log('5) walks back past unbalanced boundaries to the nearest balanced one...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' }, // seq 2 - only balanced boundary
      { type: 'tool/call' },
      { type: 'tool/result' },
      { type: 'assistant/message' },
    ])
    const balancedOnlyAtTwo = (_session, seq) => seq === 2
    const range = selectCompactableRange(session, balancedOnlyAtTwo)
    assert.deepEqual(range, { start: 1, end: 1 })
  }

  console.log('6) never balanced before the head -> null...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
    ])
    assert.equal(selectCompactableRange(session, neverBalanced), null)
  }

  console.log('7) only one non-head node -> null (the single node is always retained)...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
    ])
    assert.equal(selectCompactableRange(session, alwaysBalanced), null)
  }

  console.log('8) context_status: no projection state (service not mounted) -> unavailable...')
  assert.deepEqual(summarizeContextUsage(undefined), { available: false })

  console.log('9) context_status: no request logged yet -> surfaceTokens only, no window...')
  {
    const result = summarizeContextUsage({ surfaceTokens: 120 })
    assert.deepEqual(result, { available: true, usedTokens: 120, estimated: true })
  }

  console.log('10) context_status: window known, no usage sample yet -> surfaceTokens, estimated...')
  {
    const result = summarizeContextUsage({ contextWindow: 10_000, surfaceTokens: 500 })
    assert.deepEqual(result, {
      available: true, contextWindow: 10_000, usedTokens: 500, percentUsed: 5, estimated: true,
    })
  }

  console.log('11) context_status: real usage sample -> pressure + surface delta, not estimated...')
  {
    // 1000 prompt tokens sampled when surface was 800; surface has since grown to 950
    // (e.g. new tool output) -> projected usage = 1000 + (950 - 800) = 1150.
    const result = summarizeContextUsage({
      contextWindow: 10_000,
      pressureTokens: 1_000,
      sampledSurfaceTokens: 800,
      surfaceTokens: 950,
    })
    assert.deepEqual(result, {
      available: true, contextWindow: 10_000, usedTokens: 1_150, percentUsed: 11.5, estimated: false,
    })
  }

  console.log('12) context_status: surface shrank below the sample (e.g. compaction) -> clamped to 0...')
  {
    const result = summarizeContextUsage({
      contextWindow: 10_000,
      pressureTokens: 200,
      sampledSurfaceTokens: 5_000,
      surfaceTokens: 100,
    })
    assert.equal(result.usedTokens, 0)
  }

  console.log('12b) context_status: ratio -> ONE concrete next action (incl. shared-pool)...')
  {
    const v = (extra) => ({ available: true, contextWindow: 10_000, usedTokens: 5_000, percentUsed: 50, ...extra })
    // Past the safe point -> compact_now.
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /compact_now/, 'past safe point -> compact_now')
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /95% of window/, 'states the ratio')
    // Under the safe point -> room to finish the step.
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /you have room/, 'under safe point -> room')
    assert.doesNotMatch(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /compact_now/, 'no compact_now under the point')
    // No safe point (ratio disabled) but the shared pool is tight -> curate.
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /pool is tight/, 'tight pool -> curate')
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /curate/, 'points at curate')
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /2 other chats/, 'names the other chats')
    // No safe point, pool fine (or unknown) -> room.
    assert.match(contextStatusAction(v({ poolTight: false })), /you have room/, 'pool fine -> room')
    assert.match(contextStatusAction(v({})), /you have room/, 'nothing actionable -> still one line')
  }

  console.log('context_status: names the biggest visible outputs as curate ids...')
  {
    const ev = (seq, text) => ({ seq, type: 'tool/result', toolCallId: `c${seq}`, message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }] } })
    const events = [ev(3, 'a'.repeat(9000)), ev(5, 'b'.repeat(3000)), ev(7, 'tiny')]
    const session = {
      surface: { nodes: events.map(e => e.seq) },
      eventAt: seq => events.find(e => e.seq === seq),
      deriveEventMessage: e => e.message,
    }
    const line = bigOutputsLine(session, { minChars: 2000, neverMask: [] })
    assert.match(line, /curate ids\): 3 .*~2,250 tok; 5 /, 'largest first, with ids')
    assert.doesNotMatch(line, /7 /, 'tiny result left out')
    assert.equal(bigOutputsLine(session, false), undefined, 'mask off -> no line')
  }

  console.log('safe-point: completed count, step detection, ratio gate...')
  {
    const todos = s => ({ todos: s.map(status => ({ content: 'x', status })) })
    assert.equal(completedCount(todos(['completed', 'in_progress', 'completed'])), 2)
    assert.equal(completedCount(undefined), 0)
    assert.equal(completedCount({ todos: 'nope' }), 0)
    assert.equal(finishedStep(undefined, 1), true, 'first completion counts')
    assert.equal(finishedStep(1, 1), false, 'status-only rewrite is not a finished step')
    assert.equal(finishedStep(3, 0), false, 'new list resets, not a step')
    assert.equal(overSafePointRatio({ available: true, percentUsed: 55 }, 0.5), true)
    assert.equal(overSafePointRatio({ available: true, percentUsed: 40 }, 0.5), false)
    assert.equal(overSafePointRatio({ available: true, usedTokens: 9 }, 0.5), false, 'unknown window -> no')
    assert.equal(overSafePointRatio({ available: false }, 0.5), false)
  }

  console.log('13) budget: keeps a recent tail of >= retainTokens...')
  {
    // head + 6 nodes of 10 tokens each; keep >= 25 -> last 3 retained
    const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
    const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
    const range = selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 25 })
    assert.deepEqual(range, { start: 1, end: 3 })
  }

  console.log('14) budget: whole history fits the tail budget -> null...')
  {
    const session = makeSession([{ type: 'system/message' }, ...Array(3).fill({ type: 'user/message' })])
    const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
    assert.equal(selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 100 }), null)
  }

  console.log('15) budget: stale pricing (seqs do not match the surface) -> final node only...')
  {
    const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
    const stale = [{ seq: 99, tokens: 10 }, { seq: 98, tokens: 10 }]
    const range = selectCompactableRange(session, alwaysBalanced, { nodes: stale, retainTokens: 25 })
    assert.deepEqual(range, { start: 1, end: 5 })
  }

  console.log('16) trim: superseded write/read/bash stubbed; edits, latest and errors kept...')
  {
    const big = 'x\n'.repeat(600)
    const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
    const asst = (seq, ...calls) => ({ seq, type: 'assistant/message', message: { role: 'assistant', content: calls } })
    const res = (seq, id, text, isError = false) => ({ seq, type: 'tool/result', message: { role: 'tool', toolCallId: id, isError, content: [{ type: 'text', text }] } })
    const nodes = [
      asst(1, call('w1', 'write', { file_path: 'a.js', content: big })), res(2, 'w1', 'ok'),
      asst(3, call('r1', 'read', { file_path: 'b.js' })), res(4, 'r1', big + '(End of file - total 600 lines)'),
      asst(5, call('b1', 'bash', { command: 'npm test' })), res(6, 'b1', big),
      asst(7, call('e1', 'edit', { file_path: 'a.js', old_string: big, new_string: big })), res(8, 'e1', 'ok'),
      asst(9, call('r2', 'read', { file_path: 'a.js' })), res(10, 'r2', big + '(End of file - total 600 lines)'),
      asst(11, call('w2', 'write', { file_path: 'b.js', content: big })), res(12, 'w2', 'ok'),
      asst(13, call('b2', 'bash', { command: 'npm test' })), res(14, 'b2', big, true),
      asst(15, call('r3', 'read', { file_path: 'c.js' })), res(16, 'r3', big + '(Output capped. Showing lines 1-500.)'),
      asst(17, call('w3', 'write', { file_path: 'c.js', content: big })), res(18, 'w3', 'ok'),
    ]
    const { results, writes } = findStale(nodes)
    assert.deepEqual(results.map(r => r.seq).sort((a, b) => a - b), [4, 6, 16], 'old reads of b.js/c.js (both rewritten later) + first npm test run')
    assert.deepEqual(writes.map(w => w.seqs), [[1, 2]], 'a.js write+result superseded by full read; edit kept')
    assert.match(writes[0].text, /a\.js \(601 lines\)/)
    // a capped read (c.js) never supersedes anything; w3 is latest so it stays.

    // a message mixing a stale write with another call is left alone
    const mixed = [
      asst(1, call('w1', 'write', { file_path: 'a.js', content: big }), call('x', 'bash', { command: 'ls' })),
      res(2, 'w1', 'ok'), res(3, 'x', 'ok'),
      asst(4, call('w2', 'write', { file_path: 'a.js', content: big })), res(5, 'w2', 'ok'),
    ]
    assert.deepEqual(findStale(mixed).writes, [])
  }

  console.log('headroom: default 65k headroom caps the trigger on small windows...')
  {
    const defaults = { headroomTokens: 65_536, thresholdRatio: 0.8, modelPolicies: [] }
    const capped = headroomCappedTrigger(131_072, corePolicy(defaults, undefined))
    assert.equal(capped.triggerTokens, 65_536)
    assert.equal(capped.triggerPercent, 50)
    assert.equal(capped.suggestedHeadroom, 6144)
    assert.equal(headroomCappedTrigger(1_000_000, defaults), undefined, 'big window: ratio wins')
    assert.equal(
      headroomCappedTrigger(131_072, { headroomTokens: 6144, thresholdRatio: 0.8 }),
      undefined,
      'fixed headroom: no warning',
    )
    const withOverride = {
      ...defaults,
      modelPolicies: [{ provider: 'ollama', model: 'qwen', headroomTokens: 4096 }],
    }
    assert.equal(corePolicy(withOverride, { provider: 'ollama', model: 'qwen' }).headroomTokens, 4096)
    assert.equal(corePolicy(withOverride, { provider: 'x', model: 'y' }).headroomTokens, 65_536)
    assert.equal(corePolicy(undefined, undefined), undefined)
  }

  console.log('select-range: retained tail...')
  {
    const session = makeSession([
      { type: 'system/message' }, { type: 'user/message' }, { type: 'user/message' },
      { type: 'user/message' }, { type: 'user/message' },
    ])
    const nodes = [0, 1, 2, 3, 4].map(seq => ({ seq, tokens: 100 }))
    assert.deepEqual(
      selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 200 }),
      { start: 1, end: 2 },
      'keeps the newest 200 tokens (two nodes)',
    )
    assert.equal(
      selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 10_000 }),
      null,
      'everything fits the tail: nothing to compact',
    )
    assert.deepEqual(
      selectCompactableRange(session, alwaysBalanced, { nodes: nodes.slice(1), retainTokens: 200 }),
      { start: 1, end: 3 },
      'mismatched pricing falls back to keep-last-node',
    )
  }

  console.log('engine-tune: shrink headroom + summary cap, keep lower user values...')
  {
    const stock = { headroomTokens: 65_536, maxTokens: 65_536, thresholdRatio: 0.8 }
    assert.deepEqual(tunedConfig(stock, 16_384), { headroomTokens: 16_384, maxTokens: 16_384, thresholdRatio: 0.8 })
    assert.equal(tunedConfig({ headroomTokens: 4096, maxTokens: 8192 }, 16_384), undefined, 'already lower: untouched')
    assert.equal(tunedConfig(tunedConfig(stock, 16_384), 16_384), undefined, 'idempotent')
    assert.equal(tunedConfig(undefined, 16_384), undefined)
  }

  console.log('mask: only old, big, unmasked results; batched; recall restores...')
  {
    const big = 'x'.repeat(5000)
    const session = makeLiveSession([
      { type: 'system/message' },
      toolResult(big), // seq 1: 5 steps old
      toolResult('small'), // seq 2: too small
      step, step, step, step,
      toolResult(big), // seq 7: 1 step old
      step,
    ])
    const options = { afterSteps: 4, minChars: 2000 }
    const stale = staleToolResults(session, options)
    assert.deepEqual(stale.map(c => c.seq), [1])

    const result = maskResults(session, stale, {
      previewChars: 100,
      estimate: m => Math.ceil(m.content.map(b => b.text ?? '').join('').length / 4),
      freeze: m => m,
    })
    assert.equal(result.masked, 1)
    assert.ok(result.tokensSaved > 1000)
    const replacedSeq = session.surface.nodes[1]
    assert.notEqual(replacedSeq, 1, 'surface now points at the replacement')
    const masked = session.eventAt(replacedSeq).data.message.content[0].text
    assert.ok(masked.includes(MASK_TAG) && masked.includes('id "1"'))
    assert.ok(masked.length < 600)
    assert.equal(session.events[replacedSeq - 1].type, 'compaction/prune', 'shadow price lands right before')
    assert.deepEqual(staleToolResults(session, options), [], 'already masked: not again')

    assert.equal(originalToolResult(session, replacedSeq).seq, 1, 'walks back to the original')
    const recalled = recallToolOutput(session, `seq ${replacedSeq}`)
    assert.equal(recalled.found, true)
    assert.equal(recalled.text, big)
    assert.equal(recallToolOutput(session, '1').text, big)
    assert.equal(recallToolOutput(session, 'nope').found, false)
    assert.equal(recallToolOutput(session, '0').found, false, 'system message is not a tool result')
  }

  console.log('13a) T5: stale read masked before equally-sized stale bash; ask_user_question never masked...')
  {
    const toolCallMessage = calls => ({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: '{}' })) } },
    })
    const namedResult = (id, text) => ({
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } },
    })

    const session = makeLiveSession([
      { type: 'system/message' }, // 0
      toolCallMessage([{ id: 'r', name: 'read' }, { id: 'b', name: 'bash' }, { id: 'q', name: 'ask_user_question' }]), // 1
      namedResult('r', 'r'.repeat(5000)), // 2: read, 5000 chars
      namedResult('b', 'b'.repeat(5000)), // 3: bash, 5000 chars
      namedResult('q', 'q'.repeat(50000)), // 4: ask_user_question, huge
      step, step, step, step, // 5-8: four model steps -> results are 4 steps old
    ])

    // With the default neverMask, ask_user_question is excluded; read comes before bash.
    const stale = staleToolResults(session, { afterSteps: 4, minChars: 2000, neverMask: MASK_DEFAULTS.neverMask })
    assert.deepEqual(stale.map(c => c.seq), [2, 3], 'read before bash, ask_user_question excluded')
    assert.deepEqual(stale.map(c => c.weight), [3, 1], 'read weight 3, bash weight 1')

    // Without neverMask the huge ask_user_question becomes a candidate: read
    // (weight 3) first, then within the cautious weight-1 group the bigger one
    // (ask_user_question, 50k) before the smaller bash (5k).
    const all = staleToolResults(session, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(all.map(c => c.seq), [2, 4, 3], 'no denylist: read, then bigger-ask first, then bash')
    assert.equal(all.find(c => c.seq === 4).weight, 1, 'ask_user_question falls back to the cautious weight')

    // A read is masked before an equally-sized bash even when the read is newer
    // (larger seq): weight dominates recency.
    const session2 = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'b', name: 'bash' }, { id: 'r', name: 'read' }]),
      namedResult('b', 'b'.repeat(5000)), // 2: bash (older)
      namedResult('r', 'r'.repeat(5000)), // 3: read (newer)
      step, step, step, step,
    ])
    const order = staleToolResults(session2, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(order.map(c => c.seq), [3, 2], 'cheaper-to-restore (read) first despite being newer')
  }

  console.log('14) T6: adaptive masking — recall log steers the mask policy...')
  {
    const { adaptiveMasking, ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('./adaptive.js')

    // Pure policy: a never-recalled class (all 0) is biased toward masking; a
    // twice-recalled class (any >=2) is kept visible longer (age gate doubled);
    // below minSamples the class is untouched (pure fixed heuristic).
    const never = adaptiveMasking(
      [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.equal(never.weightBonus.read, 1, 'never-recalled class biased toward masking')
    assert.equal(never.afterStepsMultiplier.read, undefined, 'never-recalled class does not extend age')

    const often = adaptiveMasking(
      [{ name: 'bash', count: 2, masked: true }, { name: 'bash', count: 0, masked: true }, { name: 'bash', count: 3, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.equal(often.afterStepsMultiplier.bash, 2, 'twice-recalled class kept visible longer')
    assert.equal(often.weightBonus.bash, undefined, 'twice-recalled class is not masked sooner')

    const sparse = adaptiveMasking(
      [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.deepEqual(sparse, { afterStepsMultiplier: {}, weightBonus: {} }, 'below minSamples -> pure heuristic')

    // Unmasked entries (ids that were never hidden) carry no signal.
    const unmasked = adaptiveMasking([{ name: 'read', count: 0, masked: false }], { minSamples: 1 })
    assert.deepEqual(unmasked, { afterStepsMultiplier: {}, weightBonus: {} }, 'unmasked ids contribute no samples')

    const toolCallMessage = calls => ({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: '{}' })) } },
    })
    const namedResult = (id, text) => ({
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } },
    })

    // Integration: a never-recalled class is masked before an equal-size
    // un-learned class (weight bonus lifts it above the fixed order).
    // Integration: a never-recalled class is masked before an equal-size
    // un-learned class. Both base weight 1; without the bonus the older one
    // (job_output) is first, with it the learned-safe bash overtakes it.
    const sOrder = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'j', name: 'job_output' }, { id: 'b', name: 'bash' }]),
      namedResult('j', 'j'.repeat(5000)), // 2: job_output (older, un-learned)
      namedResult('b', 'b'.repeat(5000)), // 3: bash (newer, never-recalled class)
      step, step, step, step,
    ])
    const plain = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(plain.map(c => c.seq), [2, 3], 'no bonus: stable oldest-first')
    const boosted = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [], weightBonus: { bash: 1 } })
    assert.deepEqual(boosted.map(c => c.seq), [3, 2], 'never-recalled bash masked before un-learned job_output')
    assert.deepEqual(boosted.map(c => c.weight), [2, 1], 'bonus lifts the learned class above the rest')

    // A twice-recalled class is kept visible past the normal age gate: the same
    // read is a candidate at the base gate but not at the doubled one.
    const sAge = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'r', name: 'read' }]),
      namedResult('r', 'r'.repeat(5000)), // 2: read, 4 steps old
      step, step, step, step,
    ])
    const base = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.equal(base.length, 1, 'at the base gate the read is a candidate')
    const doubled = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [], afterStepsByName: { read: 8 } })
    assert.equal(doubled.length, 0, 'at the doubled gate the read is kept visible')
  }

  console.log('14b) T6: parseAdaptiveConfig — strict on unrecognized types...')
  {
    const { parseAdaptiveConfig } = await import('./index.js')
    const { ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('./adaptive.js')
    assert.deepEqual(parseAdaptiveConfig(true), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'true -> on, default floor')
    assert.deepEqual(parseAdaptiveConfig(undefined), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'absent -> on, default floor')
    assert.deepEqual(parseAdaptiveConfig(false), { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'false -> off')
    assert.deepEqual(parseAdaptiveConfig({ minSamples: 5 }), { enabled: true, minSamples: 5 }, 'object -> on, custom floor')
    // Unrecognized types (e.g. a YAML string "false") throw instead of silently
    // becoming { enabled: true }.
    for (const bad of ['false', 'true', 0, 1, [], null]) {
      assert.throws(() => parseAdaptiveConfig(bad), /adaptive must be true, false, or \{ minSamples \}/, `bad type ${JSON.stringify(bad)} throws`)
    }
    // A malformed minSamples still throws its specific error.
    assert.throws(() => parseAdaptiveConfig({ minSamples: 0 }), /minSamples must be a positive integer/, 'minSamples 0 throws')
  }

  console.log('15) T7: summaryHints — compaction guidance section injected after trim...')
  {
    const { parseSummaryHints } = await import('./index.js')

    // Config parsing.
    assert.equal(parseSummaryHints(true), DEFAULT_SUMMARY_HINTS, 'true -> default text')
    assert.equal(parseSummaryHints(undefined), DEFAULT_SUMMARY_HINTS, 'undefined -> default text')
    assert.equal(parseSummaryHints(false), null, 'false -> off')
    assert.equal(parseSummaryHints('  Keep X. '), 'Keep X.', 'string -> trimmed custom text')
    assert.throws(() => parseSummaryHints('   '), /non-empty string/, 'blank string rejected')
    assert.throws(() => parseSummaryHints(42), /summaryHints/, 'number rejected')

    // Section injection: appended once, idempotent on repeat, replaces an
    // earlier instance of the same section.
    const assembly = { sections: [{ name: 'persona', text: 'You are helpful.' }], contexts: [] }
    const withDefault = withSummaryHints(assembly, DEFAULT_SUMMARY_HINTS)
    assert.equal(withDefault.sections.length, 2, 'one section added')
    assert.equal(withDefault.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'guidance section is appended')
    assert.equal(withDefault.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'default text used')
    assert.equal(assembly.sections.length, 1, 'input assembly untouched (pure)')

    const again = withSummaryHints(withDefault, 'Custom guidance.')
    assert.equal(again.sections.length, 2, 're-injection replaces, not duplicates')
    assert.equal(again.sections.at(-1).text, 'Custom guidance.', 'custom text respected')

    // The section survives a prompt.trim config that cuts other sections:
    // trim first (drops persona, caps everything), THEN append the hints.
    const trimmed = trimAssembly(assembly, { dropSections: ['persona'], maxSectionChars: 10 })
    const final = withSummaryHints(trimmed, DEFAULT_SUMMARY_HINTS)
    assert.equal(final.sections.filter(s => s.name === 'persona').length, 0, 'persona dropped by trim')
    assert.equal(final.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'hints survive trim')
    assert.equal(final.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'hints not cut')
  }

  console.log('curate: resolves ids, size-gates, batch-gates, masks via recall machinery...')
  {
    const big = 'x'.repeat(5000) // 5000 chars
    const med = 'y'.repeat(3000) // 3000 chars
    const small = 'z'.repeat(500) // 500 chars (below minChars 2000)
    const session = makeLiveSession([
      { type: 'system/message' }, // seq 0
      toolResult(big), // seq 1
      step, // seq 2
      toolResult(med), // seq 3
      step, // seq 4
      toolResult(small), // seq 5
      step, // seq 6
    ])

    // Resolution: valid ids found; unknown / non-id / below-minChars skipped, no crash.
    const { found, skipped } = curateCandidates(session, ['1', '3', '5', '99', 'abc'], { minChars: 2000 })
    assert.deepEqual(found.map(c => c.seq), [1, 3], 'big + medium resolved')
    assert.deepEqual(
      skipped.map(s => s.reason),
      ['below minChars', 'no tool result at seq 99', 'not a recall id'],
      'small + unknown + non-id each skipped with a reason',
    )

    // The gate compares TOKENS to tokens (batch = batchRatio × window, tokens),
    // so candidates are sized in tokens with the same estimate index.js uses.
    // big 5000 chars -> 1250 tokens; med 3000 chars -> 750 tokens; total 2000.
    const sized = found.map(c => ({ ...c, tokens: Math.ceil(c.chars / 4) }))
    assert.deepEqual(gateCurate(sized, { batch: 1500 }).toDrop.map(c => c.seq), [1, 3], 'total over gate: all drop')
    assert.deepEqual(gateCurate(sized, { batch: 2001 }), { toDrop: [], gated: [1, 3] }, 'all under gate: no-op')
    // Per-message gate: a single big result clears the gate on its own; a
    // single small one never does.
    assert.deepEqual(gateCurate([{ seq: 1, tokens: 1250 }], { batch: 1000 }).toDrop.map(c => c.seq), [1], 'one big result drops')
    assert.deepEqual(gateCurate([{ seq: 5, tokens: 125 }], { batch: 2000 }), { toDrop: [], gated: [5] }, 'one small result gated')
    // Window-based (the review's acceptance test): with a real window the batch
    // is 10% of it in tokens. A batch below that is gated; at/above it passes.
    {
      const window = 151_552
      const batch = window * 0.1 // 15155.2 tokens
      const under = [{ seq: 1, tokens: 9_000 }, { seq: 3, tokens: 6_000 }] // 15_000 < 15_155
      assert.deepEqual(gateCurate(under, { batch }), { toDrop: [], gated: [1, 3] }, 'a batch below 10% of the window is gated')
      const at = [{ seq: 1, tokens: 9_000 }, { seq: 3, tokens: 6_200 }] // 15_200 >= 15_155
      assert.deepEqual(gateCurate(at, { batch }).toDrop.map(c => c.seq), [1, 3], 'a batch at/above 10% of the window passes')
      const solo = [{ seq: 1, tokens: 15_156 }] // single message >= batch
      assert.deepEqual(gateCurate(solo, { batch }).toDrop.map(c => c.seq), [1], 'a single message >= 10% of the window passes on its own')
    }

    // Happy path: gate passes, maskResults hides both, recall still restores.
    const { toDrop } = gateCurate(sized, { batch: 1500 })
    const result = maskResults(session, toDrop, {
      previewChars: 100,
      estimate: m => Math.ceil(textChars(m.content) / 4),
      freeze: m => m,
    })
    assert.equal(result.masked, 2)
    assert.ok(result.tokensSaved > 1500)
    // Surface now points at replacements citing the original seqs.
    const masked1 = session.eventAt(session.surface.nodes[1]).data.message.content[0].text
    assert.ok(masked1.includes(MASK_TAG) && masked1.includes('id "1"'))
    const masked3 = session.eventAt(session.surface.nodes[3]).data.message.content[0].text
    assert.ok(masked3.includes(MASK_TAG) && masked3.includes('id "3"'))
    // Recall restores the original, and a curate of an already-hidden id is skipped.
    assert.equal(recallToolOutput(session, '1').text, big)
    assert.equal(recallToolOutput(session, '3').text, med)
    const again = curateCandidates(session, ['1'], { minChars: 2000 })
    assert.equal(again.found.length, 0)
    assert.equal(again.skipped[0].reason, 'already hidden')

    // Result schema shape (what the tool returns).
    const schemaResult = { dropped: result.masked, skipped, tokensSaved: result.tokensSaved, recallIds: toDrop.map(c => String(c.seq)) }
    assert.equal(typeof schemaResult.dropped, 'number')
    assert.equal(typeof schemaResult.tokensSaved, 'number')
    assert.deepEqual(schemaResult.recallIds, ['1', '3'])
    assert.ok(schemaResult.skipped.every(s => typeof s.id === 'string' && typeof s.reason === 'string'))
  }

  console.log('curate: a stale-round id (masked, then compacted away) resolves, not "unknown"...')
  {
    const est = m => Math.ceil(textChars(m.content) / 4)
    // A big result (seq 1) is masked -> replacement R1 (seq 3). The model holds
    // the id "1" from R1's marker. Then a compaction removes R1 from the surface
    // (compactRegion replaces the span with a checkpoint user message), so the
    // id is no longer live on the surface — but its original is still in the
    // append-only log and recall_output can restore it.
    const session = makeLiveSession([
      { type: 'system/message' }, // 0
      toolResult('x'.repeat(5000)), // 1
    ])
    maskResults(session, [{ seq: 1, event: session.eventAt(1), message: session.deriveEventMessage(session.eventAt(1)) }],
      { previewChars: 100, estimate: est, freeze: m => m })
    const R1 = session.surface.nodes[1]
    assert.ok(isMasked(session.deriveEventMessage(session.eventAt(R1)).content), 'R1 is the masked replacement')
    // Simulate compactRegion over the span: replace [1..R1] with a checkpoint
    // user message (the surface node that now stands in for the range).
    const checkpointSeq = session.events.length
    session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'summary' }] } },
      { surfaceOp: { op: 'replace', startSeq: R1, endSeq: R1 }, sourceEventSeqs: [R1] })
    assert.ok(!session.surface.nodes.includes(R1), 'compaction dropped R1 from the surface')
    assert.equal(session.surface.nodes.includes(checkpointSeq), true)

    // The id "1" is a VALID recall id (its original is in the log) but no longer
    // on the surface: curate must NOT report it as unknown — it skips with the
    // compacted reason, and recall_output still restores it.
    const stale = curateCandidates(session, ['1'], { minChars: 2000 })
    assert.equal(stale.found.length, 0, 'nothing left on the surface to drop')
    assert.equal(stale.skipped.length, 1)
    assert.match(stale.skipped[0].reason, /not on the surface anymore \(compacted\)/, 'compacted, not unknown')
    assert.doesNotMatch(stale.skipped[0].reason, /no tool result at seq/, 'not reported as unknown')
    assert.equal(recallToolOutput(session, '1').found, true, 'recall_output still restores it')

    // A truly-gone id (no tool result at that seq anywhere in the log) is still
    // reported as unknown.
    const gone = curateCandidates(session, ['999'], { minChars: 2000 })
    assert.equal(gone.found.length, 0)
    assert.match(gone.skipped[0].reason, /no tool result at seq 999/, 'truly-gone id reported unknown')

    // resolveRecallId: transitive — true for a masked id whose replacement is on
    // the surface (the common case), false for a seq that is not a tool result.
    const { resolveRecallId } = await import('./mask.js')
    const onSurface = makeLiveSession([
      { type: 'system/message' }, // 0
      toolResult('x'.repeat(5000)), // 1
    ])
    maskResults(onSurface, [{ seq: 1, event: onSurface.eventAt(1), message: onSurface.deriveEventMessage(onSurface.eventAt(1)) }],
      { previewChars: 100, estimate: est, freeze: m => m })
    assert.equal(resolveRecallId(onSurface, 1), true, 'masked id resolves (original in log)')
    assert.equal(resolveRecallId(onSurface, 999), false, 'non-tool-result seq does not resolve')
  }

  console.log('13b) rehydration: liveRecallIds lists masked ids, capped oldest-first; hint text...')
  {
    const mask = (session, seqs) => {
      const candidates = seqs.map(seq => {
        const e = session.eventAt(seq)
        return { seq, event: e, message: session.deriveEventMessage(e) }
      })
      return maskResults(session, candidates, {
        previewChars: 100,
        estimate: m => Math.ceil(textChars(m.content) / 4),
        freeze: m => m,
      })
    }

    // Two masked results -> both ids, oldest first.
    const two = makeLiveSession([
      { type: 'system/message' }, // 0
      toolResult('x'.repeat(5000)), // 1
      step, // 2
      toolResult('y'.repeat(3000)), // 3
      step, // 4
    ])
    mask(two, [1, 3])
    assert.deepEqual(liveRecallIds(two), ['1', '3'], 'masked ids, oldest first')

    // Twelve masked results -> capped at 10, oldest first.
    const specs = [{ type: 'system/message' }]
    for (let i = 0; i < 12; i += 1) {
      specs.push(toolResult('x'.repeat(5000)), step)
    }
    const twelve = makeLiveSession(specs)
    const resultSeqs = []
    twelve.surface.nodes.forEach(n => { if (twelve.eventAt(n).type === 'tool/result') resultSeqs.push(n) })
    mask(twelve, resultSeqs)
    const ids = liveRecallIds(twelve)
    assert.equal(ids.length, 10, 'capped at 10')
    assert.deepEqual(ids, ['1', '3', '5', '7', '9', '11', '13', '15', '17', '19'], 'oldest 10 kept')

    // Nothing masked -> empty, and the hint says so; ids present -> lists them.
    const none = makeLiveSession([{ type: 'system/message' }, toolResult('x'.repeat(5000)), step])
    assert.deepEqual(liveRecallIds(none), [], 'nothing masked yet')
    assert.match(rehydrationHint(['1', '3']), /Recall ids still available via recall_output/, 'hint names recall_output')
    assert.match(rehydrationHint(['1', '3']), /1, 3/, 'hint lists the ids')
    assert.match(rehydrationHint([]), /Nothing masked yet/, 'clean text when empty')
    assert.match(rehydrationHint(undefined), /Nothing masked yet/, 'clean text when undefined')
  }

  console.log('curate: per-call id cap splits overflow out...')
  {
    const ids = Array.from({ length: CURATE_MAX_IDS + 5 }, (_, i) => String(i + 1))
    const { ids: kept, overflow } = splitCurateIds(ids)
    assert.equal(kept.length, CURATE_MAX_IDS, 'first CURATE_MAX_IDS kept')
    assert.deepEqual(kept, ids.slice(0, CURATE_MAX_IDS))
    assert.equal(overflow.length, 5, '5 overflow')
    assert.deepEqual(overflow, ids.slice(CURATE_MAX_IDS))
    // At the limit: nothing overflows.
    assert.deepEqual(splitCurateIds(ids.slice(0, CURATE_MAX_IDS)), { ids: ids.slice(0, CURATE_MAX_IDS), overflow: [] })
    // Fewer than the limit, empty, and non-array all pass through untouched.
    assert.deepEqual(splitCurateIds(['1', '2']), { ids: ['1', '2'], overflow: [] })
    assert.deepEqual(splitCurateIds([]), { ids: [], overflow: [] })
    assert.deepEqual(splitCurateIds(undefined), { ids: [], overflow: [] })
  }

  console.log('curate: recall log is bounded and evicts oldest-first (LRU)...')
  {
    const mk = (n) => {
      const log = new Map()
      for (let i = 1; i <= n; i += 1) log.set(i, { name: 'read', count: 0, masked: true })
      return log
    }
    // Under the cap: nothing evicted.
    assert.equal(pruneRecallLog(mk(5), 10), 0, 'under cap: no eviction')
    // Over the cap: evicts the oldest (front of the map) down to the cap.
    const log = mk(10)
    assert.equal(pruneRecallLog(log, 4), 6, 'evicts down to the cap')
    assert.equal(log.size, 4)
    assert.ok([...log.keys()].every(k => k >= 7), 'keeps the newest (5,6,7,8,9,10 -> 7,8,9,10)')
    assert.deepEqual([...log.keys()], [7, 8, 9, 10], 'oldest evicted first')
    // Default cap is the exported constant.
    const big = mk(RECALL_LOG_MAX_ENTRIES + 10)
    assert.equal(pruneRecallLog(big), 10, 'default cap evicts the excess')
    assert.equal(big.size, RECALL_LOG_MAX_ENTRIES)
    // LRU: re-inserting an id makes it the freshest, so it survives a prune that
    // would otherwise evict it.
    const lru = mk(4)
    lru.delete(1); lru.set(1, { name: 'read', count: 1, masked: true }) // "read back" id 1
    pruneRecallLog(lru, 2)
    assert.ok(lru.has(1), 'recently-read-back id survives eviction')
    assert.equal(lru.size, 2)
  }

  console.log('bash: $TMPDIR full-output dir is reaped by age...')
  {
    const dir = mkdtempSync(join(tmpdir(), 'sc-reap-test-'))
    const fresh = join(dir, 'fresh.txt')
    const stale = join(dir, 'stale.txt')
    const other = join(dir, 'other.txt')
    writeFileSync(fresh, 'fresh')
    writeFileSync(stale, 'stale')
    // A newer file in the same dir must be left alone.
    writeFileSync(other, 'x')
    const now = Date.now()
    // Age the stale file past the max, keep the others current.
    utimesSync(stale, new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000), new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000))
    utimesSync(fresh, new Date(now - 1000), new Date(now - 1000))
    utimesSync(other, new Date(now - 1000), new Date(now - 1000))
    const removed = reapFullOutputDir(dir, { now })
    assert.equal(removed, 1, 'only the stale file removed')
    assert.ok(!existsSync(stale), 'stale file gone')
    assert.ok(existsSync(fresh), 'fresh file kept')
    assert.ok(existsSync(other), 'newer file kept')
    // Reaping again is a no-op (nothing left to remove).
    assert.equal(reapFullOutputDir(dir, { now }), 0)
    rmSync(dir, { recursive: true, force: true })
  }

  console.log('bash: cap hook decision transform never throws, caps when it should...')
  {
    const opts = { maxChars: 100, mode: 'head-tail' }
    const big = 'x'.repeat(500)
    const accept = { kind: 'accept', content: [{ type: 'text', text: big }] }
    const exec = { name: 'bash', callId: 'c1' }
    const result = { isError: false, content: [{ type: 'text', text: big }] }
    // A big accepted bash result is capped (marker present, shorter).
    const capped = capBashDecision(exec, result, { ...accept }, opts)
    assert.notEqual(capped, accept, 'a big result is transformed')
    assert.match(capped.content[0].text, /cut \d+ chars/, 'capped text carries the cut marker')
    assert.ok(capped.content[0].text.length < big.length, 'shorter than the original')
    // Malformed content (undefined / non-array) returns the decision untouched,
    // never throwing — this is the whole point of the guard.
    const noContent = { kind: 'accept' }
    assert.equal(capBashDecision(exec, {}, noContent, opts), noContent, 'undefined content: untouched, no throw')
    const strContent = { kind: 'accept', content: 'not an array' }
    assert.equal(capBashDecision(exec, { content: 'not an array' }, strContent, opts), strContent, 'non-array content: untouched, no throw')
    // Not a bash tool, not an accept, or an error result: untouched.
    const other = { kind: 'accept', content: [{ type: 'text', text: big }] }
    assert.equal(capBashDecision({ name: 'read', callId: 'c2' }, result, other, opts), other, 'non-bash tool: untouched')
    const notAccept = { kind: 'reject', content: [{ type: 'text', text: big }] }
    assert.equal(capBashDecision(exec, result, notAccept, opts), notAccept, 'non-accept decision: untouched')
    const errResult = { isError: true, content: [{ type: 'text', text: big }] }
    const errAccept = { kind: 'accept', content: [{ type: 'text', text: big }] }
    assert.equal(capBashDecision(exec, errResult, errAccept, opts), errAccept, 'error result: untouched')
    // Small text under the cap: untouched.
    const small = { kind: 'accept', content: [{ type: 'text', text: 'tiny' }] }
    assert.equal(capBashDecision(exec, { content: [{ type: 'text', text: 'tiny' }] }, small, opts), small, 'small result: untouched')
  }

  console.log('reads: range parse and line-boundary cap...')
  {
    const text = Array.from({ length: 100 }, (_, i) => `${i + 1}: ${'a'.repeat(50)}`).join('\n')
      + '\n\n(End of file - total 100 lines)'
    assert.deepEqual(readRange(text), { first: 1, last: 100 })
    const capped = capReadText(text, 1000)
    assert.ok(capped.length < 1200)
    const range = readRange(capped)
    assert.equal(range.first, 1)
    assert.ok(capped.endsWith(`Use offset=${range.last + 1} to continue.)`))
    assert.ok(!capped.includes('End of file'), 'stale dsh footer dropped')
    assert.equal(capReadText(text, 100_000), undefined, 'fits: untouched')
  }

  console.log('reads: outdated copies found, newest kept...')
  {
    const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}: ${'b'.repeat(40)}`).join('\n')
    const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
    const assistant = (...calls) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: calls } } })
    const result = (id, text) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } } })
    const session = makeLiveSession([
      { type: 'system/message' },
      assistant(call('c1', 'read', { file_path: 'a.js' })), result('c1', lines(1, 50)), // seq 1,2: covered by c3
      assistant(call('c2', 'read', { file_path: 'b.js' })), result('c2', lines(1, 50)), // seq 3,4: rewritten by c4
      assistant(call('c3', 'read', { file_path: 'a.js' })), result('c3', lines(1, 80)), // seq 5,6: newest a.js
      assistant(call('c4', 'write', { file_path: 'b.js', content: 'x' })), result('c4', 'Updated file'),
      assistant(call('c5', 'read', { file_path: 'a.js', offset: 60 })), result('c5', lines(60, 80)), // partial: keeps c3
    ])
    const found = supersededReads(session, { minChars: 100, isMasked })
    assert.deepEqual(found.map(f => [f.seq, f.reason]), [[2, 'reread'], [4, 'rewritten']])

    maskResults(session, found, { previewChars: 300, estimate: m => JSON.stringify(m).length, freeze: m => m })
    const hidden = session.eventAt(session.surface.nodes[2]).data.message.content[0].text
    assert.ok(hidden.startsWith('[smart-compaction: old read of a.js lines 1-50 hidden'))
    assert.ok(isMasked([{ type: 'text', text: hidden }]))
    assert.deepEqual(supersededReads(session, { minChars: 100, isMasked }), [], 'not hidden twice')
    assert.equal(recallToolOutput(session, session.surface.nodes[2]).text, lines(1, 50))
  }

  console.log('prompt-trim: drop, replace, cut with a visible note...')
  {
    const assembly = {
      sections: [{ name: 'persona', text: 'p' }, { name: 'tool-bash', text: 'x'.repeat(500) }, { name: 'plan', text: 'q' }],
      contexts: [{ name: 'agents-md', text: 'y'.repeat(1000) }],
      variables: {},
    }
    const out = trimAssembly(assembly, { dropSections: ['plan'], sections: { persona: 'P' }, maxContextChars: 100 })
    assert.deepEqual(out.sections.map(s => s.name), ['persona', 'tool-bash'])
    assert.equal(out.sections[0].text, 'P')
    assert.equal(out.sections[1].text.length, 500, 'no section cap set')
    assert.ok(out.contexts[0].text.includes('900 more characters not shown'))
    assert.equal(assembly.sections.length, 3, 'input untouched')
    assert.deepEqual(trimAssembly(assembly, {}).sections, assembly.sections, 'default: nothing cut')
  }

  // compactRange: never writes to the session before compacting (PR #1).
  // A message appended mid-tool-call breaks tool_calls -> tool pairing.
  {
    const appended = []
    const agent = { session: { append: (...args) => { appended.push(args); return {} } } }
    const calls = []
    const compaction = {
      compactRegion: async (start, end, a, signal) => {
        calls.push({ start, end, a, signal })
        return { shadowedSeqs: [3, 4, 5], shadowedTokenCount: 1200 }
      },
    }
    const signal = new AbortController().signal
    const out = await compactRange(compaction, agent, { start: 3, end: 6 }, signal)
    assert.deepEqual(appended, [], 'nothing appended to the session')
    assert.deepEqual(calls, [{ start: 3, end: 6, a: agent, signal }])
    assert.deepEqual(out, { compacted: true, shadowedCount: 3, shadowedTokenCount: 1200 })
    console.log('ok compactRange appends nothing mid-tool-call')
  }

  {
    const q = { provider: 'llamacpp', model: 'q' }
    const chats = [
      { id: 'me', busy: true, ...q, usedTokens: 90000 },
      { id: 'sub', busy: true, ...q, usedTokens: 30000 },
      { id: 'idle', busy: false, ...q, usedTokens: 50000 },
      { id: 'other-model', busy: true, provider: 'llamacpp', model: 'r', usedTokens: 40000 },
    ]
    assert.deepEqual(sharedWindow(151552, 'me', chats, q), { contextWindow: 121552, pool: 151552, othersTokens: 30000, others: 1, fairShare: 75776 },
      'only OTHER running chats on the same model count')
    assert.equal(sharedWindow(151552, 'me', chats, q, 16384).contextWindow, 151552 - 46384, 'others charged their reply reserve too')
    // Fairness: a late, small subagent is never squeezed below an even share...
    const big = [{ id: 'main', busy: true, ...q, usedTokens: 140000 }, { id: 'sub', busy: true, ...q, usedTokens: 5000 }]
    assert.equal(sharedWindow(151552, 'sub', big, q, 16384).contextWindow, 75776, 'sub keeps its even share')
    // ...the big chat sees less room instead and has to compact.
    assert.equal(sharedWindow(151552, 'main', big, q, 16384).contextWindow, 151552 - 21384, 'main charged sub used + reserve')
    // Everyone big -> everyone converges on pool / n.
    const three = ['a', 'b', 'c'].map(id => ({ id, busy: true, ...q, usedTokens: 90000 }))
    assert.equal(sharedWindow(150000, 'a', three, q, 16384).contextWindow, 50000)
    assert.ok(sharedWindow(100, 'me', [{ id: 'x', busy: true, ...q, usedTokens: 5000 }], q).contextWindow >= 50, 'floor = even share')
    assert.deepEqual(withWindow({ available: true, usedTokens: 50, contextWindow: 200, percentUsed: 25 }, 100),
      { available: true, usedTokens: 50, contextWindow: 100, percentUsed: 50 })
    const u = { available: true, usedTokens: 50, contextWindow: 200, percentUsed: 25 }
    assert.equal(withWindow(u, undefined), u, 'no shared pool -> unchanged')
  }
  assert.deepEqual(poolPressure(151552, [{ usedTokens: 140000 }, { usedTokens: 5000 }], 16384), { tight: true, freeTokens: 6552 }, 'no room for 2 replies')
  assert.deepEqual(poolPressure(151552, [{ usedTokens: 60000 }, { usedTokens: 5000 }], 16384), { tight: false, freeTokens: 86552 })
  console.log('shared-pool: per-chat share of one KV pool...')

  console.log('\nall passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

// bash cap: head + tail kept, middle cut, pointer to saved file
{
  const { BASH_ERROR_TAIL_LINES, BASH_ERROR_LINE_PATTERN, capBashText } = await import('./reads.js')
  const text = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') + '\nERROR: boom exit 1'
  const out = capBashText(text, 4000, '/tmp/x.txt')
  assert.ok(out.length < 4300, `capped size ${out.length}`)
  assert.ok(out.startsWith('line 0\n'), 'head kept')
  assert.ok(out.endsWith('ERROR: boom exit 1'), 'tail (error) kept')
  // T8: explicit full-log override — marker names the path and how to page it.
  assert.match(out, /Full output \(\d+ chars\) saved to \/tmp\/x\.txt/)
  assert.match(out, /use the read or grep tool on that path \(not bash/)
  assert.equal(capBashText('short', 4000), undefined, 'fits: untouched')

  // T8 errors mode: a mostly-noise log with error lines in the MIDDLE (far from
  // the tail). Errors-only is much smaller than head-tail, so it is chosen;
  // error lines + last N kept, everything else dropped.
  const top = Array.from({ length: 1500 }, (_, i) => `info line ${i}`).join('\n')
  const bottom = Array.from({ length: 1500 }, (_, i) => `info line ${1500 + i}`).join('\n')
  const errLog = `${top}\nFATAL: crash at step 3\nTraceback (most recent call last):\n  File x\n${bottom}\nline tail1\nline tail2`
  const errOut = capBashText(errLog, 4000, '/tmp/e.txt', { mode: 'errors' })
  assert.ok(errOut.length < 4000, `errors-only is small (${errOut.length})`)
  assert.ok(errOut.includes('FATAL: crash at step 3'), 'middle error line kept')
  assert.ok(errOut.includes('Traceback (most recent call last):'), 'traceback line kept')
  assert.ok(errOut.includes('line tail2'), 'last-N tail kept')
  assert.ok(!errOut.includes('info line 10'), 'head noise dropped')
  assert.ok(!errOut.includes('info line 2000'), 'middle noise dropped')
  assert.match(errOut, /kept \d+ of \d+ lines/, 'errors marker explains what was kept')

  // T8 errors mode fallback: a log that is almost entirely errors — errors-only
  // would be (nearly) the whole thing, bigger than head-tail, so fall back.
  const allErr = Array.from({ length: 3000 }, (_, i) => `ERROR thing ${i}`).join('\n')
  const fb = capBashText(allErr, 4000, '/tmp/f.txt', { mode: 'errors' })
  assert.ok(fb.length < 4300, `fell back to head-tail (${fb.length})`)
  assert.match(fb, /cut \d+ chars from the middle/, 'head-tail marker when falling back')

  // T8: custom patterns override the default error-line match. The middle
  // error line is no longer matched (and is not in the tail), so it is dropped.
  const custom = capBashText(errLog, 4000, '/tmp/c.txt', { mode: 'errors', patterns: /WATERMARK/i })
  assert.ok(custom !== undefined)
  assert.ok(!custom.includes('FATAL: crash at step 3'), 'unmatched middle line dropped under custom pattern')
  assert.ok(custom.includes('line tail2'), 'tail still kept under custom pattern')

  // Default pattern is case-insensitive and exported for reuse.
  assert.equal(BASH_ERROR_LINE_PATTERN.test('a fatal blow'), true, 'default matches fatal')
  assert.equal(BASH_ERROR_LINE_PATTERN.test('all good'), false, 'default skips clean lines')
  assert.equal(BASH_ERROR_TAIL_LINES, 50, 'default tail line count')
  console.log('bash cap ok (head-tail + errors)')
}

{
  const o = { threshold: 0.8, within: 0.15, step: 0.05 }
  const st = { level: -1 }
  assert.equal(nextNudge(st, 60, o), undefined, 'below band: silent')
  assert.match(nextNudge(st, 66, o), /66%.*compact_now/, 'enters band: nudge')
  assert.equal(nextNudge(st, 68, o), undefined, 'same band: silent')
  assert.match(nextNudge(st, 71, o), /71%/, 'next step: nudge')
  assert.match(nextNudge(st, 82, o), /past the 80%/, 'past threshold says so')
  assert.equal(nextNudge(st, 30, o), undefined, 'after compaction: silent')
  assert.match(nextNudge(st, 66, o), /66%/, 're-armed after compaction')
  const b = { level: -1 }
  assert.equal(nextNudge(b, 70, o, false), undefined, 'mid-task below threshold: silent')
  assert.match(nextNudge(b, 70, o, true), /70%/, 'job boundary below threshold: nudge')
  assert.match(nextNudge(b, 81, o, false), /81%/, 'past threshold nudges anywhere')
  assert.deepEqual(snapshot({ a: { get: () => 1 }, b: 2, c: { x: 1 } }), { a: 1, b: 2, c: { x: 1 } }, 'snapshot resolves volatile refs')
  console.log('nudge ok')
}
