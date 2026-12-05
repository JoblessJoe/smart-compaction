/**
 * dsh plugin: registers a `compact_now` tool on `ctx.tools` so the model can
 * voluntarily trigger compaction at a point it judges safe, instead of only
 * ever being interrupted by dsh's automatic token-threshold trigger. Also
 * registers `context_status`, so the model can check real, current token
 * usage against its actual context window on demand instead of guessing
 * whether "the conversation feels long" — see context-status.js.
 *
 * Calls `ctx.compaction.compactRegion()` directly — NOT `compactNow()` (what
 * the human `/compact` command uses). `compactRegion` doesn't require an
 * idle agent, which matters because a tool's `execute()` always runs during
 * an open turn; `compactNow()` would throw `busy` on every real call here.
 * See HANDOFF.md for the full research trail.
 *
 * @module dsh-compact-now
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { compactRange } from './compact.js'
import { summarizeContextUsage } from './context-status.js'
import { selectCompactableRange } from './select-range.js'
import { completedCount, DEFAULT_SAFE_POINT_RATIO, HARD_BACKSTOP_RATIO, finishedStep, overSafePointRatio } from './safe-point.js'
import { corePolicy, headroomCappedTrigger } from './headroom.js'
import { DEFAULT_SUMMARY_MAX_TOKENS, tunedConfig } from './engine-tune.js'
import { biggestVisible, curateCandidates, gateCurate, isMasked, liveRecallIds, MASK_DEFAULTS, maskResults, staleToolResults, textChars } from './mask.js'
import { capBashText, supersededReads, toolCallsById, toolNameForCalls } from './reads.js'
import { ADAPTIVE_DEFAULT_MIN_SAMPLES, adaptiveMasking } from './adaptive.js'
import { DEFAULT_SUMMARY_HINTS, describeAssembly, trimAssembly, withSummaryHints } from './prompt-trim.js'
import { parseSeq, recallToolOutput } from './recall.js'
import { NUDGE_DEFAULTS, nextNudge } from './nudge.js'
import { poolPressure, SHARED_BACKSTOP_RATIO, sharedWindow, withWindow } from './shared-pool.js'

export const name = 'tool-compact-now'
// `compaction` deliberately NOT in `inject`: that would make this plugin's
// boot depend on the service existing, and not every profile bundle ships a
// compaction backend (e.g. dsh-web-app doesn't) — a hard inject broke boot
// on any profile that lacks one. Looked up via `ctx.get()` at call time
// instead, same as core's own optional-sibling-service pattern
// (compaction-basic's own `toolResultPruner` lookup).
export const inject = ['tools']

/**
 * Settings, as the Plugins page sees them. Every key is optional: a missing
 * key means "use the default", and `false` (where allowed) means "off". Extra
 * keys (`prompt`, …) stay legal so hand-edited profiles keep working.
 */
const off = schema => z.union([z.const(false), schema])
// Every field is `.volatile()`: dsh builds settings forms from live fields only.
export const Config = z.object({
  hardRatio: off(z.number().min(0.5).max(0.98)).volatile()
    .description('Compact at ANY step past this share of the window, even mid-task. Default 0.85; false = off.'),
  safePointRatio: off(z.number().min(0.2).max(0.95)).volatile()
    .description('Compact on its own once usage passes this share of the window and a job just finished. Default 0.8; false = never.'),
  nudge: off(z.object({
    threshold: z.number().min(0.2).max(0.95),
    within: z.number().min(0.02).max(0.5),
    step: z.number().min(0.01).max(0.25),
  })).volatile().description('Reminders to the agent near the threshold. false = off.'),
  mask: off(z.object({
    afterSteps: z.natural().min(1),
    minChars: z.natural().min(100),
    previewChars: z.natural().min(0),
    batchRatio: z.number().min(0.01).max(0.5),
    dedupeReads: z.boolean(),
    neverMask: z.array(z.string()).default([...MASK_DEFAULTS.neverMask]),
  })).volatile().description('Hide old, big tool output (recallable). false = never.'),
  bashMaxChars: off(z.natural().min(500)).volatile().description('Cut one bash result longer than this. Default 4000; false = no cap.'),
  bashCap: z.union([z.const('head-tail'), z.const('errors')]).volatile().description('How a long bash result is cut.'),
  bashCapPatterns: z.string().volatile().description('Regex for error lines when bashCap is "errors".'),
  maxOutputTokens: off(z.natural().min(1024)).volatile().description('Reply reserve per request. Default 16384; false = leave as is.'),
  summaryMaxTokens: off(z.natural().min(1024)).volatile().description('Compaction headroom and summary cap. Default 16384; false = leave the engine alone.'),
  adaptive: z.union([z.boolean(), z.object({ minSamples: z.natural().min(1) })]).volatile().description('Learn from recall_output which output is safe to hide sooner.'),
  summaryHints: z.union([z.boolean(), z.string()]).volatile().description('Add a short hint telling the summarizer what to keep. false = off.'),
})

/** Plain values of a config whose live fields are `Volatile` references (`.get()`); plain configs pass through. */
export function snapshot(config) {
  // Schema keys too: a live field that was unset at load may not be an own key yet.
  const keys = new Set([...Object.keys(Config.dict ?? {}), ...Object.keys(config ?? {})])
  const out = {}
  for (const k of keys) {
    const v = config?.[k]
    const value = typeof v?.get === 'function' ? v.get() : v
    if (value !== undefined) out[k] = value
  }
  return out
}

const DESCRIPTION =
  'Compact older conversation history, only when your current job is finished (e.g. a todo '
  + 'item just completed, nothing in progress) AND usage is high: roughly 65% of the window or '
  + 'more, or a reminder told you to. Do NOT call it at low or moderate usage — context is '
  + 'useful, and a summary loses detail you may still need (goals, exact paths, rules). '
  + 'Never mid-edit or with unfinished work. Exception: if the very next step is huge (a big '
  + 'file read, a subagent dispatch) and clearly will not fit in the room left, compact first. '
  + 'Call context_status first if unsure. It no-ops if there is not enough history to compact.'

/**
 * Compact the largest safe span of `agent`'s history. Shared by the
 * `compact_now` tool and the automatic safe-point trigger.
 * @returns {Promise<{ compacted: false } | { compacted: true, shadowedCount: number, shadowedTokenCount: number }>}
 */
async function compactAgent(ctx, compaction, agent, signal, window) {
  const session = agent.session
  const range = selectCompactableRange(session, toolPairingBalancedBefore, retainFor(ctx, compaction, session, window))
  if (range === null) return { compacted: false }
  return compactRange(compaction, agent, range, signal)
}

/**
 * The compaction service `agent` runs with. Simple profiles mount it on the
 * host plane next to this plugin; dsh-web-app presets mount a private one
 * inside an isolated group, reachable only through the preset registry.
 */
function compactionFor(ctx, agent) {
  return ctx.get('compaction') ?? ctx.get('agentPresets')?.serviceFor(agent, 'compaction')
}

/**
 * Verbatim tail to keep when compacting: the engine's own `retainRatio` (core
 * default 0.16) of the window, priced by the token meter, like core's own
 * selection. Empty (= keep only the last node) when anything is unknown.
 * `window` overrides the reported window (a chat's share of a shared pool).
 */
function retainFor(ctx, compaction, session, sharedWindow) {
  try {
    const meter = ctx.get('tokenMeter')
    const window = sharedWindow ?? ctx.get('sessionProjections')?.stateOf(session, 'contextPressure')?.contextWindow
    if (!meter || !window) return {}
    const ratio = typeof compaction?.config?.retainRatio === 'number' ? compaction.config.retainRatio : 0.16
    const retainTokens = typeof compaction?.config?.retainTokens === 'number'
      ? compaction.config.retainTokens
      : Math.floor(window * ratio)
    return { nodes: meter.measure(session).nodes, retainTokens }
  } catch {
    return {}
  }
}

/** Current usage for `session`, via token-meter's contextPressure projection. */
function usageOf(ctx, session) {
  const projections = ctx.get('sessionProjections')
  if (!projections) return { available: false }
  return summarizeContextUsage(projections.stateOf(session, 'contextPressure'))
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   safePointRatio?: number | false,
 *   hardRatio?: number | false,
 *   summaryMaxTokens?: number | false,
 *   mask?: false | Partial<typeof MASK_DEFAULTS>,
 *   maxOutputTokens?: number | false,
 *   bashMaxChars?: number | false,
 *   bashCap?: 'head-tail' | 'errors',
 *   bashCapPatterns?: string | RegExp,
 *   adaptive?: boolean | { minSamples?: number },
 *   summaryHints?: boolean | string,
 *   nudge?: false | { threshold?: number, within?: number, step?: number },
 *   prompt?: object,
 * }} [config]
 *   - `nudge`: reminders appended to tool results as usage nears `threshold`
 *     (default `safePointRatio`): from `threshold - within` (0.15), every `step`
 *     (0.05). The model decides; `false` turns it off.
 *   - `safePointRatio`: usage fraction (0-1) at which finishing a todo item
 *     compacts automatically; `false` turns it off. Default 0.8.
 *   - `summaryMaxTokens`: headroom and summary cap forced onto the live
 *     compaction-basic engine; `false` leaves the engine alone. Default 16384.
 *   - `mask`: batched masking of stale tool output and outdated file reads;
 *     `false` turns it off.
 *   - `maxOutputTokens`: cap on each request's reply reserve; `false` = off. Default 16384.
 *   - `bashMaxChars`: cap on one `bash`/`job_output` result (the full output is
 *     saved to a temp file either way); `false` = off. Default 4000. `read`
 *     results are no longer capped (v0.5.0).
 *   - `bashCap`: how the bash cap cuts. `"head-tail"` (default) keeps the head
 *     and tail; `"errors"` keeps error lines + the last N, falling back to
 *     head-tail when that is smaller.
 *   - `bashCapPatterns`: regex (string or RegExp) for the error lines in
 *     `bashCap: "errors"`. Default matches error|fail|fatal|exception|traceback|✘.
 *   - `adaptive`: let the mask policy learn from `recall_output` usage (never
 *     recalled -> mask sooner; recalled >=2x -> keep longer); `false` disables.
 *     `{ minSamples }` sets the per-class sample floor. Default on, minSamples 3.
 *   - `summaryHints`: inject a conditional compaction-guidance section into the
 *     system prompt to steer summaries; `false` disables; a string replaces the
 *     default text. Default on.
 *   - `prompt`: `{ report, dropSections, sections, maxSectionChars, maxContextChars }`.
 */
export function apply(ctx, config = {}) {
  // Live settings: a volatile edit remounts the body with fresh values, no dsh restart.
  // ponytail: per-chat state (shared-pool registry, adaptive stats) resets on a settings change.
  let live
  let mounted
  const mount = () => {
    const values = snapshot(config)
    const key = JSON.stringify(values)
    if (key === mounted) return // some other plugin's live field changed
    mounted = key
    live?.dispose()
    live = ctx.plugin({ name: 'smart-compaction-live', inject: ['tools'], apply: child => body(child, values) })
  }
  mount()
  ctx.on('loader/volatile-update', mount)
}

function body(ctx, config) {
  // --- 0. shared KV pool (see shared-pool.js) -----------------------------
  // Every chat and subagent in this process, by session id, and whether it is
  // running. WeakRef: a closed chat's session can still be garbage-collected.
  const chats = new Map()
  ctx.on('agent/status', ({ status, agent }, next) => {
    const id = agent?.session?.id
    if (id) {
      const fresh = !chats.has(id)
      chats.set(id, { ref: new WeakRef(agent), busy: status !== 'idle' })
      // A subagent just got dispatched: warn when the pool has no room for it.
      if (fresh && status !== 'idle' && (agent.session.header?.delegationDepth ?? 0) > 0) {
        poolShare(agent.session).then(share => {
          if (!share) return
          const running = share.chats.filter(c => c.busy && c.provider === share.target.provider && c.model === share.target.model)
          const { tight, freeTokens } = poolPressure(share.pool, running, share.reserve)
          if (tight) warn(`smart-compaction: subagent dispatched into a tight shared KV pool (${freeTokens} of ${share.pool} tokens free, ${running.length} running); the bigger chats will compact to make room`)
        }).catch(() => {})
      }
    }
    return next?.()
  })
  const liveChats = () => {
    const out = []
    for (const [id, chat] of chats) {
      const agent = chat.ref.deref()
      if (agent) out.push({ id, agent, busy: chat.busy })
      else chats.delete(id)
    }
    return out
  }
  const routeOf = session => session.requestContext?.()
  // Room each running chat keeps free on a shared pool: its reply, or a compaction summary.
  const poolReserve = Math.max(
    config.maxOutputTokens === false ? DEFAULT_MAX_OUTPUT_TOKENS : config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    config.summaryMaxTokens === false ? DEFAULT_SUMMARY_MAX_TOKENS : config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
  )

  /** This chat's share of a shared KV pool, or undefined when its model has none. */
  async function poolShare(session) {
    const target = routeOf(session)
    const pools = ctx.get('llmContextPools')
    if (!target || typeof pools?.sharedPool !== 'function') return undefined
    const pool = await pools.sharedPool(target.provider, target.model).catch(() => undefined)
    if (!pool) return undefined
    const others = liveChats().map(({ id, agent, busy }) => ({
      id, busy, ...routeOf(agent.session), usedTokens: usageOf(ctx, agent.session).usedTokens,
    }))
    return { ...sharedWindow(pool, session.id, others, target, poolReserve), reserve: poolReserve, chats: others, target }
  }

  /**
   * Everyone on this chat's pool for the meter's split view: this chat plus
   * every running chat on the same model, each with its own fair window.
   */
  function poolChats(share, selfId) {
    const sameModel = share.chats.filter(c => c.provider === share.target.provider && c.model === share.target.model)
    // The viewer always shows up, idle or not (without changing anyone's budget).
    const viewerParent = chats.get(selfId)?.ref.deref()?.session.header?.parentSession
    return sameModel.filter(c => c.busy || c.id === selfId).map(c => {
      const header = chats.get(c.id)?.ref.deref()?.session.header ?? {}
      const depth = header.delegationDepth ?? 0
      return {
        self: c.id === selfId,
        label: depth > 0 ? (header.agentPreset ?? 'subagent')
          : c.id === selfId ? 'this chat' : c.id === viewerParent ? 'main chat' : 'other chat',
        depth,
        usedTokens: c.usedTokens ?? 0,
        contextWindow: sharedWindow(share.pool, c.id, sameModel, share.target, share.reserve).contextWindow,
      }
    }).sort((a, b) => Number(b.self) - Number(a.self) || a.depth - b.depth || b.usedTokens - a.usedTokens)
  }

  // Read-only route for the composer meter (client.js): this chat's usage
  // against its real window. Only on profiles with a web server.
  ctx.inject(['webServer'], web => web.effect(() => web.webServer.register({
    kind: 'exact',
    path: '/smart-compaction/window',
    handler: async (req, res) => {
      // Same login check as dsh's own routes; no connection service = refuse.
      const rejection = ctx.get('connection')?.requestRejection?.(req) ?? (ctx.get('connection') ? undefined : 403)
      if (rejection) {
        res.writeHead(rejection)
        res.end()
        return
      }
      let body = {}
      try {
        const id = new URL(req.url || '/', 'http://localhost').searchParams.get('session')
        const agent = id ? chats.get(id)?.ref.deref() : undefined
        if (agent) {
          const share = await poolShare(agent.session)
          body = { ...withWindow(usageOf(ctx, agent.session), share?.contextWindow), ...share && { pool: share.pool, others: share.others, othersTokens: share.othersTokens, fairShare: share.fairShare, chats: poolChats(share, id), ...poolPressure(share.pool, poolChats(share, id), share.reserve) } }
        }
      } catch {
        body = {}
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    },
  })))

  ctx.tools.register(defineTool({
    name: 'compact_now',
    description: DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          compacted: { type: 'boolean', required: true },
          shadowedCount: { type: 'integer' },
          shadowedTokenCount: { type: 'integer' },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.compacted
          ? `Compacted ${value.shadowedCount} history items (~${value.shadowedTokenCount} tokens). ${rehydrationHint(value.recallIds)}`
          : 'Not enough compactable history yet.',
      }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('compact_now requires an owning agent session')
      }
      const compaction = compactionFor(ctx, exec.agent)
      if (!compaction) {
        throw new Error('compact_now: no compaction service is configured for this agent')
      }
      try {
        const result = await compactAgent(ctx, compaction, exec.agent, exec.signal)
        // T4: after a successful compaction, tell the model what it can still
        // recall — the ids of results still masked on the surface (append-only,
        // cache-safe; the summary prompt itself is owned by the engine).
        return { ...result, recallIds: result.compacted ? liveRecallIds(exec.agent.session) : [] }
      } catch (error) {
        throw new Error(`compact_now: compaction failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'context_status',
    description: CONTEXT_STATUS_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean', required: true },
          contextWindow: { type: 'integer' },
          usedTokens: { type: 'integer' },
          percentUsed: { type: 'number' },
          estimated: { type: 'boolean' },
          safePointRatio: { type: 'number' },
          poolTight: { type: 'boolean' },
          poolOthers: { type: 'integer' },
          bigOutputs: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderContextStatus(value) }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('context_status requires an owning agent session')
      }
      const session = exec.agent.session
      const share = await poolShare(session)
      const usage = withWindow(usageOf(ctx, session), share?.contextWindow)
      // Attach the plugin's own knobs so the rendered advice matches config.
      const safePointRatio = safeRatio === false ? undefined : safeRatio
      const bigOutputs = bigOutputsLine(session, mask)
      if (share === undefined) return { ...usage, safePointRatio, bigOutputs }
      const running = share.chats.filter(c => c.busy && c.provider === share.target.provider && c.model === share.target.model)
      const { tight } = poolPressure(share.pool, running, share.reserve)
      return { ...usage, safePointRatio, poolTight: tight, poolOthers: running.length, bigOutputs }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'recall_output',
    description: RECALL_DESCRIPTION,
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'The number from the hidden-output marker, e.g. "1234".',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          seq: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('recall_output requires an owning agent session')
      const result = recallToolOutput(exec.agent.session, args.id)
      // T6: the recall log is the policy's only state. Count a recall only for
      // a result we actually masked (its id is in the log); an id that was never
      // hidden has nothing for the policy to learn from.
      const seq = result.seq !== undefined ? result.seq : parseSeq(args.id)
      if (seq !== undefined && recallLog.has(seq)) {
        const entry = recallLog.get(seq)
        // Re-insert so a just-read-back id is the freshest entry and survives
        // pruneRecallLog's eviction longest (LRU).
        recallLog.delete(seq)
        recallLog.set(seq, { ...entry, count: entry.count + 1 })
      }
      return result
    },
  }))

  ctx.tools.register(defineTool({
    name: 'curate',
    description: CURATE_DESCRIPTION,
    parameters: {
      ids: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        // The per-call cap is enforced at runtime by splitCurateIds (the value
        // schema DSL does not support minItems/maxItems, so the limit lives in
        // the description, not the schema).
        description: `Recall ids to drop now — the numbers from the "[smart-compaction: … Call recall_output with id \\"N\\" …]" markers already visible in context (at most ${CURATE_MAX_IDS} per call; extras are reported back, not dropped silently).`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dropped: { type: 'integer', required: true },
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          tokensSaved: { type: 'integer', required: true },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderCurate(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('curate requires an owning agent session')
      return curate(exec.agent, args)
    },
  }))

  const safeRatio = config.safePointRatio ?? DEFAULT_SAFE_POINT_RATIO
  if (safeRatio !== false && (typeof safeRatio !== 'number' || !(safeRatio > 0 && safeRatio < 1))) {
    throw new Error(`smart-compaction: safePointRatio must be a number between 0 and 1, or false (got ${safeRatio})`)
  }
  // Hard backstop: past this share, compact at ANY step (no safe point needed), so a chat never fills up.
  const hardRatio = config.hardRatio ?? HARD_BACKSTOP_RATIO
  if (hardRatio !== false && (typeof hardRatio !== 'number' || !(hardRatio > 0 && hardRatio < 1))) {
    throw new Error(`smart-compaction: hardRatio must be a number between 0 and 1, or false (got ${hardRatio})`)
  }
  const summaryMaxTokens = config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS
  if (summaryMaxTokens !== false && !(Number.isInteger(summaryMaxTokens) && summaryMaxTokens > 0)) {
    throw new Error(`smart-compaction: summaryMaxTokens must be a positive integer, or false (got ${summaryMaxTokens})`)
  }
  const mask = config.mask === false ? false : { ...MASK_DEFAULTS, ...(config.mask ?? {}) }
  const adaptive = parseAdaptiveConfig(config.adaptive)
  // T6: in-memory recall log, one entry per masked id (seq -> { name, count,
  // masked }). The only state the adaptive policy uses; a process restart resets
  // it, which is intended (the policy simply re-learns from scratch).
  const recallLog = new Map()
  const maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  if (maxOutputTokens !== false && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0)) {
    throw new Error(`smart-compaction: maxOutputTokens must be a positive integer, or false (got ${maxOutputTokens})`)
  }
  // v0.5.0: the delivery-time cap now applies to bash/job_output only (`read`
  // results are left to dsh's own 51,200 cap); hence the renamed key.
  const bashMaxChars = config.bashMaxChars ?? DEFAULT_BASH_MAX_CHARS
  if (bashMaxChars !== false && !(Number.isInteger(bashMaxChars) && bashMaxChars >= 1000)) {
    throw new Error(`smart-compaction: bashMaxChars must be an integer >= 1000, or false (got ${bashMaxChars})`)
  }
  // T8: bash cap mode. "head-tail" (default) keeps head + tail; "errors" keeps
  // error lines + the last N (falling back to head-tail when that is smaller).
  const bashCap = config.bashCap ?? 'head-tail'
  if (bashCap !== 'head-tail' && bashCap !== 'errors') {
    throw new Error(`smart-compaction: bashCap must be "head-tail" or "errors" (got ${bashCap})`)
  }
  let bashCapPatterns
  if (config.bashCapPatterns !== undefined) {
    if (config.bashCapPatterns instanceof RegExp) bashCapPatterns = config.bashCapPatterns
    else if (typeof config.bashCapPatterns === 'string') bashCapPatterns = new RegExp(config.bashCapPatterns, 'i')
    else throw new Error(`smart-compaction: bashCapPatterns must be a string or RegExp (got ${typeof config.bashCapPatterns})`)
  }
  const prompt = { report: true, ...(config.prompt ?? {}) }
  // T7: steer the compaction summary by injecting a conditional guidance
  // section into the system prompt. Default on; `false` disables; a string
  // replaces the default text.
  const summaryHints = parseSummaryHints(config.summaryHints)
  const warn = msg => (ctx.logger?.warn ?? console.warn).call(ctx.logger ?? console, msg)
  const info = msg => (ctx.logger?.info ?? console.log).call(ctx.logger ?? console, msg)

  // --- 1. engine tune (see engine-tune.js) --------------------------------
  // compaction-basic's 65,536-token headroom pulls its trigger down to ~33-45%
  // on 128k-class local models. Shrink it (and the summary cap) on the live
  // preset engine before its own pre-step check runs.
  function tuneEngine(compaction) {
    if (summaryMaxTokens === false || !compaction) return
    const next = tunedConfig(compaction.config, summaryMaxTokens)
    if (next === undefined) return
    compaction.config = next
    info(`smart-compaction: compaction headroom and summary cap set to ${summaryMaxTokens} tokens`)
  }

  // --- 2. diagnosis (see headroom.js): only fires when the tune is off ----
  const warnedHeadroom = new WeakMap()
  function diagnose(compaction, agent, contextWindow) {
    const seen = warnedHeadroom.get(compaction) ?? new Set()
    if (seen.has(contextWindow)) return
    seen.add(contextWindow)
    warnedHeadroom.set(compaction, seen)
    const policy = corePolicy(compaction.config, agent.session.requestHeader?.()?.config)
    const capped = policy && headroomCappedTrigger(contextWindow, policy)
    if (!capped) return
    warn(`smart-compaction: compaction-basic will auto-compact at <=${capped.triggerPercent}% `
      + `(~${capped.triggerTokens} tokens) of this model's ${contextWindow}-token window, not `
      + `${policy.thresholdRatio * 100}%: its headroomTokens (${policy.headroomTokens}) is sized for `
      + `large hosted windows. Set headroomTokens: ${capped.suggestedHeadroom} on the preset's `
      + 'compaction-basic row, or leave smart-compaction\'s summaryMaxTokens on.')
  }

  // --- 3. batched masking of stale tool output (see mask.js) -------------
  /**
   * Mask stale tool output. With `force`, mask whatever is stale; otherwise
   * only once it adds up to `batchRatio` of the window, so the prompt cache
   * is invalidated rarely.
   */
  function maskStale(agent, contextWindow, force) {
    if (mask === false) return { masked: 0, tokensSaved: 0 }
    const meter = ctx.get('tokenMeter')
    if (typeof meter?.estimateMessage !== 'function') return { masked: 0, tokensSaved: 0 }
    const session = agent.session
    // T6: fold the recall log into the fixed heuristic before scanning.
    const adaptiveParams = adaptive.enabled
      ? adaptiveMasking(recallLogEntries(recallLog), { minSamples: adaptive.minSamples })
      : { afterStepsMultiplier: {}, weightBonus: {} }
    const staleOptions = {
      ...mask,
      weightBonus: adaptiveParams.weightBonus,
      afterStepsByName: afterStepsByNameFor(mask.afterSteps, adaptiveParams.afterStepsMultiplier),
    }
    const stale = staleToolResults(session, staleOptions)
    const outdated = mask.dedupeReads === false
      ? []
      : supersededReads(session, { minChars: mask.dedupeMinChars, isMasked })
    // An outdated read gets the clearer "outdated" marker even if it is also old.
    const bySeq = new Map(stale.map(c => [c.seq, c]))
    for (const c of outdated) bySeq.set(c.seq, c)
    const candidates = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    if (candidates.length === 0) return { masked: 0, tokensSaved: 0 }
    if (!force) {
      const staleTokens = candidates.reduce((sum, c) => sum + meter.estimateMessage(c.message), 0)
      const batch = contextWindow ? contextWindow * mask.batchRatio : 8192
      if (staleTokens < batch) return { masked: 0, tokensSaved: 0 }
    }
    const result = maskResults(session, candidates, {
      previewChars: mask.previewChars,
      estimate: m => meter.estimateMessage(m),
      freeze: freezeMessage,
    })
    if (result.masked > 0) {
      // T6: remember what we just hid (name + recall count) so the policy can
      // learn from whether the model asks for it back. Stale candidates carry
      // .name, but outdated reads don't — build the call map once so the
      // fallback doesn't re-scan the surface per candidate (O(n²) → O(n)).
      const calls = toolCallsById(session)
      for (const c of candidates) {
        const name = c.name ?? toolNameForCalls(calls, c.message)
        if (name !== undefined) recallLog.set(c.seq, { name, count: 0, masked: true })
      }
      pruneRecallLog(recallLog)
      info(`smart-compaction: hid ${result.masked} old tool outputs (~${result.tokensSaved} tokens); recall_output brings them back`)
    }
    return result
  }

  /**
   * Model-callable mid-task drop (the `curate` tool). The model names the
   * recall ids it has finished with; each is gated on size (`minChars`) and
   * batch (`batchRatio` × window) so a handful of small drops can't thrash
   * the prefix cache, then hidden through the same machinery safe-point
   * masking uses. This is a deliberate cache break — only worth it when the
   * freed tokens clearly exceed the re-prefill cost.
   * @returns {{ dropped: number, skipped: { id: string, reason: string }[], tokensSaved: number, recallIds: string[] }}
   */
  function curate(agent, args) {
    if (mask === false) {
      return {
        dropped: 0,
        skipped: (Array.isArray(args?.ids) ? args.ids : []).map(id => ({ id: String(id), reason: 'masking is disabled (mask: false)' })),
        tokensSaved: 0,
        recallIds: [],
      }
    }
    const session = agent.session
    const meter = ctx.get('tokenMeter')
    const estimate = typeof meter?.estimateMessage === 'function'
      ? m => meter.estimateMessage(m)
      : m => Math.ceil(textChars(m?.content) / 4)
    // Cap the ids processed per call (see splitCurateIds): an oversized batch
    // is almost always a misread of the markers and would free a large span in
    // one cache break. The overflow is reported, not silently dropped.
    const { ids, overflow } = splitCurateIds(args?.ids)
    const skipped = overflow.map(id => ({ id: String(id), reason: `over the per-call limit of ${CURATE_MAX_IDS}; call curate again with the remaining ids` }))
    const { found, skipped: skippedFound } = curateCandidates(session, ids, { minChars: mask.minChars })
    skipped.push(...skippedFound)

    // Batch gate: only pay a cache break when what we free is worth it. The
    // gate is a TOKEN comparison (batch = batchRatio × window, in tokens), so
    // size each candidate in tokens with the same estimate maskStale uses —
    // comparing raw chars against a token threshold was ~4× too loose.
    const sized = found.map(c => ({ ...c, tokens: estimate(c.message) }))
    const contextWindow = ctx.get('sessionProjections')?.stateOf(session, 'contextPressure')?.contextWindow
    const batch = contextWindow ? contextWindow * mask.batchRatio : 8192
    const { toDrop, gated } = gateCurate(sized, { batch })
    for (const seq of gated) {
      skipped.push({ id: String(seq), reason: 'below the batch gate: not worth a cache break' })
    }

    const result = toDrop.length === 0
      ? { masked: 0, tokensSaved: 0 }
      : maskResults(session, toDrop, {
        previewChars: mask.previewChars,
        estimate,
        freeze: freezeMessage,
      })
    if (result.masked > 0) {
      info(`smart-compaction: curate hid ${result.masked} tool output(s) (~${result.tokensSaved} tokens); recall_output brings them back`)
    }
    return {
      dropped: result.masked,
      skipped,
      tokensSaved: result.tokensSaved,
      recallIds: toDrop.map(c => String(c.seq)),
    }
  }

  // --- 4. reply reserve ---------------------------------------------------
  // Every request reserves `maxTokens` for the reply, and compaction-basic
  // subtracts that same reserve from its trigger. dsh's DeepSeek adapter
  // defaults it to 256,000 — more than a local window. Cap it, never raising
  // a lower value the request or the adapter's model entry already has.
  if (maxOutputTokens !== false) {
    ctx.on('agent/request', async (payload, next) => {
      const proposed = await next()
      try {
        let cap = maxOutputTokens
        if (proposed.maxTokens === undefined) {
          const info = await ctx.get('llm')?.resolveModelInfo?.(proposed.provider, proposed.model, payload.signal)
          if (typeof info?.defaultMaxTokens === 'number') cap = Math.min(cap, info.defaultMaxTokens)
        } else {
          cap = Math.min(cap, proposed.maxTokens)
        }
        return cap === proposed.maxTokens ? proposed : { ...proposed, maxTokens: cap }
      } catch {
        return proposed
      }
    })
  }

  // --- 5. bash cap (see reads.js) -----------------------------------------
  // v0.5.0: caps bash/job_output only. `read` results are left to dsh's own
  // 51,200 cap (capReadText in reads.js is kept but dormant). The full output
  // is always saved to a temp file, so nothing is lost.
  if (bashMaxChars !== false) {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      // The cap must never break the session: capBashDecision is written not to
      // throw, and this try/catch is the backstop for anything it misses, so a
      // bad result shape passes the decision through untouched.
      try {
        return capBashDecision(exec, result, decision, {
          maxChars: bashMaxChars,
          mode: bashCap,
          ...(bashCapPatterns !== undefined ? { patterns: bashCapPatterns } : {}),
        })
      } catch {
        return decision
      }
    })
  }

  // --- 6. system prompt (see prompt-trim.js) -----------------------------
  // Nothing is cut unless configured; the size report (once per distinct
  // layout) shows which section names are worth trimming.
  const reported = new Set()
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const out = await next()
    try {
      if (prompt.report !== false) {
        const line = describeAssembly(out)
        if (!reported.has(line)) {
          reported.add(line)
          info(`smart-compaction: system prompt ${line}`)
        }
      }
      const trimmed = trimAssembly(out, prompt)
      // T7: append AFTER trimming so no prompt.trim config can cut it.
      return summaryHints ? withSummaryHints(trimmed, summaryHints) : trimmed
    } catch {
      return out
    }
  })

  // --- 7. safe-point compaction (see safe-point.js) ----------------------
  // A safe point is any clean boundary where the model is between units of
  // work: a todo item just flipped to completed (mid-turn), or an agent just
  // went idle (end of a turn — the default, so todo-less research sessions
  // still get a boundary). Past `safePointRatio` at a safe point, mask stale
  // output first; summarize only if that was not enough. History is rewritten
  // ONLY at these moments, so the KV prefix cache is invalidated at most once
  // per compaction — never mid-turn by per-step masking. Core's own trigger
  // stays the backstop.
  const lastCompleted = new WeakMap()
  const atSafePoint = new WeakSet()

  // A todo item flipping to completed marks a mid-turn safe boundary.
  if (config.safePointBoundaries?.todo !== false) {
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.agent && exec.name === 'todo_write') {
        const done = completedCount(exec.arguments)
        if (finishedStep(lastCompleted.get(exec.agent), done)) atSafePoint.add(exec.agent)
        lastCompleted.set(exec.agent, done)
      }
      return next()
    })
  }

  // An agent going idle is the universal safe boundary: it fires at the end of
  // every turn (the model just produced a full answer and is waiting), and it
  // carries the agent identity for free (the agent-loop fuses `agent` into
  // every agent-scoped event). This is the default boundary — it is what fires
  // for research/analysis sessions that never use todos (the gap that let a
  // session run to a 99.7% emergency compaction). The flag is consumed at the
  // agent's next pre-step, so compaction lands at the start of the following
  // turn, over history that is now fully stale. `agent/status` fires on every
  // transition; only the ->idle edge is a boundary.
  if (config.safePointBoundaries?.idle !== false) {
    ctx.on('agent/status', async ({ status, agent }, next) => {
      if (agent && status === 'idle') atSafePoint.add(agent)
      return next()
    })
  }

  // --- 8. nudges (see nudge.js) ------------------------------------------
  // Tell the model when it is close to the threshold; it picks the moment.
  if (config.nudge !== false) {
    const n = { ...NUDGE_DEFAULTS, threshold: safeRatio === false ? DEFAULT_SAFE_POINT_RATIO : safeRatio, ...(config.nudge ?? {}) }
    if (!(n.threshold > 0 && n.threshold < 1 && n.within > 0 && n.within < n.threshold && n.step > 0)) {
      throw new Error('smart-compaction: nudge needs 0 < threshold < 1, 0 < within < threshold, step > 0')
    }
    const nudgeState = new WeakMap()
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      try {
        if (!exec.agent || exec.name === 'compact_now' || exec.name === 'context_status') return decision
        if (decision?.kind !== 'accept' || decision.value !== undefined || result?.isError) return decision
        const content = decision.content ?? result?.content
        if (!Array.isArray(content)) return decision
        let st = nudgeState.get(exec.agent)
        if (!st) nudgeState.set(exec.agent, st = { level: -1 })
        // A finished todo item is the "job done" boundary; below the threshold only that nudges.
        let boundary = false
        if (exec.name === 'todo_write') {
          const done = completedCount(exec.arguments)
          boundary = finishedStep(st.done, done)
          st.done = done
        }
        const text = nextNudge(st, usageOf(ctx, exec.agent.session).percentUsed, n, boundary)
        return text ? { ...decision, content: [...content, { type: 'text', text }] } : decision
      } catch {
        return decision
      }
    })
  }

  // `prepend`: everything here must land before compaction-basic's own
  // pre-step pressure check, so that check sees the tuned config and the
  // masked history (same ordering trick as dsh-compaction-policy).
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (!agent || signal?.aborted) return next()
    let compaction
    let contextWindow
    try {
      compaction = compactionFor(ctx, agent)
      tuneEngine(compaction)
      contextWindow = ctx.get('sessionProjections')?.stateOf(agent.session, 'contextPressure')?.contextWindow
      if (compaction && contextWindow) diagnose(compaction, agent, contextWindow)
    } catch (error) {
      warn(`smart-compaction: pre-step housekeeping failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Safe point: compact past safeRatio. On a shared KV pool also compact at
    // ANY step past the backstop ratio of this chat's share — core's own
    // trigger only knows the whole pool and would fire far too late.
    const safe = safeRatio !== false && atSafePoint.has(agent)
    atSafePoint.delete(agent)
    if (!compaction) return next()
    try {
      const share = await poolShare(agent.session)
      const ratio = safe ? safeRatio : share ? SHARED_BACKSTOP_RATIO : hardRatio === false ? undefined : hardRatio
      if (ratio === undefined) return next()
      const window = share?.contextWindow
      // On a shared pool, the reply/summary room comes out of this chat's window too.
      const budget = share ? Math.max(1, window - share.reserve) : undefined
      const usage = () => withWindow(usageOf(ctx, agent.session), budget)
      if (!overSafePointRatio(usage(), ratio)) return next()
      // Mask only here, at the compaction moment: the summary rewrites the
      // whole range anyway, so the marginal cache cost of masking is ~0.
      maskStale(agent, window ?? contextWindow, true)
      if (!overSafePointRatio(usage(), ratio)) return next()
      if (share) info(`smart-compaction: shared KV pool ${share.pool}, ${share.others} other running chat(s) hold ~${share.othersTokens} tokens; compacting against ${budget}`)
      info(`smart-compaction: safe-point compaction (${safe ? 'safe point' : share ? 'shared-pool backstop' : 'hard backstop'}, ratio ${ratio})`)
      await compactAgent(ctx, compaction, agent, signal, budget)
    } catch (error) {
      // Never break the turn: core's own pressure trigger is still the backstop.
      warn(`smart-compaction: safe-point compaction failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  }, { prepend: true })
}

/** Reply reserve per request. Room for reasoning plus a large edit, far below 256k. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
/** Cap in characters (~1k tokens) for one `read` or `bash` result, vs dsh's own 51,200 bytes. */
const DEFAULT_BASH_MAX_CHARS = 4_000
/** How long a saved full bash output survives in $TMPDIR before it is reaped. */
export const FULL_OUTPUT_MAX_AGE_MS = 48 * 60 * 60 * 1000
/** Max recall ids a single `curate` call will process; extras are reported, not silently dropped. */
export const CURATE_MAX_IDS = 20
/** Max entries in the in-memory recall log; the oldest are evicted when it grows past this. */
export const RECALL_LOG_MAX_ENTRIES = 256

const RECALL_DESCRIPTION =
  'Get back the full original text of an older tool output that was hidden to save context. '
  + 'Hidden outputs show a short preview and a marker with an id; pass that id. Only call this '
  + 'when you actually need the hidden detail again — re-running a cheap command or re-reading '
  + 'a small file region is often better than restoring a huge output.'

const CURATE_DESCRIPTION =
  'Drop tool outputs you have just finished using, right now, to free context mid-task. Use it '
  + 'immediately after a large tool result (a long read, a big diff, verbose bash output) whose '
  + 'content you no longer need verbatim, so the freed space is available for the next step '
  + 'instead of waiting for a compaction boundary. Pass the recall ids (the numbers from the '
  + '"[smart-compaction: … Call recall_output with id \\"N\\" …]" markers) of the outputs to drop. '
  + 'Do NOT use it for results you are still working on, and do NOT use it as a substitute for '
  + 'compact_now at a task boundary — compact_now is for summarizing old history, curate is for '
  + 'hiding a specific output you are done with. Small outputs are skipped automatically: each '
  + 'drop must be large enough that freeing it is worth the one-time prompt-cache re-prefill, so '
  + 'curating a handful of tiny results is a no-op. Dropped outputs stay recallable via '
  + 'recall_output.'

const CONTEXT_STATUS_DESCRIPTION =
  'Check real, current context-window usage for this session: tokens used so far and the '
  + 'model\'s actual context-window size, whatever model this session happens to be running. '
  + 'Call this right after finishing any self-contained step — e.g. right after todo_write '
  + 'marks an item completed, never mid-edit or with unfinished work pending — instead of '
  + 'guessing whether the conversation "feels long." Use the result to judge whether what is '
  + 'left is enough for the next step specifically (a big file read, a long diff, a subagent '
  + 'dispatch), not just whether percentUsed has crossed some fixed number — a step that '
  + 'turns out larger than expected can still blow past a comfortable-looking percentage. '
  + 'Compact only when the job is done and usage is high (roughly 65%+, or past the safe '
  + 'point, or a reminder says so) — not at moderate usage; context is useful. Harmless to call anytime — read-only, never '
  + 'modifies the session.'

function renderContextStatus(value) {
  if (!value.available) {
    return 'Context usage isn\'t available on this profile (no token-meter service mounted).'
  }
  if (value.contextWindow === undefined) {
    return `~${value.usedTokens} tokens used so far this session; context-window size isn't `
      + 'known yet (no model request has completed yet).'
  }
  const note = value.estimated ? ' (estimated — no confirmed usage sample yet)' : ''
  const head = `~${value.usedTokens.toLocaleString()} / ${value.contextWindow.toLocaleString()} tokens `
    + `used (${value.percentUsed}%)${note}.`
  const action = contextStatusAction(value)
  const out = action ? `${head} ${action}` : head
  return value.bigOutputs ? `${out} ${value.bigOutputs}` : out
}

/** Names the biggest visible outputs so `curate` has ids to work with; '' when none are worth it. */
export function bigOutputsLine(session, mask) {
  if (mask === false) return undefined
  const top = biggestVisible(session, { minChars: mask.minChars, neverMask: mask.neverMask })
  if (top.length === 0) return undefined
  return `Biggest visible outputs (curate ids): ${top.map(t => `${t.id} ${t.name ?? 'tool'} ~${t.tokens.toLocaleString()} tok`).join('; ')}.`
}

/**
 * T3: turn the numbers into ONE concrete next step, so the model never has to
 * guess what the percentage means for it. Uses the plugin's own knobs
 * (`safePointRatio`) and, when there is no safe point, the shared-pool pressure
 * that the plugin already budgets against.
 * @returns a short "Next: …" sentence, or '' when nothing actionable is known.
 */
export function contextStatusAction(value) {
  const ratio = value.safePointRatio
  if (typeof ratio === 'number') {
    if (value.percentUsed >= ratio * 100) {
      return `Next: call compact_now — you are past the safe point (${value.percentUsed}% of window).`
    }
    return 'Next: you have room — finish the current step, then check again after a task boundary.'
  }
  if (value.poolTight) {
    const others = value.poolOthers && value.poolOthers > 1 ? ` (${value.poolOthers - 1} other chat${value.poolOthers - 1 > 1 ? 's' : ''} sharing the pool)` : ''
    return `Next: the shared KV pool is tight${others} — prefer curate on consumed outputs over growing context.`
  }
  return 'Next: you have room — finish the current step.'
}

/**
 * Parse the T6 `adaptive` config: `true` (default on) or `false` to disable, or
 * `{ minSamples }` to raise the class-sample floor before a class is trusted.
 * @returns {{ enabled: boolean, minSamples: number }}
 */
export function parseAdaptiveConfig(value) {
  if (value === false) return { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }
  const isPlainObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  // Absent (undefined), `true`, or a plain object are valid; anything else —
  // e.g. a YAML string "false", a number, an array — is a config error, not
  // silently "on by default" (matches the strictness of the other parsers).
  if (value !== undefined && value !== true && !isPlainObject) {
    throw new Error(`smart-compaction: adaptive must be true, false, or { minSamples } (got ${Array.isArray(value) ? 'array' : typeof value})`)
  }
  let minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES
  if (isPlainObject && value.minSamples !== undefined) {
    if (!Number.isInteger(value.minSamples) || value.minSamples < 1) {
      throw new Error(`smart-compaction: adaptive.minSamples must be a positive integer (got ${value.minSamples})`)
    }
    minSamples = value.minSamples
  }
  return { enabled: true, minSamples }
}

/** Values of the T6 recall log Map, as the array `adaptiveMasking` expects. */
function recallLogEntries(log) {
  return [...log.values()]
}

/**
 * Keep the in-memory recall log bounded. It grows every masking batch and is
 * the adaptive policy's only state; a process restart resets it (intended), so
 * evicting the oldest entries is consistent with "re-learn from scratch". Map
 * iteration order is insertion order, and recallOutput refreshes an entry's
 * recency when it is read back, so the front of the map is the longest-ago
 * masked-and-untouched ids — evict those first. Returns the count evicted.
 * @param {Map<number, { name?: string, count: number, masked?: boolean }>} log
 * @param {number} [max]
 * @returns {number} entries evicted
 */
export function pruneRecallLog(log, max = RECALL_LOG_MAX_ENTRIES) {
  if (!log || log.size <= max) return 0
  let evicted = 0
  for (const key of log.keys()) {
    if (log.size <= max) break
    log.delete(key)
    evicted += 1
  }
  return evicted
}

/**
 * Parse the T7 `summaryHints` config: `true`/`undefined` -> default text,
 * `false` -> off, a non-empty string -> custom text.
 * @returns {string | null} the guidance text to inject, or `null` to disable.
 */
export function parseSummaryHints(value) {
  if (value === false || value === undefined || value === true) {
    return value === false ? null : DEFAULT_SUMMARY_HINTS
  }
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new Error(`smart-compaction: summaryHints must be true, false, or a non-empty string (got ${typeof value})`)
}

/** Turn a per-class afterSteps multiplier into concrete per-class thresholds. */
function afterStepsByNameFor(base, multiplier) {
  const out = {}
  for (const [name, mult] of Object.entries(multiplier)) out[name] = base * mult
  return out
}

/**
 * T4: the one-line rehydration hint appended to a successful compact_now
 * result. Lists the recall ids still live so the model knows what it can get
 * back; "nothing masked yet" when there are none.
 * @param {string[]|undefined} recallIds - live recall ids (oldest first, ≤10).
 */
export function rehydrationHint(recallIds) {
  if (!Array.isArray(recallIds) || recallIds.length === 0) {
    return 'Nothing masked yet — no recall ids available.'
  }
  return `Recall ids still available via recall_output (oldest first): ${recallIds.join(', ')}.`
}

/**
 * The pure half of the bash-cap hook: decide whether `decision` (an accepted
 * bash/job_output result) should be capped, and return the capped decision or
 * the original untouched. Never throws: a missing or non-array `content` (or a
 * `capBashText` that yields nothing) just returns the decision as-is, so the
 * hook can rely on it and still wrap the call in a try/catch as a backstop.
 * @param {{ name?: string, callId?: string }} exec
 * @param {{ isError?: boolean, content?: unknown }} result
 * @param {any} decision
 * @param {{ maxChars: number, mode: string, patterns?: RegExp }} options
 * @returns {any} the (possibly capped) decision
 */
export function capBashDecision(exec, result, decision, options) {
  const isBash = exec?.name === 'bash' || exec?.name === 'job_output'
  if (!isBash || decision?.kind !== 'accept' || decision.value !== undefined) return decision
  if (result?.isError) return decision
  const content = decision.content ?? result?.content
  if (!Array.isArray(content)) return decision
  const text = content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  if (text.length <= options.maxChars) return decision
  const capped = capBashText(text, options.maxChars, saveFullOutput(exec.callId, text), {
    mode: options.mode,
    ...(options.patterns !== undefined ? { patterns: options.patterns } : {}),
  })
  if (capped === undefined) return decision
  return { ...decision, content: [{ type: 'text', text: capped }, ...content.filter(b => b?.type !== 'text')] }
}

/**
 * Split a `curate` call's id list at the per-call limit. The first
 * `CURATE_MAX_IDS` ids are the ones to process; anything beyond is returned as
 * `overflow` so the caller can report it instead of silently dropping it. A
 * non-array (or empty) input yields two empty lists.
 * @param {unknown} ids
 * @returns {{ ids: unknown[], overflow: unknown[] }}
 */
export function splitCurateIds(ids) {
  const all = Array.isArray(ids) ? ids : []
  return { ids: all.slice(0, CURATE_MAX_IDS), overflow: all.slice(CURATE_MAX_IDS) }
}

/** One-line, phone-friendly curate result. */
function renderCurate(value) {
  const ids = value.recallIds.length > 0 ? ` (recall ids: ${value.recallIds.join(', ')})` : ''
  const head = value.dropped > 0
    ? `Curated: dropped ${value.dropped} output(s), ~${value.tokensSaved.toLocaleString()} tokens freed${ids}.`
    : 'Curated: nothing dropped.'
  if (value.skipped.length === 0) return head
  const skipped = value.skipped.map(s => `${s.id}: ${s.reason}`).join('; ')
  return `${head} Skipped ${value.skipped.length}: ${skipped}.`
}

/**
 * Reap saved full bash outputs older than `maxAgeMs` from `dir`. Each
 * `saveFullOutput` reaps, so the dedicated $TMPDIR directory can't grow without
 * bound (a session that never ends would otherwise leave one file per capped
 * bash call forever). Only regular files are touched; a missing or unreadable
 * directory is a no-op. Returns the count removed; errors on individual files
 * are ignored (a stale file we can't unlink is not worth breaking a save over).
 * @param {string} dir
 * @param {{ maxAgeMs?: number, now?: number }} [options]
 * @returns {number} files removed
 */
export function reapFullOutputDir(dir, { maxAgeMs = FULL_OUTPUT_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(dir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch {
      continue
    }
    if (now - stat.mtimeMs > maxAgeMs) {
      try {
        rmSync(path, { force: true })
        removed += 1
      } catch {
        /* leave a stale file we can't delete; keep saving */
      }
    }
  }
  return removed
}

/** Save an uncapped bash output so the model can grep it later; undefined if the write fails. */
function saveFullOutput(callId, text) {
  try {
    const dir = join(tmpdir(), 'smart-compaction-output')
    mkdirSync(dir, { recursive: true })
    reapFullOutputDir(dir)
    const file = join(dir, `${String(callId).replace(/[^\w.-]/g, '_')}.txt`)
    writeFileSync(file, text)
    return file
  } catch {
    return undefined
  }
}
