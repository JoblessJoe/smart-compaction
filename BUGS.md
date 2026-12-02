# BUGS.md — smart-compaction

Found bugs, newest first. Format: file:line + what's wrong + fix + status. Never delete; mark ✅ FIXED with commit hash.

## 2026-12-02 code review (branch impl/v0.5.0-2026-12-02)

- **index.js:557-558 + mask.js:329 `gateCurate`** — curate batch-gate compares candidate **chars** against a **token** threshold (`contextWindow * batchRatio`), ~4× looser than intended → cache breaks for crumbs (violates inv. 2). Fix: token-size candidates with the existing `estimate` (index.js:550-552) before `gateCurate`, or convert `batch` to chars; add test that a <10%-window batch is gated. Status: ✅ FIXED `3de7fee` (gateCurate now reads `tokens`; index.js sizes candidates with the same estimate as maskStale; test adds the <10%-window-gated / at-10%-passes case).
- **index.js:522,553 → mask.js:240 `curateCandidates`** — recall ids from a previous masking round don't resolve (only current surface node's `sourceEventSeqs` walked), so model recall/curate by a stale marker's id is silently skipped. Fix: resolve via recallLog seq→source chain (transitive `sourceEventSeqs`), or report stale-vs-live explicitly. Status: ✅ FIXED `bab787c` (`curateCandidates` now checks `resolveRecallId` = `originalToolResult` first; a valid id that left the surface skips as "not on the surface anymore (compacted)", only a seq with no tool result anywhere is "unknown"; test covers compacted + truly-gone).
- **index.js:539-590 `curate`** — `ids` array uncapped (spec: 1…20); huge list = O(nodes×32) per id mid-task. Fix: cap at 20. Status: ✅ FIXED `52bc6ad` (cap `CURATE_MAX_IDS=20`; `splitCurateIds` exported + tested; overflow reported as skipped, schema `maxItems` set).
- **index.js:531,535,539 `recallLog`** — in-memory Map never pruned; grows for the whole process lifetime and feeds adaptive forever. Fix: prune seqs no longer on any surface / cap size. Status: ✅ FIXED `e48c169` (`pruneRecallLog` caps at RECALL_LOG_MAX_ENTRIES=256, evicts oldest-first; recallOutput refreshes recency = LRU; tested).
- **index.js:879 `saveFullOutput`** — `$TMPDIR/smart-compaction-output/*.txt` never deleted; unbounded disk growth. Fix: size/age cleanup on write, or document operator reaping. Status: OPEN.
- **index.js:609-630 bash-cap hook** — `tools/post-execute` not wrapped in try/catch (all other hooks are); `content.filter` on possibly-undefined could throw out of the hook → breaks session. Fix: try/catch returning `decision` on error. Status: OPEN.
- **package.json:3 vs PLAN/README** — version 0.5.2 but spec/PLAN/README say 0.5.0 (per-task patch-bump drift). Fix: align to one number + note deviation. Status: OPEN.
- **PLAN-IMPL-2026-12-02.md:17** — personal content ("jo's decision", "jo runs it") in public repo (not in npm `files`, but in git tree; violates inv. 6). Fix: "the maintainer". Status: OPEN.
- **index.js:522** — `toolNameFor` re-scans surface per masked candidate (cold path, O(n²) small-n). Fix: reuse one `toolCallsById` map. Status: OPEN.
- **mask.js:78 `restoreWeight`** — dead export, never called. Fix: remove or wire in. Status: OPEN.
- **index.js:1077 `parseAdaptiveConfig`** — string `adaptive` value (e.g. `"false"`) silently → `{enabled: true}`. Fix: throw on unrecognized types like other parsers. Status: OPEN.
