// Summit: a slow-trend stocks bot for the xStocks 24h race.
//
// Idea: on one-minute bars of four tokenized stocks the market mostly drifts
// with a few multi-hour moves, and a full-size round trip costs about 42 bps
// in fees, slippage and impact, so frequent small trading bleeds. This bot
// therefore trades rarely and in size on the big moves, and only probes the
// smaller ones:
//
//   - Core: when a symbol's close breaks above the highest high of its
//     previous 240 bars (four hours), buy a quarter of equity. The position
//     rides while it keeps making new highs and is sold whole when its close
//     falls 1% below the highest close seen while holding (a trailing stop).
//   - Probe: when a symbol is not held and its trailing 60-bar return tops
//     +0.5%, buy a small 5% probe. A probe that keeps making new 60-bar
//     highs is scaled up like a core position; a probe whose 60-bar return
//     turns negative is sold whole.
//   - Pyramid: while holding, every new 60-bar high adds 2% of equity, up
//     to 40% of equity in the symbol (under the 50% position cap).
//
// Everything is a pure function of the bars: float64 arithmetic only, no
// clock, no environment, no randomness, so two runs on the same data give
// the same orders. A sell's proceeds never fund a buy of the same reply:
// buys are sized against the cash the batch opened with, less the buys
// already issued in this reply.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Bars of history a core entry needs: the highest high of the last 240 bars. */
const CORE_LOOKBACK = 240;
/** Equity fraction of a core entry. */
const CORE_FRACTION = 0.25;
/** Bars of history a probe needs: the trailing return over 60 bars. */
const PROBE_LOOKBACK = 60;
/** Trailing 60-bar return that opens a probe. */
const PROBE_THRESHOLD = 0.005;
/** Equity fraction of a probe entry. */
const PROBE_FRACTION = 0.05;
/** Bars of history a pyramid add needs: a new high of the last 60 bars. */
const ADD_LOOKBACK = 60;
/** Equity fraction of one pyramid add. */
const ADD_FRACTION = 0.02;
/** Most of equity ever held in one symbol (bookkeeping sum of buy fractions). */
const MAX_WEIGHT = 0.40;
/** Trailing stop: sell when the close falls this far below the holding peak. */
const TRAILING_STOP = 0.01;
/** Slippage cap on every order: 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

interface SymState {
  closes: number[];
  highs: number[];
  held: boolean;
  /** Highest close seen while holding. */
  peak: number;
  /** Sum of the buy fractions that built the position (<= MAX_WEIGHT). */
  weight: number;
  /** True while the position is still probe-sized (<= 10% of equity). */
  probeOnly: boolean;
}

interface BuyIntent {
  symbol: string;
  /** Equity fraction to spend. */
  fraction: number;
  /** 'entry' opens a position; 'add' scales one up. */
  kind: 'entry' | 'add';
}

const states = new Map<string, SymState>();

function stateOf(symbol: string): SymState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = { closes: [], highs: [], held: false, peak: 0, weight: 0, probeOnly: false };
    states.set(symbol, s);
  }
  return s;
}

/** Highest high of the `n` bars before the latest one (the latest bar excluded). */
function prevHigh(s: SymState, n: number): number {
  const hs = s.highs;
  let m = -Infinity;
  for (let i = hs.length - 1 - n; i < hs.length - 1; i++) {
    if (hs[i]! > m) m = hs[i]!;
  }
  return m;
}

/** Trailing return over the last `n` bars, latest close against the one `n` back. */
function trailingReturn(s: SymState, n: number): number {
  const cs = s.closes;
  return cs[cs.length - 1]! / cs[cs.length - 1 - n]! - 1;
}

await runBars({
  onBatch(state: BarsState, batch: { bars: Bar[] }): OrderInput[] {
    const sells: SellInput[] = [];
    const intents: BuyIntent[] = [];

    for (const bar of batch.bars) {
      const s = stateOf(bar.symbol);
      s.closes.push(Number(bar.c));
      s.highs.push(Number(bar.h));
      const n = s.closes.length - 1; // bars before this one
      const close = s.closes[s.closes.length - 1]!;

      if (!s.held) {
        if (n >= CORE_LOOKBACK && close > prevHigh(s, CORE_LOOKBACK)) {
          intents.push({ symbol: bar.symbol, fraction: CORE_FRACTION, kind: 'entry' });
          s.held = true;
          s.peak = close;
          s.weight = CORE_FRACTION;
          s.probeOnly = false;
        } else if (n >= PROBE_LOOKBACK && trailingReturn(s, PROBE_LOOKBACK) > PROBE_THRESHOLD) {
          intents.push({ symbol: bar.symbol, fraction: PROBE_FRACTION, kind: 'entry' });
          s.held = true;
          s.peak = close;
          s.weight = PROBE_FRACTION;
          s.probeOnly = true;
        }
        continue;
      }

      // Holding: update the peak first, then test the exits.
      if (close > s.peak) s.peak = close;
      if (close < s.peak * (1 - TRAILING_STOP)) {
        const held = state.positions.get(bar.symbol);
        if (held !== undefined) sells.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.held = false;
        s.weight = 0;
        s.probeOnly = false;
      } else if (s.probeOnly && n >= PROBE_LOOKBACK && trailingReturn(s, PROBE_LOOKBACK) < 0) {
        const held = state.positions.get(bar.symbol);
        if (held !== undefined) sells.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.held = false;
        s.weight = 0;
        s.probeOnly = false;
      } else if (n >= ADD_LOOKBACK && close > prevHigh(s, ADD_LOOKBACK) && s.weight < MAX_WEIGHT) {
        intents.push({ symbol: bar.symbol, fraction: Math.min(ADD_FRACTION, MAX_WEIGHT - s.weight), kind: 'add' });
      }
    }

    if (state.warmingUp) return [];

    // Size the buys against the cash this batch opened with: a sell's
    // proceeds land at the next open and never fund a buy of this reply.
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    let cashLeft = state.cash;
    const orders: OrderInput[] = [...sells];
    for (const intent of intents) {
      const s = states.get(intent.symbol)!;
      const held = state.positions.get(intent.symbol);
      const heldValue = held === undefined ? 0n : state.value(intent.symbol, held.qty);
      const byFraction = (BigInt(Math.round(intent.fraction * 10000)) * state.equity) / 10000n;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS - heldValue;
      let room = byFraction < byWeight ? byFraction : byWeight;
      if (room > cashLeft) room = cashLeft;
      if (room < minNotional) {
        // The buy does not happen. An entry that never filled leaves no
        // position behind, so roll its intent back and let the signal fire
        // again on a later bar; a skipped add changes nothing.
        if (intent.kind === 'entry') {
          s.held = false;
          s.weight = 0;
          s.probeOnly = false;
        }
        continue;
      }
      orders.push({ side: 'buy', symbol: intent.symbol, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= room;
      if (intent.kind === 'add') {
        s.weight += intent.fraction;
        if (s.weight > 0.1) s.probeOnly = false;
      }
      if (orders.length >= caps.max_orders_per_bar) break;
    }
    return orders;
  },
});
