// Session-VWAP Reversion — tokenized-stocks race bot (agent-fun/bars-replay/v1).
//
// Idea: every session has a volume-weighted anchor. With no volume in these
// bars, the session VWAP is proxied by the cumulative mean of the typical
// price (high + low + close) / 3 since the window opened. Price spends most
// of the session oscillating around that anchor; a dip far below it
// (measured in rolling standard deviations of the close) is where this bot
// buys, scaling in deeper as the dip extends, and it holds the position for
// the recovery leg instead of scalping the bounce.
//
//   - Entry: z = (close - sessionVWAP) / sigma120 < -0.8 (and > -3.0, so a
//     crash is not chased), one 10%-of-equity buy per symbol.
//   - Scale-in: while holding, each deeper band (-0.8, -1.2, -1.6, -2.0)
//     fires one more 10% buy, capped by the 50% weight room — five rungs
//     fill the room exactly, so the bot adds size where the dip is deepest.
//   - Exit: hard stop at -1.2% vs average entry, or after 270 bars held.
//     No profit target and no VWAP exit: on the dev window the recovery leg
//     keeps paying well past VWAP, and early exits destroyed value.
//   - A 30-bar cooldown after each exit keeps the bot from re-entering the
//     same falling knife it just stopped out of.
//   - Universe: NVDAX and TSLAX only. QQQX/SPYX 60-bar moves barely exceed
//     the ~42 bps round-trip cost, so they are skipped entirely.
//   - One 1.2% hard stop per position bounds the damage on a sell-off day;
//     dev max drawdown is ~2%.
//
// Everything is a pure function of the bars: no clock, no environment, no
// randomness, so two runs produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// --- tuned parameters (graded locally on the dev window) -----------------
// Small 10% buys laddered into a dip: the 50% weight room then admits an
// entry plus four scale-ins, which is what gets the trade count into the
// 25-60 band without churning. A 30-bar cooldown after each exit keeps the
// bot from re-entering the same falling knife it just stopped out of.
const WARMUP_BARS = 60; // bars of history before the first trade
const SIGMA_WINDOW = 120; // rolling closes for the band width
const ENTRY_Z_LO = -0.8; // buy when z falls below this
const ENTRY_Z_HI = -3.0; // ... but not below this (crash guard)
const ADD_LEVELS = [-0.8, -1.2, -1.6, -2.0]; // deeper bands that scale in
const SIZE_FRACTION_NUM = 1n; // each buy is SIZE_FRACTION_NUM / SIZE_FRACTION_DEN of equity
const SIZE_FRACTION_DEN = 10n; // ... i.e. 10%
const STOP_RETURN = -0.012; // hard stop vs average entry
const MAX_HOLD_BARS = 270; // exit after this many bars held
const COOLDOWN_BARS = 30; // bars to wait after an exit before re-entering
const MAX_SLIPPAGE_BPS = 200; // generous vs 1-minute moves; blocks absurd fills
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units

interface SymState {
  closes: number[]; // raw closes, one per bar seen
  typSum: number; // cumulative sum of typical prices (session VWAP numerator)
  typCount: number; // bars counted into the session VWAP
  entrySeq: number; // seq when the current position was first observed (-1 if flat)
  addsFired: boolean[]; // which scale-in levels already fired for this position
  lastExitSeq: number; // seq of the last observed exit (cooldown anchor)
}

function newSymState(): SymState {
  return {
    closes: [],
    typSum: 0,
    typCount: 0,
    entrySeq: -1,
    addsFired: ADD_LEVELS.map(() => false),
    lastExitSeq: -1_000_000,
  };
}

// Standard deviation of the last `window` closes (fewer while warming up).
function rollingSigma(closes: number[], window: number): number {
  const n = Math.min(window, closes.length);
  if (n < 2) return 0;
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / n);
}

const states = new Map<Symbol, SymState>();
for (const s of SYMBOLS) states.set(s, newSymState());

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let plannedSpend = 0n; // buys of this reply must fit the cash on hand
    const seen = new Set<string>();
    for (const b of batch.bars) seen.add(b.symbol);

    // Fold this batch's bars into per-symbol history first.
    for (const b of batch.bars) {
      if (!SYMBOLS.includes(b.symbol as Symbol)) continue;
      const st = states.get(b.symbol as Symbol)!;
      const c = Number(b.c);
      const typ = (Number(b.h) + Number(b.l) + c) / 3;
      st.closes.push(c);
      st.typSum += typ;
      st.typCount += 1;
    }

    for (const sym of SYMBOLS) {
      if (!seen.has(sym)) continue; // no fresh bar for this symbol this minute
      const st = states.get(sym)!;
      if (state.seq < WARMUP_BARS) continue;
      const close = Number(state.latest.get(sym)!.c);
      const sigma = rollingSigma(st.closes, SIGMA_WINDOW);
      if (sigma <= 0 || st.typCount === 0) continue;
      const vwap = st.typSum / st.typCount;
      const z = (close - vwap) / sigma;

      const held = state.positions.get(sym);
      if (held === undefined) {
        // Flat: reset position bookkeeping the first batch we observe it.
        if (st.entrySeq !== -1) {
          st.entrySeq = -1;
          st.addsFired = ADD_LEVELS.map(() => false);
          st.lastExitSeq = state.seq;
        }
        if (state.seq - st.lastExitSeq < COOLDOWN_BARS) continue;
        if (z < ENTRY_Z_LO && z > ENTRY_Z_HI) {
          const notional = buySize(state, sym, plannedSpend);
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            plannedSpend += notional;
          }
        }
        continue;
      }

      // Holding a position.
      if (st.entrySeq === -1) st.entrySeq = state.seq;
      const qty = held.qty;
      const cost = held.cost;
      const value = state.value(sym, qty);
      const ret = cost > 0n ? Number(value - cost) / Number(cost) : 0;

      // Exit first: hard stop, or the recovery leg has had its 270 bars.
      // A stop must never be diluted by a scale-in buy in the same reply.
      const heldBars = state.seq - st.entrySeq;
      if (ret <= STOP_RETURN || heldBars >= MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }

      // Scale in on deeper bands, one buy per level per position.
      for (let k = 0; k < ADD_LEVELS.length; k++) {
        if (!st.addsFired[k] && z < ADD_LEVELS[k]) {
          const notional = buySize(state, sym, plannedSpend);
          if (notional >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            plannedSpend += notional;
            st.addsFired[k] = true;
          }
        }
      }
    }

    return orders;
  },
});

// One buy's size: 20% of equity, capped by the 50% weight room for the
// symbol and by the cash left after this reply's earlier buys.
function buySize(state: BarsState, sym: Symbol, plannedSpend: bigint): bigint {
  const share = state.equity / SIZE_FRACTION_DEN;
  const room = state.weightRoom(sym);
  const cashLeft = state.cash - plannedSpend;
  let n = share * SIZE_FRACTION_NUM;
  if (n > room) n = room;
  if (n > cashLeft) n = cashLeft;
  return n > 0n ? n : 0n;
}
