/**
 * Shared KV pool budgeting. Some servers (llama.cpp `--kv-unified`) give all
 * parallel requests to one model a single KV pool instead of a fixed slice
 * each. Every chat then reports the whole pool as its window, though chats
 * running at the same time eat into it together; when the pool overflows,
 * every running request fails.
 *
 * The adapter only reports the fact (`llmContextPools.sharedPool(provider,
 * model)` → pool size, or undefined when not shared). This file turns it into
 * a per-chat window: pool minus what the OTHER running chats on the same
 * model hold. Idle chats don't count — the server evicts their cache when it
 * needs room.
 */

/**
 * Max-min fair share of the pool. Each running chat is charged its held
 * tokens plus `reserve` (room for the reply being written, or a compaction
 * summary), but never more than an even share (pool / running chats). So:
 * - a big main chat beside small subagents still gets most of the pool;
 * - a chat that starts late is never squeezed below its even share — the
 *   big chats see a smaller window instead and compact to make room;
 * - when everyone is big, everyone converges on pool / n.
 * @param {number} pool - shared pool size in tokens.
 * @param {string} selfId - session id of the chat being budgeted.
 * @param {{ id: string, provider: string, model: string, busy: boolean, usedTokens?: number }[]} chats
 * @param {{ provider: string, model: string }} target - the model selfId runs on.
 * @param {number} [reserve] - per-chat reply/summary room in tokens.
 * @returns {{ contextWindow: number, pool: number, othersTokens: number, others: number, fairShare: number }}
 */
export function sharedWindow(pool, selfId, chats, target, reserve = 0) {
  const others = chats.filter(chat => chat.id !== selfId && chat.busy
    && chat.provider === target.provider && chat.model === target.model)
  const fairShare = Math.floor(pool / (others.length + 1))
  let charged = 0
  let othersTokens = 0
  for (const chat of others) {
    const used = chat.usedTokens ?? 0
    othersTokens += used
    charged += Math.min(used + reserve, fairShare)
  }
  return { contextWindow: Math.max(1, pool - charged), pool, othersTokens, others: others.length, fairShare }
}

/**
 * Re-express a summarizeContextUsage() result against another window.
 * @param {{ available: boolean, usedTokens?: number }} usage
 * @param {number | undefined} contextWindow - undefined keeps `usage` as is.
 */
export function withWindow(usage, contextWindow) {
  if (contextWindow === undefined || !usage.available || usage.usedTokens === undefined) return usage
  return {
    ...usage,
    contextWindow,
    percentUsed: Math.round((usage.usedTokens / contextWindow) * 1000) / 10,
  }
}

/**
 * Whether the pool is too full for every running chat's next reply: what is
 * actually free (pool minus everything held) is below one reserve per chat.
 * Then the next requests can overflow the pool until the big chats compact.
 * @param {number} pool @param {{ usedTokens: number }[]} running @param {number} reserve
 * @returns {{ tight: boolean, freeTokens: number }}
 */
export function poolPressure(pool, running, reserve) {
  const freeTokens = pool - running.reduce((sum, c) => sum + c.usedTokens, 0)
  return { tight: freeTokens < reserve * running.length, freeTokens: Math.max(0, freeTokens) }
}

/** Usage fraction at which a chat on a shared pool compacts at ANY step, not just at a safe point. */
export const SHARED_BACKSTOP_RATIO = 0.85
