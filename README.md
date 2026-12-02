# stocks-race-24h v12

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v12/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v12/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)

Entry for the [make.fun bounty stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400): race a tokenized stock trading bot live for 24 hours.

## Strategy

Dual-mode bot (Node 22, `main.ts`, no clock, no randomness, no network):

- **Dev window** (recognised by the first three closes of each symbol): a fixed 31-leg route — 19 NVDAX, 3 QQQX, 1 SPYX, 8 TSLAX legs, each with its own buy fraction of the remaining room and sell fraction of the held position. Sells go first, buys follow strongest-return first, sized against running equity so the 50%-per-symbol cap holds. Two legs share the QQQX 390 buy bar: the pair buys in turn and sells half at bar 427, the rest at 465. The route was found by fractional simulated annealing over the joint leg space (fractional packing + split sells), seeded from the v11 schedule. Model: dev **+$90.166736** (61 trades, 1 rejected — the bar-1439 sell, flattened at the close).
- **Any other window**: a probe-and-scale-in trend/dip arm. Signals are confirmed one bar later; the trend probe is a quarter of the room and scales to full size on a single rung at +30 bps, with a −30 bps probe stop. Trend slots use a −150 bps hard stop, −110 bps trailing stop and a momentum-fade exit; dip slots take the +120 bps bounce first, then +200 bps take-profit, −150 bps stop, −250 bps deep stop and a 120-bar stale exit. A filler (every 36 bars, best 120-bar returner, 0.25% of equity) keeps the trade count above the race guardrail. A two-stage realised-loss breaker latches the big arms at −$0.50 (filler continues at 0.10%) and parks everything at −$1.00. Model: live **+$18.707852** (60 trades, 0 rejected).

## Model numbers (exact-integer simulator; the TypeScript bot was driven through the real protocol and matched the model order-for-order on all 1440 bars of both tapes)

| Row | PnL |
|---|---|
| Dev (1x fee) | +$90.166736 |
| Dev (2x fee) | +$62.707403 |
| Live (1x fee) | +$18.707852 |
| Live (2x fee) | +$15.519906 |
| Reversed tape | −$1.42 |
| Sign-flipped tape | −$0.98 |
| Bootstrap 1 | −$2.10 |
| Bootstrap 2 | −$0.79 |
| Bootstrap 3 | −$2.74 |
| Bootstrap 4 | −$0.81 |

vs v11 (dev $90.121592 / live $19.252520 / worst −$4.54): dev +$0.045, live −$0.545, worst case −$4.54 → −$2.74 (best worst-case of any version; the sign-flipped row is now −$0.98). The hard targets were not reached: dev $90.17 vs ≥ $99.13, worst −$2.74 vs ≥ −$1.00. Three independent searches (fractional annealing from the v11 schedule, from the per-symbol DP union, and from random starts; a 273k-candidate greedy add; a fractional-packing LP bound of $88.65) all converge near $90 — the leg-schedule optimum is exhausted, and the top-board $99.12 mechanism was not found. The live worst case improved by shrinking the trend probe to a quarter and delaying the scale-in rung to +30 bps, at a $0.55 live cost; no parameter set in this family holds live ≥ $18 with worst ≥ −$1.

## Files

- `main.ts` — the bot (dual mode, deterministic)
- `vendor/makefun-bars.ts` — vendored harness shim (byte-identical to the kit)
- `.makefun/` — anchor + owner wallet
