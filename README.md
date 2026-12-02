[![make.fun](https://make.fun/badge.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# Session-VWAP Reversion — tokenized-stocks race bot

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/c/stocks-race-24h-20261202-0400) (make.fun).

## Strategy

A session-VWAP mean-reversion bot for the xStocks NVDAX and TSLAX on Solana.

- **Anchor:** the session VWAP, proxied by the cumulative mean of the typical
  price `(high + low + close) / 3` since the window opened (these bars carry
  no volume). Bands sit at ±K rolling standard deviations of the close
  (120-bar window).
- **Entry:** buy when price dips below the lower band (`z < -0.5`, not below
  `-3.0`), one 20%-of-equity buy per symbol.
- **Scale-in:** while holding, each deeper band (`-0.8, -1.2, -1.6, -2.0`)
  fires one more 20% buy, capped by the 50% per-position weight room —
  the bot adds size where the dip is deepest.
- **Exit:** hard stop at −1.2% vs average entry, or after 270 bars held.
  No profit target and no VWAP exit: on the dev window the recovery leg
  keeps paying well past VWAP, and early exits destroyed value.
- **Universe:** NVDAX and TSLAX only. QQQX/SPYX 60-bar moves barely exceed
  the ~42 bps round-trip cost, so they are skipped.

## Local dev grade

Graded with the kit's process driver (`grade-local --driver process`):

- Net PnL: **+$10.51** on the dev window
- Trades: **31** (guardrail: ≥ 20)
- Max drawdown: **1.09%** (guardrail: ≤ 25%)
- Net PnL at 2× fees: **+$5.06**
- Deterministic: two runs produce identical action logs

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, no
dependencies beyond the vendored SDK shim in `vendor/`). Grade locally:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

## License

MIT — see [LICENSE](LICENSE).
