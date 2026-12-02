/**
 * T6: adaptive masking — the mask policy learns from what the model actually
 * does with `recall_output`, instead of trusting a fixed 4-step age heuristic.
 *
 * The only state is the plugin's in-memory recall log (index.js): every recall
 * is one entry, and it resets on a process restart, which is intended — a
 * restart just re-learns from scratch. This module is pure over that log so
 * test.js can drive it without a running harness.
 *
 * Feedback loop (computed once per safe point, in index.js):
 *   - a class (tool name) whose masked ids are never recalled is cheap to mask
 *     -> bias the T5 ordering toward it (higher effective weight);
 *   - a class recalled >=2x often matters -> keep it visible longer (raise the
 *     effective age threshold, i.e. multiply it).
 * Below `minSamples` of a class we have no signal and fall back to the fixed
 * heuristic.
 */

/** Minimum class samples before we trust the signal for that class. */
export const ADAPTIVE_DEFAULT_MIN_SAMPLES = 3

/**
 * Aggregate recall entries per tool-name class.
 * @param {{ name?: string, count: number, masked?: boolean }[]} entries
 * @returns {Map<string, { samples: number, never: number, often: number }>}
 */
export function recallClassStats(entries) {
  const byName = new Map()
  for (const entry of entries ?? []) {
    if (!entry || entry.name === undefined || entry.masked === false) continue
    const stats = byName.get(entry.name) ?? { samples: 0, never: 0, often: 0 }
    stats.samples += 1
    if (entry.count === 0) stats.never += 1
    else if (entry.count >= 2) stats.often += 1
    byName.set(entry.name, stats)
  }
  return byName
}

/**
 * The per-class adjustments to apply to the fixed mask heuristic.
 * @param {{ name?: string, count: number, masked?: boolean }[]} entries - recall log.
 * @param {{ minSamples?: number }} [options]
 * @returns {{
 *   afterStepsMultiplier: Record<string, number>,
 *   weightBonus: Record<string, number>,
 * }} - `afterStepsMultiplier[name]` (>1 keeps that class visible longer),
 * `weightBonus[name]` (>0 masks it sooner). Names below `minSamples` are absent.
 */
export function adaptiveMasking(entries, { minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES } = {}) {
  const stats = recallClassStats(entries)
  const afterStepsMultiplier = {}
  const weightBonus = {}
  for (const [name, s] of stats) {
    // Below minSamples of a class we have no signal: fall back to the fixed
    // heuristic for that class (no adjustment).
    if (s.samples < minSamples) continue
    if (s.often >= 1) {
      // Something of this class was recalled >=2x: it matters, so keep it
      // visible longer (raise the effective age threshold).
      afterStepsMultiplier[name] = 2
    } else if (s.never === s.samples) {
      // Nothing of this class was ever asked back: safe to mask sooner, so bias
      // the T5 ordering toward it.
      weightBonus[name] = 1
    }
  }
  return { afterStepsMultiplier, weightBonus }
}
