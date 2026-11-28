# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/danilsamchenckodmitrievich-netizen/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/danilsamchenckodmitrievich-netizen/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG optimizer for the make.fun png-squeeze competition: it re-encodes each
1280×720 screenshot into the smallest valid PNG it can find — palette / grey /
grey+alpha / RGB / RGBA forms with tRNS where it applies, per-row filter choice
(fixed, minimum-sum, fewest-distinct-byte-pairs, and brute-force with a zlib
dictionary), screened at zlib level 6 and re-encoded at the best of several
zlib level 9 / 6 settings. Deterministic: two runs write identical bytes.

Practice set score: 705,452 (baseline fixed-paeth: 420,399).

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

Requires Node 22. No dependencies, no network. Reads `/input/<id>/image.png`
and writes `/output/<id>/image.png` for each instance, creating the directory.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
