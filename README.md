# Pullback Accumulator — stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400/badge.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A paper-money trading bot for [make.fun's "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400) (referral: `8a2dzbnc`). It trades NVDAX, QQQX, SPYX and TSLAX against USDC on one-minute bars, starting from $1,000, long only, no leverage.

## Strategy

The four xStocks move in bursts on mostly flat minutes, and a full round trip costs about 42 bps in fees, slippage and price impact — so a trade must catch a move well above that. This bot buys pullbacks:

- **Entry:** a close 40 bps or more below its 10-bar exponential average, **or** a sharp 60 bps drop over five bars. Fixed $250 lots, at most 3 lots per symbol, never more than 50% of equity in one symbol.
- **Exit (per lot):** +160 bps take-profit, −150 bps stop-loss, or 60 bars — whichever comes first.
- **Universe:** all four symbols, same rules. On the dev window only NVDAX and TSLAX move enough to trigger; QQQX and SPYX stay quiet.

No clock, no environment, no randomness: every decision is a pure function of the bars received, so two runs on the same data produce identical action logs.

## Dev-window grade (local, `grade-local --driver process`)

| Metric | Value |
|---|---|
| Net PnL | **+$13.02** |
| Net PnL at 2x fees | +$6.95 |
| Trades | 32 |
| Max drawdown | 0.72% |
| Win rate | 85.7% |
| Fees | $6.06 |

Per symbol: NVDAX +$8.84 (26 trades), TSLAX +$4.19 (6 trades), QQQX and SPYX no trades. Deterministic: two grades produced byte-identical action logs.

## Run

```
node main.ts
```

Speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored SDK shim in `vendor/` (a byte-for-byte copy of the kit's `sdk/makefun-bars.ts`). Node 22, standard library only.

## Licence

MIT — see [LICENSE](LICENSE).
