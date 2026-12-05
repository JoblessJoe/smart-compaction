# Compact vs. keep big context for small local models (2026-12-05)

Question: does compacting early help small local models, or does a bigger context help them like it helps frontier models?

## Verdict
- **No clean 7B/14B study** compares compaction vs full history. Evidence is indirect and mixed.
- Small models degrade as context grows (position bias, lost goals), so very long context is not free.
- Lossy summaries drop goals/rules, so compacting too early is not free either.
- Working take: **compact late, at a finished job, agent's choice.** Hence the nudge feature (`nudge.js`).

## Findings
- **Bud ContextCompact 2.0** (https://arxiv.org/pdf/2610.25516): full vs same-budget truncation vs compacted.
  LFM2.5 1.2B compacted to 16K beat truncation (+21) and its own full 32K history (+38) with 1/3 the tokens.
  Caveats: single runs, 239 probes; same-model summaries often failed (13 of 62), many fell back to skeletons.
- **OpenRouter, Context Rot** (https://openrouter.ai/blog/tutorials/context-rot/): coding-agent session, 5 models.
  Dropping old messages: 49/60 -> 9/60. That is truncation, not compaction. Compaction numbers not confirmed.
- **Lost in the Middle** (https://ar5iv.labs.arxiv.org/html/2307.03172): accuracy is best at start/end of context.
  Follow-up (https://arxiv.org/html/2511.13900v1): 7B models (4k window) still show positional loss;
  LLaMA-3.1-8B (128k) behaves differently. FILM-7B (https://arxiv.org/pdf/2404.16811): fixable with training.
- **Context Compaction Theory** (https://arxiv.org/pdf/2608.01326): one lossy compaction that can't keep an answer means repeated ones can't either.
- **Self-Compacting Agents** (https://arxiv.org/pdf/2606.23525): today's compaction is mostly reactive (token-budget trigger).
- **Unverified:** LinkedIn claim of a June 2026 paper: rule violations 0% -> 30% after compaction (up to 59%). Not found.

## Open
- Read full text of 2610.25516 and find the governance-decay paper.
- Measure on our own models: goal retention at 40% / 60% / 80% compaction.
- A live agent compacted at ~40% via `compact_now` by itself; cause unknown (not the safe-point code, which only runs past `safePointRatio`).
