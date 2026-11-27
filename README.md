# png-squeeze-20261127

Squeeze screenshots into the smallest PNG, losslessly. Entry for make.fun's
["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty.

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/freysiatiara/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/freysiatiara/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

## How it works

`main.ts` (Node 22, stdlib only) decodes each 1280x720 RGBA screenshot, reduces
its colour form (palette by count/luminance, grey, grey+alpha, RGB/RGBA, tRNS-key
forms), picks per-row PNG filters (fixed, min-sum, fewest-distinct-pairs,
brute-force), then compresses the filtered bytes with the smaller of zlib level 9
and a hand-written optimal-parse DEFLATE (hash-chain LZ77, dynamic Huffman,
DP optimal parse with re-parse iterations). Fully deterministic: no clock, no
randomness, no environment-driven variation; work is budgeted by input size.

## Measured results (practice set, kit scorer)

- **Practice score: 701,039 / 1,000,000** — all 8 instances exact, passed.
- Per-instance points: i001 718, i002 700, i003 665, i004 692, i005 742, i006 674, i007 702, i008 714.
- House baseline (fixed-paeth) scores 420,399 on the same set.
- Full 8-image run: ~42 s of the 60 s wall; outputs byte-identical across runs.

## License

MIT — see [LICENSE](LICENSE). SPDX-License-Identifier: MIT
