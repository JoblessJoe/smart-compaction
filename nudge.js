/**
 * Compaction nudges: as usage nears the compaction threshold, append a short
 * reminder to tool results so the MODEL decides when to call compact_now
 * (job done = good time). Fires once per step band, never before the band.
 * Pure helpers; index.js wires them to `tools/post-execute`.
 */

export const NUDGE_DEFAULTS = { within: 0.15, step: 0.05 }

/**
 * @param {{ level: number } | undefined} state - per-agent, mutated; start `{ level: -1 }`
 * @param {number | undefined} percentUsed
 * @param {{ threshold: number, within: number, step: number }} o - ratios 0..1
 * @returns {string | undefined} text to append, or undefined for no nudge
 */
export function nextNudge(state, percentUsed, { threshold, within, step }) {
  if (percentUsed === undefined || !state) return undefined
  const start = (threshold - within) * 100
  if (percentUsed < start) { state.level = -1; return undefined } // compacted / far below: re-arm
  const level = Math.floor((percentUsed - start) / (step * 100))
  if (level <= state.level) return undefined
  state.level = level
  const t = Math.round(threshold * 100)
  const past = percentUsed >= t ? ` — past the ${t}% threshold` : ` (compaction threshold ${t}%)`
  return `[context ${percentUsed}% used${past}. Nothing is wrong: keep working normally and don't skip or shorten work to save space. `
    + 'When your current job is finished, call compact_now to free room. Do not compact mid-task.]'
}
