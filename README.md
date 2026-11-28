# png-squeeze v3

Lossless PNG minimizer, pure Node 22 stdlib (only `zlib` is used for
compression — no custom deflate, no optimal-parsing DP).

## Local practice score: 712,162 (v1: 705,542, +6,620)

| test | theme | bytes | points | v1 points |
|------|-------|-------|--------|-----------|
| i001 | flat  | 12,315 | 727.28 | 718.37 |
| i002 | rich  | 51,206 | 713.36 | 705.54 |
| i003 | alpha | 105,121 | 683.79 | 675.10 |
| i004 | grey  | 105,110 | 699.30 | 696.32 |
| i005 | flat  | 16,337 | 749.93 | 742.25 |
| i006 | rich  | 177,506 | 694.69 | 690.73 |
| i007 | alpha | 60,503 | 705.88 | 701.87 |
| i008 | grey  | 24,539 | 723.06 | 714.16 |

Runtime on practice: ~34 s (limit 60 s wall, 1 CPU, 512 MB).
Two runs are byte-for-byte identical (verified with `diff -r`).
All 8 outputs verified lossless (`diffPixels=0`), bit depth 8 only,
chunks IHDR/PLTE/tRNS/IDAT/IEND only, max size 177,506 bytes.

## How it works

- **Forms**: palette (≤256 colours), grey, grey+alpha, grey/RGB + tRNS key
  (single fully-transparent colour), RGB, RGBA. Bit depth 8 only.
  Palette is skipped for grey images with >64 distinct values (there the
  index stream is just a rank remap of the grey values and loses by the
  PLTE overhead).
- **Palette orderings** (screened cheaply with minsum filter + level-6
  deflate, top 2 kept): by frequency, by luminance, RGB-lexicographic,
  Morton Z-order, sum-of-channels, greedy nearest-neighbour; transparent
  entries first so tRNS stays short.
- **Per-row filters** (9 strategies, built in one pass): fixed 0–4,
  minsum, min-distinct-adjacent-pairs, brute4 and brute6 (per-row minimum
  deflate size of the single filtered row at level 4 / level 6, with the
  previous 32 KiB of that brute pass's own output as dictionary).
- **Screening**: every (form × strategy) at zlib level 6 / memLevel 8;
  global top 3 finalists.
- **Final sweep** (the main win over v1): level 9 with **memLevel 5, 6, 7**
  × {default, filtered} strategies + Huffman-only. Smaller hash tables
  change zlib's match selection favourably on this structured screenshot
  data — memLevel 5/6 beats 8/9 on all 8 practice images
  (e.g. i003: 106,527 → 105,121 bytes). The 3rd finalist gets only the
  three combos that ever won on practice.

## What did not help (tried, measured, dropped)

- Screening at level 1 instead of level 6 (mis-ranks strategies).
- Entropy (static-Huffman cost) and sum-of-squares filter choices.
- Second brute pass with a stable dictionary (worse at level 9).
- Top-2 finalists with a level-6/memLevel-6 screening (i005 regressed).
- Level 8/6 and memLevel 8/9 sweep combos (never won once memLevel 5–7
  were in the sweep).

## Notes

- Channel permutation is **not** used: PNG has no allowed chunk to record
  it, so permuting RGB(A) channels would change pixels (lossy). RGBA vs
  RGB was measured: RGB wins by a large margin whenever alpha is constant
  255, so only one of them is ever built.
- Deterministic: no clock, no randomness, no environment-dependent
  choices (only `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` are read).
